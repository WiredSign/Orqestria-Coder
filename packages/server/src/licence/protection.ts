/**
 * Licence-protection incidents (AI reverse-engineering & licence protection, sections 3–7). It turns
 * the signals the runtime already has — a broken signature from the integrity self-check
 * (integrity.ts), a withdrawn licence or one bound to another Mac (service.ts), and a triggered
 * canary — into confidence-scored incidents. Each is written to an append-only local log, and, over
 * the existing authenticated licence channel, reported once to the account server, which alerts the
 * admin. Nothing new or personal is gathered: a report carries only what activation already sends
 * (the licence, the device id and name, the OS and the app version) plus the technical signal.
 *
 * Offline-safe: an incident that cannot be sent stays queued and is retried on the next licence tick,
 * and the local log never loses it. Deduplicated: the same signal for the same release is reported at
 * most once a day, so a persistently modified install does not flood the server. A client-side signal
 * is evidence to review, not proof: the severities and confidences say so, and a tooling slip is never
 * read as an incident.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import type { RuntimeVersion } from '../version.ts';
import { appBundlePath, checkIntegrity, type Codesign, type IntegrityConfidence } from './integrity.ts';
import type { LicenceState } from './service.ts';

export const INCIDENT_VERSION = 1;
/** How many incidents the local log keeps. */
const MAX_LOG = 200;
/** The same signal for the same release is reported again only after this long. */
const RESEND_AFTER_MS = 86_400_000;
/** The integrity check runs this long after start, and the queue flushes every this often (the update rhythm). */
const START_DELAY_MS = 15_000;
const FLUSH_INTERVAL_MS = 6 * 60 * 60_000;

export type IncidentType = 'integrity' | 'licence' | 'canary';
export type IncidentSeverity = 'info' | 'warning' | 'critical';

/** One recorded event, as it sits in the local log and (with the device and licence) is reported. */
export interface Incident {
  eventId: string;
  type: IncidentType;
  signal: string;
  severity: IncidentSeverity;
  confidence: IntegrityConfidence;
  /** A short, non-personal note (an exit code, the team seen, a canary name). */
  detail: string;
  /** The release the incident came from, and its verifiable provenance marker. */
  release: string;
  provenance: string;
  /** ISO time on the client. */
  at: string;
}

/** The Mac an incident is about: exactly what activation already sends (licence/account.ts). */
export interface IncidentDevice {
  id: string;
  name: string;
  os: string;
  appVersion: string;
}

/** What one report carries to the account server. */
export interface IncidentReport extends Incident {
  v: typeof INCIDENT_VERSION;
  /** The stored licence, so the server maps the incident to its licence record; null when there is none. */
  licence: string | null;
  device: IncidentDevice;
}

/** Sends one report; resolves true when the server accepted (or already had) it, false to keep retrying. */
export type IncidentSend = (report: IncidentReport) => Promise<boolean>;

interface StoredIncident extends Incident {
  sent: boolean;
}

const incidentSchema = z.object({
  eventId: z.string(),
  type: z.enum(['integrity', 'licence', 'canary']),
  signal: z.string(),
  severity: z.enum(['info', 'warning', 'critical']),
  confidence: z.enum(['high', 'medium', 'low']),
  detail: z.string(),
  release: z.string(),
  provenance: z.string(),
  at: z.string(),
  sent: z.boolean(),
});
const fileSchema = z.object({
  entries: z.array(incidentSchema).default([]),
  reportedAt: z.record(z.string(), z.string()).default({}),
});

/** A per-release provenance marker: stable, verifiable from the release commit, not secret. */
export function releaseProvenance(version: RuntimeVersion): string {
  return createHash('sha256').update(`orqestria-release:${version.commit ?? version.version}`).digest('hex').slice(0, 16);
}

/** The signal a licence state raises, if any: a withdrawal or a licence bound to another Mac. */
export function licenceSignal(state: LicenceState): { signal: string; severity: IncidentSeverity } | null {
  if (state.status === 'withdrawn') return { signal: 'withdrawn', severity: 'critical' };
  if (state.status === 'other_device') return { signal: 'other_device', severity: 'warning' };
  return null;
}

export interface ProtectionDeps {
  dir: string;
  version: RuntimeVersion;
  platform?: NodeJS.Platform;
  /** The runtime directory, to find the enclosing .app for the integrity check. */
  runtimeDir?: string;
  send: IncidentSend;
  /** The stored licence text, so a report maps to its record (licence/service.ts licenceText). */
  licenceText: () => string | null;
  /** The Mac, exactly as activation describes it. */
  describe: () => IncidentDevice;
  now?: () => number;
  uuid?: () => string;
  codesign?: Codesign;
  resendAfterMs?: number;
  maxLog?: number;
  startDelayMs?: number;
  flushIntervalMs?: number;
  /** The neutral security notice to surface when a protection component activates (i18n: srv_core_security_notice). */
  notice?: () => string;
  /** Where the notice goes; the runtime log by default. */
  emit?: (text: string) => void;
}

export class ProtectionService {
  private readonly d: Required<Omit<ProtectionDeps, 'codesign' | 'runtimeDir' | 'notice' | 'emit'>> & { codesign?: Codesign; runtimeDir: string | null; notice?: () => string; emit: (text: string) => void };
  private readonly file: string;
  private entries: StoredIncident[] = [];
  private reportedAt: Record<string, string> = {};
  private readonly provenance: string;
  private timer: NodeJS.Timeout | null = null;
  private interval: NodeJS.Timeout | null = null;

  constructor(deps: ProtectionDeps) {
    this.d = {
      platform: process.platform,
      now: Date.now,
      uuid: randomUUID,
      resendAfterMs: RESEND_AFTER_MS,
      maxLog: MAX_LOG,
      startDelayMs: START_DELAY_MS,
      flushIntervalMs: FLUSH_INTERVAL_MS,
      emit: (text: string) => console.warn(text), // i18n-ignore: the text is already localized by `notice`
      ...deps,
      runtimeDir: deps.runtimeDir ?? null,
    };
    this.file = join(deps.dir, 'incidents.json');
    this.provenance = releaseProvenance(deps.version);
    this.load();
  }

  /** Runs the integrity check soon after start, then flushes the queue on the update rhythm. */
  start(): void {
    if (this.timer || this.interval) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.checkIntegrity().then(() => this.flush());
      this.interval = setInterval(() => void this.flush(), this.d.flushIntervalMs);
      this.interval.unref();
    }, this.d.startDelayMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.interval) clearInterval(this.interval);
    this.timer = null;
    this.interval = null;
  }

  /** The incidents kept locally, newest last. */
  log(): Incident[] {
    return this.entries.map(({ sent: _sent, ...rest }) => rest);
  }

  /**
   * Records an incident: it goes into the local log at once, and is queued to report unless the same
   * signal for this release was already reported within the resend window. Returns the incident.
   */
  record(e: { type: IncidentType; signal: string; severity: IncidentSeverity; confidence: IntegrityConfidence; detail?: string }): Incident {
    const incident: Incident = {
      eventId: this.d.uuid(),
      type: e.type,
      signal: e.signal,
      severity: e.severity,
      confidence: e.confidence,
      detail: e.detail ?? '',
      release: this.d.version.version,
      provenance: this.provenance,
      at: new Date(this.d.now()).toISOString(),
    };
    const recent = this.recentlyReported(incident);
    this.entries.push({ ...incident, sent: recent });
    if (this.entries.length > this.d.maxLog) this.entries = this.entries.slice(-this.d.maxLog);
    this.persist();
    return incident;
  }

  /** A canary (a decoy whose execution is a signal, not proof): recorded at low confidence. */
  canary(name: string, detail = ''): Incident {
    return this.record({ type: 'canary', signal: name, severity: 'warning', confidence: 'low', detail });
  }

  /** The current security state, for the window and the API: the notice and the last signal, if any. */
  securityState(): { ok: boolean; notice: string | null; lastSignal: string | null; incidents: Incident[] } {
    const unresolved = this.entries.filter((e) => e.severity !== 'info');
    const last = unresolved[unresolved.length - 1];
    return {
      ok: unresolved.length === 0,
      notice: unresolved.length === 0 ? null : (this.d.notice?.() ?? null),
      lastSignal: last ? `${last.type}:${last.signal}` : null,
      incidents: this.log(),
    };
  }

  /** Surfaces the neutral notice once a protection component has actually activated. */
  private notify(): void {
    const text = this.d.notice?.();
    if (text) this.d.emit(text);
  }

  /** Runs the integrity self-check once and records a critical incident when it fails. */
  async checkIntegrity(): Promise<void> {
    const result = await checkIntegrity({
      version: this.d.version,
      platform: this.d.platform,
      appPath: this.d.runtimeDir ? appBundlePath(this.d.runtimeDir) : null,
      ...(this.d.codesign ? { codesign: this.d.codesign } : {}),
    });
    if (result.checked && !result.ok) {
      this.record({ type: 'integrity', signal: result.signal, severity: 'critical', confidence: result.confidence, detail: result.detail });
      this.notify();
      await this.flush();
    }
  }

  /** Records a licence anomaly (withdrawal, another Mac) when the licence state raises one. */
  onLicenceState(state: LicenceState): void {
    const signal = licenceSignal(state);
    if (!signal) return;
    this.record({ type: 'licence', ...signal, confidence: 'high' });
    void this.flush();
  }

  /** Sends every queued incident; a send that fails stays queued for the next tick. */
  async flush(): Promise<void> {
    let changed = false;
    for (const entry of this.entries) {
      if (entry.sent) continue;
      let accepted = false;
      try {
        accepted = await this.d.send(this.report(entry));
      } catch {
        accepted = false;
      }
      if (accepted) {
        entry.sent = true;
        this.reportedAt[this.fingerprint(entry)] = new Date(this.d.now()).toISOString();
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  private report(incident: StoredIncident): IncidentReport {
    const { sent: _sent, ...rest } = incident;
    return { v: INCIDENT_VERSION, ...rest, licence: this.d.licenceText(), device: this.d.describe() };
  }

  private fingerprint(incident: Incident): string {
    return `${incident.type}:${incident.signal}:${incident.release}`;
  }

  private recentlyReported(incident: Incident): boolean {
    const at = this.reportedAt[this.fingerprint(incident)];
    return at !== undefined && this.d.now() - Date.parse(at) < this.d.resendAfterMs;
  }

  private load(): void {
    try {
      const parsed = fileSchema.safeParse(JSON.parse(readFileSync(this.file, 'utf8')));
      if (parsed.success) {
        this.entries = parsed.data.entries;
        this.reportedAt = parsed.data.reportedAt;
      }
    } catch {
      // No log yet, or one that cannot be read: start clean.
    }
  }

  private persist(): void {
    try {
      mkdirSync(this.d.dir, { recursive: true, mode: 0o700 });
      writeFileSync(this.file, JSON.stringify({ entries: this.entries, reportedAt: this.reportedAt }), { mode: 0o600 });
      chmodSync(this.file, 0o600);
    } catch {
      // A data folder that cannot be written keeps the log in memory until the next write.
    }
  }
}
