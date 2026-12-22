/**
 * Provider health from the CLI probes (installation, version, auth), and the models each CLI
 * offers. Neither consumes model quota. Results are cached because each one spawns processes.
 */
import { m } from '@orqestria/i18n';
import { adapters, familiesOf, listModels, probe, type ModelList, type ProbeResult, type ProviderId } from '@orqestria/providers';
import { DomainError } from './errors.ts';

export interface ProviderHealth extends ProbeResult {
  checkedAt: string;
  /** Quota is only shown when a CLI reported it during a run; probes never invent it. */
  quota: 'unknown';
}

export interface ProviderModels extends ModelList {
  checkedAt: string;
  /** Time of the last successful live observation, retained through failed refreshes. */
  observedAt?: string;
}

/**
 * A CLI as the pages show it (the topbar, Dashboard, System): installed and not known to be signed
 * out, or what keeps it from running; null before the first probe ended.
 */
export type CliReadiness = 'ok' | 'not_installed' | 'not_signed_in' | 'check_failed';

export function cliReadiness(health: ProviderHealth[] | null, provider: string): CliReadiness | null {
  const found = health?.find((h) => h.provider === provider);
  if (!found) return null;
  if (!found.installed) return 'not_installed';
  if (found.auth.state === 'error') return 'check_failed';
  return found.auth.state === 'logged_out' ? 'not_signed_in' : 'ok';
}

/** What keeps a CLI from running by its probe, as the engine gate reads it (EngineGate.blockOf). */
function blocks(health: ProviderHealth): boolean {
  return !health.installed || health.auth.state === 'logged_out' || health.auth.state === 'error';
}

/** A sign-in check that failed says why in the runtime log, which the desktop app keeps. */
function logFailedCheck(health: ProbeResult): void {
  if (health.installed && health.auth.state === 'error') console.warn(`[providers] sign-in check failed: ${health.error ?? health.auth.source}${health.errorDetail ? `; output: ${health.errorDetail}` : ''}`); // i18n-ignore: the log
}

/** A live list stays valid for a while; a fallback is retried soon, so a fresh login shows up. */
const MODELS_TTL_MS = { live: 10 * 60_000, fallback: 60_000 };

/**
 * While automation is off no CLI may start, so a sign-in check cannot run: that is not a failed
 * check. It says so instead of an error, and is neither logged nor kept.
 */
function whileOff(health: ProviderHealth): ProviderHealth {
  if (health.auth.state !== 'error') return health;
  const { error: _error, ...rest } = health;
  return { ...rest, auth: { state: 'unknown', source: 'automation off' } }; // i18n-ignore: a machine source, like the CLI commands
}

export class ProviderHealthService {
  private cache: { at: number; value: ProviderHealth[] } | null = null;
  private inflight: Promise<ProviderHealth[]> | null = null;
  private readonly modelCache = new Map<ProviderId, { at: number; value: ProviderModels }>();
  private readonly modelInflight = new Map<ProviderId, Promise<ProviderModels>>();
  private readonly cwd: string;
  private readonly ttlMs: number;
  private readonly probeFn: typeof probe;
  private readonly listModelsFn: typeof listModels;
  private readonly paused: () => boolean;
  private readonly held: (provider: ProviderId) => boolean;
  private readonly successors = new Map<ProviderId, Readonly<Record<string, string>>>();
  private readonly modelListeners: Array<(catalog: ProviderModels) => void> = [];
  private readonly readyListeners: Array<(provider: ProviderId) => void> = [];

  /**
   * held: the CLI is held for its update (ProviderMonitor.heldForUpdate). Its program may be half replaced, so its last
   * entry stands until the hold ends: a probe then could read as a missing CLI and move work off it (EngineGate).
   */
  constructor(options: { cwd: string; ttlMs?: number; probeFn?: typeof probe; listModelsFn?: typeof listModels; paused?: () => boolean; held?: (provider: ProviderId) => boolean }) {
    this.cwd = options.cwd;
    this.ttlMs = options.ttlMs ?? 60_000;
    this.probeFn = options.probeFn ?? probe;
    this.listModelsFn = options.listModelsFn ?? listModels;
    this.paused = options.paused ?? (() => false);
    this.held = options.held ?? (() => false);
  }

  async get(force = false): Promise<ProviderHealth[]> {
    if (!force && this.cache && Date.now() - this.cache.at < this.ttlMs) return this.cache.value;
    // Off: what the last check while on found stands; before any, what can be known without running a CLI.
    if (this.paused()) return this.cache?.value ?? this.probeWhileOff(Object.keys(adapters) as ProviderId[]);
    this.inflight ??= (async () => {
      const ids = Object.keys(adapters) as ProviderId[];
      const checkedAt = new Date().toISOString();
      const value = await Promise.all(ids.map(async (id): Promise<ProviderHealth> => {
        const kept = this.held(id) ? this.cached(id) : null;
        return kept ?? { ...await this.probeFn(adapters[id], this.cwd), checkedAt, quota: 'unknown' as const };
      }));
      // A kept entry was logged when it was probed.
      for (const health of value) if (!this.held(health.provider)) logFailedCheck(health);
      // Warms the signed-in CLIs' catalogs without waiting for them (a listing can take 20 s):
      // health answers at once, and a model picker joins the listing that runs.
      for (const health of value) {
        if (!health.installed || health.auth.state !== 'logged_in' || this.held(health.provider)) continue;
        const previous = this.cached(health.provider);
        const changed = previous && (previous.version !== health.version
          || previous.binaryPath !== health.binaryPath || previous.auth.state !== health.auth.state);
        if (changed) this.relist(health.provider);
        else void this.models(health.provider).catch(() => undefined);
      }
      const before = this.cache?.value;
      this.cache = { at: Date.now(), value };
      for (const health of value) this.announceReady(before?.find((h) => h.provider === health.provider), health);
      return value;
    })().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async probeWhileOff(ids: ProviderId[]): Promise<ProviderHealth[]> {
    const checkedAt = new Date().toISOString();
    const results = await Promise.all(ids.map((id) => this.probeFn(adapters[id], this.cwd)));
    return results.map((r) => whileOff({ ...r, checkedAt, quota: 'unknown' }));
  }

  /**
   * A CLI that could not run at its last check (not installed, signed out, the check failed) can run
   * now. Work that waits only for other CLIs (a held quota) may go on on this one (EngineGate.blockOf).
   */
  onReady(listener: (provider: ProviderId) => void): void {
    this.readyListeners.push(listener);
  }

  /** The successors of families this CLI retired (modelSuccessors.ts), on its list from now on. */
  setSuccessors(provider: ProviderId, successors: Readonly<Record<string, string>>): void {
    this.successors.set(provider, successors);
    const cached = this.modelCache.get(provider);
    if (cached) this.modelCache.set(provider, { ...cached, value: { ...cached.value, successors } });
  }

  /** A completed catalog observation, never a cache read. No agent work is started by this service. */
  onModels(listener: (catalog: ProviderModels) => void): void {
    this.modelListeners.push(listener);
  }

  /** The current observation, including its provenance; expired evidence cannot wake a run. */
  cachedModels(provider: ProviderId): ProviderModels | null {
    if (this.modelInflight.has(provider)) return null;
    const cached = this.modelCache.get(provider);
    return cached && Date.now() - cached.at < MODELS_TTL_MS[cached.value.source] ? cached.value : null;
  }

  private announceReady(before: ProviderHealth | undefined, after: ProviderHealth): void {
    if (!before || !blocks(before) || blocks(after)) return;
    for (const listener of this.readyListeners) {
      try {
        listener(after.provider);
      } catch (error) {
        console.warn(`[providers] ready listener failed: ${(error as Error).message}`); // i18n-ignore: the log
      }
    }
  }

  /**
   * The last probe result of a CLI, whatever its age (get() refreshes it by the TTL); null before the
   * first probe. For a decision that cannot wait for a probe, such as which engine a run starts on.
   */
  cached(provider: ProviderId): ProviderHealth | null {
    return this.cache?.value.find((health) => health.provider === provider) ?? null;
  }

  /**
   * What the last probes found, without waiting for new ones, for the pages that poll (the
   * dashboard, the topbar): a list older than the cache's life starts the probes for their next
   * read. null before the first probes ended.
   */
  latest(): ProviderHealth[] | null {
    if (!this.cache || Date.now() - this.cache.at >= this.ttlMs) void this.get().catch(() => undefined);
    return this.cache?.value ?? null;
  }

  /** Probes one CLI now (after an install or a sign-in) and puts the result into the cached list. */
  async probeOne(provider: ProviderId): Promise<ProviderHealth> {
    if (!Object.hasOwn(adapters, provider)) throw new DomainError('not_found', m.srv_core_unknown_provider({ provider }));
    if (this.paused()) return this.cached(provider) ?? (await this.probeWhileOff([provider]))[0]!;
    const kept = this.held(provider) ? this.cached(provider) : null;
    if (kept) return kept;
    const result = await this.probeFn(adapters[provider], this.cwd);
    const value: ProviderHealth = { ...result, checkedAt: new Date().toISOString(), quota: 'unknown' };
    logFailedCheck(value);
    const before = this.cached(provider);
    if (this.cache) this.cache = { ...this.cache, value: this.cache.value.map((h) => (h.provider === provider ? value : h)) };
    this.announceReady(before ?? undefined, value);
    // Setup uses this path after installation and sign-in, even when the old catalog is fresh.
    if (value.installed && value.auth.state === 'logged_in') this.relist(provider);
    return value;
  }

  /**
   * The models a CLI offers, read from the CLI itself; `source` says when it is the fallback. A
   * listing that runs answers every caller, so nobody gets the list a refresh is replacing.
   */
  async models(provider: string, force = false): Promise<ProviderModels> {
    if (!Object.hasOwn(adapters, provider)) throw new DomainError('not_found', m.srv_core_unknown_provider({ provider }));
    const id = provider as ProviderId;
    const pending = this.modelInflight.get(id);
    if (pending) return pending;
    const cached = this.modelCache.get(id);
    if (!force && cached && Date.now() - cached.at < MODELS_TTL_MS[cached.value.source]) return cached.value;
    return this.list(id);
  }

  /**
   * Lists a CLI's models again after it changed (version, path or account), even inside the
   * catalog's life. A listing started before the change ends first, so its list cannot replace the new one.
   */
  private relist(id: ProviderId): void {
    void this.list(id, this.modelInflight.get(id)).catch(() => undefined);
  }

  private list(id: ProviderId, after?: Promise<ProviderModels>): Promise<ProviderModels> {
    let pending!: Promise<ProviderModels>;
    pending = (async () => {
      // Always yield until this observation owns its in-flight slot, even if a probe throws synchronously.
      await after?.catch(() => undefined);
      const adapter = adapters[id];
      let list: ModelList;
      try {
        list = await this.listModelsFn(adapter, this.cwd);
      } catch (error) {
        list = { provider: id, models: [...adapter.knownModels], source: 'fallback', reason: `listing failed: ${(error as Error).message}`, options: adapter.modelOptions([...adapter.knownModels]), families: familiesOf(id, adapter.knownModels) };
      }
      // Retain choices and capability metadata, but never claim stale evidence is live.
      // The fallback TTL retries soon, and runtime selection still requires a live catalog.
      const previous = this.modelCache.get(id)?.value;
      if (list.source === 'fallback' && previous) {
        list = { ...list, models: previous.models, options: previous.options, families: previous.families };
      }
      const checkedAt = new Date().toISOString();
      const successors = this.successors.get(id);
      const value = { ...list, ...(successors ? { successors } : {}), checkedAt, ...(list.source === 'live' ? { observedAt: checkedAt }
        : previous?.observedAt ? { observedAt: previous.observedAt } : {}) };
      // A newer account/version observation owns the slot. The older caller may finish,
      // but its result must never become current evidence or wake an authorized route.
      if (this.modelInflight.get(id) !== pending) return value;
      this.modelCache.set(id, { at: Date.now(), value });
      this.modelInflight.delete(id);
      for (const listener of this.modelListeners) {
        try { listener(value); }
        catch (error) { console.warn(`[providers] model listener failed: ${(error as Error).message}`); } // i18n-ignore: diagnostic log
      }
      return value;
    })().finally(() => {
      if (this.modelInflight.get(id) === pending) this.modelInflight.delete(id);
    });
    this.modelInflight.set(id, pending);
    return pending;
  }
}
