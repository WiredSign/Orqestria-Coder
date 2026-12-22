import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProbeResult } from '@orqestria/providers';
import { ProviderHealthService } from '../src/providerHealth.ts';

afterEach(() => { vi.restoreAllMocks(); });
const blocked = (provider: ProbeResult['provider']): ProbeResult => ({ provider, installed: true, binaryPath: `/bin/${provider}`,
  auth: { state: 'error', source: 'auth status' }, error: 'auth status: exit 1, unreadable status' });
const signedIn = (provider: ProbeResult['provider']): ProbeResult => ({ provider, installed: true, binaryPath: `/bin/${provider}`,
  auth: { state: 'logged_in', source: 'auth status' } });

describe('sign-in checks while automation is off', () => {
  it('are not failed checks: no error, no log line, and the next check after turning on runs fresh', async () => {
    let off = true;
    let answer = blocked;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const probeFn = vi.fn(async (adapter: { id: ProbeResult['provider'] }) => answer(adapter.id));
    const health = new ProviderHealthService({ cwd: '/tmp', probeFn: probeFn as never, listModelsFn: (async () => ({ models: [] })) as never, paused: () => off });
    const list = await health.get();
    expect(list.every((h) => h.auth.state === 'unknown' && h.error === undefined && h.auth.source === 'automation off')).toBe(true);
    expect((await health.probeOne('codex')).auth.state).toBe('unknown');
    expect(warn).not.toHaveBeenCalled();
    off = false; answer = signedIn;
    expect((await health.get()).every((h) => h.auth.state === 'logged_in')).toBe(true);
  });

  it('keep what the last check while on found', async () => {
    let off = false;
    let answer = signedIn;
    const health = new ProviderHealthService({ cwd: '/tmp', ttlMs: 0, probeFn: (async (adapter: { id: ProbeResult['provider'] }) => answer(adapter.id)) as never,
      listModelsFn: (async () => ({ models: [] })) as never, paused: () => off });
    await health.get();
    off = true; answer = blocked;
    expect((await health.get()).every((h) => h.auth.state === 'logged_in')).toBe(true);
  });
});
