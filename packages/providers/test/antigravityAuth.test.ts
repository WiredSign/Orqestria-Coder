import { lstat, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareProviderAuthentication } from '../src/providerAuth.ts';
const now = Date.UTC(2026, 9, 24);
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const native = (changes: Record<string, unknown> = {}) => ({ token: { access_token: 'consumer-access', token_type: 'Bearer',
  refresh_token: 'consumer-refresh', expiry: new Date(now + 3_600_000).toISOString(), expires_in: 3600 }, auth_method: 'consumer', id_token: 'consumer-identity', ...changes });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'orqestria-agy-auth-test-')); dirs.push(root);
  const originalHome = join(root, 'owner'); await mkdir(originalHome);
  return { provider: 'antigravity' as const, isolated: true, platform: 'darwin' as const, source: { HOME: originalHome },
    runTimeoutMs: 20 * 60_000, now: () => now, temporaryRoot: root, readAuthFile: vi.fn().mockResolvedValue(null), readProviderSettings: vi.fn().mockResolvedValue(null) };
}

describe('Antigravity consumer authentication isolation', () => {
  it('bridges only the fixed native account into a private disposable HOME and cleans up', async () => {
    const options = await fixture();
    const raw = JSON.stringify({ ...native(), mcpOAuth: { access_token: 'unrelated' }, project_id: 'cloud-project' });
    const readKeychain = vi.fn().mockResolvedValue(`go-keyring-base64:${Buffer.from(raw).toString('base64')}`);
    const auth = await prepareProviderAuthentication({ ...options, readKeychain });
    expect(readKeychain).toHaveBeenCalledWith('gemini', 'antigravity', options.source.HOME);
    expect(auth.ok).toBe(true); if (!auth.ok) return;
    expect(auth.originalHome).toBe(options.source.HOME);
    expect(auth.env.HOME).not.toBe(options.source.HOME);
    expect(auth.readPaths).toEqual([auth.env.HOME]);
    const path = join(auth.env.HOME!, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(native());
    // Windows keeps no POSIX mode bits: its folder access comes from the user profile's ACL.
    if (process.platform !== 'win32') {
      expect((await lstat(path)).mode & 0o777).toBe(0o600);
      expect((await lstat(auth.env.HOME!)).mode & 0o777).toBe(0o700);
    }
    expect(auth.secrets).toEqual(['consumer-access', 'consumer-refresh', 'consumer-identity']);
    expect(auth.env).not.toHaveProperty('GOOGLE_API_KEY');
    await auth.cleanup?.(); await auth.cleanup?.();
    await expect(lstat(auth.env.HOME!)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('keeps a renewable subscription even when its access token expired, for native refresh only', async () => {
    const options = await fixture();
    const login = native(); login.token.expiry = new Date(now - 60_000).toISOString();
    const auth = await prepareProviderAuthentication({ ...options, readKeychain: vi.fn().mockResolvedValue(JSON.stringify(login)) });
    expect(auth.ok).toBe(true); if (auth.ok) await auth.cleanup?.();
  });
  it('rejects an expiring non-renewable consumer token without selecting paid API billing', async () => {
    const options = await fixture(); const login = native(); login.token.refresh_token = ''; login.token.expiry = new Date(now + 1000).toISOString();
    const readKeychain = vi.fn().mockResolvedValue(JSON.stringify(login));
    expect(await prepareProviderAuthentication({ ...options, readKeychain })).toEqual({ ok: false, reason: 'login_expiring' });
    expect(readKeychain).toHaveBeenCalledTimes(1);
  });
  it.each(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI'])('preserves explicit %s and still isolates the provider HOME', async (name) => {
    const options = await fixture(); options.readProviderSettings.mockResolvedValue(JSON.stringify({ modelProvider: 'gemini' })); const readKeychain = vi.fn();
    const auth = await prepareProviderAuthentication({ ...options, source: { ...options.source, [name]: name.endsWith('KEY') ? 'selected-api' : 'true' }, readKeychain });
    expect(readKeychain).not.toHaveBeenCalled(); expect(options.readAuthFile).not.toHaveBeenCalled();
    expect(auth.ok).toBe(true); if (!auth.ok) return;
    expect(auth.env[name]).toBe(name.endsWith('KEY') ? 'selected-api' : 'true');
    expect(await readdir(join(auth.env.HOME!, '.gemini', 'antigravity-cli'))).toEqual(['settings.json']);
    expect(JSON.parse(await readFile(join(auth.env.HOME!, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'))).toEqual({ modelProvider: 'gemini' });
    await auth.cleanup?.();
  });

  it('keeps native consumer selection when unrelated API keys are present in the parent environment', async () => {
    const options = await fixture(); const readKeychain = vi.fn().mockResolvedValue(JSON.stringify(native()));
    const auth = await prepareProviderAuthentication({ ...options, source: { ...options.source, GEMINI_API_KEY: 'ambient' }, readKeychain });
    expect(readKeychain).toHaveBeenCalledExactlyOnceWith('gemini', 'antigravity', options.source.HOME);
    expect(auth.ok).toBe(true); if (!auth.ok) return;
    expect(JSON.parse(await readFile(join(auth.env.HOME!, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'))).toEqual({});
    expect(JSON.parse(await readFile(join(auth.env.HOME!, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8')).auth_method).toBe('consumer');
    await auth.cleanup?.();
  });
  it('rejects unknown saved provider modes instead of silently choosing subscription or API billing', async () => {
    const options = await fixture(); options.readProviderSettings.mockResolvedValue(JSON.stringify({ modelProvider: 'future-provider' })); const readKeychain = vi.fn();
    expect(await prepareProviderAuthentication({ ...options, readKeychain })).toEqual({ ok: false, reason: 'login_unavailable' });
    expect(readKeychain).not.toHaveBeenCalled();
  });
  it.each(['not-json', '{}', JSON.stringify(native({ auth_method: 'gcp' })), JSON.stringify(native({ token: null }))])('rejects malformed or different-mode credentials without leaking them', async (raw) => {
    const options = await fixture(); const readKeychain = vi.fn().mockResolvedValue(raw);
    expect(await prepareProviderAuthentication({ ...options, readKeychain })).toEqual({ ok: false, reason: 'login_unavailable' });
    expect(options.readAuthFile).not.toHaveBeenCalled();
  });
  it('uses only the exact native fallback file when the fixed Keychain item is absent', async () => {
    const options = await fixture(); const readAuthFile = vi.fn().mockResolvedValue(JSON.stringify(native()));
    const auth = await prepareProviderAuthentication({ ...options, readKeychain: vi.fn().mockResolvedValue(null), readAuthFile });
    expect(readAuthFile).toHaveBeenCalledExactlyOnceWith(join(options.source.HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
    expect(auth.ok).toBe(true); if (auth.ok) await auth.cleanup?.();
  });
  it.each(['linux', 'darwin'] as const)('reports a %s machine with no saved login as signed out, not as a broken one', async (platform) => {
    const options = await fixture();
    expect(await prepareProviderAuthentication({ ...options, platform, readKeychain: vi.fn().mockResolvedValue(null) })).toEqual({ ok: false, reason: 'login_missing' });
  });
  it('cannot call the login missing when the Keychain could not be asked', async () => {
    const options = await fixture(); const readKeychain = vi.fn().mockRejectedValue(new Error('keychain_unavailable'));
    expect(await prepareProviderAuthentication({ ...options, readKeychain })).toEqual({ ok: false, reason: 'login_unavailable' });
  });
  it('does not accept a symlink as a trusted fallback credential', async () => {
    const options = await fixture(); const folder = join(options.source.HOME, '.gemini', 'antigravity-cli'); await mkdir(folder, { recursive: true });
    const elsewhere = join(options.source.HOME, 'elsewhere'); await writeFile(elsewhere, JSON.stringify(native()));
    await symlink(elsewhere, join(folder, 'antigravity-oauth-token'));
    expect(await prepareProviderAuthentication({ ...options, readKeychain: vi.fn().mockResolvedValue(null), readAuthFile: undefined })).toEqual({ ok: false, reason: 'login_unavailable' });
  });
  it('re-reads the native login for each launch and makes separate profiles for concurrent runs', async () => {
    const options = await fixture(); const readKeychain = vi.fn().mockResolvedValue(JSON.stringify(native()));
    const auth = await Promise.all([prepareProviderAuthentication({ ...options, readKeychain }), prepareProviderAuthentication({ ...options, readKeychain })]);
    expect(readKeychain).toHaveBeenCalledTimes(2);
    if (!auth[0]!.ok || !auth[1]!.ok) throw new Error('expected auth');
    expect(auth[0].env.HOME).not.toBe(auth[1].env.HOME);
    await Promise.all(auth.map((value) => value.ok && value.cleanup?.()));
  });
  it('isolates the Antigravity consumer HOME on Linux from the native token file without touching macOS Keychain', async () => {
    const options = await fixture();
    const raw = JSON.stringify({ ...native(), mcpOAuth: { access_token: 'unrelated' }, project_id: 'cloud-project' });
    const readAuthFile = vi.fn().mockResolvedValue(raw);
    const auth = await prepareProviderAuthentication({ ...options, platform: 'linux', readAuthFile });
    expect(readAuthFile).toHaveBeenCalledExactlyOnceWith(join(options.source.HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
    expect(auth.ok).toBe(true); if (!auth.ok) return;
    expect(auth.originalHome).toBe(options.source.HOME);
    expect(auth.env.HOME).not.toBe(options.source.HOME);
    expect(auth.readPaths).toEqual([auth.env.HOME]);
    const path = join(auth.env.HOME!, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(native());
    // Windows keeps no POSIX mode bits: its folder access comes from the user profile's ACL.
    if (process.platform !== 'win32') {
      expect((await lstat(path)).mode & 0o777).toBe(0o600);
      expect((await lstat(auth.env.HOME!)).mode & 0o777).toBe(0o700);
    }
    await auth.cleanup?.();
  });
});
