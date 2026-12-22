/** Selected Claude OAuth renewal stays in the trusted host; agents receive only the new access token. */
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, realpath, rmdir, utimes, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

export interface ClaudeOAuthRenewalOptions {
  source: NodeJS.ProcessEnv;
  home: string;
  refreshToken: string;
  scopes: readonly string[];
  signal?: AbortSignal;
  /** Fixed selected native store callbacks supplied by the trusted host. */
  readCredentials: () => Promise<string | null>;
  writeCredentials: (encoded: string) => Promise<boolean>;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

/**
 * Claude 2.1.289 holds both of these proper-lockfile directories during ordinary refresh, with
 * a five-second heartbeat and a sixty-second stale threshold. The host holds the same locks
 * across fresh-read, token exchange and persisted reread, coordinating with native CLI refresh.
 * Contention fails closed; we never take over or remove another process's stale lock.
 */
export async function withClaudeOAuthRenewalLock(options: Pick<ClaudeOAuthRenewalOptions, 'source' | 'home'>,
  operation: () => Promise<void>): Promise<void> {
  return withNativeLocks(options, 'refresh', operation);
}

async function withNativeLocks(options: Pick<ClaudeOAuthRenewalOptions, 'source' | 'home'>,
  kind: 'refresh' | 'storage', operation: () => Promise<void>): Promise<void> {
  type OwnedLock = { path: string; ino: number; dev: number; birthtimeMs: number; handle?: FileHandle };
  const held: OwnedLock[] = [];
  let timer: NodeJS.Timeout | undefined;
  let heartbeat = Promise.resolve();
  let compromised = false;
  const stillOwned = async (lock: OwnedLock) => {
    const entry = await lstat(lock.path).catch(() => null);
    return entry?.isDirectory() === true && entry.ino === lock.ino && entry.dev === lock.dev && entry.birthtimeMs === lock.birthtimeMs;
  };
  try {
    if (!isAbsolute(options.home)) throw new Error();
    const config = options.source.CLAUDE_CONFIG_DIR ? resolve(options.source.CLAUDE_CONFIG_DIR) : join(options.home, '.claude');
    await mkdir(config, { recursive: true, mode: 0o700 });
    const paths = kind === 'refresh' ? [join(config, '.oauth_refresh.lock'), `${await realpath(config)}.lock`]
      : [join(config, '.storage-write.lock')];
    for (const path of paths) {
      await mkdir(path, { mode: 0o700 });
      const entry = await lstat(path);
      const lock: OwnedLock = { path, ino: entry.ino, dev: entry.dev, birthtimeMs: entry.birthtimeMs };
      held.push(lock);
      lock.handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const opened = await lock.handle.stat();
      if (!opened.isDirectory() || opened.ino !== lock.ino || opened.dev !== lock.dev) throw new Error();
    }
    timer = setInterval(() => {
      heartbeat = heartbeat.then(async () => {
        for (const lock of held) {
          if (!await stillOwned(lock)) throw new Error();
          const now = new Date();
          // Updating the open directory cannot touch a foreign replacement at the same pathname. Windows
          // refuses times on a directory handle: there the path is touched, right after it was checked as ours.
          if (process.platform === 'win32') await utimes(lock.path, now, now);
          else await lock.handle!.utimes(now, now);
        }
      }).catch(() => { compromised = true; });
    }, 5_000);
    timer.unref();
    await operation();
    clearInterval(timer);
    await heartbeat;
    if (compromised || (await Promise.all(held.map(stillOwned))).some((owned) => !owned)) throw new Error();
  } catch {
    // Internal sentinel only: callers translate their existing login-check error, never this data.
    throw new Error('claude_oauth_renewal_unavailable');
  } finally {
    if (timer) clearInterval(timer);
    await heartbeat;
    for (const lock of held.reverse()) {
      if (await stillOwned(lock)) await rmdir(lock.path).catch(() => {});
      await lock.handle?.close().catch(() => {});
    }
  }
}

const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const MAX_BYTES = 256 * 1024;
type OAuthUpdate = { accessToken: string; refreshToken: string; expiresAt: number; scopes: string[]; refreshTokenExpiresAt?: number };
// A rotated credential must not be lost just because native storage was temporarily unwritable.
// This host-only memory survives later agent admissions; no secret is written to another store.
const pendingRotations = new Map<string, { expectedHash: string; update: OAuthUpdate }>();
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const validToken = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 65_536 && !/[\s\0]/.test(value);
const validScopes = (scopes: unknown): scopes is string[] => Array.isArray(scopes) && scopes.includes('user:inference') && scopes.length <= 64
  && scopes.every((scope) => typeof scope === 'string' && /^[a-zA-Z0-9:_-]{1,128}$/.test(scope));

async function readDocument(read: ClaudeOAuthRenewalOptions['readCredentials']): Promise<Record<string, unknown> | null> {
  const encoded = await read();
  if (!encoded || Buffer.byteLength(encoded) > MAX_BYTES) return null;
  const value: unknown = JSON.parse(encoded);
  return isRecord(value) && isRecord(value.claudeAiOauth) ? value : null;
}

async function readResponse(response: Response): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > MAX_BYTES) { await reader.cancel(); return null; }
      chunks.push(next.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { reader.releaseLock(); }
}

function expiry(seconds: unknown, now: number): number | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null;
  const at = now + seconds * 1_000;
  return Number.isFinite(at) && at > now && at <= 8_640_000_000_000_000 ? at : null;
}

/**
 * Matches Claude 2.1.289's ordinary refresh exchange (bfe), without the collateral credential
 * cleanup performed by `auth login`. The server chooses the ordinary lifetime: no expires_in
 * override, scope expansion, redirect or request retry. Native storage is merged under its write
 * lock, and a newer login always wins. The caller holds withClaudeOAuthRenewalLock around this.
 */
export async function renewClaudeOAuth(options: ClaudeOAuthRenewalOptions): Promise<boolean> {
  const { source, home, refreshToken, scopes, signal } = options;
  if (signal?.aborted || !isAbsolute(home) || !validToken(refreshToken) || !validScopes(scopes)
    || source.CLAUDE_CODE_CUSTOM_OAUTH_URL || source.CLAUDE_CODE_OAUTH_CLIENT_ID) return false;
  const account = JSON.stringify([resolve(home), source.USER ?? '', source.CLAUDE_CONFIG_DIR ? resolve(source.CLAUDE_CONFIG_DIR) : '']);
  const expectedHash = tokenHash(refreshToken);
  try {
    const before = await readDocument(options.readCredentials);
    const saved = before?.claudeAiOauth;
    const previous = pendingRotations.get(account);
    if (previous && isRecord(saved) && validToken(saved.refreshToken) && previous.expectedHash !== tokenHash(saved.refreshToken)) {
      pendingRotations.delete(account);
    }
    if (!isRecord(saved) || saved.refreshToken !== refreshToken || (saved.clientId != null && saved.clientId !== CLIENT_ID)
      || !validScopes(saved.scopes) || scopes.some((scope) => !(saved.scopes as string[]).includes(scope)) || signal?.aborted) return false;
    let pending = pendingRotations.get(account);
    if (!pending || pending.expectedHash !== expectedHash) {
      const deadline = AbortSignal.timeout(30_000);
      const response = await (options.fetch ?? globalThis.fetch)(TOKEN_URL, {
        method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLIENT_ID, scope: scopes.join(' ') }),
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (response.status !== 200) { await response.body?.cancel().catch(() => {}); return false; }
      const data = await readResponse(response);
      const now = (options.now ?? Date.now)();
      if (!isRecord(data) || !validToken(data.access_token) || typeof data.scope !== 'string' || data.scope.length > 8_192) return false;
      const nextScopes = data.scope.split(/\s+/).filter(Boolean);
      const expiresAt = expiry(data.expires_in, now);
      const nextRefresh = data.refresh_token === undefined ? refreshToken : data.refresh_token;
      const refreshExpiry = data.refresh_token_expires_in === undefined ? undefined : expiry(data.refresh_token_expires_in, now);
      if (!validScopes(nextScopes) || !expiresAt || !validToken(nextRefresh) || refreshExpiry === null) return false;
      pending = { expectedHash, update: { accessToken: data.access_token, refreshToken: nextRefresh, expiresAt, scopes: nextScopes,
        ...(refreshExpiry === undefined ? {} : { refreshTokenExpiresAt: refreshExpiry }) } };
      pendingRotations.set(account, pending);
    }
    const { update } = pending;
    // Once the service has rotated the token, persist even if the initiating agent was cancelled.
    // The caller observes cancellation before spawning a model; losing the rotated credential is worse.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((done) => setTimeout(done, attempt * 100));
      let changed = false;
      let persisted = false;
      try {
        await withNativeLocks(options, 'storage', async () => {
          const current = await readDocument(options.readCredentials);
          const oauth = current?.claudeAiOauth;
          if (!current || !isRecord(oauth)) return;
          if (oauth.refreshToken !== refreshToken || (oauth.clientId != null && oauth.clientId !== CLIENT_ID)) { changed = true; return; }
          const encoded = JSON.stringify({ ...current, claudeAiOauth: { ...oauth, ...update } });
          if (Buffer.byteLength(encoded) > MAX_BYTES) return;
          await options.writeCredentials(encoded);
          const confirmed = (await readDocument(options.readCredentials))?.claudeAiOauth;
          persisted = isRecord(confirmed) && confirmed.accessToken === update.accessToken
            && confirmed.refreshToken === update.refreshToken && confirmed.expiresAt === update.expiresAt;
          if (!persisted && isRecord(confirmed) && validToken(confirmed.refreshToken) && confirmed.refreshToken !== refreshToken) changed = true;
        });
      } catch { /* Retry only native persistence; never repeat the OAuth exchange. */ }
      if (changed || persisted) {
        if (pendingRotations.get(account) === pending) pendingRotations.delete(account);
        return persisted;
      }
    }
    return false;
  } catch {
    // Transport, parsing and storage errors may carry tokens or response bodies. They remain opaque.
    return false;
  }
}
