/**
 * Phone access: pairings, paired phones and sessions (design:
 * docs/superpowers/specs/2026-12-10-telefonos-eleres-legal-modell-design.hu.md, ported from Orqestria Legal).
 *
 * - A pairing code is single-use and valid for 5 minutes; only its hash is stored.
 * - The phone claims the code with a device name and the public half of a device key, and gets a claim
 *   token. Pairing continues only after the person accepts on the computer (comparing a 6-digit code),
 *   and ends with the passkey registration, which creates the device.
 * - Sessions live in memory only (token hash): 12 hours, ended after 30 minutes idle; a revoked
 *   device's sessions end at its next request.
 */
import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify, type webcrypto } from 'node:crypto';
import { m } from '@orqestria/i18n';
import { transaction, type Db } from '../../db.ts';
import { DomainError } from '../../errors.ts';
import type { PairInfo } from './pairInfo.ts';

/** A P-256 public key in JWK form (the phone's WebCrypto key). */
export interface JsonWebKey { kty: string; crv: string; x: string; y: string }

const asJwk = (k: JsonWebKey) => ({ key: k as unknown as webcrypto.JsonWebKey, format: 'jwk' as const });

export const PAIRING_TTL_MS = 5 * 60_000;
export const SESSION_MAX_MS = 12 * 60 * 60_000;
export const SESSION_IDLE_MS = 30 * 60_000;
/** At most this many paired phones at a time. */
export const MAX_DEVICES = 5;

export type PairingState = 'waiting' | 'claimed' | 'confirmed' | 'rejected' | 'done';

export interface PhoneDevice {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface StoredDevice extends PhoneDevice {
  // The original public JWK, plus at most one home-screen app key bound to the same passkey.
  deviceKey: JsonWebKey & { homeKey?: JsonWebKey };
  credentialId: string | null;
  credentialKey: string | null;
  credentialCounter: number;
  revokedAt: string | null;
}

const sha = (v: string): string => createHash('sha256').update(v).digest('hex');
const token = (): string => randomBytes(32).toString('base64url');

/** Timing-safe comparison of equal-length hashes. */
export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Only a public P-256 EC key is accepted; a key carrying its private part is not. */
export function cleanDeviceKey(value: unknown): JsonWebKey {
  const k = value as Record<string, unknown> | null;
  if (!k || typeof k !== 'object' || k.kty !== 'EC' || k.crv !== 'P-256' || typeof k.x !== 'string' || typeof k.y !== 'string' || 'd' in k) {
    throw new DomainError('validation_error', m.srv_remote_phone_bad_device_key());
  }
  const jwk: JsonWebKey = { kty: 'EC', crv: 'P-256', x: k.x, y: k.y };
  try { createPublicKey(asJwk(jwk)); } catch { throw new DomainError('validation_error', m.srv_remote_phone_bad_device_key()); }
  return jwk;
}

/** A device-key signature (WebCrypto ECDSA P-256 / SHA-256, r||s, base64url). */
export function verifyDeviceSignature(jwk: JsonWebKey, data: string, signature: string): boolean {
  try {
    const key = createPublicKey(asJwk(jwk));
    return verify('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

export function cleanDeviceName(value: unknown): string {
  const name = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!name || name.length > 80 || /[\p{Cc}\p{Bidi_Control}]/u.test(name)) throw new DomainError('validation_error', m.srv_remote_phone_bad_name());
  return name;
}

interface PairingRow {
  id: string;
  code_hash: string;
  state: PairingState;
  claim_hash: string | null;
  device_name: string | null;
  device_key: string | null;
  device_id: string | null;
  created_at: string;
  expires_at: string;
}

interface DeviceRow {
  id: string;
  name: string;
  device_key: string;
  credential_id: string | null;
  credential_key: string | null;
  credential_counter: number;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

const toDevice = (r: DeviceRow): StoredDevice => ({
  id: r.id,
  name: r.name,
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
  deviceKey: JSON.parse(r.device_key) as JsonWebKey,
  credentialId: r.credential_id,
  credentialKey: r.credential_key,
  credentialCounter: r.credential_counter,
  revokedAt: r.revoked_at,
});

export const publicDevice = (d: StoredDevice): PhoneDevice => ({ id: d.id, name: d.name, createdAt: d.createdAt, lastUsedAt: d.lastUsedAt });

const expired = (row: PairingRow, now: Date): boolean => Date.parse(row.expires_at) <= now.getTime();

export type Invitation = { workspace: string; name: string; projectIds: string[] };
export const isMember = (id: string) => id.startsWith('member:');

/** A new pairing code for the QR code. Only its hash is stored. */
export function createPairing(db: Db, now: Date, invite?: Invitation): { id: string; code: string; expiresAt: string } {
  const id = (invite ? 'member:' : '') + randomUUID();
  const code = token();
  const expiresAt = new Date(now.getTime() + PAIRING_TTL_MS).toISOString();
  return transaction(db, () => {
    if (invite) {
      db.prepare('INSERT INTO workspace_members (id,workspace,name,project_ids,created_at) VALUES (?,?,?,?,?)')
        .run(id, invite.workspace, cleanDeviceName(invite.name), JSON.stringify(invite.projectIds), now.toISOString());
    }
    db.prepare(`INSERT INTO phone_pairings (id, code_hash, state, created_at, expires_at) VALUES (?, ?, 'waiting', ?, ?)`)
      .run(id, sha(code), now.toISOString(), expiresAt);
    db.prepare(`DELETE FROM phone_pairings WHERE expires_at < ? AND state != 'done'`).run(new Date(now.getTime() - PAIRING_TTL_MS).toISOString());
    return { id, code, expiresAt };
  });
}

// Network and browser details never reach the database, a log or the device list.
type PendingInfo = { info: PairInfo; timer: NodeJS.Timeout };
const pending = new WeakMap<Db, Map<string, PendingInfo>>();
function forget(db: Db, id: string): void {
  const map = pending.get(db);
  clearTimeout(map?.get(id)?.timer);
  map?.delete(id);
}

// The short comparison number cannot be used as a pairing or sign-in token.
function comparison(id: string, hash: string, key: string): string {
  const digest = sha(JSON.stringify(['orqestria-phone-compare-v1', id, hash, key]));
  return (parseInt(digest.slice(0, 12), 16) % 1_000_000).toString().padStart(6, '0');
}

/** Only one phone can claim a QR code. */
export function claimPairing(db: Db, code: unknown, input: { name: unknown; deviceKey: unknown; info?: PairInfo }, now: Date) {
  if (typeof code !== 'string' || code.length > 100) throw new DomainError('not_found', m.srv_remote_phone_bad_code());
  const name = cleanDeviceName(input.name);
  const key = JSON.stringify(cleanDeviceKey(input.deviceKey));
  const claimToken = token();
  const hash = sha(claimToken);
  const row = transaction(db, () => {
    const r = db.prepare('SELECT * FROM phone_pairings WHERE code_hash = ?').get(sha(code)) as PairingRow | undefined;
    if (!r || r.state !== 'waiting' || expired(r, now)) throw new DomainError('not_found', m.srv_remote_phone_bad_code());
    db.prepare(`UPDATE phone_pairings SET state = 'claimed', claim_hash = ?, device_name = ?, device_key = ? WHERE id = ?`)
      .run(hash, name, key, r.id);
    return r;
  });
  if (input.info) {
    const map = pending.get(db) ?? new Map<string, PendingInfo>();
    pending.set(db, map);
    const timer = setTimeout(() => map.delete(row.id), Date.parse(row.expires_at) - now.getTime()).unref();
    map.set(row.id, { info: input.info, timer });
  }
  return { claimToken, expiresAt: row.expires_at, comparisonCode: comparison(row.id, hash, key) };
}

/** What the computer shows while the person decides: the code and the details, until a decision. */
export function pairingView(db: Db, id: string, now: Date) {
  const row = db.prepare('SELECT * FROM phone_pairings WHERE id = ?').get(id) as PairingRow | undefined;
  if (!row) throw new DomainError('not_found', m.srv_remote_phone_no_pairing());
  const state: PairingState | 'expired' = row.state !== 'done' && row.state !== 'rejected' && expired(row, now) ? 'expired' : row.state;
  const base = { state, deviceName: row.device_name, deviceId: row.device_id };
  if (state !== 'claimed' || !row.claim_hash || !row.device_key) {
    forget(db, id);
    return base;
  }
  return { ...base, comparisonCode: comparison(id, row.claim_hash, row.device_key), info: pending.get(db)?.get(id)?.info };
}

export type PairDecision = { name?: unknown; comparisonCode?: unknown };

export function decidePairing(db: Db, id: string, accept: boolean, now: Date, decision: PairDecision = {}): void {
  transaction(db, () => {
    const row = db.prepare('SELECT * FROM phone_pairings WHERE id = ?').get(id) as PairingRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_remote_phone_no_pairing());
    if (row.state !== 'claimed' || expired(row, now)) throw new DomainError('conflict', m.srv_remote_phone_no_pairing());
    if (accept && !isMember(id) && activeDeviceCount(db) >= MAX_DEVICES) throw new DomainError('conflict', m.srv_remote_phone_too_many_devices({ max: MAX_DEVICES }));
    if (accept && (!row.claim_hash || !row.device_key || decision.comparisonCode !== comparison(id, row.claim_hash, row.device_key))) {
      throw new DomainError('conflict', m.srv_remote_phone_no_pairing());
    }
    const name = accept && decision.name !== undefined ? cleanDeviceName(decision.name) : row.device_name;
    db.prepare('UPDATE phone_pairings SET state = ?, device_name = ? WHERE id = ?').run(accept ? 'confirmed' : 'rejected', name, id);
  });
  forget(db, id);
}

function pairingByClaim(db: Db, claimToken: unknown, now: Date): PairingRow {
  if (typeof claimToken !== 'string' || claimToken.length > 100) throw new DomainError('unauthorized', m.srv_remote_phone_bad_claim());
  const row = db.prepare('SELECT * FROM phone_pairings WHERE claim_hash = ?').get(sha(claimToken)) as PairingRow | undefined;
  if (!row || (row.state !== 'done' && row.state !== 'rejected' && expired(row, now))) throw new DomainError('unauthorized', m.srv_remote_phone_bad_claim());
  return row;
}

/** The phone asks whether the computer accepted. */
export function claimStatus(db: Db, claimToken: unknown, now: Date): { state: PairingState; deviceName: string } {
  const row = pairingByClaim(db, claimToken, now);
  return { state: row.state, deviceName: row.device_name ?? '' };
}

/** After the passkey registration: the device exists and the pairing is closed. */
export function completePairing(db: Db, claimToken: unknown, credential: { id: string; publicKey: string; counter: number }, now: Date): PhoneDevice {
  return transaction(db, () => {
    const row = pairingByClaim(db, claimToken, now);
    if (row.state !== 'confirmed') throw new DomainError('conflict', m.srv_remote_phone_not_confirmed());
    const member = isMember(row.id);
    if (!member && activeDeviceCount(db) >= MAX_DEVICES) throw new DomainError('conflict', m.srv_remote_phone_too_many_devices({ max: MAX_DEVICES }));
    if (deviceByCredential(db, credential.id)) throw new DomainError('conflict', m.srv_remote_phone_bad_claim());
    const id = member ? row.id : randomUUID();
    if (member) {
      const result = db.prepare(`UPDATE workspace_members SET device_key=?, credential_id=?, credential_key=?, credential_counter=?
        WHERE id=? AND revoked_at IS NULL AND credential_id IS NULL`)
        .run(row.device_key, credential.id, credential.publicKey, credential.counter, id);
      if (!result.changes) throw new DomainError('unauthorized', m.srv_remote_phone_bad_claim());
    } else {
      db.prepare(`INSERT INTO phone_devices (id, name, device_key, credential_id, credential_key, credential_counter, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, row.device_name, row.device_key, credential.id, credential.publicKey, credential.counter, now.toISOString());
    }
    db.prepare(`UPDATE phone_pairings SET state = 'done', device_id = ?, claim_hash = NULL WHERE id = ?`).run(id, row.id);
    return publicDevice(deviceById(db, id)!);
  });
}

/** The claiming phone's device key (ties the passkey registration to the claim). */
export function claimDeviceKey(db: Db, claimToken: unknown, now: Date): JsonWebKey {
  const row = pairingByClaim(db, claimToken, now);
  return JSON.parse(row.device_key ?? '{}') as JsonWebKey;
}

function activeDeviceCount(db: Db): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM phone_devices WHERE revoked_at IS NULL').get() as { n: number }).n;
}

export function deviceById(db: Db, id: string): StoredDevice | null {
  const row = db.prepare(isMember(id) ? 'SELECT * FROM workspace_members WHERE id = ? AND credential_id IS NOT NULL' : 'SELECT * FROM phone_devices WHERE id = ?').get(id) as DeviceRow | undefined;
  return row ? toDevice(row) : null;
}

export function deviceByCredential(db: Db, credentialId: string): StoredDevice | null {
  const row = (db.prepare('SELECT * FROM phone_devices WHERE credential_id = ? AND revoked_at IS NULL').get(credentialId)
    ?? db.prepare('SELECT * FROM workspace_members WHERE credential_id = ? AND revoked_at IS NULL').get(credentialId)) as DeviceRow | undefined;
  return row ? toDevice(row) : null;
}

export function listDevices(db: Db): PhoneDevice[] {
  const rows = db.prepare('SELECT * FROM phone_devices WHERE revoked_at IS NULL ORDER BY created_at, rowid').all() as unknown as DeviceRow[];
  return rows.map((r) => publicDevice(toDevice(r)));
}

/** Revoked: the device cannot sign in again; its passkey and device key are void. */
export function revokeDevice(db: Db, id: string, now: Date): void {
  const res = db.prepare('UPDATE phone_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now.toISOString(), id);
  if (res.changes === 0) throw new DomainError('not_found', m.srv_remote_phone_no_device());
}

export function revokeAllDevices(db: Db, now: Date): void {
  db.prepare('UPDATE phone_devices SET revoked_at = ? WHERE revoked_at IS NULL').run(now.toISOString());
}

export function recordLogin(db: Db, id: string, counter: number, now: Date, homeKey?: JsonWebKey): void {
  const table = isMember(id) ? 'workspace_members' : 'phone_devices';
  const updated = db.prepare(`UPDATE ${table} SET credential_counter = ?, last_used_at = ?,
    device_key = CASE WHEN ? IS NULL THEN device_key ELSE json_set(device_key, '$.homeKey', json(?)) END
    WHERE id = ? AND revoked_at IS NULL`).run(counter, now.toISOString(), homeKey ? 1 : null, homeKey ? JSON.stringify(homeKey) : null, id);
  if (!updated.changes) throw new DomainError('unauthorized', m.srv_remote_phone_no_device());
}

export interface PhoneSession {
  deviceId: string;
  createdAt: number;
  lastSeen: number;
}

/** Phone sessions: in memory only, keyed by the token's hash. */
export class PhoneSessions {
  readonly #byHash = new Map<string, PhoneSession>();
  // A home-screen hand-over is not a session; only a fresh check of the paired passkey can use it.
  readonly #installs = new Map<string, { hash: string; expires: number }>();
  // One-time tickets that open a running app on its own subdomain (see gateway `/remote/apps/open`).
  readonly #appTickets = new Map<string, { appId: string; expires: number }>();

  prepareInstall(deviceId: string, now: Date): string {
    const ticket = token();
    for (const [id, item] of this.#installs) if (item.expires <= now.getTime()) this.#installs.delete(id);
    this.#installs.set(deviceId, { hash: sha(ticket), expires: now.getTime() + PAIRING_TTL_MS });
    return ticket;
  }

  installDevice(ticket: string | undefined, now: Date): string | undefined {
    if (!ticket || ticket.length !== 43) return;
    const hash = sha(ticket);
    for (const [id, item] of this.#installs) {
      if (item.expires <= now.getTime()) this.#installs.delete(id);
      else if (sameHash(item.hash, hash)) return id;
    }
  }

  cancelInstall(deviceId: string): void { this.#installs.delete(deviceId); }

  /** A one-minute, single-use ticket that lets one app subdomain set its own cookie. */
  appTicket(appId: string, now: Date): string {
    const t = token();
    for (const [h, item] of this.#appTickets) if (item.expires <= now.getTime()) this.#appTickets.delete(h);
    this.#appTickets.set(sha(t), { appId, expires: now.getTime() + 60_000 });
    return t;
  }

  takeAppTicket(t: string | null | undefined, now: Date): string | null {
    if (!t || t.length > 100) return null;
    const hash = sha(t);
    const item = this.#appTickets.get(hash);
    this.#appTickets.delete(hash);
    return item && item.expires > now.getTime() ? item.appId : null;
  }

  create(deviceId: string, now: Date): string {
    const t = token();
    this.#byHash.set(sha(t), { deviceId, createdAt: now.getTime(), lastSeen: now.getTime() });
    return t;
  }

  /** A valid session or null; a valid session's idle clock restarts. */
  check(t: string | null | undefined, now: Date, alive: (deviceId: string) => boolean): PhoneSession | null {
    if (!t || t.length > 100) return null;
    const hash = sha(t);
    const s = this.#byHash.get(hash);
    if (!s) return null;
    const at = now.getTime();
    if (at - s.createdAt > SESSION_MAX_MS || at - s.lastSeen > SESSION_IDLE_MS || !alive(s.deviceId)) {
      this.#byHash.delete(hash);
      return null;
    }
    s.lastSeen = at;
    return s;
  }

  end(t: string | null | undefined): void {
    if (t) this.#byHash.delete(sha(t));
  }

  endDevice(deviceId: string): void {
    this.cancelInstall(deviceId);
    for (const [hash, s] of this.#byHash) if (s.deviceId === deviceId) this.#byHash.delete(hash);
  }

  endAll(): void {
    this.#installs.clear();
    this.#appTickets.clear();
    this.#byHash.clear();
  }
}
