/**
 * Preparing an environment (spec sections 4, 6): resolve the needs, install the provider first when
 * the gap needs it (one OS approval, the Mac base's EnvironmentService), supply only the gap, and
 * link the owner's stable bin folder. Equal needs prepared at the same time are supplied once.
 * Nothing here runs unless a project's declared needs leave a gap.
 */
import { randomUUID } from 'node:crypto';
import { m, type LocalizedString } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import { requirementKey, type EnvironmentRequirements } from './requirements.ts';
import { resolve, type Resolution } from './resolver.ts';
import type { EnvironmentJob, EnvironmentService } from './service.ts';
import type { ToolSource } from './source.ts';
import type { EnvironmentStore } from './store.ts';

export interface PrepareSummary {
  matches: Array<{ name: string; source: string; version: string | null }>;
  gap: string[];
  unsatisfiable: string[];
  needsApproval: boolean;
}

export interface PrepareJob {
  id: string;
  owner: string;
  state: 'running' | 'done' | 'failed';
  lines: string[];
  error: LocalizedString | null;
  summary: PrepareSummary | null;
  bin: string | null;
}

export interface EnvironmentManagerDeps {
  sources: ToolSource[];
  store: EnvironmentStore;
  /** The provider's own install and repair (one OS approval); null where there is none. */
  provider: EnvironmentService | null;
  pollMs?: number;
}

const KEEP_LINES = 500;

export function summarize(resolution: Resolution): PrepareSummary {
  return {
    matches: resolution.matches.map((match) => ({ name: match.name, source: match.source, version: match.version })),
    gap: resolution.gap.map((need) => need.name),
    unsatisfiable: resolution.unsatisfiable.map((miss) => miss.need.name),
    needsApproval: resolution.offer?.provider === 'install' || resolution.offer?.provider === 'repair',
  };
}

export class EnvironmentManager {
  private readonly d: EnvironmentManagerDeps;
  /** Supplies in flight by needs: a second owner with the same needs waits for the first. */
  private readonly supplying = new Map<string, Promise<Resolution>>();
  private readonly jobs = new Map<string, PrepareJob>();
  /** Prepares in flight: a collection starts only when there are none, so a key is never taken away before its owner links it. */
  private inFlight = 0;
  private settled: Array<() => void> = [];
  /** The collection asked for (it may still wait for prepares), and the sweep itself once it runs. */
  private collecting: Promise<string[]> | null = null;
  private sweeping: Promise<unknown> | null = null;

  constructor(d: EnvironmentManagerDeps) {
    this.d = d;
  }

  resolve(needs: EnvironmentRequirements): Promise<Resolution> {
    return resolve(needs, this.d.sources);
  }

  /** Prepares `needs` for `owner` (a project's main environment or a task) and returns its stable bin folder. */
  async prepare(owner: string, needs: EnvironmentRequirements, options: { cwd: string; log?: (line: string) => void; signal?: AbortSignal }): Promise<{ bin: string; resolution: Resolution }> {
    // Counted at once: a collection asked for from now on waits for this prepare; one already sweeping finishes first.
    this.inFlight++;
    try {
      while (this.sweeping) await this.sweeping.catch(() => undefined);
      return await this.prepareNow(owner, needs, options);
    } finally {
      if (--this.inFlight === 0) for (const wake of this.settled.splice(0)) wake();
    }
  }

  /**
   * Lets an owner go (a merged or removed task; a deleted project), then collects: the environments
   * nobody uses any more, and what each source keeps for them. Programs and data are never touched.
   */
  async release(owner: string): Promise<string[]> {
    await this.d.store.release(owner);
    return this.collect();
  }

  /** Removes environments no owner uses (now or as its previous generation), once no prepare is in flight. */
  collect(): Promise<string[]> {
    this.collecting ??= (async () => {
      try {
        while (this.inFlight > 0) await new Promise<void>((wake) => this.settled.push(wake));
        // Set in the same step as the check above: a prepare that starts now waits for the sweep.
        const sweep = (async () => {
          const removed = await this.d.store.collect();
          const inUse = this.d.store.targets();
          for (const source of this.d.sources) await source.collect?.(inUse);
          return removed;
        })();
        this.sweeping = sweep;
        return await sweep;
      } finally {
        this.sweeping = null;
        this.collecting = null;
      }
    })();
    return this.collecting;
  }

  private async prepareNow(owner: string, needs: EnvironmentRequirements, options: { cwd: string; log?: (line: string) => void; signal?: AbortSignal }): Promise<{ bin: string; resolution: Resolution }> {
    const key = requirementKey(needs);
    let flight = this.supplying.get(key);
    if (!flight) {
      flight = this.fill(needs, options.log ?? (() => undefined), options.signal ?? new AbortController().signal).finally(() => this.supplying.delete(key));
      this.supplying.set(key, flight);
    }
    const resolution = await flight;
    await this.d.store.materialize(resolution);
    const bin = await this.d.store.link(owner, resolution.key, options.cwd);
    return { bin, resolution };
  }

  private async fill(needs: EnvironmentRequirements, log: (line: string) => void, signal: AbortSignal): Promise<Resolution> {
    let resolution = await this.resolve(needs);
    // Names a source can look up only once installed may ride along an install it needs anyway; alone they never cause one.
    const installFirst = resolution.offer !== null && resolution.offer.provider !== 'ready';
    this.refuseUnsatisfiable(resolution, installFirst);
    if (installFirst && resolution.offer) {
      if (!this.d.provider) throw new DomainError('conflict', m.srv_setup_environment_not_now());
      const job = await this.waitFor(await this.d.provider.start(resolution.offer.provider === 'install' ? 'install' : 'repair'), signal);
      for (const line of job.lines) log(line);
      if (job.state !== 'done') throw new DomainError('conflict', job.error ?? m.srv_setup_environment_declined());
      resolution = await this.resolve(needs);
      this.refuseUnsatisfiable(resolution, false);
    }
    const offer = resolution.offer;
    if (offer) {
      const source = this.d.sources.find((candidate) => candidate.id === offer.source);
      if (!source) throw new DomainError('conflict', m.srv_setup_environment_not_now());
      await source.supply(resolution.gap.filter((need) => offer.covers.includes(need.name)), log, signal);
      resolution = await this.resolve(needs);
      if (resolution.gap.length) throw new DomainError('conflict', m.srv_setup_environment_incomplete_prepare({ tools: resolution.gap.map((need) => need.name).join(', ') }));
    }
    return resolution;
  }

  private refuseUnsatisfiable(resolution: Resolution, allowUnverified: boolean): void {
    const blocking = resolution.unsatisfiable.filter((miss) => !(allowUnverified && miss.reason === 'unverified'));
    if (blocking.length) {
      throw new DomainError('validation_error', m.srv_setup_environment_unsatisfiable({ tools: blocking.map((miss) => miss.need.name).join(', ') }), { unsatisfiable: blocking });
    }
  }

  private async waitFor(job: EnvironmentJob, signal: AbortSignal): Promise<EnvironmentJob> {
    let current = job;
    while (current.state === 'running') {
      if (signal.aborted) throw new DomainError('conflict', m.srv_setup_environment_declined());
      await new Promise((r) => setTimeout(r, this.d.pollMs ?? 1000));
      current = this.d.provider?.job() ?? current;
    }
    return current;
  }

  /** The same prepare in the background, for an agent's tool; one running job per owner. */
  start(owner: string, needs: EnvironmentRequirements, cwd: string): PrepareJob {
    const running = [...this.jobs.values()].find((job) => job.owner === owner && job.state === 'running');
    if (running) return running;
    const job: PrepareJob = { id: randomUUID(), owner, state: 'running', lines: [], error: null, summary: null, bin: null };
    this.jobs.set(job.id, job);
    const log = (line: string) => {
      job.lines.push(line);
      if (job.lines.length > KEEP_LINES) job.lines.splice(0, job.lines.length - KEEP_LINES);
    };
    void this.prepare(owner, needs, { cwd, log }).then(({ bin, resolution }) => {
      job.bin = bin;
      job.summary = summarize(resolution);
      job.state = 'done';
    }, (error: unknown) => {
      job.error = error instanceof DomainError ? (error.message as LocalizedString) : m.srv_setup_environment_not_started({ reason: (error as Error).message });
      job.state = 'failed';
    });
    return job;
  }

  job(id: string): PrepareJob | null {
    return this.jobs.get(id) ?? null;
  }

  /** An owner's stable bin folder, whether or not it is prepared yet. */
  binOf(owner: string): string {
    return this.d.store.binOf(owner);
  }

  /** The stable bin folder of the owner prepared for `cwd`, or null. */
  binForCwd(cwd: string): string | null {
    return this.d.store.binForCwd(cwd);
  }
}
