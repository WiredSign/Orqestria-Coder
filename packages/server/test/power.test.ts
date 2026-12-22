import { expect, it, vi } from 'vitest';
import { RuntimePower } from '../src/power.ts';
import type { ExecutionBackend, ExecutionRequest } from '../src/execution/backend.ts';

it('aborts an active agent, blocks new work, persists off and never replays on enable', async () => {
  let enabled = true;
  const save = vi.fn((value: boolean) => { enabled = value; });
  const power = new RuntimePower(() => enabled, save);
  let runningSignal: AbortSignal | undefined;
  const run = vi.fn(async (request: ExecutionRequest) => {
    runningSignal = request.signal;
    await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }));
    return { ok: false, cancelled: true, timedOut: false, exitCode: null, quota: [], durationMs: 0, log: '' };
  });
  const backend = power.backend({ name: 'scripted', run } as ExecutionBackend);
  const request = { signal: new AbortController().signal } as ExecutionRequest;
  const pending = backend.run(request);
  await power.set(false);
  expect(runningSignal?.aborted).toBe(true);
  await pending;
  expect(save).toHaveBeenCalledWith(false);
  const blocked = await backend.run(request);
  expect(blocked.cancelled).toBe(true);
  expect(run).toHaveBeenCalledTimes(1);
  await power.set(true);
  expect(run).toHaveBeenCalledTimes(1);
  expect(power.state()).toEqual({ enabled: true });
});
it('starts off from saved state, rejects new operations and propagates caller cancellation', async () => {
  let enabled = false;
  const power = new RuntimePower(() => enabled, value => { enabled = value; });
  expect(() => power.assertEnabled()).toThrow();
  await power.set(true);
  const caller = new AbortController();
  let signal: AbortSignal | undefined;
  const work = power.run(caller.signal, async combined => { signal = combined; await new Promise<void>(resolve => combined.addEventListener('abort', () => resolve(), { once: true })); });
  caller.abort(); await work;
  expect(signal?.aborted).toBe(true);
});
