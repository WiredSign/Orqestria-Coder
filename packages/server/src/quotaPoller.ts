/**
 * Asks Codex and Antigravity for their usage limits, which neither puts in its run output
 * (@orqestria/providers quota.ts): right after each of their runs, and every few minutes while an
 * active agent's engine uses them. Antigravity reports per model group, so it is asked about the
 * models the active agents' engines use there (preferred and fallback), as the CLI lists them now:
 * a family as its newest listed version, and for an engine that names no model the first model the
 * CLI lists, which stands for the CLI's own default. Claude Code reports in its
 * run stream, so it is only pinged once after a reported window's reset time has passed (or on
 * demand from the UI).
 * What comes back goes through the provider monitor like any reported value: shown on the
 * dashboard and used for quota holds.
 */
import { adapters, probeQuota, resolveFamily, type ProviderId, type QuotaObservation } from '@orqestria/providers';
import type { AgentRegistry } from './agents.ts';
import { configuredEngines } from './engines.ts';
import type { ProviderMonitor, QuotaRow } from './providerMonitor.ts';

export type QuotaProbe = (provider: ProviderId, models: string[]) => Promise<QuotaObservation[]>;

/** A CLI's models in its own order: its live list, else the adapter's known ones. */
export type ListedModels = (provider: ProviderId) => Promise<readonly string[]>;

const PROBED: readonly ProviderId[] = ['codex', 'antigravity'];

export class QuotaPoller {
  private readonly monitor: ProviderMonitor;
  private readonly agents: AgentRegistry;
  private readonly probe: QuotaProbe;
  private readonly models: ListedModels;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly afterRunMs: number;
  private readonly inFlight = new Map<ProviderId, Promise<void>>();
  private readonly pingedReset = new Map<ProviderId, number>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private interval: NodeJS.Timeout | null = null;
  private started = false;

  constructor(deps: { monitor: ProviderMonitor; agents: AgentRegistry; cwd: string; probe?: QuotaProbe; models?: ListedModels; now?: () => number; intervalMs?: number; afterRunMs?: number }) {
    this.monitor = deps.monitor;
    this.agents = deps.agents;
    this.probe = deps.probe ?? ((provider, models) => probeQuota(provider, { cwd: deps.cwd, models }));
    this.models = deps.models ?? (async (provider) => adapters[provider].knownModels);
    this.now = deps.now ?? Date.now;
    this.intervalMs = deps.intervalMs ?? 5 * 60_000;
    // Codex has finished writing its session file once the process is gone; a short pause is enough.
    this.afterRunMs = deps.afterRunMs ?? 2000;
    deps.monitor.onRunFinished((provider) => {
      if (this.started && PROBED.includes(provider as ProviderId)) this.later(() => this.poll([provider as ProviderId]), this.afterRunMs);
    });
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.later(() => this.poll(), 5000);
    this.interval = setInterval(() => { this.poll().catch((error: unknown) => console.error('usage limit poll failed', error)); }, this.intervalMs);
    this.interval.unref();
  }

  stop(): void {
    this.started = false;
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /** One round for the given CLIs; a CLI without an active agent is not asked. */
  async poll(providers?: readonly ProviderId[]): Promise<void> {
    const targets = providers ?? [...PROBED, ...(this.needsExpiredPing('claude-code') ? (['claude-code'] as const) : [])];
    await Promise.all(targets.map(async (provider) => {
      const models = await this.modelsOf(provider);
      if (models) await this.pollOne(provider, models);
    }));
    if (this.started && !providers) this.scheduleNextReset('claude-code');
  }

  /** Asks one CLI for its usage limits right now (on demand from the UI) and returns its stored windows. */
  async refresh(provider: ProviderId): Promise<QuotaRow[]> {
    await this.pollOne(provider, await this.modelsOf(provider) ?? (await this.listed(provider)).slice(0, 1));
    return this.monitor.latestQuota(provider);
  }

  private pollOne(provider: ProviderId, models: string[]): Promise<void> {
    const running = this.inFlight.get(provider);
    if (running) return running;
    const job = this.probe(provider, models)
      .then((observations) => this.monitor.recordProbe(observations))
      .catch(() => undefined) // a failed probe leaves the last reported values in place
      .finally(() => this.inFlight.delete(provider));
    this.inFlight.set(provider, job);
    return job;
  }

  /** True once after a reported window's reset time has passed without a newer observation. */
  private needsExpiredPing(provider: ProviderId): boolean {
    if (!this.enginesOn(provider).length) return false;
    const now = this.now();
    const expiredResets = this.monitor.latestQuota(provider)
      .map((q) => ({ reset: q.resetsAt ? Date.parse(q.resetsAt) : NaN, observed: Date.parse(q.observedAt) }))
      .filter((x) => Number.isFinite(x.reset) && x.reset <= now && (!Number.isFinite(x.observed) || x.observed < x.reset))
      .map((x) => x.reset);
    if (!expiredResets.length) return false;
    const latestReset = Math.max(...expiredResets);
    if (latestReset <= (this.pingedReset.get(provider) ?? -Infinity)) return false;
    this.pingedReset.set(provider, latestReset);
    return true;
  }

  /** When a window resets before the next interval tick, wake up right after its reset time. */
  private scheduleNextReset(provider: ProviderId): void {
    if (!this.enginesOn(provider).length) return;
    const now = this.now();
    const upcoming = this.monitor.latestQuota(provider)
      .map((q) => (q.resetsAt ? Date.parse(q.resetsAt) : NaN))
      .filter((r) => Number.isFinite(r) && r > now);
    if (!upcoming.length) return;
    const delay = Math.min(...upcoming) - now + 500;
    if (delay < this.intervalMs) this.later(() => this.poll(), delay);
  }

  /** The active agents' engines on a CLI, each with the same-CLI fallback models of its agent's primary engine. */
  private enginesOn(provider: ProviderId) {
    return this.agents.list().filter((a) => a.active)
      .flatMap((a) => configuredEngines(a).map((engine, i) => ({ engine, fallbackModels: i === 0 ? a.fallbackModels : [] })))
      .filter(({ engine }) => engine.provider === provider);
  }

  /** What the CLI lists now; a list that cannot be read names nothing. */
  private listed(provider: ProviderId): Promise<readonly string[]> {
    return this.models(provider).catch(() => []);
  }

  /**
   * The models the active agents' engines on a CLI use, as the CLI lists them now (a family as its
   * newest version, an engine without a model as the first listed one), or null when no active agent
   * has an engine on it.
   */
  private async modelsOf(provider: ProviderId): Promise<string[] | null> {
    const on = this.enginesOn(provider);
    if (!on.length) return null;
    const listed = await this.listed(provider);
    const models = on.flatMap(({ engine, fallbackModels }) => [engine.model ?? listed[0], ...fallbackModels]);
    return [...new Set(models.filter((m): m is string => !!m).map((m) => resolveFamily(provider, m, listed) ?? m))];
  }

  private later(fn: () => Promise<void>, ms: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn().catch((error: unknown) => console.error('usage limit poll failed', error));
    }, ms);
    timer.unref();
    this.timers.add(timer);
  }
}
