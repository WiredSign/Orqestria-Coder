import { afterEach, describe, expect, it } from 'vitest';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { parseVmStat, type LoadReading } from '../src/systemLoad.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

const GB = 1024 ** 3;

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

function setup() {
  dir = scratchDir();
  const reading: LoadReading = { cpuPercent: 20, ramUsedBytes: 8 * GB, ramTotalBytes: 32 * GB };
  const rt = makeRuntime(dir, {}, { loadSampler: async () => ({ ...reading }) });
  runtimes.push(rt);
  // A fresh quota reading for each CLI, so its own limit is providers.maxConcurrent (without one it runs a
  // single process: ProviderMonitor.quotaFreshness) and only the machine's load holds agents back here.
  rt.monitor.recordProbe((['claude-code', 'codex', 'antigravity'] as const).map(provider => ({ provider, window: 'test', source: 'synthetic', observedAt: new Date().toISOString(), usedPercent: 0 })));
  return { rt, reading };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 10));

/** Asks for a provider slot and reports whether it was handed out yet. */
async function ask(rt: Runtime, provider: string) {
  const state: { release: (() => void) | null } = { release: null };
  void rt.monitor.acquire(provider, new AbortController().signal).then((release) => {
    state.release = release;
  });
  await settled();
  return state;
}

describe('SystemLoadMonitor', () => {
  it('judges the machine busy on the recent average, so a single spike does not count', async () => {
    const { rt, reading } = setup();
    for (let i = 0; i < 9; i++) await rt.load.sample();
    reading.cpuPercent = 100;
    await rt.load.sample();
    expect(rt.load.overloaded()).toEqual([]);
    for (let i = 0; i < 10; i++) await rt.load.sample();
    expect(rt.load.overloaded()).toEqual(['cpu']);
  });

  it('names memory when RAM is above its threshold, and never limits at 100%', async () => {
    const { rt, reading } = setup();
    reading.ramUsedBytes = 31 * GB;
    await rt.load.sample();
    expect(rt.load.overloaded()).toEqual(['ram']);
    rt.settings.update({ 'load.ramPercent': 100 }, 't');
    expect(rt.load.overloaded()).toEqual([]);
  });

  it('keeps five minutes of samples for the chart', async () => {
    const { rt, reading } = setup();
    for (let i = 0; i < 160; i++) await rt.load.sample();
    reading.cpuPercent = 64;
    await rt.load.sample();
    const status = rt.load.status();
    expect(status.history).toHaveLength(150);
    expect(status.history.at(-1)).toMatchObject({ cpu: 64, ram: 25 });
    expect(status.current).toMatchObject({ cpuPercent: 64, ramPercent: 25, ramUsedBytes: 8 * GB, ramTotalBytes: 32 * GB });
  });
});

describe('Agent processes under load', () => {
  it('runs only the busy maximum across all CLIs while the machine is busy; the rest wait', async () => {
    const { rt, reading } = setup();
    reading.cpuPercent = 95;
    await rt.load.sample();
    const first = await ask(rt, 'claude-code');
    const second = await ask(rt, 'codex');
    expect(first.release).toBeTypeOf('function');
    expect(second.release).toBeNull();
    expect(rt.monitor.agentSlots()).toEqual({ running: 1, waiting: 1, maxWhenBusy: 1, limited: true });
    first.release!();
    await settled();
    expect(second.release).toBeTypeOf('function');
  });

  it('starts the waiting agents by themselves once the load drops', async () => {
    const { rt, reading } = setup();
    reading.ramUsedBytes = 31 * GB;
    await rt.load.sample();
    await ask(rt, 'claude-code');
    const second = await ask(rt, 'claude-code');
    expect(second.release).toBeNull();
    reading.ramUsedBytes = 8 * GB;
    await rt.load.sample();
    await settled();
    expect(second.release).toBeTypeOf('function');
  });

  it('follows the busy maximum setting and leaves a calm machine to the per-CLI limit', async () => {
    const { rt, reading } = setup();
    rt.settings.update({ 'load.maxAgentsWhenBusy': 2 }, 't');
    await rt.load.sample();
    const calm = await Promise.all([ask(rt, 'claude-code'), ask(rt, 'codex'), ask(rt, 'antigravity')]);
    expect(calm.every((s) => s.release)).toBe(true);
    for (const s of calm) s.release!();

    reading.cpuPercent = 99;
    for (let i = 0; i < 10; i++) await rt.load.sample();
    const busy = [await ask(rt, 'claude-code'), await ask(rt, 'codex'), await ask(rt, 'antigravity')];
    expect(busy.map((s) => s.release !== null)).toEqual([true, true, false]);
  });
});

describe('GET /api/system/load', () => {
  it('reports the readings, why the machine is busy and how many agents run or wait', async () => {
    const { rt, reading } = setup();
    reading.cpuPercent = 91;
    await rt.load.sample();
    await ask(rt, 'codex');
    const server = createHttpServer(rt, { token: 'tok' });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${port}/api/system/load`, { headers: { Authorization: 'Bearer tok' } });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        current: { cpuPercent: 91, ramPercent: 25 },
        busy: ['cpu'],
        thresholds: { cpuPercent: 85, ramPercent: 90, maxAgentsWhenBusy: 1 },
        agents: { running: 1, waiting: 0, maxWhenBusy: 1, limited: true },
        history: [expect.objectContaining({ cpu: 91, ram: 25 })],
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('parseVmStat', () => {
  it('counts app, wired and compressed memory as used, like Activity Monitor', () => {
    const text = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                                4683.',
      'Pages active:                            581334.',
      'Pages inactive:                          579394.',
      'Pages wired down:                        289467.',
      'Pages purgeable:                              2.',
      'File-backed pages:                       281575.',
      'Anonymous pages:                         879696.',
      'Pages occupied by compressor:           1630080.',
    ].join('\n');
    expect(parseVmStat(text)).toBe((879696 - 2 + 289467 + 1630080) * 16384);
  });

  it('gives up on output it does not recognise', () => {
    expect(parseVmStat('vm_stat: command not found')).toBeNull();
  });
});
