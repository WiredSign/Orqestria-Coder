/**
 * The account server, as Orqestria talks to it (perpetual licence design, the API contract in
 * docs/superpowers/plans/2026-10-25-perpetual-licence-app.md): a typed activation code becomes a
 * licence signed for this Mac, a licence can move to this Mac from another, a stored licence is
 * refreshed (renewed updates, a withdrawal), and the offer below the code boxes is read. The offer is
 * kept in the data folder, so the window shows it offline too.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { getLocale, m } from '@orqestria/i18n';
import { z } from 'zod';
import { DomainError } from '../errors.ts';
import type { Device, DeviceDescription, DeviceMetadata } from './device.ts';
import { displayCode, normaliseCode } from './key.ts';

export const ACCOUNT_API = 'https://orqestria.com/api/v1';

export type AccountFetch = (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface Offer {
  prices: Array<{ currency: 'HUF' | 'EUR'; licence: number; renewal: number; net: boolean }>;
  buyUrl: string;
  renewUrl: string;
  terms: { url: string; version: string };
  privacy: { url: string; version: string };
  support: string;
}

const PRICE_URL = 'https://orqestria.com/price';
const priceSchema = z.object({ currency: z.enum(['HUF', 'EUR']), licence: z.coerce.number().finite(), renewal: z.coerce.number().finite(), net: z.boolean() });
const versionSchema = z.object({ url: z.unknown(), version: z.string().min(1) });

/** An https address, or the fallback: the offer's addresses end up as links on Orqestria's own page. */
function httpsUrl(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  try {
    return new URL(value).protocol === 'https:' ? value : fallback;
  } catch {
    return fallback;
  }
}

/**
 * The offer as the server (or the kept copy) gives it, read leniently: a price that does not parse
 * is left out and an address that is not https falls back, so a slip in the admin never stops
 * anyone from activating. Only the versions of the terms are required, because activating accepts them.
 */
function readOffer(value: unknown): Offer | null {
  if (!value || typeof value !== 'object') return null;
  const o = value as Record<string, unknown>;
  const terms = versionSchema.safeParse(o.terms);
  const privacy = versionSchema.safeParse(o.privacy);
  if (!terms.success || !privacy.success) return null;
  const prices = (Array.isArray(o.prices) ? o.prices : []).flatMap((price) => {
    const parsed = priceSchema.safeParse(price);
    return parsed.success ? [parsed.data] : [];
  });
  return {
    prices,
    buyUrl: httpsUrl(o.buyUrl, PRICE_URL),
    renewUrl: httpsUrl(o.renewUrl, PRICE_URL),
    terms: { url: httpsUrl(terms.data.url, 'https://orqestria.com/terms'), version: terms.data.version },
    privacy: { url: httpsUrl(privacy.data.url, 'https://orqestria.com/privacy'), version: privacy.data.version },
    support: typeof o.support === 'string' && o.support.trim() ? o.support.trim() : DEFAULT_SUPPORT,
  };
}

/** `released`: a refresh for a Mac the licence has moved away from (or the admin released); `withdrawn`: the licence itself. */
export type AccountReason = 'invalid' | 'withdrawn' | 'released' | 'trial_ended' | 'licence_ended' | 'too_many_devices' | 'too_many_moves' | 'terms_outdated' | 'rate_limited' | 'unreachable';

export interface Accepted {
  terms: string;
  privacy: string;
}

const devicesSchema = z.array(z.object({ id: z.string(), name: z.string(), lastSeen: z.string().nullable() }));
const errorSchema = z.object({ error: z.string(), devices: devicesSchema.optional() });
const licenceAnswer = z.object({ licence: z.string().min(1) });
const SERVER_REASONS = new Set<AccountReason>(['invalid', 'withdrawn', 'released', 'trial_ended', 'licence_ended', 'too_many_devices', 'too_many_moves', 'terms_outdated', 'rate_limited']);
const TIMEOUT_MS = 15_000;
/** Until the offer has been read once (perpetual licence design, "The support address"). */
const DEFAULT_SUPPORT = 'info@contenttrail.com';

export class LicenceAccount {
  private readonly d: { base: string | null; fetch: AccountFetch; device: () => Device; describeDevice?: (device: Device) => DeviceDescription; appVersion: string; offerFile: string };

  constructor(d: { base: string | null; fetch?: AccountFetch; device: () => Device; describeDevice?: (device: Device) => DeviceDescription; appVersion: string; offerFile: string }) {
    this.d = { fetch: (url, init) => globalThis.fetch(url, init), ...d };
  }

  /** The offer: fresh from the server when it answers, else the last one kept; null when there was never one. */
  async offer(): Promise<Offer | null> {
    if (!this.d.base) return null;
    try {
      const res = await this.d.fetch(`${this.d.base}/offer`, { method: 'GET', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: 'application/json' } });
      const offer = res.ok ? readOffer(await res.json()) : null;
      if (offer) {
        writeFileSync(this.d.offerFile, JSON.stringify(offer));
        return offer;
      }
    } catch {
      // Offline or not what it should be: the kept one below.
    }
    return this.cachedOffer();
  }

  /** The offer as last kept, without asking the server (the update check reads its renewal address). */
  cachedOffer(): Offer | null {
    try {
      return readOffer(JSON.parse(readFileSync(this.d.offerFile, 'utf8')));
    } catch {
      return null;
    }
  }

  /** The licence for this Mac in exchange for a code. A text that cannot be a code is refused without asking. */
  async activate(code: string, accepted: Accepted): Promise<string> {
    const normal = this.codeOf(code);
    return this.licenceFrom('/licences/activate', { code: displayCode(normal), ...this.thisMac(), accepted });
  }

  /** The licence moved from the Mac `fromDeviceId` to this one, within the server's limit. */
  async move(code: string, fromDeviceId: string, accepted: Accepted): Promise<string> {
    const normal = this.codeOf(code);
    return this.licenceFrom('/licences/move', { code: displayCode(normal), fromDeviceId, ...this.thisMac(), accepted });
  }

  /**
   * A newer licence (updates renewed, a trial extended), or null when nothing changed or the server
   * cannot be reached. A withdrawn licence throws with the reason `withdrawn`, a licence that moved
   * to another Mac with `released`.
   */
  async refresh(licence: string): Promise<string | null> {
    if (!this.d.base) return null;
    try {
      const { deviceName, appVersion, deviceMetadata } = this.thisMac();
      const body = await this.post('/licences/refresh', { licence, deviceName, appVersion, ...(deviceMetadata ? { deviceMetadata } : {}) });
      return 'licence' in body && typeof body.licence === 'string' ? body.licence : null;
    } catch (error) {
      const reason = error instanceof DomainError ? (error.details as { reason?: string } | undefined)?.reason : undefined;
      if (reason === 'withdrawn' || reason === 'released') throw error;
      return null;
    }
  }

  /**
   * Reports a licence-protection incident (licence/protection.ts) over the same authenticated channel.
   * True when the server accepted it or will never accept it (a 4xx: stop retrying); false only for a
   * transient failure (offline, a 5xx), so the incident stays queued for the next tick. Carries no new
   * personal data: the body is what activation already sends plus the technical signal.
   */
  async incident(report: object): Promise<boolean> {
    if (!this.d.base) return false;
    try {
      const res = await this.d.fetch(`${this.d.base}/licences/incident`, {
        method: 'POST',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(report),
      });
      return res.ok || (res.status >= 400 && res.status < 500);
    } catch {
      return false;
    }
  }

  private codeOf(code: string): string {
    const normal = normaliseCode(code);
    if (!normal) throw failure('invalid');
    return normal;
  }

  private thisMac(): { deviceId: string; deviceName: string; hw: string | null; appVersion: string; deviceMetadata?: DeviceMetadata } {
    const device = this.d.device();
    let description: DeviceDescription = device;
    try { description = this.d.describeDevice?.(device) ?? device; } catch { /* Optional probes never block licensing. */ }
    return { deviceId: device.id, deviceName: description.name, hw: device.hw, appVersion: this.d.appVersion, ...(description.deviceMetadata ? { deviceMetadata: description.deviceMetadata } : {}) };
  }

  private async licenceFrom(path: string, body: object): Promise<string> {
    const answer = licenceAnswer.safeParse(await this.post(path, body));
    if (!answer.success) throw failure('unreachable');
    return answer.data.licence;
  }

  /** One request; any answer that is not a success becomes a DomainError with its reason. */
  private async post(path: string, body: object): Promise<Record<string, unknown>> {
    if (!this.d.base) throw failure('unreachable');
    let res: Awaited<ReturnType<AccountFetch>>;
    try {
      res = await this.d.fetch(`${this.d.base}${path}`, {
        method: 'POST',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Accept-Language': getLocale() },
        body: JSON.stringify(body),
      });
    } catch {
      throw failure('unreachable');
    }
    const data = await res.json().catch(() => null) as unknown;
    if (res.ok && data && typeof data === 'object') return data as Record<string, unknown>;
    const error = errorSchema.safeParse(data);
    const reason = error.success && SERVER_REASONS.has(error.data.error as AccountReason) ? error.data.error as AccountReason : 'unreachable';
    throw failure(reason, reason === 'too_many_devices' && error.success ? error.data.devices ?? [] : undefined, this.support());
  }

  /** Where to write for help: the offer's address, kept with the offer. */
  private support(): string {
    return this.cachedOffer()?.support ?? DEFAULT_SUPPORT;
  }
}

/** A refusal in the person's language, with the reason (and the Macs) for the window. */
function failure(reason: AccountReason, devices?: Array<{ id: string; name: string; lastSeen: string | null }>, support = DEFAULT_SUPPORT): DomainError {
  const message = {
    invalid: () => m.srv_core_licence_code_invalid(),
    withdrawn: () => m.srv_core_licence_withdrawn(),
    released: () => m.srv_core_licence_other_device(),
    trial_ended: () => m.srv_core_licence_trial_ended(),
    licence_ended: () => m.srv_core_licence_annual_ended(),
    too_many_devices: () => m.srv_core_licence_too_many_devices(),
    too_many_moves: () => m.srv_core_licence_too_many_moves({ support }),
    terms_outdated: () => m.srv_core_licence_terms_outdated(),
    rate_limited: () => m.srv_core_licence_rate_limited(),
    unreachable: () => m.srv_core_licence_unreachable(),
  }[reason]();
  return new DomainError('validation_error', message, { reason, ...(devices ? { devices } : {}) });
}
