/**
 * Local Solo work and basic updates are independent of hosted-service eligibility. Keep verifying
 * optional service documents in secrets/ with trusted issuers, including legacy purchases.
 * The explicit checkout-only gate exercises the old activation and recovery paths.
 *
 * The clock cannot be turned back: the latest time seen is kept, and it keeps counting while the
 * runtime runs (a monotonic clock) even when the Mac's clock goes back. The signed status file on
 * orqestria.com lists withdrawn keys, and the `Date` of its HTTPS answer is the trusted time, which
 * puts a clock moved forward right again. It is read 10 s after start and every 6 hours; when it cannot be read, nothing changes.
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getLocale, m } from '@orqestria/i18n';
import { z } from 'zod';
import { DomainError } from '../errors.ts';
import { LICENCE_INTERVAL_MS, type ReleaseEntry } from '../updates.ts';
import type { RuntimeVersion } from '../version.ts';
import { ACCOUNT_API } from './account.ts';
import type { Device } from './device.ts';
import { checkKey, displaySerial, normaliseKey, verifyJws, type LicenceClaims, type TrustedKey } from './key.ts';

export type { ReleaseEntry };

export const DEFAULT_STATUS_URL = 'https://orqestria.com/licences/status.json';
/** From this long before its end a key is "ending", and the banner says so. */
export const ENDING_MS = 3 * 86_400_000;
/** How often the state is looked at again, so an end or an ending shows without anything else happening. */
const TICK_MS = 60_000;
/** The remembered time is written at most this often, and on every change. */
const PERSIST_MS = 60_000;
/** How soon a lookup of this Mac that gave no fingerprint is tried again. */
const DEVICE_RETRY_MS = 60_000;
/** How often a locked Mac or a pasted key may read the status file out of turn. */
const SOON_MS = 60_000;

/** `not_covered`: a perpetual licence whose updates ended before this build; `other_device`: a licence of another Mac. */
export type LicenceStatus = 'not_required' | 'missing' | 'valid' | 'ending' | 'ended' | 'withdrawn' | 'not_covered' | 'other_device';

export interface LicenceState {
  status: LicenceStatus;
  required: boolean;
  /** As people see it: `ORQ-7K2M-9QXP`. */
  serial: string | null;
  name: string | null;
  channel: string | null;
  /** ISO time a trial, annual or legacy key ends; null for perpetual and lifetime licences. */
  endsAt: string | null;
  plan: 'perpetual' | 'trial' | 'annual' | 'lifetime' | 'remote' | 'team' | null;
  /** ISO time a perpetual licence's updates end. */
  supportUntil: string | null;
  /** The activation code's last four characters, when the licence came from one. */
  code4: string | null;
  /** While `not_covered`: the newest release the licence covers, to download. */
  lastCovered: { version: string; download: string } | null;
}

/** The one request this makes: no headers, no cookies; the answer's `Date` header is read. */
export type StatusFetch = (url: string, init: { signal: AbortSignal; cache: 'no-store'; credentials: 'omit' }) => Promise<{ ok: boolean; status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>;

/**
 * Where the account server and the status file are. A source checkout may point them elsewhere (a
 * fake account server for a local check); a release never takes the override, so a local server
 * cannot replay a signed answer to it.
 */
export function licenceUrls(source: RuntimeVersion['source'], env: NodeJS.ProcessEnv, required: boolean): { account: string | null; status: string | null } {
  const overridable = source !== 'release';
  return {
    account: (overridable ? env.ORQESTRIA_ACCOUNT_URL : undefined) ?? (!overridable || required ? ACCOUNT_API : null),
    status: (overridable ? env.ORQESTRIA_LICENCE_STATUS_URL : undefined) ?? (!overridable || required ? DEFAULT_STATUS_URL : null),
  };
}

/** Solo is local-first. Only explicit legacy checks in a checkout gate local work. */
export function licenceRequired(version: RuntimeVersion, env: NodeJS.ProcessEnv): boolean {
  if (env.ORQESTRIA_BACKEND === 'scripted') return false;
  return version.source !== 'release' && env.ORQESTRIA_LICENCE === 'required';
}

const statusBodySchema = z.object({ status: z.string() });
// Unknown fields are ignored, so the account server can add its list of redeemed keys later.
const statusPayloadSchema = z.object({ iat: z.number(), withdrawn: z.array(z.string()) });
const timeFileSchema = z.object({
  seenMs: z.number(),
  offsetMs: z.number(),
  withdrawn: z.array(z.string()),
  statusIat: z.number().optional(),
  revoked: z.object({ hash: z.string(), reason: z.enum(['withdrawn', 'released']) }).nullish(),
});

const documentHash = (text: string) => createHash('sha256').update(text).digest('hex');

interface LicenceServiceDeps {
  secretsDir: string;
  required: boolean;
  trusted: TrustedKey[];
  /** Null: the status file is never read (a source checkout). */
  statusUrl: string | null;
  fetch?: StatusFetch;
  now?: () => number;
  /** A clock that only goes forward while the runtime runs; tests move it themselves. */
  monotonic?: () => number;
  intervalMs?: number;
  startDelayMs?: number;
  timeoutMs?: number;
  /** This build's release day (RuntimeVersion.date); null in a checkout, whose builds every licence covers. */
  buildDate?: string | null;
  /** This Mac, or how to find it: looked up only when a licence tied to a Mac is judged (it runs ioreg). */
  device?: Device | (() => Device);
  /** The releases kept on orqestria.com (updates.ts fetchReleases), for a licence past its support. */
  releases?: () => Promise<ReleaseEntry[]>;
  /** Asks the account server for a newer licence (licence/account.ts): null when nothing changed or it cannot be reached. */
  refresh?: (licence: string) => Promise<string | null>;
}

/**
 * A refreshed licence replaces the stored one only when it is the same licence, no older, and gives
 * no less: a server restored from an old backup, or a mistyped extension, never shortens what a
 * person has.
 */
function acceptsRefresh(stored: LicenceClaims, offered: LicenceClaims): boolean {
  if (offered.sn !== stored.sn || offered.iat < stored.iat) return false;
  // A paid upgrade must retain the same device binding, including a known hardware fingerprint.
  if (offered.plan === 'lifetime' && (stored.plan === 'annual' || stored.plan === 'lifetime')) {
    return offered.dev === stored.dev && offered.hw === stored.hw;
  }
  if ((stored.plan === 'remote' || stored.plan === 'team') && (offered.plan === 'remote' || offered.plan === 'team')) {
    return stored.dev !== undefined && offered.dev === stored.dev && offered.hw === stored.hw && offered.exp >= stored.exp;
  }
  if (offered.plan !== stored.plan) return false;
  if (stored.plan === 'perpetual' && offered.plan === 'perpetual') return offered.sup >= stored.sup;
  return 'exp' in stored && 'exp' in offered && offered.exp >= stored.exp;
}

/** Time-limited plans stop at exp; perpetual and lifetime plans keep working. */
function useEndsMs(claims: LicenceClaims): number {
  return 'exp' in claims ? claims.exp * 1000 : Number.POSITIVE_INFINITY;
}

export class LicenceService {
  private readonly d: Required<Omit<LicenceServiceDeps, 'statusUrl' | 'buildDate' | 'device'>> & { statusUrl: string | null; buildDate: string | null };
  private readonly findDevice: () => Device;
  private device: Device | null = null;
  /** When this Mac was last looked up; a lookup without a fingerprint is tried again a minute later. */
  private deviceMono = Number.NEGATIVE_INFINITY;
  private readonly keyFile: string;
  private readonly timeFile: string;
  private key: { text: string; claims: LicenceClaims } | null = null;
  private seenMs: number;
  private offsetMs = 0;
  private withdrawn: string[] = [];
  /** The newest status file's time; an older one (a replay, a server rebuilt from an old backup) is ignored. */
  private statusIat = 0;
  private lastCovered: { version: string; download: string } | null = null;
  /** The releases were read for the stored licence and none was covered: not again until another licence. */
  private releasesChecked = false;
  /** The stored document, as the account server answered a refresh: withdrawn, or moved to another Mac. Only that document. */
  private revoked: { hash: string; reason: 'withdrawn' | 'released' } | null = null;
  private refreshMono = Number.NEGATIVE_INFINITY;
  private hostedRefresh: { at: number; result: Promise<void> } | null = null;
  private lastMono: number;
  private persistedMono = Number.NEGATIVE_INFINITY;
  private soonMono = Number.NEGATIVE_INFINITY;
  private lastStatus: LicenceStatus;
  private readonly listeners: Array<(state: LicenceState) => void> = [];
  private timer: NodeJS.Timeout | null = null;
  private interval: NodeJS.Timeout | null = null;
  private tick: NodeJS.Timeout | null = null;

  constructor(deps: LicenceServiceDeps) {
    this.d = {
      fetch: (url, init) => globalThis.fetch(url, init),
      now: Date.now,
      monotonic: () => performance.now(),
      intervalMs: LICENCE_INTERVAL_MS,
      startDelayMs: 10_000,
      timeoutMs: 10_000,
      buildDate: null,
      releases: async () => [],
      refresh: async () => null,
      ...deps,
    };
    const device = deps.device ?? { id: 'unknown', name: '', hw: null };
    this.findDevice = typeof device === 'function' ? device : () => device;
    this.keyFile = join(deps.secretsDir, 'licence.key');
    this.timeFile = join(deps.secretsDir, 'licence-time.json');
    this.lastMono = this.d.monotonic();
    this.seenMs = this.d.now();
    this.load();
    this.lastStatus = this.evaluate().status;
  }

  state(): LicenceState {
    const state = this.evaluate();
    if (state.status !== this.lastStatus) {
      this.lastStatus = state.status;
      // An end reached is remembered at once, so a restart with the clock turned back still knows it.
      this.persist();
      for (const listener of this.listeners) listener(state);
    }
    return state;
  }

  allowsAgents(): boolean {
    if (!this.d.required) return true;
    const { status } = this.state();
    return status === 'not_required' || status === 'valid' || status === 'ending';
  }

  /** Stores a pasted key once it checks out; a refused key leaves the stored one as it was. */
  activate(text: string): LicenceState {
    const checked = checkKey(text, this.d.trusted);
    if (!checked.ok) throw new DomainError('validation_error', m.srv_core_licence_invalid(), { reason: 'invalid' });
    const { claims } = checked;
    if (this.withdrawn.includes(claims.sn)) throw new DomainError('validation_error', m.srv_core_licence_withdrawn(), { reason: 'withdrawn' });
    if (this.effectiveNow() >= useEndsMs(claims)) {
      const date = new Intl.DateTimeFormat(getLocale(), { dateStyle: 'long' }).format(new Date(useEndsMs(claims)));
      throw new DomainError('validation_error', m.srv_core_licence_ended({ date }), { reason: 'ended' });
    }
    if (this.forOtherDevice(claims)) throw new DomainError('validation_error', m.srv_core_licence_other_device(), { reason: 'other_device' });
    return this.store(normaliseKey(text)!, claims);
  }

  /**
   * Stores a licence the account server issued for this Mac (licence/account.ts). One signed for
   * another Mac or by an unknown issuer is refused, and the stored one stays.
   */
  install(licence: string): LicenceState {
    const checked = checkKey(licence, this.d.trusted);
    if (!checked.ok) throw new DomainError('validation_error', m.srv_core_licence_invalid(), { reason: 'invalid' });
    if (this.forOtherDevice(checked.claims)) throw new DomainError('validation_error', m.srv_core_licence_other_device(), { reason: 'other_device' });
    return this.store(normaliseKey(licence)!, checked.claims);
  }

  /**
   * Asks the account server for a newer licence for the one stored (a licence activated on a Mac):
   * renewed updates replace it, a withdrawal makes it withdrawn, and no answer changes nothing.
   */
  async refreshLicence(): Promise<void> {
    const key = this.key;
    if (!key || key.claims.dev === undefined) return;
    try {
      const newer = await this.d.refresh(key.text);
      const checked = newer ? checkKey(newer, this.d.trusted) : null;
      if (newer && checked?.ok && this.key === key && acceptsRefresh(key.claims, checked.claims)) this.install(newer);
    } catch (error) {
      const reason = error instanceof DomainError ? (error.details as { reason?: string } | undefined)?.reason : undefined;
      // Only this document stops: the serial is not withdrawn on this Mac, so a licence moved back here
      // (a new document for the same serial) works again. Real withdrawals come with the status file.
      if ((reason === 'withdrawn' || reason === 'released') && this.key === key) {
        this.revoked = { hash: documentHash(key.text), reason };
        this.persist();
      }
    }
    this.state();
  }

  /** A paid period may have renewed since the last background poll. Only hosted
   * work waits for this lookup. Phone and browser retries share it for a minute. */
  async refreshForHostedAccess(): Promise<void> {
    if (!this.key?.claims.dev || this.state().status !== 'ended') return;
    const at = this.d.monotonic();
    if (!this.hostedRefresh || at - this.hostedRefresh.at >= SOON_MS) {
      this.hostedRefresh = { at, result: this.refreshLicence() };
    }
    return this.hostedRefresh.result;
  }

  /** The stored licence's serial (`sn`), which the hosting API names the licence by (publish/hosting/client.ts). */
  serialNumber(): string | null {
    return this.key?.claims.sn ?? null;
  }

  /** The licence text stored now, which the account server refreshes (licence/account.ts). */
  licenceText(): string | null {
    return this.key?.text ?? null;
  }

  private store(text: string, claims: LicenceClaims): LicenceState {
    this.ensureDir();
    writeFileSync(this.keyFile, text, { mode: 0o600 });
    chmodSync(this.keyFile, 0o600);
    this.key = { text, claims };
    this.hostedRefresh = null;
    this.lastCovered = null;
    this.releasesChecked = false;
    if (this.revoked && this.revoked.hash !== documentHash(text)) {
      this.revoked = null;
      this.persist();
    }
    return this.state();
  }

  /** A licence tied to another Mac: another device ID, or another (or no) hardware fingerprint. */
  private forOtherDevice(claims: LicenceClaims): boolean {
    if (claims.dev === undefined && claims.hw === undefined) return false;
    const mono = this.d.monotonic();
    if (!this.device || (this.device.hw === null && mono - this.deviceMono >= DEVICE_RETRY_MS)) {
      this.deviceMono = mono;
      try {
        this.device = this.findDevice();
      } catch {
        this.device ??= { id: 'unknown', name: '', hw: null };
      }
    }
    // While the hardware cannot be told (a probe that failed), the device ID alone decides: a paying
    // person is never locked out by a probe.
    return (claims.dev !== undefined && claims.dev !== this.device.id) || (claims.hw !== undefined && this.device.hw !== null && claims.hw !== this.device.hw);
  }

  /** Reads the status file once; never throws. */
  async refreshStatus(): Promise<void> {
    if (!this.d.statusUrl) return;
    try {
      const res = await this.d.fetch(this.d.statusUrl, { signal: AbortSignal.timeout(this.d.timeoutMs), cache: 'no-store', credentials: 'omit' });
      if (!res.ok) return;
      const body = statusBodySchema.safeParse(JSON.parse(await res.text()));
      if (!body.success) return;
      const checked = verifyJws(body.data.status, this.d.trusted);
      if (!checked.ok) return;
      const payload = statusPayloadSchema.safeParse(checked.payload);
      if (!payload.success) return;
      // An older list (a replay, a server restored from an old backup) changes nothing, and a newer one
      // adds to what is known: a withdrawn key never comes back.
      if (payload.data.iat >= this.statusIat) {
        this.statusIat = payload.data.iat;
        this.withdrawn = [...new Set([...this.withdrawn, ...payload.data.withdrawn])];
      }
      const trustedTime = Date.parse(res.headers.get('date') ?? '');
      if (Number.isFinite(trustedTime)) {
        // The answer's time replaces what is remembered, in both directions.
        this.offsetMs = trustedTime - this.d.now();
        this.seenMs = trustedTime;
        this.lastMono = this.d.monotonic();
      } else {
        this.seenMs = Math.max(this.seenMs, payload.data.iat * 1000);
      }
      this.persist();
    } catch {
      // Offline, too slow or not what it should be: the next look tries again.
    }
    this.state();
  }

  /**
   * Reads the status file now unless it was read out of turn in the last minute: before a pasted key
   * is judged, so a clock moved forward does not refuse it as ended.
   */
  async refreshSoon(): Promise<void> {
    if (!this.d.statusUrl) return;
    const mono = this.d.monotonic();
    if (mono - this.soonMono < SOON_MS) return;
    this.soonMono = mono;
    await this.refreshStatus();
  }

  /**
   * While the key looks ended or withdrawn, the status file may say otherwise (the trusted time):
   * read it soon. While this build is past the licence's support, find the newest release it covers.
   */
  async refreshIfBlocked(): Promise<void> {
    if (!this.d.required) return;
    const { status } = this.state();
    if (status === 'ended' || status === 'withdrawn') await this.refreshSoon();
    if (status !== 'not_covered') return;
    // A renewal paid meanwhile: ask for the renewed licence soon, not only with the 6-hourly look.
    const mono = this.d.monotonic();
    if (mono - this.refreshMono >= SOON_MS) {
      this.refreshMono = mono;
      await this.refreshLicence();
    }
    if (this.state().status === 'not_covered' && this.key?.claims.plan === 'perpetual' && !this.lastCovered && !this.releasesChecked) {
      this.releasesChecked = true;
      const sup = this.key.claims.sup * 1000;
      const covered = (await this.d.releases().catch(() => [])).filter((r) => Date.parse(`${r.date}T00:00:00Z`) <= sup);
      const newest = covered.sort((a, b) => b.date.localeCompare(a.date))[0];
      if (newest) this.lastCovered = { version: newest.version, download: newest.download };
    }
  }

  onChange(listener: (state: LicenceState) => void): void {
    this.listeners.push(listener);
  }

  start(): void {
    if (this.tick) return;
    this.state();
    this.tick = setInterval(() => this.state(), TICK_MS);
    this.tick.unref();
    if (!this.d.statusUrl) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      // With the update check's rhythm: the status file, then this Mac's licence (renewals, withdrawals).
      const refresh = () => {
        if (this.key || this.d.required) void this.refreshStatus().then(() => this.refreshLicence());
      };
      refresh();
      this.interval = setInterval(refresh, this.d.intervalMs);
      this.interval.unref();
    }, this.d.startDelayMs);
    this.timer.unref();
  }

  stop(): void {
    for (const t of [this.timer, this.interval, this.tick]) if (t) clearInterval(t);
    this.timer = null;
    this.interval = null;
    this.tick = null;
  }

  private evaluate(): LicenceState {
    const empty = { serial: null, name: null, channel: null, endsAt: null, plan: null, supportUntil: null, code4: null, lastCovered: null };
    if (!this.key && !this.d.required) return { status: 'not_required', required: false, ...empty };
    if (!this.key) return { status: 'missing', required: true, ...empty };
    const { claims } = this.key;
    const endsMs = useEndsMs(claims);
    const supMs = claims.plan === 'perpetual' ? claims.sup * 1000 : null;
    const now = this.effectiveNow();
    // A build is covered when it was built on or before the day updates end.
    const covered = !this.d.required || supMs === null || this.d.buildDate === null || Date.parse(`${this.d.buildDate}T00:00:00Z`) <= supMs;
    const revoked = this.revoked && this.revoked.hash === documentHash(this.key.text) ? this.revoked.reason : null;
    const status: LicenceStatus = this.withdrawn.includes(claims.sn) || revoked === 'withdrawn' ? 'withdrawn'
      : revoked === 'released' || this.forOtherDevice(claims) ? 'other_device'
        : now >= endsMs ? 'ended'
          : endsMs - now <= ENDING_MS ? 'ending'
            : !covered ? 'not_covered'
              : 'valid';
    return {
      status,
      required: this.d.required,
      serial: displaySerial(claims.sn),
      name: claims.name ?? null,
      channel: claims.src,
      endsAt: Number.isFinite(endsMs) ? new Date(endsMs).toISOString() : null,
      plan: claims.plan === 'full' ? 'trial' : claims.plan,
      supportUntil: supMs === null ? null : new Date(supMs).toISOString(),
      code4: claims.c4 ?? null,
      lastCovered: status === 'not_covered' ? this.lastCovered : null,
    };
  }

  /** The latest time seen: never earlier than before, and counting while the runtime runs. */
  private effectiveNow(): number {
    const mono = this.d.monotonic();
    const elapsed = Math.max(0, mono - this.lastMono);
    this.lastMono = mono;
    this.seenMs = Math.max(this.seenMs + elapsed, this.d.now() + this.offsetMs);
    if (mono - this.persistedMono >= PERSIST_MS) this.persist();
    return this.seenMs;
  }

  private load(): void {
    try {
      const time = timeFileSchema.safeParse(JSON.parse(readFileSync(this.timeFile, 'utf8')));
      if (time.success) {
        this.seenMs = Math.max(time.data.seenMs, this.d.now() + time.data.offsetMs);
        this.offsetMs = time.data.offsetMs;
        this.withdrawn = time.data.withdrawn;
        this.statusIat = time.data.statusIat ?? 0;
        this.revoked = time.data.revoked ?? null;
      }
    } catch {
      // No time remembered yet.
    }
    if (!existsSync(this.keyFile)) return;
    try {
      const text = readFileSync(this.keyFile, 'utf8');
      const checked = checkKey(text, this.d.trusted);
      // A key no trusted issuer signed (one taken off the list in an update) counts as no key.
      if (checked.ok) this.key = { text, claims: checked.claims };
    } catch {
      // A key file that cannot be read counts as no key: the window asks for one, the runtime still starts.
    }
  }

  private persist(): void {
    this.persistedMono = this.d.monotonic();
    try {
      this.ensureDir();
      writeFileSync(this.timeFile, JSON.stringify({ seenMs: this.seenMs, offsetMs: this.offsetMs, withdrawn: this.withdrawn, statusIat: this.statusIat, revoked: this.revoked }), { mode: 0o600 });
    } catch {
      // A data folder that cannot be written keeps the time in memory until the next try.
    }
  }

  private ensureDir(): void {
    mkdirSync(this.d.secretsDir, { recursive: true, mode: 0o700 });
    chmodSync(this.d.secretsDir, 0o700);
  }
}
