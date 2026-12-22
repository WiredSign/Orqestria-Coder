/**
 * Phone passkey registration and sign-in (WebAuthn, `@simplewebauthn/server`), ported from Orqestria Legal.
 *
 * - Registration: only after the pairing was accepted on the computer, with the claim token; the device
 *   key's signature ties the request to the claim (the phone that claimed creates the passkey).
 * - Sign-in: the passkey (with user verification: Face ID, fingerprint) AND the device key's signature over
 *   the same challenge. Together they open a session; a revoked device can use neither.
 * - Challenges live in memory only, for 2 minutes, single use.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { m } from '@orqestria/i18n';
import type { Db } from '../../db.ts';
import { DomainError } from '../../errors.ts';
import {
  PhoneSessions, claimDeviceKey, claimStatus, completePairing, deviceByCredential, deviceById, recordLogin,
  cleanDeviceKey, verifyDeviceSignature, type JsonWebKey, type PhoneDevice,
} from './store.ts';

export const CHALLENGE_TTL_MS = 2 * 60_000;
/** Sign-in options need no session, so anyone who knows the hostname can ask: cap the open challenges, oldest out first. */
export const MAX_CHALLENGES = 1000;

/** The relying party: the computer's hostname (rpId) and the origin the phone sees (https://<host>[:port]). */
export interface RelyingParty {
  id: string;
  origin: string;
  name: string;
}

/** The library's verifiers; tests replace them to run without a real authenticator. */
export interface WebAuthnVerifiers {
  verifyRegistration: typeof verifyRegistrationResponse;
  verifyAuthentication: typeof verifyAuthenticationResponse;
}

const DEFAULT_VERIFIERS: WebAuthnVerifiers = { verifyRegistration: verifyRegistrationResponse, verifyAuthentication: verifyAuthenticationResponse };

export const pairSignedData = (challenge: string): string => `orqestria-phone-pair:${challenge}`;
export const loginSignedData = (challenge: string): string => `orqestria-phone-login:${challenge}`;

const badPasskey = (): DomainError => new DomainError('unauthorized', m.srv_remote_phone_bad_passkey());
type Install = { deviceId: string; key: JsonWebKey; ticketHash: string };
const ticketHash = (value: string) => createHash('sha256').update(value).digest('hex');
type Challenge = { challenge: string; expires: number; claim?: string; install?: Install };

export class PhoneAuth {
  readonly #challenges = new Map<string, Challenge>();
  readonly #verifiers: WebAuthnVerifiers;

  private readonly db: () => Db;
  readonly sessions: PhoneSessions;
  private readonly now: () => Date;

  constructor(db: () => Db, sessions: PhoneSessions, now: () => Date, verifiers: Partial<WebAuthnVerifiers> = {}) {
    this.db = db;
    this.sessions = sessions;
    this.now = now;
    this.#verifiers = { ...DEFAULT_VERIFIERS, ...verifiers };
  }

  #remember(challenge: string, claim?: string, install?: Install): string {
    const at = this.now().getTime();
    for (const [k, v] of this.#challenges) if (v.expires <= at) this.#challenges.delete(k);
    while (this.#challenges.size >= MAX_CHALLENGES) this.#challenges.delete(this.#challenges.keys().next().value!);
    const id = randomUUID();
    this.#challenges.set(id, { challenge, expires: at + CHALLENGE_TTL_MS, claim, install });
    return id;
  }

  /** Single use: reading removes it. */
  #take(id: unknown): Challenge {
    if (typeof id !== 'string') throw badPasskey();
    const v = this.#challenges.get(id);
    this.#challenges.delete(id);
    if (!v || v.expires <= this.now().getTime()) throw badPasskey();
    return v;
  }

  /** Passkey creation options for an accepted pairing. */
  async registrationOptions(rp: RelyingParty, claimToken: unknown, userLabel: string): Promise<{ challengeId: string; options: unknown }> {
    const status = claimStatus(this.db(), claimToken, this.now());
    if (status.state !== 'confirmed') throw new DomainError('conflict', m.srv_remote_phone_not_confirmed());
    const options = await generateRegistrationOptions({
      rpName: rp.name,
      rpID: rp.id,
      userName: userLabel,
      userDisplayName: `${userLabel} – ${status.deviceName}`,
      // Safari and the home-screen app have different device keys; they must not overwrite each other's passkey.
      userID: createHash('sha256').update(JSON.stringify(['owner', claimDeviceKey(this.db(), claimToken, this.now())])).digest(),
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      challenge: randomBytes(32),
    });
    return { challengeId: this.#remember(options.challenge, claimToken as string), options };
  }

  async register(rp: RelyingParty, input: { claimToken: unknown; challengeId: unknown; response: unknown; deviceSignature: unknown }): Promise<PhoneDevice> {
    const { challenge, claim } = this.#take(input.challengeId);
    if (claim !== input.claimToken) throw badPasskey();
    const key = claimDeviceKey(this.db(), input.claimToken, this.now());
    if (typeof input.deviceSignature !== 'string' || !verifyDeviceSignature(key, pairSignedData(challenge), input.deviceSignature)) throw badPasskey();
    let result: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      result = await this.#verifiers.verifyRegistration({
        response: input.response as Parameters<typeof verifyRegistrationResponse>[0]['response'],
        expectedChallenge: challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.id,
        requireUserVerification: true,
      });
    } catch {
      throw badPasskey();
    }
    if (!result.verified || !result.registrationInfo) throw badPasskey();
    const cred = result.registrationInfo.credential;
    return completePairing(this.db(), input.claimToken, {
      id: cred.id,
      publicKey: Buffer.from(cred.publicKey).toString('base64url'),
      counter: cred.counter,
    }, this.now());
  }

  /** A sign-in challenge. The passkey is discoverable, so the phone picks its own. */
  async loginOptions(rp: RelyingParty, home?: { ticket?: string; deviceKey: unknown }): Promise<{ challengeId: string; options: unknown }> {
    let install: Install | undefined;
    let credentialId: string | undefined;
    if (home) {
      const id = this.sessions.installDevice(home.ticket, this.now());
      const d = id && deviceById(this.db(), id);
      if (!home.ticket || !d || d.revokedAt || !d.credentialId) throw badPasskey();
      install = { deviceId: d.id, key: cleanDeviceKey(home.deviceKey), ticketHash: ticketHash(home.ticket) };
      credentialId = d.credentialId;
    }
    const options = await generateAuthenticationOptions({
      rpID: rp.id, userVerification: 'required', challenge: randomBytes(32),
      ...(credentialId ? { allowCredentials: [{ id: credentialId }] } : {}),
    });
    return { challengeId: this.#remember(options.challenge, undefined, install), options };
  }

  /** Passkey + device key: a new session token after both check out. */
  async login(rp: RelyingParty, input: { challengeId: unknown; response: unknown; deviceSignature: unknown; installTicket?: string }): Promise<{ token: string; device: PhoneDevice; primary: boolean }> {
    const { challenge, install, claim } = this.#take(input.challengeId);
    if (claim) throw badPasskey();
    const response = input.response as Parameters<typeof verifyAuthenticationResponse>[0]['response'] | null;
    if (!response || typeof response !== 'object' || typeof response.id !== 'string') throw badPasskey();
    const device = deviceByCredential(this.db(), response.id);
    if (!device || !device.credentialKey || device.revokedAt) throw badPasskey();
    const signature = input.deviceSignature;
    if (typeof signature !== 'string') throw badPasskey();
    const validInstall = () => install && input.installTicket && install.deviceId === device.id &&
      install.ticketHash === ticketHash(input.installTicket) && this.sessions.installDevice(input.installTicket, this.now()) === device.id;
    const primary = !install && verifyDeviceSignature(device.deviceKey, loginSignedData(challenge), signature);
    if (install) {
      if (!validInstall() || !verifyDeviceSignature(install.key, 'orqestria-phone-install:' + challenge, signature)) throw badPasskey();
    } else if (!primary && !(device.deviceKey.homeKey && verifyDeviceSignature(device.deviceKey.homeKey, loginSignedData(challenge), signature))) {
      throw badPasskey();
    }
    let result: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
    try {
      result = await this.#verifiers.verifyAuthentication({
        response,
        expectedChallenge: challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.id,
        credential: { id: device.credentialId!, publicKey: new Uint8Array(Buffer.from(device.credentialKey, 'base64url')), counter: device.credentialCounter },
        requireUserVerification: true,
      });
    } catch {
      throw badPasskey();
    }
    if (!result.verified) throw badPasskey();
    const now = this.now();
    // The passkey check is async; meanwhile the hand-over may expire or another request may use it.
    if (install) {
      if (!validInstall()) throw badPasskey();
      this.sessions.cancelInstall(device.id);
    }
    recordLogin(this.db(), device.id, result.authenticationInfo.newCounter, now, install?.key);
    const token = this.sessions.create(device.id, now);
    return { token, primary, device: { id: device.id, name: device.name, createdAt: device.createdAt, lastUsedAt: now.toISOString() } };
  }

  /** Whether a session is valid (a revoked device's is not). */
  session(token: string | null | undefined) {
    return this.sessions.check(token, this.now(), (id) => {
      const d = deviceById(this.db(), id);
      return d !== null && d.revokedAt === null;
    });
  }
}
