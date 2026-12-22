/**
 * This installation as the account server knows it (spec "Fiók, eszköz és marker"). The private key
 * is only in the protected store (keyStore.ts); this file keeps what is not secret: the public key,
 * the subject the server confirmed, its licence and a confirmation still waiting.
 *
 * - The key kept and the key recorded must match. When the store has lost it, or holds another, the
 *   confirmation is void: the next request makes a new key and asks again.
 * - A store that cannot be used is reported as such, never worked around.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { fingerprint } from './contract.ts';
import { KeyStoreUnavailable, type HostingKeyStore } from './keyStore.ts';
import { generateDeviceKey, publicKeyOf, signWith } from './keys.ts';

export type DeviceState = 'unregistered' | 'pending' | 'registered' | 'store_unavailable';

export interface PendingChallenge {
  challengeId: string;
  expiresAt: string;
  accountUrl: string;
}

export interface DeviceStatus {
  state: DeviceState;
  licenceId: string | null;
  fingerprint: string | null;
  challenge: PendingChallenge | null;
}

const saved = z.object({
  publicKey: z.string().nullable(),
  subjectId: z.string().nullable(),
  licenceId: z.string().nullable(),
  challenge: z.object({ challengeId: z.string(), expiresAt: z.string(), accountUrl: z.string() }).nullable(),
});
type Saved = z.infer<typeof saved>;
const EMPTY: Saved = { publicKey: null, subjectId: null, licenceId: null, challenge: null };

export class HostingDevice {
  private readonly d: { file: string; store: HostingKeyStore; now?: () => number };

  constructor(d: { file: string; store: HostingKeyStore; now?: () => number }) {
    this.d = d;
  }

  async status(): Promise<DeviceStatus> {
    let current: Saved;
    try {
      current = await this.current();
    } catch (error) {
      if (error instanceof KeyStoreUnavailable) return { state: 'store_unavailable', licenceId: null, fingerprint: null, challenge: null };
      throw error;
    }
    const waiting = current.challenge && Date.parse(current.challenge.expiresAt) > this.now() ? current.challenge : null;
    const state: DeviceState = current.subjectId ? 'registered' : waiting ? 'pending' : 'unregistered';
    return { state, licenceId: current.licenceId, fingerprint: current.publicKey ? fingerprint(current.publicKey) : null, challenge: current.subjectId ? null : waiting };
  }

  /**
   * A new key for a new confirmation request. Every request gets its own, so a request whose answer
   * was lost never leaves this computer with a key the server will not bind again. A confirmed key is
   * never replaced here: it is dropped only when the server no longer accepts it (forget).
   */
  async keyForRequest(): Promise<{ publicKey: string; secret: string }> {
    const current = await this.current();
    if (current.subjectId) throw new Error('This computer already has a confirmed hosting key.');
    const key = generateDeviceKey();
    await this.d.store.write(key.secret);
    this.save({ ...EMPTY, publicKey: key.publicKey });
    return key;
  }

  async waiting(challenge: PendingChallenge, licenceId: string): Promise<void> {
    this.save({ ...(await this.current()), challenge, licenceId, subjectId: null });
  }

  async confirmed(subjectId: string, licenceId: string): Promise<void> {
    this.save({ ...(await this.current()), subjectId, licenceId, challenge: null });
  }

  /** What signs a call: the confirmed subject and its key, or null when this installation is not confirmed. */
  async signer(): Promise<{ subjectId: string; licenceId: string; sign(message: string): string } | null> {
    const current = await this.current();
    if (!current.subjectId || !current.licenceId) return null;
    const secret = await this.d.store.read();
    if (!secret) return null;
    return { subjectId: current.subjectId, licenceId: current.licenceId, sign: (message) => signWith(secret, message) };
  }

  /** Signs with the key waiting for confirmation (the redemption proves it again). */
  async signPending(message: string): Promise<string | null> {
    const current = await this.current();
    const secret = current.publicKey ? await this.d.store.read() : null;
    return secret && publicKeyOf(secret) === current.publicKey ? signWith(secret, message) : null;
  }

  /** The server no longer accepts this key: drop it and its confirmation. */
  async forget(): Promise<void> {
    await this.d.store.remove();
    this.save(EMPTY);
  }

  /** The saved record, cleared when the kept key no longer matches it. */
  private async current(): Promise<Saved> {
    const record = this.read();
    // Read the store even without a key, so a store that cannot be used is known before it is needed.
    const secret = await this.d.store.read();
    if (!record.publicKey) return record;
    if (secret && publicKeyOf(secret) === record.publicKey) return record;
    this.save(EMPTY);
    return EMPTY;
  }

  private read(): Saved {
    try {
      const parsed = saved.safeParse(JSON.parse(readFileSync(this.d.file, 'utf8')));
      return parsed.success ? parsed.data : EMPTY;
    } catch {
      return EMPTY;
    }
  }

  private save(record: Saved): void {
    mkdirSync(dirname(this.d.file), { recursive: true });
    const temp = `${this.d.file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
    renameSync(temp, this.d.file);
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }
}
