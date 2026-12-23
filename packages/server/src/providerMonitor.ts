/**
 * Central provider scheduling state (MASTER-PRD "Central concurrency and provider quota
 * scheduling"; ENGINEERING.md provider contract):
 *
 * - Quota observations are stored exactly as the CLIs reported them: Claude Code in its run
 *   stream, Codex and Antigravity when asked outside a run (quotaPoller.ts). A provider is held
 *   while a reported window is rejected or at/above the hold percentage until its reset time,
 *   or for a cooldown after a rate-limit / quota error.
 *   Quota belongs to the provider account, so every agent on that provider is held.
 * - A provider whose runs end three times in a row with output that does not parse is marked
 *   degraded for 15 minutes, then gets another chance.
 * - Agent processes per provider are limited across all projects. While the machine is busy
 *   (systemLoad.ts), fewer run in total, across all providers; the rest wait for a slot.
 * - A person can pause a provider by hand; it stays paused, across restarts, until they resume it.
 * - A CLI is held for its update only while nothing of it runs (holdForUpdate). It stays available,
 *   so work does not move to another CLI: new runs and calls outside slots (use) wait for the release.
 *
 * Holds and degraded marks live in memory; quota holds are recomputed from the stored
 * observations after a restart. When a hold or mark ends, listeners are told (the orchestrator
 * resumes runs that were blocked waiting for it).
 */
import type { ProviderId, QuotaObservation } from '@orqestria/providers';
import { m } from '@orqestria/i18n';
import type { ExecutionBackend, ExecutionResult } from './execution/backend.ts';
import { type Db } from './db.ts';
import type { EventStore } from './events.ts';
import type { SettingsStore } from './settings.ts';
import type { SystemLoadMonitor } from './systemLoad.ts';

export const PROVIDERS: readonly ProviderId[] = ['claude-code', 'codex', 'antigravity'];
export const QUOTA_FRESH_MS = 5 * 60_000;
const DEGRADE_AFTER = 3;
const DEGRADED_MS = 15 * 60_000;

/** Why a CLI runs in frugal mode (docs/superpowers/specs/2026-12-12-frugal-mode-design.md). */
export type FrugalReason = 'small_plan' | 'fast_burn';
export interface Frugal { reason: FrugalReason; plan: string | null }

/** The plans each CLI names for its smallest subscriptions (machine text from the CLI). */
const SMALL_PLANS: Partial<Record<string, ReadonlySet<string>>> = {
  'claude-code': new Set(['free', 'pro']),
  codex: new Set(['free', 'go', 'plus']),
};
/** A window is judged once this share of it is used and this share of its time has gone. */
const BURN_MIN_USED = 25;
const BURN_MIN_ELAPSED = 0.1;

/** A window's length from the name its CLI gives it: "primary (10080 min)", "five_hour", "Gemini weekly". */
function windowMs(name: string): number | null {
  const minutes = /\((\d+) min\)$/.exec(name); // keyword-ok: Codex window names
  if (minutes) return Number(minutes[1]) * 60_000;
  if (/^five_hour$|\b5h$/.test(name)) return 5 * 3_600_000; // keyword-ok: Claude and Antigravity window names
  if (/^seven_day|\bweekly$/.test(name)) return 7 * 86_400_000; // keyword-ok: Claude and Antigravity window names
  return null;
}

export interface QuotaRow {
  provider: string;
  window: string;
  usedPercent: number | null;
  status: string | null;
  resetsAt: string | null;
  source: string;
  observedAt: string;
}

export interface ProviderStatus {
  provider: string;
  held: { until: string; reason: string } | null;
  /** Paused by hand (setPaused): no end of its own, it waits for the person to resume it. */
  paused: boolean;
  /** The person marked a subscription for it ('subscription.<provider>'); only the header's quota strip acts on it. */
  subscribed: boolean;
  degraded: { until: string; failures: number; lastError: string } | null;
  /** A reported window is at or above the soft limit: other providers are preferred. */
  softLimited: boolean;
  running: number;
  waiting: number;
  limit: number;
  quota: QuotaRow[];
  advisoryQuota: { freshness: 'measured' | 'stale' | 'unknown'; observedAt: string | null; source: string | null; effectiveConcurrency: number };
}

interface Slot {
  running: number;
  waiters: Array<() => void>;
  /** Background work holding one of the slots, asked to give it up when real work has to wait. */
  yielders: Set<() => void>;
}

export class ProviderMonitor {
  private readonly db: Db;
  private readonly events: EventStore;
  private readonly settings: SettingsStore;
  private readonly clock: () => number;
  /** The monitor's time (tests set it), for readers that judge its windows. */
  now(): number { return this.clock(); }
  private readonly cooldownMs: number;
  private readonly load: SystemLoadMonitor | undefined;
  private readonly errorHolds = new Map<string, { until: number; reason: string }>();
  private readonly failures = new Map<string, { count: number; lastError: string }>();
  private readonly degradedUntil = new Map<string, number>();
  private readonly slots = new Map<string, Slot>();
  private readonly listeners: Array<(provider: string) => void> = [];
  private readonly finishedListeners: Array<(provider: string) => void> = [];
  private readonly plans = new Map<string, string>();
  /** CLIs held for their update (holdForUpdate): new work waits, nothing moves off them. */
  private readonly updating = new Set<string>();
  /** Calls running outside agent slots (use), per CLI. */
  private readonly uses = new Map<string, number>();
  /** Calls outside agent slots waiting for an update to end. */
  private useWaiters: Array<() => void> = [];
  /** Background work waiting for a slot it may take (acquireWhenFree); never counted as waiting work. */
  private backgroundWaiters: Array<() => void> = [];
  /** The providers held or degraded when the timer was last set and not released since. */
  private readonly watched = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(deps: { db: Db; events: EventStore; settings: SettingsStore; load?: SystemLoadMonitor; now?: () => number; cooldownMs?: number }) {
    this.db = deps.db;
    this.events = deps.events;
    this.settings = deps.settings;
    this.load = deps.load;
    this.clock = deps.now ?? Date.now;
    this.cooldownMs = deps.cooldownMs ?? 10 * 60_000;
    // The load changed (or its thresholds did): agents waiting for it check again.
    deps.load?.onSample(() => this.wakeWaiters());
    this.schedule();
  }

  onRelease(listener: (provider: string) => void): void {
    this.listeners.push(listener);
  }

  /** Called after every agent run, cancelled ones included (they may have used quota too). */
  onRunFinished(listener: (provider: string) => void): void {
    this.finishedListeners.push(listener);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // ------------------------------------------------------------------ quota

  /** Stores observations (call inside the transaction that finishes the execution). */
  recordQuota(observations: QuotaObservation[], executionId: string | null): void {
    for (const o of observations) {
      if (o.plan) this.plans.set(o.provider, o.plan);
      this.db.prepare(`
        INSERT INTO provider_quota_observations (provider, window, used_percent, status, resets_at, source, observed_at, execution_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(o.provider, o.window, o.usedPercent ?? null, o.status ?? null, o.resetsAt ?? null, o.source, o.observedAt, executionId);
    }
    if (observations.length) { this.schedule(); this.wakeWaiters(); }
  }

  /**
   * Stores values read outside a run (quotaPoller.ts). An unchanged value only gets its time
   * refreshed, so asking every few minutes does not pile up identical rows; a report older than
   * the stored one (a session file read again) is ignored.
   */
  recordProbe(observations: QuotaObservation[]): void {
    const fresh: QuotaObservation[] = [];
    for (const o of observations) {
      if (o.plan) this.plans.set(o.provider, o.plan);
      const last = this.db.prepare(`
        SELECT id, used_percent, status, resets_at, source, observed_at FROM provider_quota_observations
        WHERE provider = ? AND window = ? ORDER BY id DESC LIMIT 1
      `).get(o.provider, o.window) as { id: number; used_percent: number | null; status: string | null; resets_at: string | null; source: string; observed_at: string } | undefined;
      if (last && Date.parse(o.observedAt) <= Date.parse(last.observed_at)) continue;
      const same = last && last.used_percent === (o.usedPercent ?? null) && last.status === (o.status ?? null)
        && last.resets_at === (o.resetsAt ?? null) && last.source === o.source;
      if (same) this.db.prepare('UPDATE provider_quota_observations SET observed_at = ? WHERE id = ?').run(o.observedAt, last.id);
      else fresh.push(o);
    }
    this.recordQuota(fresh, null);
    this.wakeWaiters();
  }

  /** The latest observation per provider and window. */
  latestQuota(provider?: string): QuotaRow[] {
    const rows = this.db.prepare(`
      SELECT q.* FROM provider_quota_observations q
      JOIN (SELECT provider, window, MAX(id) AS id FROM provider_quota_observations GROUP BY provider, window) l ON l.id = q.id
      WHERE (? IS NULL OR q.provider = ?)
      ORDER BY q.provider, q.window
    `).all(provider ?? null, provider ?? null) as Array<{ provider: string; window: string; used_percent: number | null; status: string | null; resets_at: string | null; source: string; observed_at: string }>;
    return rows.map((r) => ({ provider: r.provider, window: r.window, usedPercent: r.used_percent, status: r.status, resetsAt: r.resets_at, source: r.source, observedAt: r.observed_at }));
  }

  /** Why a provider must not be scheduled now, and until when; null when it may run. */
  hold(provider: string): { until: string; reason: string } | null {
    const t = this.clock();
    const holdPercent = this.settings.get('quota.holdPercent');
    let best: { until: number; reason: string } | null = null;
    for (const q of this.latestQuota(provider)) {
      const reset = q.resetsAt ? Date.parse(q.resetsAt) : NaN;
      if (!Number.isFinite(reset) || reset <= t) continue;
      const full = q.status === 'rejected' || q.status === 'rate_limited' || q.status === 'quota_exhausted' || (q.usedPercent !== null && q.usedPercent >= holdPercent);
      if (full && (!best || reset > best.until)) {
        const reason = q.status === 'rate_limited'
          ? 'rate limited (reported by the CLI)'
          : q.status === 'quota_exhausted'
            ? 'quota exhausted (reported by the CLI)'
            : q.status === 'rejected'
              ? `${q.window} limit reached (reported by the CLI)`
              : `${q.window} window at ${q.usedPercent}% (hold at ${holdPercent}%)`;
        best = { until: reset, reason };
      }
    }
    const error = this.errorHolds.get(provider);
    if (error && error.until > t && (!best || error.until > best.until)) best = error;
    return best ? { until: new Date(best.until).toISOString(), reason: best.reason } : null;
  }

  /** The plan the CLI last named beside its limits (Codex); kept in memory, read again by the next report. */
  plan(provider: string): string | null {
    return this.plans.get(provider) ?? null;
  }

  /**
   * Whether the CLI should save its strongest model: its plan is a small one, or a reported window is
   * on pace to run out before it resets (used share above elapsed share, once both say something).
   * `plan` is what the CLI's sign-in check reported (Claude); else the one it named beside its limits.
   */
  frugal(provider: string, plan?: string | null): Frugal | null {
    const named = plan ?? this.plan(provider);
    if (named && SMALL_PLANS[provider]?.has(named)) return { reason: 'small_plan', plan: named };
    const t = this.clock();
    const burning = this.latestQuota(provider).some((q) => {
      const length = windowMs(q.window);
      const reset = q.resetsAt ? Date.parse(q.resetsAt) : NaN;
      if (!length || q.usedPercent === null || !Number.isFinite(reset) || reset <= t) return false;
      const elapsed = Math.min(1, Math.max(0, 1 - (reset - t) / length));
      return q.usedPercent >= BURN_MIN_USED && elapsed >= BURN_MIN_ELAPSED && q.usedPercent / 100 > elapsed;
    });
    return burning ? { reason: 'fast_burn', plan: named } : null;
  }

  softLimited(provider: string): boolean {
    const soft = this.settings.get('quota.softPercent');
    const t = this.clock();
    return this.latestQuota(provider).some((q) => q.usedPercent !== null && q.usedPercent >= soft && (!q.resetsAt || Date.parse(q.resetsAt) > t));
  }

  /**
   * Observations older than five minutes authorize parallel starts only while every window that still runs was
   * last seen below the soft limit: a reading comes with a run's start, so long runs would otherwise hold back all
   * others. Anything high or unknown starts one at a time. Holds deliberately keep their existing reset/recovery
   * semantics even when the report is stale.
   */
  quotaFreshness(provider: string): ProviderStatus['advisoryQuota'] {
    const rows = this.latestQuota(provider);
    const t = this.clock();
    const fresh = rows.filter(q => Number.isFinite(Date.parse(q.observedAt)) && Date.parse(q.observedAt) <= t
      && t - Date.parse(q.observedAt) <= QUOTA_FRESH_MS && (!q.resetsAt || Date.parse(q.resetsAt) > t)
      && (q.usedPercent !== null || q.status !== null));
    const soft = this.settings.get('quota.softPercent');
    const current = rows.filter(q => q.resetsAt && Date.parse(q.resetsAt) > t);
    const knownLow = current.length > 0 && current.every(q => q.usedPercent !== null && q.usedPercent < soft);
    const latest = [...rows].sort((a,b) => b.observedAt.localeCompare(a.observedAt))[0];
    return { freshness: fresh.length ? 'measured' : rows.length ? 'stale' : 'unknown',
      observedAt: latest?.observedAt ?? null, source: latest?.source ?? null,
      effectiveConcurrency: fresh.length || knownLow ? this.settings.get('providers.maxConcurrent') : 1 };
  }

  // ------------------------------------------------------------------ health

  degraded(provider: string): { until: string; failures: number; lastError: string } | null {
    const until = this.degradedUntil.get(provider) ?? 0;
    if (until <= this.clock()) return null;
    const f = this.failures.get(provider);
    return { until: new Date(until).toISOString(), failures: f?.count ?? DEGRADE_AFTER, lastError: f?.lastError ?? 'invalid_output' };
  }

  isAvailable(provider: string): boolean {
    return !this.paused(provider) && !this.hold(provider) && !this.degraded(provider);
  }

  /** Final admission check, including utility calls and changes since engine selection.
   * Already admitted work finishes; this neither acquires a second slot nor aborts it.
   * Every run counts as use of its CLI, so work that took no slot waits for an update too. */
  backend(inner: ExecutionBackend): ExecutionBackend {
    return { name: inner.name, run: async (request) => {
      const provider = request.agent.provider;
      const unavailable = (): ExecutionResult => ({ ok: false, processStarted: false, cancelled: false, timedOut: false,
        exitCode: null, quota: [], durationMs: 0, errorClass: 'provider_unavailable',
        log: m.srv_core_provider_dispatch_unavailable({ provider }) });
      if (!this.isAvailable(provider)) return unavailable();
      let release: () => void;
      try { release = await this.use(provider, request.signal); } catch {
        return { ok: false, processStarted: false, cancelled: true, timedOut: false, exitCode: null, quota: [], durationMs: 0, log: '' };
      }
      // A pause, quota hold or degraded mark that came during an update still keeps the run off the CLI.
      if (!this.isAvailable(provider)) { release(); return unavailable(); }
      try { return await inner.run(request); } finally { release(); }
    } };
  }

  // ------------------------------------------------------------------ update hold

  /**
   * Holds the CLI for its update; the returned function ends the hold (once, however often it is
   * called). Null while anything of this CLI runs, or it is held already. While held the CLI stays
   * available, so no work moves to another CLI: new runs and calls wait for the release instead.
   * Runs queued for it also keep background work (tryAcquire) off the other CLIs until then.
   */
  holdForUpdate(provider: ProviderId): (() => void) | null {
    if (this.updating.has(provider) || (this.slots.get(provider)?.running ?? 0) > 0 || (this.uses.get(provider) ?? 0) > 0) return null;
    this.updating.add(provider);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.updating.delete(provider);
      this.wakeWaiters();
    };
  }

  /** Whether the CLI is held for its update now. */
  heldForUpdate(provider: ProviderId): boolean {
    return this.updating.has(provider);
  }

  /**
   * A CLI call outside agent slots (a listing, a quota check, a live voice session); the returned
   * function ends it (once). Waits while the CLI is held for its update; rejects when `signal` aborts.
   */
  async use(provider: ProviderId, signal?: AbortSignal): Promise<() => void> {
    while (this.updating.has(provider)) {
      if (signal?.aborted) throw new Error('aborted while waiting for a CLI update');
      await new Promise<void>((resolve) => {
        const wake = () => {
          signal?.removeEventListener('abort', wake);
          resolve();
        };
        this.useWaiters.push(wake);
        signal?.addEventListener('abort', wake, { once: true });
      });
    }
    if (signal?.aborted) throw new Error('aborted while waiting for a CLI update');
    this.uses.set(provider, (this.uses.get(provider) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.uses.get(provider) ?? 1) - 1;
      if (left > 0) this.uses.set(provider, left); else this.uses.delete(provider);
    };
  }

  // ------------------------------------------------------------------ manual pause

  /** A person paused the CLI by hand: nothing new starts on it, whatever its quota says. Kept across restarts. */
  paused(provider: string): boolean {
    return (PROVIDERS as readonly string[]).includes(provider) && this.settings.get(`pause.${provider as ProviderId}`);
  }

  /**
   * Pauses or resumes a CLI. Runs already going finish; a resumed CLI that can run is released like
   * the end of a hold, so the work that waited for it goes on.
   */
  setPaused(provider: ProviderId, paused: boolean, actor: string): void {
    if (this.paused(provider) === paused) return;
    this.settings.update({ [`pause.${provider}`]: paused }, actor);
    if (paused) {
      this.events.append({ projectId: null, type: 'provider.paused', payload: { provider }, actor });
      return;
    }
    this.wakeWaiters();
    if (!this.isAvailable(provider)) { this.schedule(); return; }
    this.watched.delete(provider);
    this.events.append({ projectId: null, type: 'provider.released', payload: { provider }, actor });
    this.notifyRelease(provider);
  }

  /** Each listener on its own: one that throws must not keep the others (the waiting work) from hearing it. */
  private notifyRelease(provider: string): void {
    for (const listener of this.listeners) {
      try { listener(provider); } catch (error) { console.error('provider release listener failed', error); }
    }
  }

  /** Feeds the outcome of one execution into holds and the degraded detector. */
  recordOutcome(provider: string, outcome: { ok: boolean; cancelled?: boolean; errorClass?: string | undefined }, actor: string): void {
    for (const listener of this.finishedListeners) listener(provider);
    // Admission refusals are not CLI failures and must not extend a hold or degrade the provider.
    if (outcome.cancelled || outcome.errorClass === 'licence' || outcome.errorClass === 'provider_unavailable') return;
    if (outcome.ok) {
      const wasDegraded = this.degraded(provider);
      this.failures.delete(provider);
      if (wasDegraded) {
        this.degradedUntil.delete(provider);
        this.events.append({ projectId: null, type: 'provider.recovered', payload: { provider }, actor });
      }
      return;
    }
    if (outcome.errorClass === 'rate_limited' || outcome.errorClass === 'quota_exhausted') {
      const t = this.clock();
      const holdPercent = this.settings.get('quota.holdPercent');
      const latest = this.latestQuota(provider);
      const fullResets = latest
        .filter((q) => q.status === 'rejected' || q.status === 'rate_limited' || q.status === 'quota_exhausted' || (q.usedPercent !== null && q.usedPercent >= holdPercent))
        .map((q) => (q.resetsAt ? Date.parse(q.resetsAt) : NaN))
        .filter((r) => Number.isFinite(r) && r > t);
      let until: number;
      if (fullResets.length) {
        until = Math.max(...fullResets);
      } else {
        const expired = latest.filter((q) => q.resetsAt && Date.parse(q.resetsAt) <= t);
        // Only a window near its end can explain the limit; a far-from-full one (Codex reporting
        // its weekly window at 23% while a 429 comes back) keeps its reading, and the limit gets
        // a short hold of its own instead of waiting for that window's reset.
        const soft = this.settings.get('quota.softPercent');
        const live = latest
          .map((q) => ({ q, reset: q.resetsAt ? Date.parse(q.resetsAt) : NaN }))
          .filter((x) => Number.isFinite(x.reset) && x.reset > t && (x.q.usedPercent === null || x.q.usedPercent >= soft))
          .sort((a, b) => a.reset - b.reset);
        const target = expired[0] ?? live[0]?.q;
        until = !expired.length && live[0] ? live[0].reset : t + this.cooldownMs;
        this.recordQuota([{
          provider: provider as ProviderId,
          window: target?.window ?? (provider === 'claude-code' ? 'five_hour' : 'rate_limit'),
          usedPercent: 100,
          status: outcome.errorClass,
          resetsAt: new Date(until).toISOString(),
          source: target?.source ?? `${provider} ${outcome.errorClass}`,
          observedAt: new Date(t).toISOString(),
        }], null);
      }
      this.errorHolds.set(provider, { until, reason: outcome.errorClass === 'rate_limited' ? 'rate limited (reported by the CLI)' : 'quota exhausted (reported by the CLI)' });
      this.events.append({ projectId: null, type: 'provider.held', payload: { provider, until: new Date(until).toISOString(), reason: outcome.errorClass }, actor });
      this.schedule();
      return;
    }
    if (outcome.errorClass === 'invalid_output') {
      const f = this.failures.get(provider) ?? { count: 0, lastError: '' };
      f.count += 1;
      f.lastError = outcome.errorClass;
      this.failures.set(provider, f);
      if (f.count >= DEGRADE_AFTER && !this.degraded(provider)) {
        const until = this.clock() + DEGRADED_MS;
        this.degradedUntil.set(provider, until);
        this.events.append({ projectId: null, type: 'provider.degraded', payload: { provider, failures: f.count, until: new Date(until).toISOString() }, actor });
        this.schedule();
      }
    }
  }

  // ------------------------------------------------------------------ concurrency

  /**
   * Waits for a process slot for this provider; the returned function frees it. While the machine
   * is busy, a slot is also free only below the busy maximum of processes across all providers.
   * While the CLI is held for its update the run waits, even with `returnIfUnavailable`: it stays available.
   */
  async acquire(provider: string, signal: AbortSignal): Promise<() => void>;
  async acquire(provider: string, signal: AbortSignal, options: { returnIfUnavailable: true }): Promise<(() => void) | null>;
  async acquire(provider: string, signal: AbortSignal, options?: { returnIfUnavailable: true }): Promise<(() => void) | null> {
    const slot = this.slots.get(provider) ?? { running: 0, waiters: [], yielders: new Set() };
    this.slots.set(provider, slot);
    while (slot.running >= this.quotaFreshness(provider).effectiveConcurrency || !this.isAvailable(provider) || this.loadLimited() || this.updating.has(provider)) {
      if (signal.aborted) throw new Error('aborted while waiting for a provider slot');
      // Chat persists provider waits so they can be shown, cancelled and resumed after restart.
      if (options?.returnIfUnavailable && !this.isAvailable(provider)) return null;
      this.giveWay(slot);
      await new Promise<void>((resolve) => {
        const wake = () => {
          signal.removeEventListener('abort', wake);
          resolve();
        };
        slot.waiters.push(wake);
        signal.addEventListener('abort', wake, { once: true });
      });
    }
    if (signal.aborted) throw new Error('aborted while waiting for a provider slot');
    slot.running += 1;
    return this.releaseOf(slot);
  }

  /**
   * A slot of its own, or the host's slot once `loan` fires: a nested expert runs in its lead's slot only while that lead
   * waits on it, so the lead and its experts never run more processes than their slots.
   */
  async acquireOrBorrow(provider: string, loan: AbortSignal, signal: AbortSignal): Promise<() => void> {
    if (loan.aborted) return () => undefined;
    try {
      return await this.acquire(provider, AbortSignal.any([signal, loan]));
    } catch (error) {
      if (signal.aborted || !loan.aborted) throw error;
      return () => undefined;
    }
  }

  /**
   * A slot at once, or null: for background work that must never keep a run waiting. Nothing is
   * handed out while any agent waits for a slot, the machine is busy or the CLI is held for its update, nor when it would leave
   * fewer than `leaveFree` of this provider's slots free. A provider with one slot (a setting of 1,
   * or no fresh quota reading) hands it out only while nothing runs on it. `onYield` is called once
   * when real work has to wait for this provider; the job then stops and frees the slot, as with `acquire`.
   */
  tryAcquire(provider: string, options: { leaveFree: number; onYield?: () => void }): (() => void) | null {
    for (const other of this.slots.values()) if (other.waiters.length) return null;
    if (this.load?.overloaded().length) return null;
    const slot = this.slots.get(provider) ?? { running: 0, waiters: [], yielders: new Set() };
    const limit = this.quotaFreshness(provider).effectiveConcurrency;
    if (!this.isAvailable(provider) || this.updating.has(provider) || slot.running + 1 + Math.min(options.leaveFree, limit - 1) > limit) return null;
    this.slots.set(provider, slot);
    slot.running += 1;
    const release = this.releaseOf(slot);
    const { onYield } = options;
    if (!onYield) return release;
    const yielder = () => onYield();
    slot.yielders.add(yielder);
    return () => {
      slot.yielders.delete(yielder);
      release();
    };
  }

  /**
   * `tryAcquire` that waits: it asks again whenever a slot frees, a quota reading arrives or the load changes, until
   * `signal` aborts (null). The wait is not waiting work: it holds no run back and asks no background work to yield.
   * null at once while the provider is paused, held or degraded: that can last days, and the caller says so instead.
   */
  async acquireWhenFree(provider: string, options: { leaveFree: number; onYield?: () => void; signal: AbortSignal }): Promise<(() => void) | null> {
    const { signal } = options;
    for (;;) {
      if (signal.aborted || !this.isAvailable(provider)) return null;
      const release = this.tryAcquire(provider, options);
      if (release) return release;
      await new Promise<void>((resolve) => {
        const wake = () => {
          signal.removeEventListener('abort', wake);
          resolve();
        };
        this.backgroundWaiters.push(wake);
        signal.addEventListener('abort', wake, { once: true });
      });
    }
  }

  /** Asks the background work on these slots to stop, each once: real work is about to wait. */
  private giveWay(slot: Slot): void {
    const yielders = [...slot.yielders];
    slot.yielders.clear();
    for (const yielder of yielders) yielder();
  }

  /** Frees the slot just taken (once, however often it is called). */
  private releaseOf(slot: Slot): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      slot.running -= 1;
      // Under load the freed slot may belong to a waiter of another provider: all check again, in order.
      this.wakeWaiters();
    };
  }

  /** Agent processes across all providers, and whether the busy machine holds new ones back. */
  agentSlots(): { running: number; waiting: number; maxWhenBusy: number; limited: boolean } {
    let running = 0;
    let waiting = 0;
    for (const slot of this.slots.values()) {
      running += slot.running;
      waiting += slot.waiters.length;
    }
    return { running, waiting, maxWhenBusy: this.settings.get('load.maxAgentsWhenBusy'), limited: this.loadLimited() };
  }

  private loadLimited(): boolean {
    if (!this.load?.overloaded().length) return false;
    let running = 0;
    for (const slot of this.slots.values()) running += slot.running;
    return running >= this.settings.get('load.maxAgentsWhenBusy');
  }

  private wakeWaiters(): void {
    for (const slot of this.slots.values()) for (const wake of slot.waiters.splice(0)) wake();
    for (const wake of this.useWaiters.splice(0)) wake();
    // After the runs that wait: they take the freed slot first.
    for (const wake of this.backgroundWaiters.splice(0)) wake();
  }

  /**
   * Agent runs and the token usage the CLIs reported, per provider and UTC day. Runs whose CLI
   * reported no usage are counted separately, never estimated.
   */
  usage(days: number): Array<{ provider: string; day: string; runs: number; succeeded: number; failed: number; reported: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsd: number; durationMs: number }> {
    const since = new Date(this.clock() - days * 86_400_000).toISOString().slice(0, 10);
    return this.db.prepare(`
      WITH recorded_runs AS (
        SELECT provider, state, usage, started_at,
          (julianday(finished_at) - julianday(started_at)) * 86400000 AS duration_ms
        FROM executions
        UNION ALL
        SELECT provider, state, NULLIF(usage, 'null') AS usage, created_at AS started_at, duration_ms
        FROM moodboard_job_attempts WHERE state != 'running' AND finished_at IS NOT NULL
      )
      SELECT provider, substr(started_at, 1, 10) AS day, count(*) AS runs,
        sum(state = 'succeeded') AS succeeded, sum(state = 'failed') AS failed,
        sum(usage IS NOT NULL) AS reported,
        COALESCE(sum(json_extract(usage, '$.inputTokens')), 0) AS inputTokens,
        COALESCE(sum(json_extract(usage, '$.outputTokens')), 0) AS outputTokens,
        COALESCE(sum(json_extract(usage, '$.cacheReadTokens')), 0) AS cacheReadTokens,
        COALESCE(sum(json_extract(usage, '$.costUsd')), 0) AS costUsd,
        COALESCE(sum(duration_ms), 0) AS durationMs
      FROM recorded_runs WHERE substr(started_at, 1, 10) >= ?
      GROUP BY provider, day ORDER BY day, provider
    `).all(since) as Array<{ provider: string; day: string; runs: number; succeeded: number; failed: number; reported: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsd: number; durationMs: number }>;
  }

  status(): ProviderStatus[] {
    return PROVIDERS.map((provider) => {
      const slot = this.slots.get(provider);
      return {
        provider,
        held: this.hold(provider),
        paused: this.paused(provider),
        subscribed: this.settings.get(`subscription.${provider}`),
        degraded: this.degraded(provider),
        softLimited: this.softLimited(provider),
        running: slot?.running ?? 0,
        waiting: slot?.waiters.length ?? 0,
        limit: this.settings.get('providers.maxConcurrent'),
        quota: this.latestQuota(provider),
        advisoryQuota: this.quotaFreshness(provider),
      };
    });
  }

  /**
   * One timer for the earliest end of any hold or degraded mark. When it fires, every provider that
   * was held or degraded and can run now is released, not only the one it was set for: two holds
   * that end a few milliseconds apart are both told, and work waiting only for the second goes on.
   */
  private schedule(): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const t = this.clock();
    const ends: number[] = [];
    for (const provider of PROVIDERS) {
      const h = this.hold(provider);
      if (h) ends.push(Date.parse(h.until));
      const d = this.degradedUntil.get(provider);
      if (d && d > t) ends.push(d);
      if (h || (d && d > t)) this.watched.add(provider);
    }
    if (!this.watched.size) return;
    // A provider watched before that can run already (a newer report ended its hold early) is released at once.
    const next = [...this.watched].some((provider) => this.isAvailable(provider)) ? t : Math.min(...ends);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopped) return;
      // A throw out of this timer would end the runtime and leave the remaining holds without a timer.
      try {
        for (const provider of PROVIDERS) {
          if (!this.watched.has(provider) || !this.isAvailable(provider)) continue;
          this.watched.delete(provider);
          this.events.append({ projectId: null, type: 'provider.released', payload: { provider }, actor: 'scheduler' });
          this.wakeWaiters();
          this.notifyRelease(provider);
        }
      } catch (error) {
        console.error('releasing held CLIs failed', error);
      }
      this.schedule();
    }, Math.min(Math.max(next - t + 50, 50), 2 ** 31 - 1));
    this.timer.unref();
  }
}
