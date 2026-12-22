import { describe, expect, it } from 'vitest';
import { jittered, pause, withRetry } from '../../src/publish/retry.ts';

type Result = { ok: boolean; transient: boolean };
const transient: Result = { ok: false, transient: true };
const permanent: Result = { ok: false, transient: false };
const done: Result = { ok: true, transient: false };
const isTransient = (result: Result): boolean => result.transient;

function scripted(results: Result[]): { fn: (attempt: number) => Promise<Result>; attempts: number[] } {
  const attempts: number[] = [];
  return {
    attempts,
    fn: async (attempt) => {
      attempts.push(attempt);
      return results[attempts.length - 1] ?? done;
    },
  };
}

describe('withRetry', () => {
  it('tries again after a transient result, numbering the attempts from 1', async () => {
    const { fn, attempts } = scripted([transient, transient, done]);

    expect(await withRetry(fn, isTransient, { delaysMs: [1, 1, 1] })).toEqual(done);
    expect(attempts).toEqual([1, 2, 3]);
  });

  it('makes one attempt more than there are delays, then returns the last result', async () => {
    const { fn, attempts } = scripted([transient, transient, transient, transient, done]);

    expect(await withRetry(fn, isTransient, { delaysMs: [1, 1, 1] })).toEqual(transient);
    expect(attempts).toEqual([1, 2, 3, 4]);
  });

  it('returns a result that is not transient at once', async () => {
    const { fn, attempts } = scripted([permanent, done]);

    expect(await withRetry(fn, isTransient, { delaysMs: [1, 1, 1] })).toEqual(permanent);
    expect(attempts).toEqual([1]);
  });

  it('stops waiting and returns the last result when the signal is aborted', async () => {
    const controller = new AbortController();
    const attempts: number[] = [];
    const retried = withRetry(async (attempt) => {
      attempts.push(attempt);
      queueMicrotask(() => controller.abort());
      return transient;
    }, isTransient, { delaysMs: [60_000], signal: controller.signal });

    expect(await retried).toEqual(transient);
    expect(attempts).toEqual([1]);
  });

  it('waits about 2 s, 8 s and 30 s by default', () => {
    for (const [delay, random] of [[2000, 0], [8000, 0.5], [30_000, 0.999]] as const) {
      const ms = jittered(delay, () => random);
      expect(ms).toBeGreaterThanOrEqual(delay * 0.8);
      expect(ms).toBeLessThanOrEqual(delay * 1.2);
    }
    expect(jittered(2000, () => 0)).toBe(1600);
    expect(jittered(2000, () => 0.5)).toBe(2000);
  });
});

describe('pause', () => {
  it('answers true after the time and false when aborted, before or during the wait', async () => {
    expect(await pause(1)).toBe(true);

    const before = new AbortController();
    before.abort();
    expect(await pause(60_000, before.signal)).toBe(false);

    const during = new AbortController();
    const waiting = pause(60_000, during.signal);
    during.abort();
    expect(await waiting).toBe(false);
  });
});
