/**
 * Keeps the agent CLIs current, checked (docs/superpowers/specs/2026-12-13-cli-auto-update-design.md). Once a day it
 * looks up the latest release; an idle CLI whose install it can restore is held, checked, kept, updated and checked
 * again, and a version that breaks a call is put back and marked bad. A version change Orqestria did not make is
 * checked too, never reverted. Sign-in data and CLI configuration are never touched.
 *
 * The state is one JSON file, written whole: an update interrupted by a restart is finished from it on the next tick.
 */
import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { compareVersions, redact, type ProbeResult, type ProviderId, type runProcess } from '@orqestria/providers';
import type { ProviderMonitor } from '../providerMonitor.ts';
import type { CheckResult } from './check.ts';
import type { Layout, Snapshot } from './layout.ts';
import { versionNumber } from './latest.ts';

export type CliUpdateOutcome =
  | 'current' | 'updated' | 'rolled_back' | 'bad_version' | 'postponed' | 'not_managed' | 'not_updated' | 'went_forward' | 'broken_elsewhere';

export interface CliUpdateStatus { provider: ProviderId; version: string | null; outcome: CliUpdateOutcome | null; at: string | null; detail: string[] }

/** What the person is told about: a version put back, a change that fails the check, or an update kept although it fails. */
export interface CliUpdateNotice { provider: ProviderId; what: 'rolled_back' | 'broken_elsewhere' | 'went_forward'; version: string; missing: string[] }

interface InProgress {
  from: string;
  to: string;
  /** The program the update ran on, for going forward again. */
  binary?: string;
  /** The version Orqestria last left installed, saved before each step that changes it; null: none readable. */
  installed?: string | null;
  /** When going forward again last failed to leave a new version; tried again a day later. */
  forwardAt?: string;
  restore: Snapshot;
  baseline: string[];
  /**
   * The new version is judged (or a restore failed): the next step is the restore. Its detail and missing items;
   * `never`: `to` never installed, so it is not marked bad.
   */
  failed?: { detail: string[]; missing: string[]; never?: true };
}

interface CliState {
  version: string | null;
  /** What the last checked version showed; null until one was checked. */
  snapshot: string[] | null;
  bad: string[];
  /** The version the person went down from: only something newer is installed. */
  left?: string;
  inProgress?: InProgress;
  lookedAt: string | null;
  latest: string | null;
  outcome: CliUpdateOutcome | null;
  at: string | null;
  detail: string[];
  /** A check failed and the CLI was kept as it is: checked again a day after `at`, whatever outcome comes later. */
  recheck?: { at: string; outcome: 'broken_elsewhere' | 'went_forward' };
}

type State = Partial<Record<ProviderId, CliState>>;

export interface CliUpdateDeps {
  providers: readonly ProviderId[];
  /** providers' probe() directly, never through ProviderHealthService, which waits on the hold. */
  probe(provider: ProviderId): Promise<ProbeResult>;
  monitor: Pick<ProviderMonitor, 'isAvailable' | 'holdForUpdate'>;
  /** restorableLayout for the program in use; null when Orqestria cannot put it back. */
  layout(provider: ProviderId, binary: string): Promise<Layout | null>;
  /** restoreSnapshot. */
  restore(snapshot: Snapshot): Promise<void>;
  /** latestVersion. */
  latest(provider: ProviderId): Promise<string | null>;
  /** checkCli with its dependencies bound. */
  check(provider: ProviderId, baseline: string[] | null): Promise<CheckResult>;
  /** Runs `<binary> update`. */
  run: typeof runProcess;
  notify(notice: CliUpdateNotice): void;
  /** `<home>/cli-updates/state.json`. */
  stateFile: string;
  /** Where the update command runs. */
  cwd: string;
  /** The installed app's runtime, with the setting on and the runtime switched on. */
  mayUpdate(): boolean;
  now?: () => number;
  /** A CLI's installed version changed and was kept: its models are read again. */
  changed?(provider: ProviderId): void;
}

const DAY_MS = 24 * 60 * 60_000;
const TICK_MS = 60 * 60_000;
const FIRST_TICK_MS = 60_000;
/** While an update is open the CLI may be left on a version that fails: the next try comes within minutes. */
const OPEN_TICK_MS = 5 * 60_000;
/** A hold taken for an open update (holdOpenUpdates) that no tick has used by then is let go. */
const OPEN_HOLD_MS = 10 * 60_000;
export const UPDATE_TIMEOUT_MS = 10 * 60_000;
/** Keeping or putting back a program is local file work; a limit keeps the hold from lasting for ever. */
const FILES_TIMEOUT_MS = 5 * 60_000;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** `work`, or a rejection after `ms`. The work itself is not stopped (see CliUpdateService.files). */
function within<T>(ms: number, work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms); // i18n-ignore: machine detail
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

/** What a failed check says: the part that failed, the items it lacks, why, and any warnings. */
function detailOf(result: CheckResult): string[] {
  return [...(result.failed ? [result.failed] : []), ...result.missing, ...(result.error ? [result.error] : []), ...result.warnings];
}

const fresh = (): CliState => ({ version: null, snapshot: null, bad: [], lookedAt: null, latest: null, outcome: null, at: null, detail: [] });

/** Outcomes that record an event the person may want to see; a quiet day does not overwrite them with `current`. */
const KEPT: ReadonlySet<CliUpdateOutcome> = new Set(['updated', 'rolled_back', 'went_forward', 'broken_elsewhere']);

export class CliUpdateService {
  private state: State;
  private running: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly now: () => number;
  private readonly deps: CliUpdateDeps;
  /**
   * Why the state file could not be read, when it exists. Nothing is done then: an update it records as open would be
   * lost, and a new snapshot would delete the copy that update kept.
   */
  private readonly unreadable: string | null = null;
  /** A snapshot or restore per CLI that has not ended, also after its time limit: a second one would work on the same files. */
  private readonly unsettled = new Map<ProviderId, Promise<unknown>>();
  /** Holds taken for open updates before anything else could take the CLI, each waiting for its first tick. */
  private readonly openHolds = new Map<ProviderId, () => void>();
  private openHoldTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: CliUpdateDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    try {
      const parsed = JSON.parse(readFileSync(deps.stateFile, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object'); // i18n-ignore: machine detail
      this.state = parsed as State;
    } catch (error) {
      this.state = {};
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.unreadable = `${deps.stateFile}: ${message(error)}`;
    }
  }

  private anyOpen(): boolean {
    return Object.values(this.state).some((entry) => entry?.inProgress);
  }

  /**
   * Holds each CLI with an update left open (a crash or quit in the middle), before anything that could start work on
   * it: the CLI may be on a version that fails. The first tick uses the hold; stop(), or no tick within minutes,
   * lets it go.
   */
  holdOpenUpdates(): void {
    if (this.unreadable) return;
    for (const provider of this.deps.providers) {
      if (!this.state[provider]?.inProgress || this.openHolds.has(provider)) continue;
      const release = this.deps.monitor.holdForUpdate(provider);
      if (release) this.openHolds.set(provider, release);
    }
    if (this.openHolds.size && !this.openHoldTimer) {
      this.openHoldTimer = setTimeout(() => this.releaseOpenHolds(), OPEN_HOLD_MS);
      this.openHoldTimer.unref?.();
    }
  }

  private releaseOpenHolds(provider?: ProviderId): void {
    for (const [held, release] of [...this.openHolds]) {
      if (provider && held !== provider) continue;
      this.openHolds.delete(held);
      release();
    }
    if (!this.openHolds.size && this.openHoldTimer) {
      clearTimeout(this.openHoldTimer);
      this.openHoldTimer = null;
    }
  }

  /** Ticks soon after start, at once when an update was left open, then hourly (within minutes while one is open); the lookup itself is daily. */
  start(): void {
    if (this.timer) return;
    const schedule = (ms: number) => {
      const timer = setTimeout(() => void this.tick().finally(() => {
        if (this.timer === timer) schedule(this.anyOpen() ? OPEN_TICK_MS : TICK_MS);
      }), ms);
      timer.unref?.();
      this.timer = timer;
    };
    schedule(this.anyOpen() ? 0 : FIRST_TICK_MS);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.releaseOpenHolds();
  }

  status(): CliUpdateStatus[] {
    return this.deps.providers.map((provider) => {
      const entry = this.state[provider];
      const detail = this.unreadable ? [this.unreadable] : [...(entry?.detail ?? [])];
      return { provider, version: entry?.version ?? null, outcome: entry?.outcome ?? null, at: entry?.at ?? null, detail };
    });
  }

  /** Never throws; a tick asked for while one runs is that one. */
  tick(): Promise<void> {
    if (this.unreadable) return Promise.resolve();
    this.running ??= (async () => {
      try {
        for (const provider of this.deps.providers) {
          try {
            await this.tickOne(provider);
          } catch (error) {
            await this.record(provider, this.entry(provider).outcome, [message(error)]).catch(() => undefined);
          } finally {
            // A hold taken for an open update this tick did not use is not kept.
            this.releaseOpenHolds(provider);
          }
        }
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  private entry(provider: ProviderId): CliState {
    return (this.state[provider] ??= fresh());
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  private async save(): Promise<void> {
    const file = this.deps.stateFile;
    await mkdir(dirname(file), { recursive: true });
    const beside = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(beside, JSON.stringify(this.state, null, 2));
      await rename(beside, file);
    } finally {
      await rm(beside, { force: true });
    }
  }

  /** Not now, try later; a failure the person was told about stays what is shown. */
  private async postpone(provider: ProviderId, detail: string[]): Promise<void> {
    const entry = this.entry(provider);
    if (entry.outcome === 'broken_elsewhere' || entry.outcome === 'went_forward') await this.save();
    else await this.record(provider, 'postponed', detail);
  }

  /** The update left no new version: tried again only after the next lookup, not on every hourly tick. */
  private async notUpdated(provider: ProviderId, detail: string[]): Promise<void> {
    const entry = this.entry(provider);
    delete entry.inProgress;
    entry.latest = null;
    entry.lookedAt = this.stamp();
    await this.record(provider, 'not_updated', detail);
  }

  private async record(provider: ProviderId, outcome: CliUpdateOutcome | null, detail: string[]): Promise<void> {
    const entry = this.entry(provider);
    entry.outcome = outcome;
    entry.at = this.stamp();
    entry.detail = detail;
    if (outcome === 'broken_elsewhere' || outcome === 'went_forward') entry.recheck = { at: entry.at, outcome };
    else if (outcome === 'updated' || outcome === 'rolled_back' || outcome === 'current') delete entry.recheck;
    await this.save();
  }

  private since(at: string | undefined | null): number {
    return at ? this.now() - Date.parse(at) : Infinity;
  }

  private async installed(provider: ProviderId): Promise<{ version: string | null; probe: ProbeResult }> {
    const probe = await this.deps.probe(provider);
    return { version: probe.installed && probe.version ? versionNumber(probe.version) : null, probe };
  }

  /** A snapshot or restore, limited in time and never beside another one on the same CLI. */
  private files<T>(provider: ProviderId, work: () => Promise<T>, what: string): Promise<T> {
    if (this.unsettled.has(provider)) return Promise.reject(new Error(`${what}: an earlier step on its files still runs`)); // i18n-ignore: machine detail
    const running = work();
    this.unsettled.set(provider, running);
    const clear = () => { if (this.unsettled.get(provider) === running) this.unsettled.delete(provider); };
    running.then(clear, clear);
    return within(FILES_TIMEOUT_MS, running, what);
  }

  private async tickOne(provider: ProviderId): Promise<void> {
    if (this.unsettled.has(provider)) return;
    const entry = this.entry(provider);

    // 1. An update left open (a restart, a restore that failed) is finished first, on any runtime: it only puts back.
    if (entry.inProgress) {
      await this.held(provider, () => this.resume(provider));
      return;
    }

    const { version, probe } = await this.installed(provider);
    if (!version || !probe.binaryPath) return;
    const available = this.deps.monitor.isAvailable(provider) && probe.auth.state === 'logged_in';

    // 2. A change Orqestria did not make: checked against what the stored version showed, never reverted.
    if (entry.version === null) {
      entry.version = version;
      await this.save();
    } else if (version !== entry.version) {
      if (!available) return; // a held or signed-out CLI cannot be told apart from a broken one: next tick
      const result = await this.deps.check(provider, entry.snapshot);
      const before = entry.version;
      entry.version = version;
      if (compareVersions(version, before) < 0) entry.left = before;
      else if (entry.left && compareVersions(version, entry.left) >= 0) delete entry.left;
      if (!result.ok) {
        await this.record(provider, 'broken_elsewhere', detailOf(result));
        this.deps.notify({ provider, what: 'broken_elsewhere', version, missing: result.missing });
        return;
      }
      entry.snapshot = result.snapshot;
      this.deps.changed?.(provider);
      if (entry.recheck) {
        delete entry.recheck;
        if (entry.outcome === 'broken_elsewhere' || entry.outcome === 'went_forward') await this.record(provider, 'current', result.warnings);
        else await this.save();
      } else await this.save();
    } else if (entry.recheck && available && this.since(entry.recheck.at) >= DAY_MS) {
      // A CLI that failed its check is checked again the next day; the person was told already.
      const result = await this.deps.check(provider, entry.snapshot);
      if (!result.ok) {
        await this.record(provider, entry.recheck.outcome, detailOf(result));
        return;
      }
      entry.snapshot = result.snapshot;
      delete entry.recheck;
      if (entry.outcome === 'broken_elsewhere' || entry.outcome === 'went_forward') await this.record(provider, 'current', result.warnings);
      else await this.save();
    }

    if (!this.deps.mayUpdate()) return;

    // 3. The latest release, once a day, also when the lookup fails.
    if (!entry.lookedAt || this.now() - Date.parse(entry.lookedAt) >= DAY_MS) {
      try {
        entry.latest = await this.deps.latest(provider);
      } finally {
        entry.lookedAt = this.stamp();
        await this.save();
      }
    }

    // 4. A candidate: newer than what is installed and than what the person left, and not known bad.
    const latest = entry.latest;
    if (!latest || compareVersions(latest, version) <= 0 || (entry.left && compareVersions(latest, entry.left) <= 0) || entry.bad.includes(latest)) {
      const quiet: CliUpdateOutcome | null = !latest ? null
        : compareVersions(latest, version) <= 0 ? 'current'
        : entry.bad.includes(latest) ? 'bad_version'
        : null;
      if (quiet && entry.outcome !== quiet && !(entry.outcome && KEPT.has(entry.outcome))) {
        await this.record(provider, quiet, quiet === 'bad_version' ? [latest!] : []);
      }
      return;
    }
    const layout = await this.deps.layout(provider, probe.binaryPath);
    if (!layout) {
      if (entry.outcome !== 'not_managed') await this.record(provider, 'not_managed', []);
      return;
    }

    // 5. Only an idle CLI that may run, signed in.
    if (!available) {
      await this.postpone(provider, [this.deps.monitor.isAvailable(provider) ? probe.auth.state : 'unavailable']);
      return;
    }
    await this.held(provider, () => this.update(provider, version, latest, layout, probe.binaryPath!));
  }

  /** Runs `work` under the update hold, released whatever happens. A paused, quota-held or busy CLI waits for the next tick. */
  private async held(provider: ProviderId, work: () => Promise<void>): Promise<void> {
    const taken = this.openHolds.get(provider);
    this.openHolds.delete(provider);
    if (!this.deps.monitor.isAvailable(provider)) {
      taken?.();
      return;
    }
    const release = taken ?? this.deps.monitor.holdForUpdate(provider);
    if (!release) return;
    try {
      await work();
    } finally {
      release();
    }
  }

  /** 6. Baseline, keep the old version, update, check. */
  private async update(provider: ProviderId, from: string, to: string, layout: Layout, binary: string): Promise<void> {
    const entry = this.entry(provider);
    // What was looked at may have changed before the hold: the next tick sees it as a change.
    const held = await this.installed(provider);
    if (held.version !== from || held.probe.binaryPath !== binary) return;
    const baseline = await this.deps.check(provider, entry.snapshot);
    if (!baseline.ok) {
      // A failure now could not be told apart from the update's: not before the next lookup.
      entry.latest = null;
      entry.lookedAt = this.stamp();
      await this.postpone(provider, detailOf(baseline));
      return;
    }
    let restore: Snapshot;
    try {
      restore = await this.files(provider, () => layout.snapshot(), 'keeping the old version'); // i18n-ignore: machine detail
    } catch (error) {
      entry.latest = null;
      entry.lookedAt = this.stamp();
      await this.postpone(provider, [message(error)]);
      return;
    }
    entry.snapshot = baseline.snapshot;
    entry.inProgress = { from, to, binary, restore, baseline: baseline.snapshot };
    await this.save();
    const ran = await this.runUpdate(binary);
    const now = (await this.installed(provider)).version;
    entry.inProgress.installed = now;
    if (now === from) {
      // A failed update may have pruned what it replaces, whatever the version says.
      if (ran.length) {
        entry.inProgress.failed = { detail: ran, missing: [], never: true };
        await this.save();
        try {
          await this.files(provider, () => this.deps.restore(restore), 'restoring the old version'); // i18n-ignore: machine detail
        } catch (error) {
          await this.restoreFailed(provider, error);
          return;
        }
      }
      await this.notUpdated(provider, ran);
      return;
    }
    await this.settle(provider);
  }

  /** `<binary> update`: what it said when it failed, credentials masked. */
  private async runUpdate(binary: string): Promise<string[]> {
    try {
      const result = await this.deps.run(binary, ['update'], { cwd: this.deps.cwd, timeoutMs: UPDATE_TIMEOUT_MS });
      if (result.exitCode === 0 && !result.timedOut) return [];
      const said = redact((result.stderr.trim() || result.stdout.trim()).split('\n').at(-1) ?? '').slice(0, 200);
      return [`update: ${result.timedOut ? 'timed out' : `exit ${result.exitCode ?? result.signal}`}${said ? ` ${said}` : ''}`]; // i18n-ignore: machine detail
    } catch (error) {
      return [`update: ${message(error)}`]; // i18n-ignore: machine detail
    }
  }

  /**
   * 1. An update found open. The old version passed its baseline, so a CLI the update left missing, unreadable or
   * failing its sign-in check is put back without a check of its own. Only a readable new version that says it is
   * signed out waits: that is the person's to fix, and a restore would not.
   */
  private async resume(provider: ProviderId): Promise<void> {
    const entry = this.entry(provider);
    const open = entry.inProgress!;
    if (open.failed) {
      // An update can stay open for days: a version someone else installed meanwhile is theirs, checked by step 2.
      const found = (await this.installed(provider)).version;
      if (found && found !== open.from && found !== open.to && found !== open.installed) {
        delete entry.inProgress;
        await this.save();
        return;
      }
      // Put back after a failed forward attempt: the next attempt waits a day. Not put back: the restore is retried.
      if (this.since(open.forwardAt) < DAY_MS && found === open.from && open.installed === open.from) return;
      return this.restoreAndDecide(provider);
    }
    let { version: now, probe } = await this.installed(provider);
    // One failed probe is not proof: ask again before putting a version back.
    if (!now || (probe.auth.state !== 'logged_in' && probe.auth.state !== 'logged_out')) ({ version: now, probe } = await this.installed(provider));
    open.installed = now;
    if (now === open.from) {
      // The update never changed the version; what it may have pruned is put back all the same.
      open.failed = { detail: [], missing: [], never: true };
      await this.save();
      try {
        await this.files(provider, () => this.deps.restore(open.restore), 'restoring the old version'); // i18n-ignore: machine detail
      } catch (error) {
        await this.restoreFailed(provider, error);
        return;
      }
      await this.notUpdated(provider, []);
      return;
    }
    if (!now) {
      open.failed = { detail: [probe.installed ? 'version unreadable' : 'not installed'], missing: [] }; // i18n-ignore: machine detail
    } else if (probe.auth.state === 'logged_out') {
      // Signing in again is the person's step, shown in the CLI's line; it says nothing about the new version.
      await this.postpone(provider, ['logged_out', now]);
      return;
    } else if (probe.auth.state !== 'logged_in') {
      open.failed = { detail: ['auth', probe.auth.state], missing: [] };
    } else {
      return this.settle(provider);
    }
    await this.save();
    await this.restoreAndDecide(provider);
  }

  /** 7. Keep a version that passes; otherwise put the old one back. */
  private async settle(provider: ProviderId): Promise<void> {
    const entry = this.entry(provider);
    const open = entry.inProgress!;
    const now = (await this.installed(provider)).version;
    open.installed = now;
    const result = await this.deps.check(provider, open.baseline);
    if (result.ok) {
      entry.version = now;
      entry.snapshot = result.snapshot;
      delete entry.left;
      delete entry.inProgress;
      await this.record(provider, 'updated', result.warnings);
      this.deps.changed?.(provider);
      return;
    }
    open.failed = { detail: detailOf(result), missing: result.missing };
    await this.save();
    await this.restoreAndDecide(provider);
  }

  /**
   * The new version failed: restore and check the old one. It passes: the new one is bad. It fails too: forward again
   * where this runtime may update; the update stays open until a new version is in place.
   */
  private async restoreAndDecide(provider: ProviderId): Promise<void> {
    const entry = this.entry(provider);
    const open = entry.inProgress!;
    const failed = open.failed ?? { detail: [], missing: [] };
    // The version the update left, which may not be the one looked up; the old one, after a restore, is not it.
    const tried = open.installed && open.installed !== open.from ? open.installed : open.to;
    try {
      await this.files(provider, () => this.deps.restore(open.restore), 'restoring the old version'); // i18n-ignore: machine detail
    } catch (error) {
      await this.restoreFailed(provider, error);
      return;
    }
    open.installed = open.from;
    await this.save();
    const old = await this.deps.check(provider, open.baseline);
    if (old.ok && failed.never) {
      entry.version = open.from;
      entry.snapshot = old.snapshot;
      await this.notUpdated(provider, failed.detail);
      return;
    }
    if (old.ok) {
      entry.version = open.from;
      entry.snapshot = old.snapshot;
      if (!entry.bad.includes(tried)) entry.bad.push(tried);
      delete entry.inProgress;
      await this.record(provider, 'rolled_back', [tried, ...failed.detail]);
      this.deps.notify({ provider, what: 'rolled_back', version: tried, missing: failed.missing });
      return;
    }
    // The old version fails now although its baseline passed: the new one may have moved the CLI's own state, or
    // the provider is down. Forward again, nothing marked bad.
    const binary = open.binary ?? (await this.installed(provider)).probe.binaryPath;
    if (!this.deps.mayUpdate() || !binary || !(await this.deps.layout(provider, binary))) {
      // The old version is back in place and nothing is pending; this runtime does not update this install.
      entry.version = open.from;
      delete entry.inProgress;
      await this.record(provider, 'broken_elsewhere', [...failed.detail, ...detailOf(old)]);
      this.deps.notify({ provider, what: 'broken_elsewhere', version: open.from, missing: old.missing });
      return;
    }
    const ran = await this.runUpdate(binary);
    const now = (await this.installed(provider)).version;
    open.installed = now;
    if (!now || now === open.from) {
      // What the attempt left may be damaged: the old version goes back now, the next attempt waits a day.
      // Until that restore succeeds nothing is known to be in place, so the next tick retries it.
      open.installed = null;
      open.forwardAt = this.stamp();
      await this.save();
      try {
        await this.files(provider, () => this.deps.restore(open.restore), 'restoring the old version'); // i18n-ignore: machine detail
      } catch (error) {
        await this.restoreFailed(provider, error);
        return;
      }
      open.installed = open.from;
      const told = entry.outcome === 'broken_elsewhere';
      await this.record(provider, 'broken_elsewhere', [...failed.detail, ...ran, `forward: ${now ?? 'no version'}`]); // i18n-ignore: machine detail
      if (!told) this.deps.notify({ provider, what: 'broken_elsewhere', version: open.to, missing: failed.missing });
      return;
    }
    entry.version = now;
    delete entry.inProgress;
    await this.record(provider, 'went_forward', [...failed.detail, ...ran]);
    this.deps.notify({ provider, what: 'went_forward', version: now, missing: failed.missing });
    this.deps.changed?.(provider);
  }

  /** A restore that failed is said, and kept open so that the next tick tries it again. */
  private async restoreFailed(provider: ProviderId, error: unknown): Promise<void> {
    const entry = this.entry(provider);
    const open = entry.inProgress!;
    open.failed ??= { detail: [], missing: [] };
    const already = entry.outcome === 'broken_elsewhere';
    await this.record(provider, 'broken_elsewhere', [`restore: ${message(error)}`, ...open.failed.detail]); // i18n-ignore: machine detail
    if (!already) this.deps.notify({ provider, what: 'broken_elsewhere', version: open.to, missing: open.failed.missing });
  }
}
