import { afterEach, describe, expect, it } from 'vitest';
import type { Runtime } from '../src/runtime.ts';
import type { LoadReading } from '../src/systemLoad.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

const GB = 1024 ** 3;
const settled = () => new Promise((resolve) => setTimeout(resolve, 10));

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

/**
 * A runtime whose load sampler reports an idle machine until a test raises `reading`, so the host's real load never matters.
 * With `fresh` (the default) both CLIs have a quota reading from just now, which allows their three slots.
 */
function setup({ fresh = true } = {}) {
  dir = scratchDir();
  const reading: LoadReading = { cpuPercent: 5, ramUsedBytes: 8 * GB, ramTotalBytes: 32 * GB };
  const rt = makeRuntime(dir, {}, { loadSampler: async () => ({ ...reading }) });
  runtimes.push(rt);
  rt.settings.update({ 'providers.maxConcurrent': 3 }, 't');
  if (fresh) rt.monitor.recordProbe((['claude-code', 'codex'] as const).map(provider => ({ provider, window: 'test', source: 'synthetic', observedAt: new Date().toISOString(), usedPercent: 0 })));
  return { rt, reading };
}

const running = (rt: Runtime, provider: string) => rt.monitor.status().find((s) => s.provider === provider)!.running;

describe('ProviderMonitor', () => {
  it('acquireOrBorrow takes a free slot of its own, and borrows the host slot only when the loan fires while it waits', async () => {
    const { rt } = setup();
    rt.settings.update({ 'providers.maxConcurrent': 1 }, 't');
    const loan = new AbortController();
    const own = await rt.monitor.acquireOrBorrow('claude-code', loan.signal, new AbortController().signal);
    expect(running(rt, 'claude-code')).toBe(1);
    const waiting = rt.monitor.acquireOrBorrow('claude-code', loan.signal, new AbortController().signal);
    await settled();
    loan.abort();
    const borrowed = await waiting;
    expect(running(rt, 'claude-code')).toBe(1);
    borrowed(); own();
    expect(running(rt, 'claude-code')).toBe(0);
    // Its own run stopping is not a loan: the wait ends without a slot.
    const held = await rt.monitor.acquire('claude-code', new AbortController().signal);
    const stop = new AbortController(), pending = rt.monitor.acquireOrBorrow('claude-code', new AbortController().signal, stop.signal);
    await settled(); stop.abort();
    await expect(pending).rejects.toThrow();
    held();
  });

  it('tryAcquire takes a slot only when one stays free and nobody waits', async () => {
    const { rt, reading } = setup();

    // Two of the three slots may go; the last stays free for real work.
    const first = rt.monitor.tryAcquire('claude-code', { leaveFree: 1 });
    const second = rt.monitor.tryAcquire('claude-code', { leaveFree: 1 });
    expect(first).toBeTypeOf('function');
    expect(second).toBeTypeOf('function');
    expect(rt.monitor.tryAcquire('claude-code', { leaveFree: 1 })).toBeNull();
    expect(running(rt, 'claude-code')).toBe(2);

    // A slot given back is free again; giving it back twice frees it once.
    first!();
    first!();
    expect(running(rt, 'claude-code')).toBe(1);
    const third = rt.monitor.tryAcquire('claude-code', { leaveFree: 1 });
    expect(third).toBeTypeOf('function');
    expect(rt.monitor.tryAcquire('claude-code', { leaveFree: 1 })).toBeNull();
    second!();
    third!();

    // Real work waits for a slot: nothing is taken ahead of it, whichever provider asks.
    const holders = await Promise.all([1, 2, 3].map(() => rt.monitor.acquire('claude-code', new AbortController().signal)));
    const waiting = rt.monitor.acquire('claude-code', new AbortController().signal);
    await settled();
    expect(rt.monitor.agentSlots().waiting).toBe(1);
    expect(rt.monitor.tryAcquire('codex', { leaveFree: 0 })).toBeNull();
    expect(rt.monitor.tryAcquire('claude-code', { leaveFree: 0 })).toBeNull();
    // The one that waits gets the slot given back, as ever; then nobody waits and a free slot is there for the taking.
    holders[0]!();
    const next = await waiting;
    expect(rt.monitor.agentSlots().waiting).toBe(0);
    const free = rt.monitor.tryAcquire('codex', { leaveFree: 0 });
    expect(free).toBeTypeOf('function');
    free!();
    next();
    holders[1]!();
    holders[2]!();

    // A busy machine hands out none, however many slots are free.
    expect(rt.monitor.agentSlots().running).toBe(0);
    reading.cpuPercent = 100;
    for (let i = 0; i < 10; i++) await rt.load.sample();
    expect(rt.load.overloaded()).toEqual(['cpu']);
    expect(rt.monitor.tryAcquire('claude-code', { leaveFree: 0 })).toBeNull();
    expect(rt.monitor.tryAcquire('codex', { leaveFree: 1 })).toBeNull();
  });

  // 2026-12-23: runs waited 16 minutes behind one long run, with 9% of the week's limit used: a reading arrives with a run's start.
  it('keeps its slots on an older reading while its window lasts and is known to be low', () => {
    const { rt } = setup({ fresh: false });
    const old = (window: string, usedPercent: number | undefined, resetsInMs: number | null, agoMs = 20 * 60_000) => ({ provider: 'claude-code' as const, window, source: 'synthetic',
      observedAt: new Date(Date.now() - agoMs).toISOString(), ...(usedPercent === undefined ? { status: 'allowed' } : { usedPercent }),
      ...(resetsInMs === null ? {} : { resetsAt: new Date(Date.now() + resetsInMs).toISOString() }) });
    const slots = () => rt.monitor.quotaFreshness('claude-code');
    // A window that ended says nothing about the next one, nor does one whose end is not known.
    rt.monitor.recordProbe([old('five_hour', 0, -60_000), old('daily', 5, null)]);
    expect(slots()).toMatchObject({ freshness: 'stale', effectiveConcurrency: 1 });
    rt.monitor.recordProbe([old('seven_day', 9, 6 * 86_400_000)]);
    expect(slots()).toMatchObject({ freshness: 'stale', effectiveConcurrency: 3 });
    // Another running window near its limit, or of unknown use, keeps new runs one at a time.
    rt.monitor.recordProbe([old('hourly', undefined, 3_600_000)]);
    expect(slots().effectiveConcurrency).toBe(1);
    rt.monitor.recordProbe([old('hourly', 85, 3_600_000, 15 * 60_000)]);
    expect(slots().effectiveConcurrency).toBe(1);
    rt.monitor.recordProbe([old('hourly', 40, 3_600_000, 10 * 60_000)]);
    expect(slots().effectiveConcurrency).toBe(3);
  });

  it('without a fresh quota reading, background work takes the one slot only on an idle provider, and gives way to whoever waits for it', async () => {
    const { rt } = setup({ fresh: false });
    expect(rt.monitor.quotaFreshness('claude-code').effectiveConcurrency).toBe(1);
    const yielded = { 'claude-code': 0, codex: 0 };
    const background = rt.monitor.tryAcquire('claude-code', { leaveFree: 1, onYield: () => { yielded['claude-code'] += 1; } });
    const other = rt.monitor.tryAcquire('codex', { leaveFree: 1, onYield: () => { yielded.codex += 1; } });
    expect(background).toBeTypeOf('function');
    expect(other).toBeTypeOf('function');
    expect(rt.monitor.tryAcquire('claude-code', { leaveFree: 0 })).toBeNull();

    // Real work that has to wait asks the provider's own background work to give way, once however many wait.
    const run = rt.monitor.acquire('claude-code', new AbortController().signal);
    const reply = rt.monitor.acquire('claude-code', new AbortController().signal);
    await settled();
    expect(yielded).toEqual({ 'claude-code': 1, codex: 0 });
    background!();
    const release = await run;
    // While real work runs, background work takes nothing.
    expect(rt.monitor.tryAcquire('claude-code', { leaveFree: 0 })).toBeNull();
    release();
    (await reply)();
    other!();
    expect(yielded).toEqual({ 'claude-code': 1, codex: 0 });
  });

  it('background work gives way to a run its slot keeps waiting, with a fresh reading too', async () => {
    const { rt } = setup();
    let yielded = 0;
    const background = rt.monitor.tryAcquire('claude-code', { leaveFree: 1, onYield: () => { yielded += 1; } });
    const holders = await Promise.all([1, 2].map(() => rt.monitor.acquire('claude-code', new AbortController().signal)));
    expect(yielded).toBe(0);
    const third = rt.monitor.acquire('claude-code', new AbortController().signal);
    await settled();
    expect(yielded).toBe(1);
    background!();
    (await third)();
    for (const release of holders) release();
  });
});

describe('a subscription the person does not have', () => {
  it('is marked in the status until the person marks it again, and nothing else changes', () => {
    const { rt } = setup();
    const of = (provider: string) => rt.monitor.status().find((s) => s.provider === provider)!;
    expect(of('codex')).toMatchObject({ subscribed: true, paused: false });
    rt.settings.update({ 'subscription.codex': false }, 't');
    expect(of('codex')).toMatchObject({ subscribed: false, paused: false });
    expect(rt.monitor.isAvailable('codex')).toBe(true);
    expect(of('claude-code')).toMatchObject({ subscribed: true });
    rt.settings.update({ 'subscription.codex': true }, 't');
    expect(of('codex')).toMatchObject({ subscribed: true });
  });
});
