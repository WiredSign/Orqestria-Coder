import { m } from '@orqestria/i18n';
import { DomainError } from './errors.ts';
import type { ExecutionBackend } from './execution/backend.ts';

/** Runtime-wide admission gate. Turning off first closes admission, then drains owned work. */
export class RuntimePower {
  private readonly active = new Set<{ controller: AbortController; done: Promise<unknown> }>();
  private changing = false;
  onChange: (enabled: boolean) => Promise<void> = async () => {};
  private readonly read: () => boolean;
  private readonly save: (enabled: boolean) => void;
  constructor(read: () => boolean, save: (enabled: boolean) => void) { this.read = read; this.save = save; }
  state(): { enabled: boolean } { return { enabled: this.read() }; }
  assertEnabled(): void {
    if (!this.read()) throw new DomainError('conflict', m.srv_core_power_blocked());
  }
  async set(enabled: boolean): Promise<{ enabled: boolean }> {
    if (this.changing) throw new DomainError('conflict', m.srv_core_power_changing());
    this.changing = true;
    try {
      // Persist before aborting: continuations, other entry points and restarts stay closed.
      this.save(enabled);
      if (!enabled) for (const job of this.active) job.controller.abort();
      await this.onChange(enabled);
      if (!enabled) await Promise.allSettled([...this.active].map(job => job.done));
      return this.state();
    } finally { this.changing = false; }
  }
  backend(inner: ExecutionBackend): ExecutionBackend {
    return { name: inner.name, run: request => {
      if (!this.read()) return Promise.resolve({ ok: false, cancelled: true, timedOut: false, exitCode: null, quota: [], durationMs: 0, log: m.srv_core_power_blocked() });
      return this.run(request.signal, signal => inner.run({ ...request, signal }));
    } };
  }
  async run<T>(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.assertEnabled();
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const job = { controller, done: Promise.resolve() as Promise<unknown> };
    this.active.add(job);
    try { job.done = work(combined); return await job.done as T; }
    finally { this.active.delete(job); }
  }
}
