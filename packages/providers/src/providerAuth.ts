/** Selected CLI login material only. Runtime/SSH/cloud administration credentials never cross. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { ProviderId } from './types.ts';
import { renewClaudeOAuth, withClaudeOAuthRenewalLock } from './claudeOAuthRenewal.ts';
import { canWriteClaudeKeychain, writeClaudeKeychain } from './claudeKeychain.ts';
import { hostFaultCode } from './hostFault.ts';

const AUTH_ENV: Record<ProviderId, readonly string[]> = {
  'claude-code': ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_SUBSCRIPTION_TYPE', 'CLAUDE_CODE_RATE_LIMIT_TIER',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_MANTLE',
    'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_RESOURCE', 'ANTHROPIC_FOUNDRY_BASE_URL', 'ANTHROPIC_AWS_API_KEY',
    'AWS_BEARER_TOKEN_BEDROCK', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'CLOUD_ML_REGION', 'ANTHROPIC_VERTEX_PROJECT_ID'],
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID', 'CODEX_HOME', 'CODEX_CA_CERTIFICATE'],
  antigravity: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GEMINI_BASE_URL'],
};
const SECRET = /(?:KEY|TOKEN)$/;

/** Explicit auth/routing keeps the provider's own precedence. No credentials from another CLI. */
/** The variables a CLI reads for its own login and endpoint. */
export function providerAuthNames(provider: ProviderId): readonly string[] {
  return AUTH_ENV[provider];
}

export function selectedProviderEnvironment(provider: ProviderId, source: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(AUTH_ENV[provider].flatMap((name) => source[name] === undefined ? [] : [[name, source[name]!]]));
}

export type ProviderAuthentication = { ok: true; env: Record<string, string>; secrets: string[];
  /** Native provider login/session files live only in this disposable HOME. */
  readPaths?: string[]; originalHome?: string; cleanup?: () => Promise<void>;
  /** When the saved login ends for good (ms since epoch), as the CLI recorded it. */
  loginEndsAt?: number;
  /** Set when the access token may run out before the run's own limit (ms since epoch): a sign-in failure after it is a lapse, not a refusal. */
  lapsesAt?: number; }
  /** `login_missing`: nothing is saved, the person is signed out; the others say the login could not be used. */
  | { ok: false; reason: 'login_missing' | 'login_unavailable' | 'login_expiring' }
  /** This computer failed while preparing it (`hostFaultCode`): nothing is wrong with the login. */
  | { ok: false; reason: 'host_fault'; code: string };

/** The login could not be used, unless it was this computer that failed. */
function unavailable(error: unknown): ProviderAuthentication {
  const code = hostFaultCode(error);
  return code ? { ok: false, reason: 'host_fault', code } : { ok: false, reason: 'login_unavailable' };
}
export interface ProviderAuthenticationOptions {
  provider: ProviderId;
  source?: NodeJS.ProcessEnv;
  /** Only outer sandbox launches need the host-side login bridge (macOS Keychain, Linux `.credentials.json`). */
  isolated: boolean;
  runTimeoutMs: number;
  signal?: AbortSignal;
  /**
   * Trusted host only: set solely for the fixed Claude `auth status --json` command, which checks
   * saved login presence. Never use for model execution, token refresh, or caller-supplied argv.
   */
  purpose?: 'auth_status';
  platform?: NodeJS.Platform;
  now?: () => number;
  /** Fixed-service reader dependency for credential-free tests. Never called by an agent. */
  readKeychain?: (service: string, account: string, home: string) => Promise<string | null>;
  writeKeychain?: (service: string, account: string, home: string, encoded: string) => Promise<boolean>;
  /** Fixed native login renewal; the refresh token stays in trusted host code. */
  renewClaudeLogin?: typeof renewClaudeOAuth;
  /**
   * Renewal by the native CLI itself, for a saved login too large for a safe Keychain write-back here:
   * one minimal turn of the CLI refreshes and saves its login the way it always does. Injectable for tests.
   */
  renewWithNativeClaude?: (context: { source: NodeJS.ProcessEnv; home: string }) => Promise<void>;
  /** Native CLI-compatible lock boundary, injectable for credential-free tests. */
  lockClaudeLogin?: typeof withClaudeOAuthRenewalLock;
  /** The pause between tries while another Claude process holds the renewal lock (tests pass a quick one). */
  waitForClaudeLock?: () => Promise<void>;
  /** Linux Claude login file (`.credentials.json`) access, injectable for tests. Never called by an agent. */
  readClaudeCredentialsFile?: (path: string) => Promise<string | null>;
  writeClaudeCredentialsFile?: (path: string, encoded: string) => Promise<boolean>;
  /** Reads only the selected provider's exact native fallback file. */
  readAuthFile?: (path: string) => Promise<string | null>;
  /** Exact native settings read; only modelProvider determines the chosen billing mode. */
  readProviderSettings?: (path: string) => Promise<string | null>;
  temporaryRoot?: string;
}

/** Reads no arbitrary service, executes no shell, and never emits Keychain stdout/stderr. */
async function readProviderKeychain(service: string, account: string, home: string): Promise<string | null> {
  return new Promise((done, reject) => {
    execFile('/usr/bin/security', ['find-generic-password', '-a', account, '-s', service, '-w'], {
      encoding: 'utf8', timeout: 10_000, maxBuffer: 256 * 1024,
      env: { HOME: home, USER: account, PATH: '/usr/bin:/bin' },
    }, (error, stdout) => {
      if (!error) { done(stdout.trim() || null); return; }
      // errSecItemNotFound: a missing login is left for the CLI's ordinary auth handling.
      if (error.code === 44) done(null); else reject(new Error('keychain_unavailable'));
    });
  });
}

/**
 * Keychain access is confined to the trusted host. Each launch reads the current login afresh;
 * an OAuth token that does not cover the entire bounded execution is renewed first, and when it cannot
 * be renewed yet the run starts on the time it has left (`lapsesAt`). The fixed auth-status command may inspect
 * an expired saved login without running a model or refreshing it. Before execution, the host follows
 * the native CLI's ordinary refresh protocol; it never switches billing to a saved API key.
 */
/** How many half-second waits for another Claude process's renewal: about 15 s. */
const CLAUDE_LOCK_TRIES = 30;
/** The native CLI renews a login only in its last five minutes (2.1.x); before that, asking it to is a wasted turn. */
const CLAUDE_NATIVE_RENEWAL_MS = 5 * 60_000;

export async function prepareProviderAuthentication(options: ProviderAuthenticationOptions): Promise<ProviderAuthentication> {
  if (options.signal?.aborted) return { ok: false, reason: 'login_unavailable' };
  const source = options.source ?? process.env;
  const env = selectedProviderEnvironment(options.provider, source);
  const ready = (): ProviderAuthentication => ({ ok: true, env, secrets: Object.entries(env).filter(([name]) => SECRET.test(name)).map(([, value]) => value).filter(Boolean) });
  const platform = options.platform ?? process.platform;
  if (!options.isolated || (platform !== 'darwin' && platform !== 'linux')) return ready();
  if (options.provider === 'antigravity') return prepareAntigravityAuthentication(options, source, env);
  if (options.provider !== 'claude-code') return ready();
  // Do not override explicitly chosen API, subscription, gateway, or cloud authentication.
  if (['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'].some((name) => Boolean(env[name])) || chosenGateway(env.ANTHROPIC_BASE_URL)
    || Object.entries(env).some(([name, value]) => name.startsWith('CLAUDE_CODE_USE_') && /^(?:1|true)$/i.test(value))) return ready();
  // Unsupported custom OAuth endpoints must not silently select the default account.
  if (source.CLAUDE_CODE_CUSTOM_OAUTH_URL || source.CLAUDE_CODE_OAUTH_CLIENT_ID) return { ok: false, reason: 'login_unavailable' };
  const home = source.HOME ?? homedir();
  let account = source.USER;
  if (!account) { try { account = userInfo().username; } catch { account = 'claude-code-user'; } }
  if (!/^[a-zA-Z0-9._-]+$/.test(account)) account = 'claude-code-user';
  const suffix = source.CLAUDE_CONFIG_DIR ? `-${createHash('sha256').update(resolve(source.CLAUDE_CONFIG_DIR)).digest('hex').slice(0, 8)}` : '';
  const service = `Claude Code-credentials${suffix}`;
  // The saved login: the Keychain item on macOS, the CLI's own `.credentials.json` on Linux. Only this
  // trusted host reads, renews and writes it; the sandboxed CLI gets the access token and cannot refresh.
  const credentialsFile = join(source.CLAUDE_CONFIG_DIR ? resolve(source.CLAUDE_CONFIG_DIR) : join(home, '.claude'), '.credentials.json');
  const store = platform === 'darwin' ? {
    key: service,
    read: () => (options.readKeychain ?? readProviderKeychain)(service, account, home),
    write: (encoded: string) => (options.writeKeychain ?? writeClaudeKeychain)(service, account, home, encoded),
    canWrite: (encoded: string) => canWriteClaudeKeychain(service, account, home, encoded),
    apiKey: () => (options.readKeychain ?? readProviderKeychain)(`Claude Code${suffix}`, account, home),
  } : {
    key: credentialsFile,
    read: () => (options.readClaudeCredentialsFile ?? readNativeAuthFile)(credentialsFile),
    write: (encoded: string) => (options.writeClaudeCredentialsFile ?? writeClaudeCredentialsFile)(credentialsFile, encoded),
    canWrite: () => true,
    // A Linux Console API key lives in the CLI's own config, which it reads itself.
    apiKey: async () => null,
  };
  const read = store.read;
  try {
    const encoded = await read();
    if (encoded) {
      if (endedClaudeLogin(encoded)) return { ok: false, reason: 'login_missing' };
      let oauth = claudeOAuth(encoded);
      if (oauth) {
        const fresh = (login: ClaudeOAuth) => login.expiresAt > (options.now ?? Date.now)() + options.runTimeoutMs + 60_000;
        // Good enough to start on when it cannot be renewed: refusing it would shut Claude out until its last minutes.
        const usable = (login: ClaudeOAuth) => login.expiresAt > (options.now ?? Date.now)() + CLAUDE_NATIVE_RENEWAL_MS;
        if (options.purpose !== 'auth_status' && !fresh(oauth) && !(usable(oauth) && !renewableClaudeOAuth(oauth))) {
          if (!renewableClaudeOAuth(oauth) || options.signal?.aborted) return { ok: false, reason: 'login_expiring' };
          const key = JSON.stringify([resolve(home), store.key, account]);
          let pending = claudeRenewals.get(key);
          if (!pending) {
            pending = (async () => {
              let persisted: ClaudeOAuth | null = null;
              let nativeRenewal = false;
              let exchanged = false;
              // Another Claude process (the CLI, the app) may be renewing this very login: wait for it, bounded, then read what it saved.
              for (let tries = 0; ; tries++) {
                try {
              await (options.lockClaudeLogin ?? withClaudeOAuthRenewalLock)({ source, home }, async () => {
                // A native CLI or another request may already have rotated this login. Never
                // exchange a refresh token read before acquiring the native refresh locks.
                const latestEncoded = await read();
                const latest = claudeOAuth(latestEncoded);
                if (!latest || fresh(latest) || !renewableClaudeOAuth(latest) || options.signal?.aborted) { persisted = latest; return; }
                // Refuse an already unpersistable record before rotating its token. The writer
                // also bounds the returned document; secrets never fall back to process argv.
                // A document too large to write back safely (many MCP logins beside it) is renewed by the native
                // CLI instead, after this lock is released: the CLI takes the same lock.
                if (!latestEncoded || !store.canWrite(latestEncoded)) { nativeRenewal = Boolean(latestEncoded); return; }
                // Once started, let this bounded exchange finish and persist even if one waiter
                // cancels: killing it between token rotation and persistence could lose the login.
                exchanged = true;
                try {
                  await (options.renewClaudeLogin ?? renewClaudeOAuth)({ source, home,
                    refreshToken: latest.refreshToken, scopes: latest.scopes,
                    readCredentials: read, writeCredentials: store.write });
                } catch { /* A timed-out helper may already have persisted the new login. */ }
                persisted = claudeOAuth(await read());
              });
                  break;
                } catch (error) {
                  if (hostFaultCode(error) || tries >= CLAUDE_LOCK_TRIES || options.signal?.aborted) throw error;
                  await (options.waitForClaudeLock ?? (() => new Promise<void>((done) => setTimeout(done, 500))))();
                  const latest = claudeOAuth(await read());
                  if (latest && fresh(latest)) { persisted = latest; break; }
                }
              }
              // A failed host exchange leaves the login to the native CLI, which refreshes it in its own way.
              const exchangeFailed = exchanged && !(persisted && fresh(persisted));
              const saved = persisted ?? claudeOAuth(await read());
              if ((nativeRenewal || (exchangeFailed && !options.signal?.aborted)) && !(saved && usable(saved))) {
                try { await (options.renewWithNativeClaude ?? renewWithNativeClaude)({ source, home }); } catch { /* verified below */ }
                persisted = claudeOAuth(await read());
              }
              return persisted;
            })().catch((error: unknown) => { if (hostFaultCode(error)) throw error; return null; });
            claudeRenewals.set(key, pending);
            void pending.finally(() => { if (claudeRenewals.get(key) === pending) claudeRenewals.delete(key); }).catch(() => undefined);
          }
          const persisted = await pending;
          if (options.signal?.aborted) return { ok: false, reason: 'login_unavailable' };
          // Exit status alone cannot establish success (or a failed exchange). Verify what
          // the native CLI actually saved, including after timeout; never retry blindly.
          oauth = persisted ?? claudeOAuth(await read());
          if (!oauth || !usable(oauth)) return { ok: false, reason: 'login_expiring' };
        }
        env.CLAUDE_CODE_OAUTH_TOKEN = oauth.accessToken;
        if ('subscriptionType' in oauth && typeof oauth.subscriptionType === 'string') env.CLAUDE_CODE_SUBSCRIPTION_TYPE = oauth.subscriptionType;
        if ('rateLimitTier' in oauth && typeof oauth.rateLimitTier === 'string') env.CLAUDE_CODE_RATE_LIMIT_TIER = oauth.rateLimitTier;
        const ends = oauth.refreshTokenExpiresAt;
        return { ...ready(), ...(options.purpose !== 'auth_status' && !fresh(oauth) ? { lapsesAt: oauth.expiresAt } : {}), ...(typeof ends === 'number' && Number.isFinite(ends) && ends > 0 ? { loginEndsAt: ends } : {}) };
      }
    }
    // A saved Console API-key account has no subscription OAuth. Never reach this after invalid OAuth or expiry.
    const apiKey = await store.apiKey();
    if (apiKey) env.ANTHROPIC_API_KEY = apiKey;
    return ready();
  } catch (error) { return unavailable(error); }
}

/**
 * One minimal turn of the native Claude CLI, which refreshes an expired login and saves it in its own way before it
 * answers: the smallest model, no customizations, tools, MCP servers or saved session, in an empty folder, and only
 * HOME, USER, PATH and the chosen config folder from the environment. Runs only on the trusted host.
 */
async function renewWithNativeClaude({ source, home }: { source: NodeJS.ProcessEnv; home: string }): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), 'orqestria-claude-renewal-'));
  try {
    await new Promise<void>((done, fail) => {
      execFile('claude', ['-p', 'Reply with OK.', '--model', 'haiku', '--safe-mode', '--strict-mcp-config', '--tools', '',
        '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence'], {
        cwd, timeout: 90_000, maxBuffer: 64 * 1024,
        env: { HOME: home, PATH: source.PATH ?? '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin', ...(source.USER ? { USER: source.USER } : {}),
          ...(source.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: source.CLAUDE_CONFIG_DIR } : {}) },
      }, (error) => (error ? fail(new Error('native_renewal_failed')) : done()));
    });
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

/**
 * A gateway someone chose, not the first-party address the CLI uses anyway. Claude desktop sessions set
 * that address, so an app started from one inherits it; it must not hide the saved login.
 */
function chosenGateway(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return !(parsed.protocol === 'https:' && parsed.hostname === 'api.anthropic.com' && !parsed.port && !parsed.username
      && !parsed.password && parsed.pathname === '/' && !parsed.search && !parsed.hash);
  } catch { return true; }
}

type ClaudeOAuth = Record<string, unknown> & { accessToken: string; expiresAt: number };
const claudeRenewals = new Map<string, Promise<ClaudeOAuth | null>>();

/** The CLI ends a login (its time limit) by keeping the record with empty tokens and `loginEnded`: signed out, not broken. */
function endedClaudeLogin(encoded: string): boolean {
  try {
    const oauth: unknown = (JSON.parse(encoded) as { claudeAiOauth?: unknown }).claudeAiOauth;
    const record = oauth && typeof oauth === 'object' ? oauth as { accessToken?: unknown; loginEnded?: unknown } : null;
    return record?.accessToken === '' && typeof record.loginEnded === 'string' && record.loginEnded.length > 0;
  } catch { return false; }
}

function claudeOAuth(encoded: string | null): ClaudeOAuth | null {
  if (!encoded) return null;
  const credentials: unknown = JSON.parse(encoded);
  if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) throw new Error('invalid_native_login');
  if (!('claudeAiOauth' in credentials)) return null;
  const oauth = credentials.claudeAiOauth;
  if (!oauth || typeof oauth !== 'object' || Array.isArray(oauth)
    || !('accessToken' in oauth) || typeof oauth.accessToken !== 'string' || !oauth.accessToken
    || !('expiresAt' in oauth) || typeof oauth.expiresAt !== 'number' || !Number.isFinite(oauth.expiresAt)) throw new Error('invalid_native_login');
  return oauth as ClaudeOAuth;
}

function renewableClaudeOAuth(oauth: ClaudeOAuth): oauth is ClaudeOAuth & { refreshToken: string; scopes: string[] } {
  return typeof oauth.refreshToken === 'string' && Boolean(oauth.refreshToken)
    && Array.isArray(oauth.scopes) && oauth.scopes.includes('user:inference')
    && oauth.scopes.every((scope: unknown) => typeof scope === 'string' && /^[a-zA-Z0-9:_-]+$/.test(scope));
}


/**
 * Replaces the Linux Claude login file atomically: a private temporary file beside it, renamed over it,
 * so a reader never sees half a login and the file stays readable by its owner only.
 */
async function writeClaudeCredentialsFile(path: string, encoded: string): Promise<boolean> {
  const temporary = join(dirname(path), `.credentials.json.orqestria-${process.pid}-${Date.now()}`);
  try {
    await writeFile(temporary, encoded, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
    return true;
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined);
    return false;
  }
}

/** No symlink/hard-link aliases, unbounded files, or alternate credential locations are accepted. */
async function readNativeAuthFile(path: string): Promise<string | null> {
  const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';
  // Windows has no O_NOFOLLOW (the flag is undefined there and open follows a link): the link is refused first.
  const link = await lstat(path).catch((error: unknown) => { if (missing(error)) return null; throw error; });
  if (!link) return null;
  if (link.isSymbolicLink()) throw new Error('invalid_provider_auth_file');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  });
  if (!file) return null;
  try {
    const stat = await file.stat();
    // The file opened is the one checked above, not a link swapped in between.
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024 || stat.ino !== link.ino || stat.dev !== link.dev) throw new Error('invalid_provider_auth_file');
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

function nativeConsumerLogin(encoded: string): { document: string; secrets: string[]; expiry: number; renewable: boolean } | null {
  if (encoded.length > 256 * 1024) return null;
  const prefix = 'go-keyring-base64:';
  const raw = encoded.startsWith(prefix) ? Buffer.from(encoded.slice(prefix.length), 'base64').toString('utf8') : encoded;
  const data: unknown = JSON.parse(raw);
  if (!data || typeof data !== 'object' || !('auth_method' in data) || data.auth_method !== 'consumer'
    || !('token' in data) || !data.token || typeof data.token !== 'object') return null;
  const token = data.token as Record<string, unknown>;
  if (typeof token.access_token !== 'string' || !token.access_token || token.token_type !== 'Bearer'
    || typeof token.expiry !== 'string' || !Number.isFinite(Date.parse(token.expiry))) return null;
  const refresh = typeof token.refresh_token === 'string' ? token.refresh_token : '';
  const id = 'id_token' in data && typeof data.id_token === 'string' ? data.id_token : '';
  // Whitelist the native OAuth schema. Cloud/project choices, other accounts and MCP auth never cross.
  const selected = { token: { access_token: token.access_token, token_type: 'Bearer', refresh_token: refresh,
    expiry: token.expiry, ...(typeof token.expires_in === 'number' && Number.isFinite(token.expires_in) ? { expires_in: token.expires_in } : {}) },
    auth_method: 'consumer', ...(id ? { id_token: id } : {}) };
  return { document: JSON.stringify(selected), secrets: [token.access_token, refresh, id].filter(Boolean),
    expiry: Date.parse(token.expiry), renewable: Boolean(refresh) };
}

/**
 * Native agy 1.4 stores its consumer subscription in the exact gemini/antigravity Keychain item.
 * Its native file fallback supports OAuth refresh without any general Keychain access. Seed only
 * that record into a disposable HOME; the original account and trusted MCP configuration stay intact.
 */
async function prepareAntigravityAuthentication(options: ProviderAuthenticationOptions, source: NodeJS.ProcessEnv,
  env: Record<string, string>): Promise<ProviderAuthentication> {
  const originalHome = resolve(source.HOME ?? homedir());
  let login: ReturnType<typeof nativeConsumerLogin> = null;
  try {
    const settingsRaw = await (options.readProviderSettings ?? readNativeAuthFile)(join(originalHome, '.gemini', 'antigravity-cli', 'settings.json'));
    const settings: unknown = settingsRaw ? JSON.parse(settingsRaw) : {};
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return { ok: false, reason: 'login_unavailable' };
    const selected = 'modelProvider' in settings ? settings.modelProvider : undefined;
    if (selected !== undefined && selected !== '' && selected !== 'antigravity' && selected !== 'gemini') return { ok: false, reason: 'login_unavailable' };
    // agy selects direct Gemini API billing via this setting, not by an ambient API key alone.
    const explicitMode = selected === 'gemini';
    if (!explicitMode) {
      let encoded: string | null = null;
      let unread = false;
      const readKeychain = options.readKeychain ?? ((options.platform ?? process.platform) === 'darwin' ? readProviderKeychain : null);
      if (readKeychain) {
        try { encoded = await readKeychain('gemini', 'antigravity', originalHome); }
        catch { unread = true; /* A native file-only login is valid even when Keychain is unavailable. */ }
      }
      if (!encoded) encoded = await (options.readAuthFile ?? readNativeAuthFile)(join(originalHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
      if (!encoded) return { ok: false, reason: unread ? 'login_unavailable' : 'login_missing' };
      if (!(login = nativeConsumerLogin(encoded))) return { ok: false, reason: 'login_unavailable' };
      if (!login.renewable && login.expiry <= (options.now ?? Date.now)() + options.runTimeoutMs + 60_000) return { ok: false, reason: 'login_expiring' };
    }
    const home = await mkdtemp(join(options.temporaryRoot ?? tmpdir(), 'orqestria-antigravity-auth-'));
    const cleanup = () => rm(home, { recursive: true, force: true });
    try {
      const folder = join(home, '.gemini', 'antigravity-cli');
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await writeFile(join(folder, 'settings.json'), JSON.stringify(explicitMode ? { modelProvider: 'gemini' } : {}), { mode: 0o600, flag: 'wx' });
      if (login) await writeFile(join(folder, 'antigravity-oauth-token'), login.document, { mode: 0o600, flag: 'wx' });
      return { ok: true, env: { ...env, HOME: home }, originalHome, readPaths: [home], cleanup,
        secrets: [...Object.entries(env).filter(([name]) => SECRET.test(name)).map(([, value]) => value).filter(Boolean), ...(login?.secrets ?? [])] };
    } catch (error) { await cleanup(); throw error; }
  } catch (error) { return unavailable(error); }
}
