/**
 * The Antigravity sync at the server's start. Fakes only: the runtime is a plain object with the three
 * things the start looks at, and no CLI is ever started.
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultHome } from '../src/config.ts';
import type { Context7View } from '../src/context7.ts';
import { syncContext7AtStart, unaskedSyncAllowed } from '../src/context7Startup.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

type Agy = Context7View['antigravity'];

/** A runtime that has what the start reads, with the sync answering `agy`. */
function fakeRuntime(home: string, options: { backend?: string; needs?: boolean; agy?: Agy } = {}) {
  const sync = vi.fn(async (_actor: string): Promise<Agy> => options.agy ?? { state: 'ready' });
  const needs = vi.fn(() => options.needs ?? true);
  return {
    runtime: { backend: { name: options.backend ?? 'cli' }, config: { home }, context7: { needsAntigravitySync: needs, syncAntigravity: sync } },
    sync,
    needs,
  };
}

describe('the Antigravity sync at the start', () => {
  it('runs for the default data folder of Orqestria, as the system', async () => {
    const f = fakeRuntime(defaultHome());
    const started = syncContext7AtStart(f.runtime);
    expect(started).not.toBeNull();
    await started;
    expect(f.sync).toHaveBeenCalledWith('system');
  });

  it('runs for the folder the default would be, however it is written', async () => {
    const home = resolve(defaultHome());
    for (const written of [`${home}/`, join(home, '.', 'x', '..'), `${home}//`]) {
      const f = fakeRuntime(written);
      await syncContext7AtStart(f.runtime);
      expect(f.sync).toHaveBeenCalledTimes(1);
    }
  });

  it('does not run for a data folder that is not the default: a branch or a scratch run would write into the real Antigravity settings', async () => {
    for (const home of [join(homedir(), 'scratch-orqestria-home'), join(defaultHome(), 'nested'), '/tmp/orqestria-branch-home', `${defaultHome()}-branch`]) {
      const f = fakeRuntime(home);
      expect(syncContext7AtStart(f.runtime)).toBeNull();
      expect(f.sync).not.toHaveBeenCalled();
      expect(f.needs).not.toHaveBeenCalled();
    }
  });

  it('takes the default to compare with from the caller when it is given', async () => {
    const f = fakeRuntime('/data/orqestria');
    await syncContext7AtStart(f.runtime, { defaultHome: '/data/orqestria' });
    expect(f.sync).toHaveBeenCalledTimes(1);
    const g = fakeRuntime('/data/other');
    expect(syncContext7AtStart(g.runtime, { defaultHome: '/data/orqestria' })).toBeNull();
    expect(g.sync).not.toHaveBeenCalled();
  });

  it('does not run when agents do not run on the real CLIs', () => {
    const f = fakeRuntime(defaultHome(), { backend: 'scripted' });
    expect(syncContext7AtStart(f.runtime)).toBeNull();
    expect(f.sync).not.toHaveBeenCalled();
  });

  it('does not run when what Orqestria recorded already is what the settings say', () => {
    const f = fakeRuntime(defaultHome(), { needs: false });
    expect(syncContext7AtStart(f.runtime)).toBeNull();
    expect(f.needs).toHaveBeenCalledTimes(1);
    expect(f.sync).not.toHaveBeenCalled();
  });

  it('is the gate the Context7 route uses for a save that changes nothing (C10b)', () => {
    expect(unaskedSyncAllowed({ backend: { name: 'cli' }, config: { home: `${defaultHome()}/` } })).toBe(true);
    expect(unaskedSyncAllowed({ backend: { name: 'scripted' }, config: { home: defaultHome() } })).toBe(false);
    expect(unaskedSyncAllowed({ backend: { name: 'cli' }, config: { home: `${defaultHome()}-branch` } })).toBe(false);
    expect(unaskedSyncAllowed({ backend: { name: 'cli' }, config: { home: '/data/orqestria' } }, { defaultHome: '/data/orqestria' })).toBe(true);
  });

  it('says only a failure, in the log', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    for (const agy of [{ state: 'ready' }, { state: 'off' }, { state: 'pending' }, { state: 'switched_off' }, { state: 'not_installed' }] as Agy[]) {
      await syncContext7AtStart(fakeRuntime(defaultHome(), { agy }).runtime);
    }
    // Antigravity is not on every machine, and every CLI is ticked by default: that is not an error.
    expect(error).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();

    await syncContext7AtStart(fakeRuntime(defaultHome(), { agy: { state: 'failed', error: 'Antigravity did not add Context7: boom' } }).runtime);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]![0])).toContain('Antigravity did not add Context7: boom');
  });
});
