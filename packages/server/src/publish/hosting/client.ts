/**
 * The hosting API as Orqestria calls it (orqestria-account docs/api/hosting-v1.md). Binding a new
 * device key proves the key with each step; every other call is signed by the confirmed key.
 *
 * - A refusal becomes a DomainError whose `details.reason` is the contract's code, or one of the
 *   client's own: `unreachable`, `store_unavailable`, `not_registered`, `no_pending`, `clock`.
 * - A signed call refused as `unauthenticated` means the key was revoked, unless the server's clock
 *   is further from this one than the signature window allows: then the key is kept and the reason
 *   is `clock`. A revoked key is dropped, so the next confirmation makes a new one.
 * - The account page address the server names is opened in a browser, so only an address on the
 *   account server's own origin is accepted.
 */
import { m, type LocalizedString } from '@orqestria/i18n';
import { z } from 'zod';
import { DomainError, type ErrorCode } from '../../errors.ts';
import {
  SIGNATURE_HEADERS, SIGNATURE_WINDOW_SECONDS, challengeMessage, fingerprint, readHostingError, readHostingOverview, readHostingTarget,
  readCheckoutHandoff, readHostingOperation, redeemMessage, requestMessage, type CheckoutHandoff, type HostingErrorCode, type HostingOperation, type HostingOverview, type HostingTarget,
} from './contract.ts';
import type { HostingDevice } from './identity.ts';
import { KeyStoreUnavailable } from './keyStore.ts';
import { signWith } from './keys.ts';

export type HostingFetch = (url: string, init: RequestInit) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export type HostingReason = HostingErrorCode | 'unknown' | 'unreachable' | 'store_unavailable' | 'not_registered' | 'no_pending' | 'clock' | 'no_licence' | 'already_registered'
  | 'release_blocked' | 'release_unknown' | 'upload_interrupted';

/** The eight fields of a request that starts an operation; nothing else is ever sent. */
export interface OperationRequest {
  idempotencyKey: string;
  licenceId: string;
  projectId: string;
  targetId: string | null;
  kind: 'create' | 'deploy';
  deployAfterCreate: boolean;
  approvalDigest: string;
  releaseDigest: string;
}

export interface DeviceRequest {
  challengeId: string;
  expiresAt: string;
  accountUrl: string;
  fingerprint: string;
}

const TIMEOUT_MS = 15_000;
/** A server clock further off than this explains a refused signature; a minute is left for the trip. */
const CLOCK_SLACK_MS = (SIGNATURE_WINDOW_SECONDS - 60) * 1000;
const challengeAnswer = z.object({ challengeId: z.string().min(1), expiresAt: z.iso.datetime(), accountUrl: z.string().url() });
const registeredAnswer = z.object({ subjectId: z.string().min(1), licenceId: z.string().min(1) });

function messageFor(reason: HostingReason): LocalizedString {
  switch (reason) {
    case 'unreachable': return m.srv_publish_hosting_unreachable();
    case 'store_unavailable': return m.srv_publish_hosting_store_unavailable();
    case 'not_registered': return m.srv_publish_hosting_not_registered();
    case 'no_pending': return m.srv_publish_hosting_no_pending();
    case 'no_licence': return m.srv_publish_hosting_no_licence();
    case 'already_registered': return m.srv_publish_hosting_already_registered();
    case 'clock': return m.srv_publish_hosting_clock();
    case 'unauthenticated': return m.srv_publish_hosting_unauthenticated();
    case 'forbidden': return m.srv_publish_hosting_forbidden();
    case 'target_not_found': return m.srv_publish_hosting_target_not_found();
    case 'confirmation_required': return m.srv_publish_hosting_confirmation_required();
    case 'recovery_code_invalid': return m.srv_publish_hosting_recovery_code_invalid();
    case 'rate_limited': return m.srv_publish_hosting_rate_limited();
    case 'approval_changed': return m.srv_publish_hosting_approval_changed();
    case 'release_blocked': return m.srv_publish_hosting_release_blocked();
    case 'release_unknown': return m.srv_publish_hosting_release_unknown();
    case 'upload_interrupted': return m.srv_publish_hosting_upload_interrupted();
    default: return m.srv_publish_hosting_refused({ code: reason });
  }
}

const CODES: Partial<Record<HostingReason, ErrorCode>> = {
  target_not_found: 'not_found',
  confirmation_required: 'conflict',
  quota_unavailable: 'conflict',
  payment_locked: 'conflict',
  admin_locked: 'conflict',
  idempotency_conflict: 'conflict',
  approval_changed: 'conflict',
  release_unknown: 'not_found',
};

/** A refusal; `operationId` names the operation it concerns, when one was started. */
export function hostingFailure(reason: HostingReason, operationId?: string): DomainError {
  return new DomainError(CODES[reason] ?? 'validation_error', messageFor(reason), operationId === undefined ? { reason } : { reason, operationId });
}

export class HostingClient {
  private readonly fetch: HostingFetch;

  private readonly d: { base: string | null; device: HostingDevice; fetch?: HostingFetch; now?: () => number };

  constructor(d: { base: string | null; device: HostingDevice; fetch?: HostingFetch; now?: () => number }) {
    this.d = d;
    this.fetch = d.fetch ?? ((url, init) => globalThis.fetch(url, init));
  }

  /**
   * Asks the account server to bind a new key of this installation to the licence; the owner's page
   * shows the code. `licence` is the signed licence this Orqestria was activated with.
   */
  async requestDevice(licenceId: string, licence: string, deviceName: string): Promise<DeviceRequest> {
    const key = await this.guard(() => this.d.device.keyForRequest());
    const signedAt = this.seconds();
    const proof = signWith(key.secret, challengeMessage(licenceId, key.publicKey, signedAt));
    const answer = challengeAnswer.safeParse(await this.call('POST', '/hosting/device-challenges', { licenceId, licence, publicKey: key.publicKey, deviceName, signedAt, proof }));
    if (!answer.success || !this.onAccountServer(answer.data.accountUrl)) throw hostingFailure('unreachable');
    await this.d.device.waiting(answer.data, licenceId);
    return { ...answer.data, fingerprint: fingerprint(key.publicKey) };
  }

  /** Redeems the owner's one-time code for the waiting request. */
  async redeemDeviceChallenge(code: string): Promise<void> {
    const status = await this.guard(() => this.d.device.status());
    if (status.state !== 'pending' || !status.challenge) throw hostingFailure('no_pending');
    const { challengeId } = status.challenge;
    const signedAt = this.seconds();
    const proof = await this.guard(() => this.d.device.signPending(redeemMessage(challengeId, signedAt)));
    if (!proof) throw hostingFailure('no_pending');
    const answer = registeredAnswer.safeParse(await this.call('POST', `/hosting/device-challenges/${encodeURIComponent(challengeId)}/redeem`, { code: code.replace(/\s+/g, ''), signedAt, proof }));
    if (!answer.success) throw hostingFailure('unreachable');
    await this.d.device.confirmed(answer.data.subjectId, answer.data.licenceId);
  }

  async overview(licenceId: string, licence?: string | null): Promise<HostingOverview> {
    return readHostingOverview(await this.signedOrLicence(licenceId, licence ?? null, 'GET', `/hosting/licences/${encodeURIComponent(licenceId)}`)) ?? (() => { throw hostingFailure('unreachable'); })();
  }

  /** Binds a VPS of the licence to a project. It starts nothing; a takeover needs `confirm`. */
  async reconnect(licenceId: string, targetId: string, projectId: string, confirm: boolean): Promise<HostingTarget> {
    const body = await this.signed(licenceId, 'POST', '/hosting/projects/reconnect', { licenceId, targetId, projectId, confirm });
    return readHostingTarget(body) ?? (() => { throw hostingFailure('unreachable'); })();
  }

  /**
   * A single-use link for the licence's owner to buy server places. The browser opens it, so only a
   * link on the account server's own origin is taken.
   */
  async checkoutHandoff(licenceId: string, licence?: string | null): Promise<CheckoutHandoff> {
    const link = readCheckoutHandoff(await this.signedOrLicence(licenceId, licence ?? null, 'POST', '/hosting/checkout-handoffs', { licenceId }));
    if (!link || !this.onAccountServer(link.checkoutUrl)) throw hostingFailure('unreachable');
    return link;
  }

  /** Starts an operation, or answers the one this idempotency key already started. */
  async startOperation(licenceId: string, request: OperationRequest): Promise<HostingOperation> {
    return readHostingOperation(await this.signed(licenceId, 'POST', '/hosting/operations', request)) ?? (() => { throw hostingFailure('unreachable'); })();
  }

  async operation(licenceId: string, operationId: string): Promise<HostingOperation> {
    return readHostingOperation(await this.signed(licenceId, 'GET', `/hosting/operations/${encodeURIComponent(operationId)}`)) ?? (() => { throw hostingFailure('unreachable'); })();
  }

  /**
   * Uses the confirmed device key when this computer has one for the licence, or the activated
   * signed licence document so free places and checkout work before pairing a device key.
   */
  private async signedOrLicence(licenceId: string, licence: string | null, method: string, path: string, json?: object): Promise<unknown> {
    const signer = await this.guard(() => this.d.device.signer());
    if (signer && signer.licenceId === licenceId) {
      try {
        return await this.signed(licenceId, method, path, json);
      } catch (error) {
        if (!(error instanceof DomainError) || (error.details as { reason?: string } | undefined)?.reason !== 'unauthenticated' || !licence) throw error;
      }
    }
    if (!licence) throw hostingFailure('not_registered');
    return this.call(method, path, json, { 'X-Orqestria-Licence': licence });
  }

  private async signed(licenceId: string, method: string, path: string, json?: object): Promise<unknown> {
    const signer = await this.guard(() => this.d.device.signer());
    if (!signer || signer.licenceId !== licenceId) throw hostingFailure('not_registered');
    const url = this.url(path);
    const body = json === undefined ? '' : JSON.stringify(json);
    const timestamp = this.seconds();
    const { pathname, search } = new URL(url);
    const headers = {
      [SIGNATURE_HEADERS.subject]: signer.subjectId,
      [SIGNATURE_HEADERS.timestamp]: String(timestamp),
      [SIGNATURE_HEADERS.signature]: signer.sign(requestMessage(method, `${pathname}${search}`, timestamp, body)),
    };
    try {
      return await this.call(method, path, json, headers);
    } catch (error) {
      // A 401 that is not the clock (call() names that) means the server no longer accepts this key.
      if (error instanceof DomainError && (error.details as { reason?: string } | undefined)?.reason === 'unauthenticated') await this.d.device.forget();
      throw error;
    }
  }

  private async call(method: string, path: string, json?: object, headers: Record<string, string> = {}): Promise<unknown> {
    let res: Awaited<ReturnType<HostingFetch>>;
    try {
      res = await this.fetch(this.url(path), {
        method,
        // A redirect would carry the signature headers to another address.
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Accept: 'application/json', ...(json === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
      });
    } catch {
      throw hostingFailure('unreachable');
    }
    let data: unknown = null;
    try { data = JSON.parse(await res.text()); } catch { /* not JSON: read as below */ }
    if (res.ok) return data;
    const { code } = readHostingError(data);
    if (res.status === 401 && code === 'unauthenticated') {
      // A signed time the server found stale, because this clock and the server's disagree.
      const serverTime = Date.parse(res.headers?.get('date') ?? '');
      if (Number.isFinite(serverTime) && Math.abs(serverTime - this.now()) > CLOCK_SLACK_MS) throw hostingFailure('clock');
    }
    throw hostingFailure(code === 'unknown' && res.status >= 500 ? 'unreachable' : code);
  }

  private async guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof KeyStoreUnavailable) throw hostingFailure('store_unavailable');
      throw error;
    }
  }

  private url(path: string): string {
    if (!this.d.base) throw hostingFailure('unreachable');
    return `${this.d.base}${path}`;
  }

  private onAccountServer(address: string): boolean {
    try {
      return new URL(address).origin === new URL(this.url('/')).origin;
    } catch {
      return false;
    }
  }

  private seconds(): number {
    return Math.floor(this.now() / 1000);
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }
}
