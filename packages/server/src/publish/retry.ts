/**
 * Bounded backoff for transient step failures (design §5.3: network, 5xx, rate limit): about
 * 2 s, 8 s and 30 s, each ±20 %. A permanent failure is returned at once; the person decides.
 */

export const DEFAULT_DELAYS_MS: readonly number[] = [2000, 8000, 30_000];
const JITTER = 0.2;

/**
 * Calls `fn` (attempt 1, 2, …) until its result is not transient, waiting `delaysMs[n - 1]` with
 * jitter before attempt n + 1, so there is one attempt more than there are delays. Returns the last
 * result, transient or not. An aborted `signal` ends the wait and returns the result it followed;
 * it never interrupts `fn` itself.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  isTransient: (result: T) => boolean,
  options: { delaysMs?: readonly number[]; signal?: AbortSignal } = {},
): Promise<T> {
  const delays = options.delaysMs ?? DEFAULT_DELAYS_MS;
  for (let attempt = 1; ; attempt += 1) {
    const result = await fn(attempt);
    const delay = delays[attempt - 1];
    if (!isTransient(result) || delay === undefined) return result;
    if (!(await pause(jittered(delay), options.signal))) return result;
  }
}

/** `delayMs` moved by up to ±20 %, by `random()` in [0, 1). */
export function jittered(delayMs: number, random: () => number = Math.random): number {
  return Math.round(delayMs * (1 - JITTER + 2 * JITTER * random()));
}

/** Waits `ms`; true when the time passed, false when `signal` was aborted before or during the wait. */
export function pause(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
