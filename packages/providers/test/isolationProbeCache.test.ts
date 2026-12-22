import { describe, expect, it } from 'vitest';
import { keepSupported, type AgentIsolationStatus } from '../src/isolation.ts';

const supported: AgentIsolationStatus = { supported: true, kind: 'macos-sandbox', launcher: '/usr/bin/sandbox-exec' };
const failed: AgentIsolationStatus = { supported: false, reason: 'probe_failed' };

describe('isolation probe cache', () => {
  it('probes again after a failure, so one slow probe under load does not stop every later run', async () => {
    const answers = [failed, supported];
    let calls = 0;
    const probe = keepSupported(async () => answers[calls++]!);
    expect(await probe()).toEqual(failed);
    expect(await probe()).toEqual(supported);
    expect(calls).toBe(2);
  });

  it('keeps a working sandbox for the life of the process', async () => {
    let calls = 0;
    const probe = keepSupported(async () => { calls++; return supported; });
    await probe(); await probe(); await probe();
    expect(calls).toBe(1);
  });

  it('shares one probe between runs that start together', async () => {
    let calls = 0;
    const probe = keepSupported(async () => { calls++; return failed; });
    await Promise.all([probe(), probe(), probe()]);
    expect(calls).toBe(1);
  });
});
