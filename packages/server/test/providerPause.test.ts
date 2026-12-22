import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

function setup(): Runtime {
  dir ??= scratchDir();
  const rt = makeRuntime(dir);
  runtimes.push(rt);
  return rt;
}

describe('pausing a CLI by hand', () => {
  it('keeps new work off the CLI until it is resumed, and tells the waiting work when it is', async () => {
    const rt = setup();
    const released: string[] = [];
    rt.monitor.onRelease((provider) => released.push(provider));

    rt.monitor.setPaused('codex', true, 'person');
    expect(rt.monitor.isAvailable('codex')).toBe(false);
    expect(rt.monitor.isAvailable('claude-code')).toBe(true);
    expect(rt.monitor.status().find((s) => s.provider === 'codex')).toMatchObject({ paused: true, held: null });
    expect(rt.engines.blockOf('codex')).toBe('paused');
    expect(rt.engines.waitingFor([{ provider: 'codex', model: null, effort: null }])).toEqual([{ provider: 'codex', hold: null, until: null, paused: true }]);
    expect(await rt.monitor.acquire('codex', new AbortController().signal, { returnIfUnavailable: true })).toBeNull();

    rt.monitor.setPaused('codex', false, 'person');
    expect(rt.monitor.isAvailable('codex')).toBe(true);
    expect(rt.monitor.status().find((s) => s.provider === 'codex')!.paused).toBe(false);
    expect(released).toEqual(['codex']);
    const types = rt.events.readAfter({ limit: 500 }).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['provider.paused', 'provider.released']));
  });

  it('tells every listener a CLI is free again, even when one of them throws', () => {
    const rt = setup();
    const told: string[] = [];
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      rt.monitor.onRelease(() => { throw new Error('listener bug'); });
      rt.monitor.onRelease((provider) => told.push(provider));
      rt.monitor.setPaused('codex', true, 'person');
      expect(() => rt.monitor.setPaused('codex', false, 'person')).not.toThrow();
      expect(told).toEqual(['codex']);
    } finally {
      quiet.mockRestore();
    }
  });

  it('stays paused after a restart', () => {
    setup().monitor.setPaused('antigravity', true, 'person');
    runtimes.splice(0).forEach((rt) => rt.close());
    expect(setup().monitor.isAvailable('antigravity')).toBe(false);
  });

});
