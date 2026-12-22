import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renewClaudeOAuth, withClaudeOAuthRenewalLock } from '../src/claudeOAuthRenewal.ts';
let temporary: string;
const now = 1_000_000;
const original = () => ({ claudeAiOauth: { accessToken: 'expired', refreshToken: 'selected-refresh', expiresAt: now - 1,
  refreshTokenExpiresAt: now + 99_000_000, scopes: ['user:profile', 'user:inference'], subscriptionType: 'max', rateLimitTier: 'max-tier', extra: 'keep-oauth' },
  mcpOAuth: { key: 'keep-mcp' }, designOauth: { refreshToken: 'keep-design' }, enterpriseGateway: { token: 'keep-gateway' }, trustedDevice: 'keep-device' });
const response = (data: unknown = { access_token: 'renewed', refresh_token: 'rotated', expires_in: 28_800,
  scope: 'user:profile user:inference' }, status = 200) => new Response(JSON.stringify(data), { status });
beforeEach(async () => { temporary = await mkdtemp(join(tmpdir(), 'orqestria-renewal-test-')); });
afterEach(async () => { vi.useRealTimers(); await rm(temporary, { recursive: true, force: true }); });
const options = () => {
  let document = JSON.stringify(original());
  return { source: {} as NodeJS.ProcessEnv, home: join(temporary, 'owner'), refreshToken: 'selected-refresh', scopes: ['user:profile', 'user:inference'],
    now: () => now, readCredentials: vi.fn(async () => document),
    writeCredentials: vi.fn(async (encoded: string) => { document = encoded; return true; }),
    setCredentials: (value: unknown) => { document = JSON.stringify(value); }, fetch: vi.fn(async () => response()) };
};
describe('Claude OAuth token exchange', () => {
  it('makes one fixed native request and preserves all unrelated credentials and metadata', async () => {
    const input = options(); expect(await renewClaudeOAuth(input)).toBe(true);
    expect(input.fetch).toHaveBeenCalledExactlyOnceWith('https://platform.claude.com/v1/oauth/token', expect.objectContaining({
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' }, signal: expect.any(AbortSignal),
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: 'selected-refresh', client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e', scope: 'user:profile user:inference' }),
    }));
    expect(JSON.parse(input.writeCredentials.mock.calls[0]![0])).toEqual({ ...original(), claudeAiOauth: {
      ...original().claudeAiOauth, accessToken: 'renewed', refreshToken: 'rotated', expiresAt: now + 28_800_000 } });
  });
  it('takes the native storage lock only during reread and CAS write', async () => {
    const input = options(); const lock = join(input.home, '.claude', '.storage-write.lock');
    const write = input.writeCredentials.getMockImplementation()!;
    input.fetch.mockImplementation(async () => { await expect(access(lock)).rejects.toThrow(); return response(); });
    input.writeCredentials.mockImplementation(async (encoded) => { expect((await stat(lock)).isDirectory()).toBe(true); return write(encoded); });
    expect(await renewClaudeOAuth(input)).toBe(true); await expect(access(lock)).rejects.toThrow();
  });
  it('retains omitted refresh token and converts optional refresh expiry without extending access lifetime', async () => {
    const input = options(); input.fetch.mockResolvedValue(response({ access_token: 'new', expires_in: 60, scope: 'user:inference', refresh_token_expires_in: 86400 }));
    expect(await renewClaudeOAuth(input)).toBe(true);
    expect(JSON.parse(input.writeCredentials.mock.calls[0]![0]).claudeAiOauth).toMatchObject({ refreshToken: 'selected-refresh', expiresAt: now + 60000,
      refreshTokenExpiresAt: now + 86400000, subscriptionType: 'max', scopes: ['user:inference'], extra: 'keep-oauth' });
  });
  it.each([{ refreshToken: 'newer-login' }, { clientId: 'custom-client' }])('does not exchange stale or unsupported saved login %j', async (change) => {
    const input = options(); input.readCredentials.mockResolvedValue(JSON.stringify({ ...original(), claudeAiOauth: { ...original().claudeAiOauth, ...change } }));
    expect(await renewClaudeOAuth(input)).toBe(false); expect(input.fetch).not.toHaveBeenCalled(); expect(input.writeCredentials).not.toHaveBeenCalled();
  });
  it('does not overwrite a newer account after exchange', async () => {
    const input = options(); input.readCredentials.mockResolvedValueOnce(JSON.stringify(original())).mockResolvedValue(JSON.stringify({
      ...original(), claudeAiOauth: { ...original().claudeAiOauth, refreshToken: 'newer-login' } }));
    expect(await renewClaudeOAuth(input)).toBe(false); expect(input.fetch).toHaveBeenCalledTimes(1); expect(input.writeCredentials).not.toHaveBeenCalled();
  });
  it('preserves concurrently updated non-OAuth credential fields', async () => {
    const input = options(); input.readCredentials.mockResolvedValueOnce(JSON.stringify(original())).mockResolvedValueOnce(JSON.stringify({ ...original(), mcpOAuth: { key: 'updated' } }));
    expect(await renewClaudeOAuth(input)).toBe(true); expect(JSON.parse(input.writeCredentials.mock.calls[0]![0]).mcpOAuth).toEqual({ key: 'updated' });
  });
  it('retries storage failures at most three times without re-exchanging a rotating token', async () => {
    const input = options(); input.writeCredentials.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('private'));
    expect(await renewClaudeOAuth(input)).toBe(true); expect(input.fetch).toHaveBeenCalledTimes(1); expect(input.writeCredentials).toHaveBeenCalledTimes(3);
    expect(new Set(input.writeCredentials.mock.calls.map(([encoded]) => encoded)).size).toBe(1);
  });
  it('does not repeat an uncertain save already committed in native storage', async () => {
    const input = options(); input.writeCredentials.mockResolvedValue(false);
    input.readCredentials.mockResolvedValueOnce(JSON.stringify(original())).mockResolvedValueOnce(JSON.stringify(original())).mockResolvedValue(JSON.stringify({
      ...original(), claudeAiOauth: { ...original().claudeAiOauth, refreshToken: 'rotated' } }));
    expect(await renewClaudeOAuth(input)).toBe(false); expect(input.fetch).toHaveBeenCalledTimes(1); expect(input.writeCredentials).toHaveBeenCalledTimes(1);
  });
  it('never removes a foreign storage lock after bounded persistence retries', async () => {
    const input = options(); const lock = join(input.home, '.claude', '.storage-write.lock');
    await mkdir(lock, { recursive: true }); await writeFile(join(lock, 'foreign-owner'), 'keep');
    expect(await renewClaudeOAuth(input)).toBe(false); expect(input.fetch).toHaveBeenCalledTimes(1); expect(input.writeCredentials).not.toHaveBeenCalled();
    expect(await readFile(join(lock, 'foreign-owner'), 'utf8')).toBe('keep');
  });
  it.each([false, true])('retains a rotation across calls until storage confirms it, even if write returned %s', async (writeResult) => {
    const input = options(); const write = input.writeCredentials.getMockImplementation()!;
    input.writeCredentials.mockResolvedValue(writeResult);
    expect(await renewClaudeOAuth(input)).toBe(false);
    expect(input.writeCredentials).toHaveBeenCalledTimes(3);
    input.writeCredentials.mockImplementation(write);
    expect(await renewClaudeOAuth(input)).toBe(true);
    expect(input.fetch).toHaveBeenCalledTimes(1);
    expect(input.writeCredentials).toHaveBeenCalledTimes(4);
  });
  it.each(['home', 'config', 'user'])('does not reuse a pending rotation across a different %s', async (different) => {
    const first = options(); const write = first.writeCredentials.getMockImplementation()!;
    first.writeCredentials.mockResolvedValue(false);
    expect(await renewClaudeOAuth(first)).toBe(false);
    const second = options();
    if (different === 'home') second.home = join(temporary, 'other-home');
    if (different === 'config') second.source.CLAUDE_CONFIG_DIR = join(temporary, 'other-config');
    if (different === 'user') second.source.USER = 'other-user';
    second.fetch.mockImplementation(async () => response({ access_token: 'other-access', refresh_token: 'other-refresh', expires_in: 60, scope: 'user:inference' }));
    expect(await renewClaudeOAuth(second)).toBe(true);
    expect(second.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(second.writeCredentials.mock.calls[0]![0]).claudeAiOauth.accessToken).toBe('other-access');
    first.writeCredentials.mockImplementation(write);
    expect(await renewClaudeOAuth(first)).toBe(true);
    expect(first.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(first.writeCredentials.mock.calls.at(-1)![0]).claudeAiOauth.accessToken).toBe('renewed');
  });
  it('discards an old pending rotation when a newer saved login is selected', async () => {
    const input = options(); const write = input.writeCredentials.getMockImplementation()!;
    input.writeCredentials.mockResolvedValue(false);
    expect(await renewClaudeOAuth(input)).toBe(false);
    input.setCredentials({ ...original(), claudeAiOauth: { ...original().claudeAiOauth, refreshToken: 'newer-login' } });
    expect(await renewClaudeOAuth(input)).toBe(false);
    input.setCredentials(original()); input.writeCredentials.mockImplementation(write);
    expect(await renewClaudeOAuth(input)).toBe(true);
    expect(input.fetch).toHaveBeenCalledTimes(2);
  });
  it.each([{}, { access_token: '', expires_in: 60, scope: 'user:inference' }, { access_token: 'new', expires_in: -1, scope: 'user:inference' },
    { access_token: 'new', expires_in: 1e300, scope: 'user:inference' }, { access_token: 'new', expires_in: 60, scope: 'org:create_api_key' },
    { access_token: 'new', refresh_token: '', expires_in: 60, scope: 'user:inference' }, { access_token: 'new', expires_in: 60, scope: 'user:inference', refresh_token_expires_in: -1 }])(
    'does not persist malformed or non-subscription response %j', async (data) => {
      const input = options(); input.fetch.mockResolvedValue(response(data)); expect(await renewClaudeOAuth(input)).toBe(false);
      expect(input.fetch).toHaveBeenCalledTimes(1); expect(input.writeCredentials).not.toHaveBeenCalled();
    });
  it.each([400, 401, 403, 429, 500])('does not retry failed HTTP %s', async (status) => {
    const input = options(); input.fetch.mockResolvedValue(response({ error: 'private' }, status)); expect(await renewClaudeOAuth(input)).toBe(false);
    expect(input.fetch).toHaveBeenCalledTimes(1); expect(input.writeCredentials).not.toHaveBeenCalled();
  });
  it('bounds response bytes and hides parser/network diagnostics', async () => {
    for (const result of [new Response('invalid-json'), new Response('x'.repeat(256 * 1024 + 1))]) {
      const input = options(); input.fetch.mockResolvedValue(result); expect(await renewClaudeOAuth(input)).toBe(false); expect(input.writeCredentials).not.toHaveBeenCalled();
    }
    const input = options(); input.fetch.mockRejectedValue(new Error('selected-refresh private')); expect(await renewClaudeOAuth(input)).toBe(false);
  });
  it.each([{ refreshToken: '' }, { scopes: [] }, { scopes: ['org:create_api_key'] }, { home: 'relative' },
    { source: { CLAUDE_CODE_CUSTOM_OAUTH_URL: 'https://other.example' } }, { source: { CLAUDE_CODE_OAUTH_CLIENT_ID: 'custom' } }])(
    'rejects unsupported inputs before HTTP %j', async (invalid) => {
      const input = { ...options(), ...invalid }; expect(await renewClaudeOAuth(input)).toBe(false); expect(input.fetch).not.toHaveBeenCalled();
    });
  it('does not start when cancelled', async () => {
    const input = options(); const controller = new AbortController(); controller.abort();
    expect(await renewClaudeOAuth({ ...input, signal: controller.signal })).toBe(false); expect(input.fetch).not.toHaveBeenCalled();
  });
  it('persists a completed rotation even if the initiating agent is cancelled meanwhile', async () => {
    const input = options(); const controller = new AbortController();
    input.fetch.mockImplementation(async () => { controller.abort(); return response(); });
    expect(await renewClaudeOAuth({ ...input, signal: controller.signal })).toBe(true);
    expect(input.writeCredentials).toHaveBeenCalledTimes(1);
  });
  it('bounds the one exchange to thirty seconds without persistence or retry on timeout', async () => {
    vi.useFakeTimers();
    const input = options();
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => new Promise<Response>((_done, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('private network diagnostic')), { once: true });
    }));
    // AbortSignal.timeout is native, so replace only its clock-bound factory for this test.
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) => {
      const controller = new AbortController(); setTimeout(() => controller.abort(), milliseconds); return controller.signal;
    });
    try {
      const result = renewClaudeOAuth({ ...input, fetch });
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      expect(timeout).toHaveBeenCalledWith(30_000);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await result).toBe(false);
      expect(fetch).toHaveBeenCalledTimes(1); expect(input.writeCredentials).not.toHaveBeenCalled();
    } finally { timeout.mockRestore(); }
  });
});

describe('native-compatible Claude renewal locking', () => {
  const lockOptions = () => ({ source: {}, home: join(temporary, 'owner') });
  const paths = async () => {
    const config = join(lockOptions().home, '.claude');
    await mkdir(config, { recursive: true });
    return { config, current: join(config, '.oauth_refresh.lock'), legacy: `${await realpath(config)}.lock` };
  };

  it('holds both native lock directories around the operation and releases them', async () => {
    const { current, legacy } = await paths();
    const operation = vi.fn(async () => {
      expect((await stat(current)).isDirectory()).toBe(true);
      expect((await stat(legacy)).isDirectory()).toBe(true);
      const other = vi.fn();
      await expect(withClaudeOAuthRenewalLock(lockOptions(), other)).rejects.toThrow('claude_oauth_renewal_unavailable');
      expect(other).not.toHaveBeenCalled();
    });
    await withClaudeOAuthRenewalLock(lockOptions(), operation);
    expect(operation).toHaveBeenCalledOnce();
    await expect(access(current)).rejects.toThrow();
    await expect(access(legacy)).rejects.toThrow();
  });

  it.each(['current', 'legacy'] as const)('never removes a foreign or stale %s lock', async (name) => {
    const locks = await paths();
    await mkdir(locks[name]);
    await writeFile(join(locks[name], 'foreign-owner'), 'keep');
    await utimes(locks[name], new Date(0), new Date(0));
    const operation = vi.fn();
    await expect(withClaudeOAuthRenewalLock(lockOptions(), operation)).rejects.toThrow('claude_oauth_renewal_unavailable');
    expect(operation).not.toHaveBeenCalled();
    expect(await readFile(join(locks[name], 'foreign-owner'), 'utf8')).toBe('keep');
    if (name === 'legacy') await expect(access(locks.current)).rejects.toThrow();
  });

  it('releases both locks on failure and keeps diagnostics opaque', async () => {
    const { current, legacy } = await paths();
    await expect(withClaudeOAuthRenewalLock(lockOptions(), async () => { throw new Error('private-token'); }))
      .rejects.toThrow('claude_oauth_renewal_unavailable');
    await expect(access(current)).rejects.toThrow();
    await expect(access(legacy)).rejects.toThrow();
  });

  it('uses the selected configuration and canonical native legacy lock path', async () => {
    const selected = join(temporary, 'selected');
    const alias = join(temporary, 'selected-link');
    await mkdir(selected); await symlink(selected, alias);
    const source = { CLAUDE_CONFIG_DIR: alias };
    await withClaudeOAuthRenewalLock({ source, home: lockOptions().home }, async () => {
      expect((await stat(join(selected, '.oauth_refresh.lock'))).isDirectory()).toBe(true);
      expect((await stat(`${await realpath(selected)}.lock`)).isDirectory()).toBe(true);
      await expect(access(`${alias}.lock`)).rejects.toThrow();
    });
    await expect(access(join(selected, '.oauth_refresh.lock'))).rejects.toThrow();
  });

  it('does not remove a lock replaced during the operation', async () => {
    const { current, legacy } = await paths();
    await expect(withClaudeOAuthRenewalLock(lockOptions(), async () => {
      await rename(current, `${current}.previous`);
      await mkdir(current);
      await writeFile(join(current, 'foreign-owner'), 'keep');
    })).rejects.toThrow('claude_oauth_renewal_unavailable');
    expect(await readFile(join(current, 'foreign-owner'), 'utf8')).toBe('keep');
    await expect(access(legacy)).rejects.toThrow();
  });

  it('keeps lock timestamps fresh every five seconds', async () => {
    const { current, legacy } = await paths();
    vi.useFakeTimers();
    await withClaudeOAuthRenewalLock(lockOptions(), async () => {
      const before = (await stat(current)).mtimeMs;
      await vi.advanceTimersByTimeAsync(5_001);
      await vi.waitFor(async () => {
        expect((await stat(current)).mtimeMs).toBeGreaterThan(before);
        expect((await stat(legacy)).mtimeMs).toBeGreaterThan(before);
      });
    });
  });
});
