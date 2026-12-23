import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { prepareProviderAuthentication, selectedProviderEnvironment } from '../src/providerAuth.ts';
import { cliUpdaterOff, isolatedAgentEnvironment } from '../src/isolation.ts';
const now = 1_000_000;
const oauth = (expiresAt = now + 3_600_000, token = 'oauth-secret') => JSON.stringify({ claudeAiOauth: {
  accessToken: token, refreshToken: 'never-forward-refresh', expiresAt, subscriptionType: 'max',
}, mcpOAuth: { secret: 'never-forward-mcp' } });
const options = { provider: 'claude-code' as const, source: { HOME: '/test/home', USER: 'tester' }, isolated: true, runTimeoutMs: 20 * 60_000, platform: 'darwin' as const, now: () => now,
  lockClaudeLogin: async (_context: unknown, operation: () => Promise<void>) => operation() };

describe('selected-provider authentication bridge', () => {
  it('renews an expired native subscription before admitting a run, and passes only the persisted access token', async () => {
    let saved = JSON.stringify({ claudeAiOauth: { accessToken: 'expired-access', refreshToken: 'private-refresh',
      expiresAt: now - 1, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max' } });
    const readKeychain = vi.fn(async () => saved);
    const renewClaudeLogin = vi.fn(async () => {
      saved = oauth(now + 3_600_000, 'persisted-new-access');
      return true;
    });
    const result = await prepareProviderAuthentication({ ...options, readKeychain, renewClaudeLogin });
    expect(result).toEqual({ ok: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'persisted-new-access', CLAUDE_CODE_SUBSCRIPTION_TYPE: 'max' }, secrets: ['persisted-new-access'] });
    expect(renewClaudeLogin).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ home: '/test/home',
      refreshToken: 'private-refresh', scopes: ['user:inference', 'user:profile'] }));
    expect(JSON.stringify(result)).not.toMatch(/private-refresh|expired-access/);
  });
  // A login whose saved document is too large for a safe Keychain write-back (many MCP logins beside it).
  const oversized = (accessToken: string, expiresAt: number) => JSON.stringify({ claudeAiOauth: { accessToken, refreshToken: 'private-refresh',
    expiresAt, scopes: ['user:inference'], subscriptionType: 'max' }, mcpOAuth: { servers: 'm'.repeat(4_100) } });
  it('lets the native CLI renew a login too large to write back, outside the native lock', async () => {
    let saved = oversized('expired-access', now - 1);
    let locked = false;
    const lockClaudeLogin = async (_context: unknown, operation: () => Promise<void>) => { locked = true; try { await operation(); } finally { locked = false; } };
    const renewClaudeLogin = vi.fn();
    const renewWithNativeClaude = vi.fn(async () => {
      // The CLI takes the same native lock: holding it here would make it wait for us.
      expect(locked).toBe(false);
      saved = oversized('cli-renewed-access', now + 3_600_000);
    });
    const result = await prepareProviderAuthentication({ ...options, readKeychain: vi.fn(async () => saved), lockClaudeLogin, renewClaudeLogin, renewWithNativeClaude });
    expect(result).toMatchObject({ ok: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'cli-renewed-access' } });
    expect(renewWithNativeClaude).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ home: '/test/home' }));
    expect(renewClaudeLogin).not.toHaveBeenCalled();
  });
  it('stays expiring when the native CLI could not renew a login too large to write back', async () => {
    const saved = oversized('expired-access', now - 1);
    const renewWithNativeClaude = vi.fn(async () => { throw new Error('cli failed'); });
    expect(await prepareProviderAuthentication({ ...options, readKeychain: vi.fn(async () => saved), renewWithNativeClaude })).toEqual({ ok: false, reason: 'login_expiring' });
    expect(renewWithNativeClaude).toHaveBeenCalledTimes(1);
  });
  it('lets the native CLI renew the login when the host exchange did not, before refusing the run', async () => {
    // Seen 2026-12-10..17: 8 of 142 Claude runs failed with `auth` after a failed exchange, and the next run went through.
    let saved = JSON.stringify({ claudeAiOauth: { accessToken: 'expired-access', refreshToken: 'private-refresh', expiresAt: now - 1, scopes: ['user:inference'] } });
    const renewClaudeLogin = vi.fn(async () => { throw new Error('exchange failed'); });
    const renewWithNativeClaude = vi.fn(async () => { saved = oauth(now + 3_600_000, 'cli-renewed-access'); });
    const result = await prepareProviderAuthentication({ ...options, readKeychain: vi.fn(async () => saved), renewClaudeLogin, renewWithNativeClaude });
    expect(result).toMatchObject({ ok: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'cli-renewed-access' } });
    expect(renewClaudeLogin).toHaveBeenCalledTimes(1);
    expect(renewWithNativeClaude).toHaveBeenCalledTimes(1);
  });
  // Seen 2026-12-23: with the login still good for part of the run limit, every start was refused until the CLI would renew it.
  it.each([['too large to write back', 4_100], ['whose exchange failed', 0]])('starts on the time a login %s has left, without a renewal the CLI would not do yet', async (_case, padding) => {
    const expiresAt = now + 6 * 60_000;
    const saved = JSON.stringify({ claudeAiOauth: { accessToken: 'still-valid', refreshToken: 'private-refresh', expiresAt, scopes: ['user:inference'] }, mcpOAuth: 'm'.repeat(padding) });
    const renewWithNativeClaude = vi.fn(async () => {});
    expect(await prepareProviderAuthentication({ ...options, readKeychain: vi.fn(async () => saved), renewClaudeLogin: vi.fn(async () => false), renewWithNativeClaude }))
      .toEqual({ ok: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'still-valid' }, secrets: ['still-valid'], lapsesAt: expiresAt });
    expect(renewWithNativeClaude).not.toHaveBeenCalled();
  });
  it('lets the native CLI renew a login in its last five minutes, and refuses the run when it could not', async () => {
    const saved = oversized('nearly-out', now + 4 * 60_000);
    const renewWithNativeClaude = vi.fn(async () => {});
    expect(await prepareProviderAuthentication({ ...options, readKeychain: vi.fn(async () => saved), renewWithNativeClaude })).toEqual({ ok: false, reason: 'login_expiring' });
    expect(renewWithNativeClaude).toHaveBeenCalledTimes(1);
  });
  it('shares one refresh among concurrent agent starts and reads the saved result for each', async () => {
    let saved = JSON.stringify({ claudeAiOauth: { accessToken: 'expired', refreshToken: 'private', expiresAt: now - 1,
      scopes: ['user:inference'] } });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const renewClaudeLogin = vi.fn(async () => { await waiting; saved = oauth(now + 3_600_000, 'shared-new-access'); return true; });
    const args = { ...options, source: { ...options.source, CLAUDE_CONFIG_DIR: '/concurrent/account' },
      readKeychain: vi.fn(async () => saved), renewClaudeLogin };
    const first = prepareProviderAuthentication(args);
    const second = prepareProviderAuthentication(args);
    release();
    const results = await Promise.all([first, second]);
    expect(results.every((result) => result.ok && result.env.CLAUDE_CODE_OAUTH_TOKEN === 'shared-new-access')).toBe(true);
    expect(renewClaudeLogin).toHaveBeenCalledTimes(1);
  });
  it('uses a concurrently renewed login without exchanging its stale refresh token', async () => {
    const expired = JSON.stringify({ claudeAiOauth: { accessToken: 'expired', refreshToken: 'stale-refresh', expiresAt: now - 1, scopes: ['user:inference'] } });
    const readKeychain = vi.fn().mockResolvedValueOnce(expired).mockResolvedValue(oauth(now + 3_600_000, 'external-renewal'));
    const renewClaudeLogin = vi.fn();
    expect(await prepareProviderAuthentication({ ...options, readKeychain, renewClaudeLogin })).toMatchObject({ ok: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'external-renewal' } });
    expect(renewClaudeLogin).not.toHaveBeenCalled();
  });
  it('does not exchange a token while another native Claude process owns the refresh lock', async () => {
    const saved = JSON.stringify({ claudeAiOauth: { accessToken: 'expired', refreshToken: 'private', expiresAt: now - 1, scopes: ['user:inference'] } });
    const renewClaudeLogin = vi.fn(async () => true);
    const lockClaudeLogin = async () => { throw new Error('native_refresh_busy'); };
    expect(await prepareProviderAuthentication({ ...options, readKeychain: vi.fn(async () => saved), renewClaudeLogin, lockClaudeLogin, waitForClaudeLock: async () => {} })).toEqual({ ok: false, reason: 'login_expiring' });
    expect(renewClaudeLogin).not.toHaveBeenCalled();
  });
  // 2026-12-19: two runs failed with "sign in again" while another Claude process was renewing the shared login.
  it('waits for another Claude process that is renewing the login, and takes the login it saved', async () => {
    const saved = JSON.stringify({ claudeAiOauth: { accessToken: 'expired', refreshToken: 'private', expiresAt: now - 1, scopes: ['user:inference'] } });
    const renewed = JSON.stringify({ claudeAiOauth: { accessToken: 'renewed-elsewhere', refreshToken: 'next', expiresAt: now + 3_600_000, scopes: ['user:inference'] } });
    let busy = 2;
    const readKeychain = vi.fn(async () => busy > 0 ? saved : renewed);
    const lockClaudeLogin = async (_o: unknown, operation: () => Promise<void>) => { if (busy-- > 0) throw new Error('native_refresh_busy'); await operation(); };
    const renewClaudeLogin = vi.fn(async () => true);
    const result = await prepareProviderAuthentication({ ...options, readKeychain, renewClaudeLogin, lockClaudeLogin, waitForClaudeLock: async () => {} });
    expect(result).toMatchObject({ ok: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'renewed-elsewhere' } });
    expect(renewClaudeLogin).not.toHaveBeenCalled();
  });
  it.each([true, false])('requires a sufficiently fresh persisted token even when renewal reports %s', async (reported) => {
    const saved = JSON.stringify({ claudeAiOauth: { accessToken: 'expired', refreshToken: 'private', expiresAt: now - 1, scopes: ['user:inference'] } });
    const readKeychain = vi.fn(async (_service: string) => saved);
    const renewClaudeLogin = vi.fn(async () => reported);
    const result = await prepareProviderAuthentication({ ...options, readKeychain, renewClaudeLogin });
    expect(result).toEqual({ ok: false, reason: 'login_expiring' });
    expect(renewClaudeLogin).toHaveBeenCalledTimes(1);
    expect(readKeychain.mock.calls.every((call) => call[0] === 'Claude Code-credentials')).toBe(true);
  });
  it('recovers a persisted renewal after an uncertain helper exit without repeating the exchange', async () => {
    let saved = JSON.stringify({ claudeAiOauth: { accessToken: 'expired', refreshToken: 'private', expiresAt: now - 1, scopes: ['user:inference'] } });
    const renewClaudeLogin = vi.fn(async () => { saved = oauth(now + 3_600_000, 'saved-after-timeout'); throw new Error('private stderr'); });
    expect(await prepareProviderAuthentication({ ...options, readKeychain: vi.fn(async () => saved), renewClaudeLogin })).toMatchObject({ ok: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'saved-after-timeout' } });
    expect(renewClaudeLogin).toHaveBeenCalledTimes(1);
  });
  it('does not renew or read owner credentials for a cancelled request', async () => {
    const abort = new AbortController(); abort.abort();
    const readKeychain = vi.fn(); const renewClaudeLogin = vi.fn();
    expect(await prepareProviderAuthentication({ ...options, signal: abort.signal, readKeychain, renewClaudeLogin })).toEqual({ ok: false, reason: 'login_unavailable' });
    expect(readKeychain).not.toHaveBeenCalled();
    expect(renewClaudeLogin).not.toHaveBeenCalled();
  });
  it('auth status never renews a stored login even when renewal material is present', async () => {
    const saved = JSON.stringify({ claudeAiOauth: { accessToken: 'expired', refreshToken: 'private', expiresAt: now - 1, scopes: ['user:inference'] } });
    const renewClaudeLogin = vi.fn();
    expect(await prepareProviderAuthentication({ ...options, purpose: 'auth_status', readKeychain: vi.fn(async () => saved), renewClaudeLogin })).toMatchObject({ ok: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'expired' } });
    expect(renewClaudeLogin).not.toHaveBeenCalled();
  });
  it('finishes persisting an ongoing renewal when one caller cancels, without admitting that caller', async () => {
    const abort = new AbortController();
    let saved = JSON.stringify({ claudeAiOauth: { accessToken: 'expired', refreshToken: 'private', expiresAt: now - 1, scopes: ['user:inference'] } });
    const renewClaudeLogin = vi.fn(async () => { abort.abort(); saved = oauth(now + 3_600_000, 'saved-before-cancel'); return true; });
    const args = { ...options, readKeychain: vi.fn(async () => saved), renewClaudeLogin };
    expect(await prepareProviderAuthentication({ ...args, signal: abort.signal })).toEqual({ ok: false, reason: 'login_unavailable' });
    expect(await prepareProviderAuthentication(args)).toMatchObject({ ok: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'saved-before-cancel' } });
    expect(renewClaudeLogin).toHaveBeenCalledTimes(1);
  });
  it.each(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL'])('preserves explicit %s without reading or switching accounts', async (name) => {
    const readKeychain = vi.fn();
    const result = await prepareProviderAuthentication({ ...options, source: { ...options.source, [name]: 'selected' }, readKeychain });
    expect(result).toMatchObject({ ok: true, env: { [name]: 'selected' } });
    expect(readKeychain).not.toHaveBeenCalled();
  });
  // Claude desktop sessions set the first-party address; an app started from one inherits it.
  it.each(['https://api.anthropic.com', 'https://api.anthropic.com/'])('keeps the saved login when ANTHROPIC_BASE_URL is the default %s', async (url) => {
    const result = await prepareProviderAuthentication({ ...options, source: { ...options.source, ANTHROPIC_BASE_URL: url }, readKeychain: vi.fn(async () => oauth()) });
    expect(result).toEqual({ ok: true, env: { ANTHROPIC_BASE_URL: url, CLAUDE_CODE_OAUTH_TOKEN: 'oauth-secret', CLAUDE_CODE_SUBSCRIPTION_TYPE: 'max' }, secrets: ['oauth-secret'] });
  });
  it.each(['http://api.anthropic.com', 'https://api.anthropic.com/proxy', 'https://api.anthropic.com.example', 'https://user@api.anthropic.com', 'https://api.anthropic.com:8443'])('treats %s as a chosen gateway', async (url) => {
    const readKeychain = vi.fn();
    expect(await prepareProviderAuthentication({ ...options, source: { ...options.source, ANTHROPIC_BASE_URL: url }, readKeychain })).toEqual({ ok: true, env: { ANTHROPIC_BASE_URL: url }, secrets: [] });
    expect(readKeychain).not.toHaveBeenCalled();
  });
  it('preserves an explicit API-key and OAuth combination so native CLI billing precedence wins', async () => {
    const result = await prepareProviderAuthentication({ ...options, source: { ANTHROPIC_API_KEY: 'api', CLAUDE_CODE_OAUTH_TOKEN: 'oauth' }, readKeychain: vi.fn() });
    expect(result).toEqual({ ok: true, env: { ANTHROPIC_API_KEY: 'api', CLAUDE_CODE_OAUTH_TOKEN: 'oauth' }, secrets: ['api', 'oauth'] });
  });
  it('imports only the subscription access token and reads it afresh for every run', async () => {
    const readKeychain = vi.fn().mockResolvedValueOnce(oauth()).mockResolvedValueOnce(oauth(now + 3_600_000, 'renewed'));
    const first = await prepareProviderAuthentication({ ...options, readKeychain });
    expect(first).toEqual({ ok: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'oauth-secret', CLAUDE_CODE_SUBSCRIPTION_TYPE: 'max' }, secrets: ['oauth-secret'] });
    expect(readKeychain).toHaveBeenCalledWith('Claude Code-credentials', 'tester', '/test/home');
    expect(await prepareProviderAuthentication({ ...options, readKeychain })).toMatchObject({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'renewed' } });
    expect(JSON.stringify(first)).not.toMatch(/never-forward/);
  });
  it.each([now - 1, now + 299_000, Number.NaN])('rejects expiry %s without falling back to a paid API key', async (expiresAt) => {
    const readKeychain = vi.fn().mockResolvedValue(oauth(expiresAt));
    expect(await prepareProviderAuthentication({ ...options, readKeychain })).toMatchObject({ ok: false });
    expect(readKeychain).toHaveBeenCalledTimes(1);
  });
  it.each([now - 2 * 86_400_000, now - 1, now + 299_000])('checks saved Claude login at expiry %s without relaxing execution admission', async (expiresAt) => {
    const readKeychain = vi.fn().mockResolvedValue(oauth(expiresAt));
    expect(await prepareProviderAuthentication({ ...options, purpose: 'auth_status', readKeychain })).toEqual({
      ok: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'oauth-secret', CLAUDE_CODE_SUBSCRIPTION_TYPE: 'max' }, secrets: ['oauth-secret'],
    });
    expect(await prepareProviderAuthentication({ ...options, readKeychain })).toEqual({ ok: false, reason: 'login_expiring' });
    expect(readKeychain.mock.calls).toEqual([
      ['Claude Code-credentials', 'tester', '/test/home'], ['Claude Code-credentials', 'tester', '/test/home'],
    ]);
  });
  it.each([undefined, 'auth_status'] as const)('rejects malformed saved OAuth for purpose %s without selecting a paid account', async (purpose) => {
    for (const raw of [
      'not json',
      JSON.stringify({ claudeAiOauth: null }),
      JSON.stringify({ claudeAiOauth: {} }),
      JSON.stringify({ claudeAiOauth: { expiresAt: now + 3_600_000 } }),
      JSON.stringify({ claudeAiOauth: { accessToken: '', expiresAt: now + 3_600_000 } }),
      JSON.stringify({ claudeAiOauth: { accessToken: 'oauth-secret' } }),
      JSON.stringify({ claudeAiOauth: { accessToken: 'oauth-secret', expiresAt: null } }),
      '{"claudeAiOauth":{"accessToken":"oauth-secret","expiresAt":1e999}}',
    ]) {
      const readKeychain = vi.fn().mockResolvedValueOnce(raw).mockResolvedValue('paid-api-key');
      expect(await prepareProviderAuthentication({ ...options, ...(purpose ? { purpose } : {}), readKeychain })).toEqual({ ok: false, reason: 'login_unavailable' });
      expect(readKeychain).toHaveBeenCalledExactlyOnceWith('Claude Code-credentials', 'tester', '/test/home');
    }
  });
  it('exposes only the selected OAuth access token and plan metadata to the fixed auth-status command', async () => {
    const raw = JSON.stringify({ claudeAiOauth: { accessToken: 'selected-access', refreshToken: 'never-forward-refresh',
      expiresAt: now - 1, subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x', account: 'never-forward-account' },
      mcpOAuth: { token: 'never-forward-mcp' } });
    const readKeychain = vi.fn().mockResolvedValue(raw);
    const result = await prepareProviderAuthentication({ ...options, purpose: 'auth_status',
      source: { ...options.source, CLAUDE_CONFIG_DIR: '/selected/account', OPENAI_API_KEY: 'never-forward-other-provider' }, readKeychain });
    expect(result).toEqual({ ok: true, env: { CLAUDE_CONFIG_DIR: '/selected/account', CLAUDE_CODE_OAUTH_TOKEN: 'selected-access',
      CLAUDE_CODE_SUBSCRIPTION_TYPE: 'max', CLAUDE_CODE_RATE_LIMIT_TIER: 'default_claude_max_5x' }, secrets: ['selected-access'] });
    expect(readKeychain).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^Claude Code-credentials-[a-f0-9]{8}$/), 'tester', '/test/home');
  });
  it('names when the saved login ends for good, so the person can be told ahead', async () => {
    const ends = now + 5 * 86_400_000;
    const saved = JSON.stringify({ claudeAiOauth: { ...JSON.parse(oauth()).claudeAiOauth, refreshTokenExpiresAt: ends } });
    const readKeychain = vi.fn(async (service: string) => service === 'Claude Code-credentials' ? saved : null);
    expect(await prepareProviderAuthentication({ ...options, purpose: 'auth_status', readKeychain })).toMatchObject({ ok: true, loginEndsAt: ends });
  });

  it('reads a login the CLI ended (its time limit) as signed out, for a run and for the status check', async () => {
    // Seen 2026-12-18: after the refresh token's lifetime the CLI keeps the record with empty tokens and `loginEnded`.
    const ended = JSON.stringify({ claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: 0, loginEnded: 'time_limit', subscriptionType: 'max' } });
    const readKeychain = vi.fn(async (service: string) => service === 'Claude Code-credentials' ? ended : null);
    expect(await prepareProviderAuthentication({ ...options, readKeychain })).toEqual({ ok: false, reason: 'login_missing' });
    expect(await prepareProviderAuthentication({ ...options, purpose: 'auth_status', readKeychain })).toEqual({ ok: false, reason: 'login_missing' });
  });

  it('keeps auth-status Keychain failures opaque and does not try a different account', async () => {
    const readKeychain = vi.fn().mockRejectedValueOnce(new Error('sensitive stderr')).mockResolvedValue('paid-api-key');
    expect(await prepareProviderAuthentication({ ...options, purpose: 'auth_status', readKeychain })).toEqual({ ok: false, reason: 'login_unavailable' });
    expect(readKeychain).toHaveBeenCalledExactlyOnceWith('Claude Code-credentials', 'tester', '/test/home');
  });
  it('maps an already saved Console-only account and never reads an arbitrary Keychain service', async () => {
    const readKeychain = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce('saved-api-key');
    expect(await prepareProviderAuthentication({ ...options, readKeychain })).toEqual({ ok: true, env: { ANTHROPIC_API_KEY: 'saved-api-key' }, secrets: ['saved-api-key'] });
    expect(readKeychain.mock.calls.map(([service]) => service)).toEqual(['Claude Code-credentials', 'Claude Code']);
  });
  it('keeps custom configuration accounts separate', async () => {
    const readKeychain = vi.fn().mockResolvedValue(oauth());
    const result = await prepareProviderAuthentication({ ...options, source: { ...options.source, CLAUDE_CONFIG_DIR: '/selected/account' }, readKeychain });
    expect(readKeychain.mock.calls[0]?.[0]).toMatch(/^Claude Code-credentials-[a-f0-9]{8}$/);
    expect(result).toMatchObject({ env: { CLAUDE_CONFIG_DIR: '/selected/account' } });
  });
  it.each(['not json', '{}', null])('does not leak raw Keychain content on malformed or missing input %s', async (raw) => {
    const result = await prepareProviderAuthentication({ ...options, readKeychain: vi.fn().mockResolvedValue(raw) });
    expect(JSON.stringify(result)).not.toContain('not json');
  });
  it('turns Keychain failures into a stable reason without stdout/stderr', async () => {
    expect(await prepareProviderAuthentication({ ...options, readKeychain: vi.fn().mockRejectedValue(new Error('sensitive stderr')) })).toEqual({ ok: false, reason: 'login_unavailable' });
  });
  it('retains selected auth on non-isolated fallback and does not access Keychain', async () => {
    const readKeychain = vi.fn();
    expect(await prepareProviderAuthentication({ ...options, isolated: false, source: { ANTHROPIC_API_KEY: 'existing' }, readKeychain })).toMatchObject({ ok: true, env: { ANTHROPIC_API_KEY: 'existing' } });
    expect(readKeychain).not.toHaveBeenCalled();
  });
  it('preserves cloud provider selection without falling back to subscription or broad cloud authority', async () => {
    const readKeychain = vi.fn();
    const source = { CLAUDE_CODE_USE_BEDROCK: '1', AWS_BEARER_TOKEN_BEDROCK: 'provider-only', AWS_SECRET_ACCESS_KEY: 'admin', AWS_REGION: 'eu-west-1' };
    expect(await prepareProviderAuthentication({ ...options, source, readKeychain })).toMatchObject({ ok: true, env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_BEARER_TOKEN_BEDROCK: 'provider-only', AWS_REGION: 'eu-west-1' } });
    expect(readKeychain).not.toHaveBeenCalled();
    expect(selectedProviderEnvironment('claude-code', source)).not.toHaveProperty('AWS_SECRET_ACCESS_KEY');
  });
  it('retains only selected CLI credentials while stripping owner, SSH and unrelated providers', () => {
    const NON_INTERACTIVE = { GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat' };
    const source = { HOME: '/home', PATH: '/bin', ANTHROPIC_API_KEY: 'claude', OPENAI_API_KEY: 'codex', GEMINI_API_KEY: 'gemini', GOOGLE_API_KEY: 'google', ORQESTRIA_TOKEN: 'owner', SSH_AUTH_SOCK: '/socket', DATABASE_URL: 'db', AWS_SECRET_ACCESS_KEY: 'cloud' };
    expect(isolatedAgentEnvironment(source, {}, 'claude-code')).toEqual({ HOME: '/home', PATH: '/bin', ANTHROPIC_API_KEY: 'claude', ...NON_INTERACTIVE, ...cliUpdaterOff('claude-code') });
    expect(isolatedAgentEnvironment(source, {}, 'codex')).toEqual({ HOME: '/home', PATH: '/bin', OPENAI_API_KEY: 'codex', ...NON_INTERACTIVE });
    expect(isolatedAgentEnvironment(source, { ORQESTRIA_SSH_RUN_TOKEN: 'scoped' }, 'antigravity')).toEqual({ HOME: '/home', PATH: '/bin', GEMINI_API_KEY: 'gemini', GOOGLE_API_KEY: 'google', ORQESTRIA_SSH_RUN_TOKEN: 'scoped', ...NON_INTERACTIVE });
  });
});

/** Linux keeps the Claude login in a file, not a Keychain: the host renews it there, never the sandboxed CLI. */
describe('selected-provider authentication bridge on Linux', () => {
  const expiring = (accessToken = 'expired-access') => JSON.stringify({ claudeAiOauth: { accessToken, refreshToken: 'private-refresh',
    expiresAt: now - 1, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max' }, mcpOAuth: { secret: 'kept' } });
  const withConfig = async (run: (config: string) => Promise<void>) => {
    const root = await mkdtemp(join(tmpdir(), 'orq-claude-linux-'));
    try { await run(join(root, 'config')); } finally { await rm(root, { recursive: true, force: true }); }
  };
  const linux = (config: string) => ({ ...options, platform: 'linux' as const, source: { HOME: join(config, '..', 'home'), USER: 'tester', CLAUDE_CONFIG_DIR: config } });
  const save = async (config: string, document: string) => {
    await import('node:fs/promises').then(({ mkdir }) => mkdir(config, { recursive: true }));
    await writeFile(join(config, '.credentials.json'), document, { mode: 0o600 });
  };

  it('passes a fresh saved login to the run as its access token', async () => withConfig(async (config) => {
    await save(config, oauth(now + 3_600_000, 'linux-access'));
    const result = await prepareProviderAuthentication(linux(config));
    expect(result).toMatchObject({ ok: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'linux-access', CLAUDE_CODE_SUBSCRIPTION_TYPE: 'max' }, secrets: ['linux-access'] });
    expect(JSON.stringify(result)).not.toMatch(/never-forward/);
  }));
  it('renews an expiring login on the host and writes it back atomically with owner-only access', async () => withConfig(async (config) => {
    await save(config, expiring());
    const renewClaudeLogin = vi.fn(async (renewal: { readCredentials: () => Promise<string | null>; writeCredentials: (encoded: string) => Promise<boolean> }) => {
      const current = JSON.parse((await renewal.readCredentials())!);
      return renewal.writeCredentials(JSON.stringify({ ...current, claudeAiOauth: { ...current.claudeAiOauth,
        accessToken: 'renewed-access', refreshToken: 'renewed-refresh', expiresAt: now + 3_600_000 } }));
    });
    const result = await prepareProviderAuthentication({ ...linux(config), renewClaudeLogin: renewClaudeLogin as never });
    expect(result).toMatchObject({ ok: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'renewed-access' } });
    expect(renewClaudeLogin).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ refreshToken: 'private-refresh', scopes: ['user:inference', 'user:profile'] }));
    const file = join(config, '.credentials.json');
    const saved = JSON.parse(await readFile(file, 'utf8'));
    expect(saved).toMatchObject({ claudeAiOauth: { refreshToken: 'renewed-refresh' }, mcpOAuth: { secret: 'kept' } });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await readdir(config)).filter((name) => name.includes('credentials'))).toEqual(['.credentials.json']);
    expect(JSON.stringify(result)).not.toMatch(/private-refresh|renewed-refresh/);
  }));
  it('refuses a run when the host could not renew the login', async () => withConfig(async (config) => {
    await save(config, expiring());
    const renewWithNativeClaude = vi.fn(async () => { throw new Error('cli failed'); });
    expect(await prepareProviderAuthentication({ ...linux(config), renewClaudeLogin: vi.fn(async () => false), renewWithNativeClaude })).toEqual({ ok: false, reason: 'login_expiring' });
    expect(renewWithNativeClaude).toHaveBeenCalledTimes(1);
  }));
  it('refuses an expiring login that cannot be renewed', async () => withConfig(async (config) => {
    await save(config, oauth(now - 1));
    const renewClaudeLogin = vi.fn();
    expect(await prepareProviderAuthentication({ ...linux(config), renewClaudeLogin })).toEqual({ ok: false, reason: 'login_expiring' });
    expect(renewClaudeLogin).not.toHaveBeenCalled();
  }));
  it('reads the default login under HOME when no config folder is chosen', async () => withConfig(async (config) => {
    const home = join(config, '..', 'home');
    await save(join(home, '.claude'), oauth(now + 3_600_000, 'default-access'));
    expect(await prepareProviderAuthentication({ ...options, platform: 'linux', source: { HOME: home, USER: 'tester' } }))
      .toMatchObject({ ok: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'default-access' } });
  }));
  it('leaves a missing login to the CLI and never reads the Keychain', async () => withConfig(async (config) => {
    const readKeychain = vi.fn();
    expect(await prepareProviderAuthentication({ ...linux(config), readKeychain })).toEqual({ ok: true, env: { CLAUDE_CONFIG_DIR: config }, secrets: [] });
    expect(readKeychain).not.toHaveBeenCalled();
  }));
});
