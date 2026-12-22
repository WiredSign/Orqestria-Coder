import { describe, expect, it, vi } from 'vitest';

const full = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
const disk = { full: false };
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return { ...real, writeFile: (...args: Parameters<typeof real.writeFile>) => disk.full ? Promise.reject(full()) : real.writeFile(...args) };
});
const { hostFaultCode } = await import('../src/hostFault.ts');
const { prepareProviderAuthentication } = await import('../src/providerAuth.ts');
const { probeAgentIsolation } = await import('../src/isolation.ts');

describe('a fault of this computer is not a sign-in or isolation answer', () => {
  it('names only errors that say the computer could not do the work', () => {
    for (const code of ['ENOSPC', 'EDQUOT', 'EMFILE', 'ENFILE', 'ENOMEM', 'EIO', 'EROFS']) expect(hostFaultCode({ code })).toBe(code);
    for (const other of [{ code: 'ENOENT' }, { code: 'EACCES' }, new Error('no'), null, 'ENOSPC']) expect(hostFaultCode(other)).toBeNull();
  });
  it('a full disk while preparing the Antigravity login does not ask for a new sign-in', async () => {
    const result = await prepareProviderAuthentication({ provider: 'antigravity', source: { HOME: '/test/home' }, isolated: true, platform: 'darwin',
      runTimeoutMs: 1000, readProviderSettings: async () => { throw full(); } });
    expect(result).toEqual({ ok: false, reason: 'host_fault', code: 'ENOSPC' });
  });
  it('a full disk while renewing the Claude login does not ask for a new sign-in', async () => {
    const saved = JSON.stringify({ claudeAiOauth: { accessToken: 'expired', refreshToken: 'private', expiresAt: 1, scopes: ['user:inference'] } });
    const result = await prepareProviderAuthentication({ provider: 'claude-code', source: { HOME: '/full/home', USER: 'tester' }, isolated: true, platform: 'darwin',
      runTimeoutMs: 1000, now: () => 1_000_000, readKeychain: async () => saved, lockClaudeLogin: async () => { throw full(); } });
    expect(result).toEqual({ ok: false, reason: 'host_fault', code: 'ENOSPC' });
  });
  it.skipIf(process.platform !== 'darwin')('a full disk during the isolation proof is thrown, not reported as missing isolation', async () => {
    disk.full = true;
    try { await expect(probeAgentIsolation()).rejects.toMatchObject({ code: 'ENOSPC' }); }
    finally { disk.full = false; }
  });
});
