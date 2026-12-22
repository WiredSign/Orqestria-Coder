import { afterEach, describe, expect, it, vi } from 'vitest';
import { followUpdates } from '../app/updateFollow';
import type { UpdateState } from '../src/client/api';

function state(checkedAt: string | null, enabled = true): UpdateState {
  return { current: '0.5.558', currentLabel: '0.5.558 (abc1234)', enabled, checkedAt, failed: false, latest: null, available: false };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('following the runtime’s update state', () => {
  it('asks again soon until the runtime has looked, then every 15 minutes', async () => {
    vi.useFakeTimers();
    const answers = [state(null), state(null), state('2026-11-02T10:00:00.000Z')];
    const load = vi.fn(async () => answers.shift() ?? state('2026-11-02T10:15:00.000Z'));
    const apply = vi.fn();
    const stop = followUpdates({ load, apply });
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(load).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(load).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(load).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(load).toHaveBeenCalledTimes(4);
    expect(apply).toHaveBeenCalledTimes(4);
    stop();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('does not hurry for a copy that does not look', async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => state(null, false));
    followUpdates({ load, apply: vi.fn() });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('keeps going when the runtime cannot answer', async () => {
    vi.useFakeTimers();
    const load = vi.fn<() => Promise<UpdateState>>().mockRejectedValueOnce(new Error('restarting')).mockResolvedValue(state('2026-11-02T10:00:00.000Z'));
    const apply = vi.fn();
    followUpdates({ load, apply });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(load).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledOnce();
  });
});
