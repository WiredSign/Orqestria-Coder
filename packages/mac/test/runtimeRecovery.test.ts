import { describe, expect, it, vi } from 'vitest';
import { createRuntimeRecovery } from '../src/runtimeRecovery.ts';

function setup() {
  let healthy = false;
  let owned = false;
  let quitting = false;
  let now = 0;
  const events: string[] = [];
  const lines: string[] = [];
  const options = {
    isHealthy: vi.fn(async () => healthy),
    isPortFree: vi.fn(async () => true),
    hasOwnedRuntime: () => owned,
    stopOwned: vi.fn(async () => { events.push('stop'); owned = false; }),
    startOwned: vi.fn(async () => { events.push('start'); owned = true; healthy = true; }),
    isQuitting: () => quitting,
    now: () => now,
    delay: vi.fn(async () => undefined),
    log: (line: string) => { lines.push(line); },
  };
  return {
    options, events, lines, recover: createRuntimeRecovery(options),
    healthy: (value: boolean) => { healthy = value; },
    owned: (value: boolean) => { owned = value; },
    quit: () => { quitting = true; },
    time: (value: number) => { now = value; },
  };
}

type Setup = ReturnType<typeof setup>;

/** The shell checks every 10 s while it is awake: failed checks from `from` up to `to`, all of them still silent. */
async function silentChecks(s: Setup, from: number, to: number): Promise<void> {
  for (let t = from; t < to; t += 10_000) {
    s.time(t);
    expect(await s.recover()).toBe(false);
  }
}

describe('desktop runtime recovery', () => {
  it('leaves an identity-verified healthy runtime alone', async () => {
    const s = setup();
    s.healthy(true);
    expect(await s.recover()).toBe(true);
    expect(s.events).toEqual([]);
  });

  it('starts the bundled runtime after an attached runtime disappears', async () => {
    const s = setup();
    expect(await s.recover()).toBe(true);
    expect(s.events).toEqual(['start']);
    expect(s.options.isHealthy.mock.calls.length).toBeGreaterThan(1);
  });

  it('never stops a foreign process holding the same port', async () => {
    const s = setup();
    s.options.isPortFree.mockResolvedValue(false);
    expect(await s.recover()).toBe(false);
    expect(s.events).toEqual([]);
  });

  it('waits for its own unresponsive child to stop before starting its replacement', async () => {
    const s = setup();
    s.owned(true);
    await silentChecks(s, 0, 120_000);
    s.time(121_000);
    expect(await s.recover()).toBe(true);
    expect(s.events).toEqual(['stop', 'start']);
  });

  it('gives its own running child that stops answering two minutes before stopping it: a busy runtime is not a dead one', async () => {
    const s = setup();
    s.owned(true);
    await silentChecks(s, 1_000, 101_000);
    expect(s.events).toEqual([]);
    // It answers again: the wait starts over.
    s.healthy(true);
    expect(await s.recover()).toBe(true);
    s.healthy(false);
    await silentChecks(s, 150_000, 270_000);
    s.time(271_000);
    expect(await s.recover()).toBe(true);
    expect(s.events).toEqual(['stop', 'start']);
    expect(s.lines.join('\n')).toMatch(/not answered for 121 s/);
  });

  it('does not count a sleeping machine as silence: after hours asleep the busy runtime gets its full two minutes again', async () => {
    const s = setup();
    s.owned(true);
    s.time(1_000);
    expect(await s.recover()).toBe(false);
    // The Mac sleeps for three hours; the first check after waking still finds the runtime busy.
    s.time(1_000 + 3 * 60 * 60_000);
    expect(await s.recover()).toBe(false);
    expect(s.events).toEqual([]);
    // Awake silence counts from the wake: 110 s more is still within the grace.
    await silentChecks(s, 1_000 + 3 * 60 * 60_000 + 10_000, 1_000 + 3 * 60 * 60_000 + 120_000);
    expect(s.events).toEqual([]);
    // Two full minutes of awake silence across normal checks stops it.
    s.time(1_000 + 3 * 60 * 60_000 + 120_000);
    expect(await s.recover()).toBe(true);
    expect(s.events).toEqual(['stop', 'start']);
    expect(s.lines.join('\n')).toMatch(/not answered for 120 s/);
  });

  it('does not restart for one failed probe followed by a healthy response', async () => {
    const s = setup();
    s.owned(true);
    s.options.isHealthy.mockResolvedValueOnce(false).mockResolvedValue(true);
    expect(await s.recover()).toBe(true);
    expect(s.events).toEqual([]);
  });

  it('shares one recovery between simultaneous requests', async () => {
    const s = setup();
    let finish!: (value: boolean) => void;
    s.options.isHealthy.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const first = s.recover();
    const second = s.recover();
    expect(first).toBe(second);
    finish(false);
    expect(await first).toBe(true);
    expect(s.options.startOwned).toHaveBeenCalledTimes(1);
  });

  it('limits a persistent outage to two starts even when checks keep arriving', async () => {
    const s = setup();
    s.options.startOwned.mockRejectedValue(new Error('could not start'));
    expect(await s.recover()).toBe(false);
    expect(s.options.startOwned).toHaveBeenCalledTimes(2);
    s.time(120_000);
    expect(await s.recover()).toBe(false);
    expect(s.options.startOwned).toHaveBeenCalledTimes(2);
  });

  it('tries again with a fresh two-start budget five minutes after the last start, so a busy machine never leaves the app dead', async () => {
    const s = setup();
    s.options.startOwned.mockRejectedValue(new Error('could not start'));
    expect(await s.recover()).toBe(false);
    s.time(299_999);
    expect(await s.recover()).toBe(false);
    expect(s.options.startOwned).toHaveBeenCalledTimes(2);
    s.time(300_000);
    expect(await s.recover()).toBe(false);
    expect(s.options.startOwned).toHaveBeenCalledTimes(4);
    s.options.startOwned.mockImplementation(async () => { s.healthy(true); });
    s.time(600_000);
    expect(await s.recover()).toBe(true);
    expect(s.options.startOwned).toHaveBeenCalledTimes(5);
  });

  it('resets the start budget only after sustained verified health', async () => {
    const s = setup();
    s.options.startOwned.mockRejectedValue(new Error('could not start'));
    expect(await s.recover()).toBe(false);
    s.healthy(true);
    s.time(1000);
    expect(await s.recover()).toBe(true);
    s.time(60_999);
    expect(await s.recover()).toBe(true);
    s.healthy(false);
    expect(await s.recover()).toBe(false);
    expect(s.options.startOwned).toHaveBeenCalledTimes(2);
    s.healthy(true);
    expect(await s.recover()).toBe(true);
    s.time(121_000);
    expect(await s.recover()).toBe(true);
    s.healthy(false);
    expect(await s.recover()).toBe(false);
    expect(s.options.startOwned).toHaveBeenCalledTimes(4);
  });

  it('does not report startup success until the runtime identity is verified', async () => {
    const s = setup();
    s.options.isHealthy.mockResolvedValue(false);
    expect(await s.recover()).toBe(false);
    expect(s.events).toEqual(['start', 'stop', 'start', 'stop']);
  });

  it('does not start anything when quitting while a probe is in flight', async () => {
    const s = setup();
    s.options.isHealthy.mockImplementationOnce(async () => { s.quit(); return false; });
    expect(await s.recover()).toBe(false);
    expect(s.events).toEqual([]);
  });

  it('does not spawn a replacement when quitting while the owned child stops', async () => {
    const s = setup();
    s.owned(true);
    s.options.stopOwned.mockImplementation(async () => { s.quit(); });
    expect(await s.recover()).toBe(false);
    expect(s.options.startOwned).not.toHaveBeenCalled();
  });
});
