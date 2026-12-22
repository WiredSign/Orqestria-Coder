/**
 * End-to-End Encryption (E2EE) and domain-separated Ed25519 authentication for Orqestria Remote Control.
 *
 * Uses WebCrypto (`globalThis.crypto.subtle`) exclusively so the exact same implementation runs in:
 * - Orqestria local runtime (Node 24+),
 * - orqestria.com browser sessions,
 * - iOS / Android native companion apps (WKWebView / Capacitor).
 *
 * Domain separation:
 * - API requests to orqestria.com use `orqestria-remote-api-v1\n<purpose>\n...`
 * - E2EE handshakes use `orqestria-remote-e2ee-v1\n<sid>\n<clientX25519>\n<clientNonce>\n<deviceX25519>\n<deviceNonce>`
 * Neither can ever be replayed as an `orqestria-hosting-v1` signature or across sessions.
 */
import { fromBase64Url, toBase64Url, toHex, utf8Encode } from './base64url.ts';

export class RemoteProtocolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'RemoteProtocolError';
    this.code = code;
  }
}

export interface Ed25519Identity {
  /** `<d>.<x>` (or `<d>.<x>.<psk>`) in unpadded base64url (matches macOS Keychain secret format). */
  secret: string;
  /** `<x>` raw 32-byte Ed25519 public key in unpadded base64url. */
  publicKey: string;
}

export interface DeviceSecretBundle extends Ed25519Identity {
  /** 256-bit pre-shared pairing key in unpadded base64url (carried only in URL `#psk=` fragment). */
  psk: string;
}

export interface ClientHello {
  v: 1;
  sid: string;
  clientEphemeralKey: string;
  clientNonce: string;
  pskProof?: string;
}

export interface ServerHello {
  v: 1;
  sid: string;
  devicePublicKey: string;
  deviceEphemeralKey: string;
  deviceNonce: string;
  signature: string;
}

const SECRET_FORMAT = /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}(?:\.[A-Za-z0-9_-]{43})?$/;
const PUBKEY_FORMAT = /^[A-Za-z0-9_-]{43}$/;
const DIR_CLIENT_TO_DEVICE = 0x43324431; // "C2D1"
const DIR_DEVICE_TO_CLIENT = 0x44324331; // "D2C1"

function subtle(): SubtleCrypto {
  if (!globalThis.crypto?.subtle) throw new RemoteProtocolError('crypto_unavailable', 'WebCrypto subtle is unavailable');
  return globalThis.crypto.subtle;
}

type WebCryptoKeyPair = { publicKey: CryptoKey; privateKey: CryptoKey };

function asBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function isEd25519Secret(value: unknown): value is string {
  return typeof value === 'string' && SECRET_FORMAT.test(value);
}

export function isEd25519PublicKey(value: unknown): value is string {
  return typeof value === 'string' && PUBKEY_FORMAT.test(value);
}

export function isRemotePsk(value: unknown): value is string {
  return typeof value === 'string' && PUBKEY_FORMAT.test(value);
}

export function publicKeyFromSecret(secret: string): string {
  if (!isEd25519Secret(secret)) throw new RemoteProtocolError('invalid_key', 'Invalid Ed25519 secret format');
  return secret.split('.')[1]!;
}

export function pskFromSecret(secret: string): string | null {
  if (!isEd25519Secret(secret)) throw new RemoteProtocolError('invalid_key', 'Invalid Ed25519 secret format');
  return secret.split('.')[2] ?? null;
}

export function rotatePairingSecret(secret: string): DeviceSecretBundle {
  publicKeyFromSecret(secret); // Validate the bundle before replacing the QR secret.
  return ensureSecretHasPsk(secret.split('.').slice(0, 2).join('.'));
}

export function ensureSecretHasPsk(secret: string): DeviceSecretBundle {
  const publicKey = publicKeyFromSecret(secret);
  const existing = pskFromSecret(secret);
  if (existing) {
    return { secret, publicKey, psk: existing };
  }
  const psk = toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  return { secret: `${secret}.${psk}`, publicKey, psk };
}

/** Synchronous deterministic 12-hex visual fingerprint (`XXXX-XXXX-XXXX`) over SHA-256 of the base64url public key. */
export async function computeDeviceKeyFingerprint(publicKey: string): Promise<string> {
  const digest = new Uint8Array(await subtle().digest('SHA-256', asBufferSource(utf8Encode(publicKey))));
  const hex = toHex(digest).slice(0, 12).toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
}

/** Pure JS SHA-256 synchronous helper for deterministic UI rendering without async waits. */
const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Sync(input: Uint8Array): Uint8Array {
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const bitLen = input.length * 8;
  const padLen = ((input.length + 9 + 63) & ~63);
  const padded = new Uint8Array(padLen);
  padded.set(input);
  padded[input.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(padLen - 4, bitLen >>> 0, false);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let offset = 0; offset < padLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K256[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((v, idx) => outView.setUint32(idx * 4, v, false));
  return out;
}

export function deviceKeyFingerprint(publicKey: string): string {
  const hex = toHex(sha256Sync(utf8Encode(publicKey))).slice(0, 12).toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
}

export async function generateEd25519Identity(): Promise<Ed25519Identity> {
  const pair = (await subtle().generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as unknown as WebCryptoKeyPair;
  const jwk = await subtle().exportKey('jwk', pair.privateKey);
  if (typeof jwk.d !== 'string' || typeof jwk.x !== 'string') {
    throw new RemoteProtocolError('key_generation_failed', 'Ed25519 JWK export missing key material');
  }
  return { secret: `${jwk.d}.${jwk.x}`, publicKey: jwk.x };
}

export async function generateDeviceSecret(): Promise<DeviceSecretBundle> {
  const identity = await generateEd25519Identity();
  const psk = toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  return {
    secret: `${identity.secret}.${psk}`,
    publicKey: identity.publicKey,
    psk,
  };
}

export async function ed25519Sign(secret: string, message: Uint8Array): Promise<string> {
  if (!isEd25519Secret(secret)) throw new RemoteProtocolError('invalid_key', 'Invalid Ed25519 secret');
  const [d, x] = secret.split('.') as [string, string];
  const key = await subtle().importKey(
    'jwk',
    { kty: 'OKP', crv: 'Ed25519', d, x, key_ops: ['sign'] },
    { name: 'Ed25519' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await subtle().sign({ name: 'Ed25519' }, key, asBufferSource(message)));
  return toBase64Url(sig);
}

export async function ed25519Verify(publicKey: string, message: Uint8Array, signature: string): Promise<boolean> {
  if (!isEd25519PublicKey(publicKey) || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  try {
    const key = await subtle().importKey(
      'jwk',
      { kty: 'OKP', crv: 'Ed25519', x: publicKey, key_ops: ['verify'] },
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    return await subtle().verify({ name: 'Ed25519' }, key, asBufferSource(fromBase64Url(signature)), asBufferSource(message));
  } catch {
    return false;
  }
}

export type RemoteApiPurpose = 'challenge' | 'device_request' | 'controller_request' | 'pkce_bind';

export function buildRemoteApiMessage(purpose: RemoteApiPurpose, fields: string[]): string {
  return ['orqestria-remote-api-v1', purpose, ...fields].join('\n');
}

export async function signRemoteApiMessage(secret: string, purpose: RemoteApiPurpose, fields: string[]): Promise<string> {
  return ed25519Sign(secret, utf8Encode(buildRemoteApiMessage(purpose, fields)));
}

export async function verifyRemoteApiSignature(
  publicKey: string,
  purpose: RemoteApiPurpose,
  fields: string[],
  signature: string,
): Promise<boolean> {
  return ed25519Verify(publicKey, utf8Encode(buildRemoteApiMessage(purpose, fields)), signature);
}

function handshakeTranscript(
  sid: string,
  clientEphemeralKey: string,
  clientNonce: string,
  devicePublicKey: string,
  deviceEphemeralKey: string,
  deviceNonce: string,
): Uint8Array {
  return utf8Encode(
    [
      'orqestria-remote-e2ee-v1',
      sid,
      clientEphemeralKey,
      clientNonce,
      devicePublicKey,
      deviceEphemeralKey,
      deviceNonce,
    ].join('\n'),
  );
}

function makeNonce(directionPrefix: number, seq: number): Uint8Array {
  const iv = new Uint8Array(12);
  const view = new DataView(iv.buffer);
  view.setUint32(0, directionPrefix, false);
  view.setUint32(4, Math.floor(seq / 0x100000000), false);
  view.setUint32(8, seq >>> 0, false);
  return iv;
}

function makeAad(sid: string, directionPrefix: number, seq: number): Uint8Array {
  return utf8Encode(`${sid}:${directionPrefix.toString(16)}:${seq}`);
}

async function computePskProof(
  psk: string,
  sid: string,
  clientEphemeralKey: string,
  clientNonce: string,
  devicePublicKey: string,
): Promise<string> {
  const rawKey = fromBase64Url(psk);
  const hmacKey = await subtle().importKey('raw', asBufferSource(rawKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const msg = utf8Encode(['orqestria-remote-psk-v1', sid, clientEphemeralKey, clientNonce, devicePublicKey].join('\n'));
  const mac = new Uint8Array(await subtle().sign('HMAC', hmacKey, asBufferSource(msg)));
  return toBase64Url(mac);
}

async function deriveDirectionalKeys(
  ownPrivate: CryptoKey,
  peerPublicRaw: Uint8Array,
  transcriptHash: Uint8Array,
  pskRaw?: Uint8Array | null,
): Promise<{ clientToDevice: CryptoKey; deviceToClient: CryptoKey }> {
  const peerPublic = await subtle().importKey('raw', asBufferSource(peerPublicRaw), { name: 'X25519' }, false, []);
  const sharedBits = new Uint8Array(await subtle().deriveBits({ name: 'X25519', public: peerPublic }, ownPrivate, 256));
  const ikm = pskRaw && pskRaw.length === 32
    ? (() => {
        const combined = new Uint8Array(64);
        combined.set(sharedBits, 0);
        combined.set(pskRaw, 32);
        return combined;
      })()
    : sharedBits;
  const hkdfKey = await subtle().importKey('raw', asBufferSource(ikm), 'HKDF', false, ['deriveKey']);

  const clientToDevice = await subtle().deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: asBufferSource(transcriptHash),
      info: asBufferSource(utf8Encode('orqestria-remote-e2ee-v1/c2d')),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );

  const deviceToClient = await subtle().deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: asBufferSource(transcriptHash),
      info: asBufferSource(utf8Encode('orqestria-remote-e2ee-v1/d2c')),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );

  return { clientToDevice, deviceToClient };
}

class FrameCipher {
  private readonly sid: string;
  private readonly sendKey: CryptoKey;
  private readonly recvKey: CryptoKey;
  private readonly sendDir: number;
  private readonly recvDir: number;
  private sendSeq = 0;
  private expectedRecvSeq = 0;
  private closed = false;

  constructor(
    sid: string,
    sendKey: CryptoKey,
    recvKey: CryptoKey,
    sendDir: number,
    recvDir: number,
  ) {
    this.sid = sid;
    this.sendKey = sendKey;
    this.recvKey = recvKey;
    this.sendDir = sendDir;
    this.recvDir = recvDir;
  }

  destroy(): void {
    this.closed = true;
  }

  async seal(plaintext: Uint8Array): Promise<Uint8Array> {
    if (this.closed) throw new RemoteProtocolError('session_closed', 'E2EE session is closed');
    const seq = this.sendSeq++;
    const iv = makeNonce(this.sendDir, seq);
    const aad = makeAad(this.sid, this.sendDir, seq);
    const encrypted = new Uint8Array(
      await subtle().encrypt({ name: 'AES-GCM', iv: asBufferSource(iv), additionalData: asBufferSource(aad) }, this.sendKey, asBufferSource(plaintext)),
    );
    // Frame wire layout: [8-byte big-endian seq][ciphertext + 16-byte GCM tag]
    const out = new Uint8Array(8 + encrypted.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, Math.floor(seq / 0x100000000), false);
    view.setUint32(4, seq >>> 0, false);
    out.set(encrypted, 8);
    return out;
  }

  async open(frame: Uint8Array): Promise<Uint8Array> {
    if (this.closed) throw new RemoteProtocolError('session_closed', 'E2EE session is closed');
    if (frame.length < 8 + 16) {
      this.closed = true;
      throw new RemoteProtocolError('invalid_frame', 'Truncated E2EE frame');
    }
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const seq = view.getUint32(0, false) * 0x100000000 + view.getUint32(4, false);
    if (seq !== this.expectedRecvSeq) {
      this.closed = true;
      throw new RemoteProtocolError('replay_detected', `Unexpected sequence number ${seq} (expected ${this.expectedRecvSeq})`);
    }
    this.expectedRecvSeq++;
    const iv = makeNonce(this.recvDir, seq);
    const aad = makeAad(this.sid, this.recvDir, seq);
    try {
      const clear = await subtle().decrypt(
        { name: 'AES-GCM', iv: asBufferSource(iv), additionalData: asBufferSource(aad) },
        this.recvKey,
        asBufferSource(frame.subarray(8)),
      );
      return new Uint8Array(clear);
    } catch {
      this.closed = true;
      throw new RemoteProtocolError('decrypt_failed', 'E2EE frame authentication failed');
    }
  }
}

export class ClientE2eeSession {
  readonly sid: string;
  readonly expectedDevicePublicKey: string;
  readonly clientHello: ClientHello;
  private readonly x25519Private: CryptoKey;
  private readonly psk: string | null;
  private cipher: FrameCipher | null = null;

  private constructor(
    sid: string,
    expectedDevicePublicKey: string,
    clientHello: ClientHello,
    x25519Private: CryptoKey,
    psk: string | null,
  ) {
    this.sid = sid;
    this.expectedDevicePublicKey = expectedDevicePublicKey;
    this.clientHello = clientHello;
    this.x25519Private = x25519Private;
    this.psk = psk;
  }

  static async begin(sid: string, expectedDevicePublicKey: string, psk?: string | null): Promise<ClientE2eeSession> {
    if (!isEd25519PublicKey(expectedDevicePublicKey)) {
      throw new RemoteProtocolError('invalid_device_key', 'Expected pinned Ed25519 public key');
    }
    const cleanPsk = psk ? psk.trim() : null;
    if (cleanPsk !== null && !isRemotePsk(cleanPsk)) {
      throw new RemoteProtocolError('invalid_pairing_key', 'Malformed QR pairing key');
    }
    const xPair = (await subtle().generateKey({ name: 'X25519' }, false, ['deriveBits'])) as unknown as WebCryptoKeyPair;
    const rawPub = new Uint8Array(await subtle().exportKey('raw', xPair.publicKey));
    const nonce = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const clientEphemeralKey = toBase64Url(rawPub);
    const clientNonce = toBase64Url(nonce);
    const pskProof = cleanPsk
      ? await computePskProof(cleanPsk, sid, clientEphemeralKey, clientNonce, expectedDevicePublicKey)
      : undefined;
    const clientHello: ClientHello = {
      v: 1,
      sid,
      clientEphemeralKey,
      clientNonce,
      ...(pskProof ? { pskProof } : {}),
    };
    return new ClientE2eeSession(sid, expectedDevicePublicKey, clientHello, xPair.privateKey, cleanPsk);
  }

  async acceptServerHello(hello: ServerHello): Promise<void> {
    if (this.cipher) throw new RemoteProtocolError('handshake_already_complete', 'Handshake already completed');
    if (hello.v !== 1 || hello.sid !== this.sid) {
      throw new RemoteProtocolError('invalid_handshake', 'Mismatched E2EE session id or protocol version');
    }
    if (hello.devicePublicKey !== this.expectedDevicePublicKey) {
      throw new RemoteProtocolError('identity_mismatch', 'Device public key does not match pinned device identity');
    }
    const transcript = handshakeTranscript(
      this.sid,
      this.clientHello.clientEphemeralKey,
      this.clientHello.clientNonce,
      hello.devicePublicKey,
      hello.deviceEphemeralKey,
      hello.deviceNonce,
    );
    const verified = await ed25519Verify(this.expectedDevicePublicKey, transcript, hello.signature);
    if (!verified) {
      throw new RemoteProtocolError('invalid_signature', 'Device Ed25519 handshake signature verification failed');
    }
    const transcriptHash = new Uint8Array(await subtle().digest('SHA-256', asBufferSource(transcript)));
    const peerEphemeral = fromBase64Url(hello.deviceEphemeralKey);
    if (peerEphemeral.length !== 32) throw new RemoteProtocolError('invalid_handshake', 'Invalid X25519 ephemeral key');
    const keys = await deriveDirectionalKeys(
      this.x25519Private,
      peerEphemeral,
      transcriptHash,
      this.psk ? fromBase64Url(this.psk) : null,
    );
    this.cipher = new FrameCipher(this.sid, keys.clientToDevice, keys.deviceToClient, DIR_CLIENT_TO_DEVICE, DIR_DEVICE_TO_CLIENT);
  }

  async seal(plaintext: Uint8Array): Promise<Uint8Array> {
    if (!this.cipher) throw new RemoteProtocolError('not_established', 'Handshake incomplete');
    return this.cipher.seal(plaintext);
  }

  async open(frame: Uint8Array): Promise<Uint8Array> {
    if (!this.cipher) throw new RemoteProtocolError('not_established', 'Handshake incomplete');
    return this.cipher.open(frame);
  }

  destroy(): void {
    this.cipher?.destroy();
    this.cipher = null;
  }
}

export class DeviceE2eeSession {
  readonly sid: string;
  private readonly identity: Ed25519Identity;
  private cipher: FrameCipher | null = null;

  constructor(sid: string, identity: Ed25519Identity) {
    this.sid = sid;
    this.identity = identity;
  }

  async acceptClientHello(hello: ClientHello): Promise<ServerHello> {
    if (this.cipher) throw new RemoteProtocolError('handshake_already_complete', 'Handshake already completed');
    if (hello.v !== 1 || hello.sid !== this.sid) {
      throw new RemoteProtocolError('invalid_handshake', 'Mismatched E2EE session id or protocol version');
    }
    const peerEphemeral = fromBase64Url(hello.clientEphemeralKey);
    const peerNonce = fromBase64Url(hello.clientNonce);
    if (peerEphemeral.length !== 32 || peerNonce.length < 16) {
      throw new RemoteProtocolError('invalid_handshake', 'Malformed ClientHello');
    }

    const requiredPsk = pskFromSecret(this.identity.secret);
    if (requiredPsk) {
      const expectedProof = await computePskProof(
        requiredPsk,
        this.sid,
        hello.clientEphemeralKey,
        hello.clientNonce,
        this.identity.publicKey,
      );
      if (typeof hello.pskProof !== 'string' || !constantTimeEqual(hello.pskProof, expectedProof)) {
        throw new RemoteProtocolError('invalid_pairing_key', 'Missing or invalid QR pairing key');
      }
    }

    const xPair = (await subtle().generateKey({ name: 'X25519' }, false, ['deriveBits'])) as unknown as WebCryptoKeyPair;
    const rawPub = new Uint8Array(await subtle().exportKey('raw', xPair.publicKey));
    const nonce = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const deviceEphemeralKey = toBase64Url(rawPub);
    const deviceNonce = toBase64Url(nonce);

    const transcript = handshakeTranscript(
      this.sid,
      hello.clientEphemeralKey,
      hello.clientNonce,
      this.identity.publicKey,
      deviceEphemeralKey,
      deviceNonce,
    );
    const signature = await ed25519Sign(this.identity.secret, transcript);
    const transcriptHash = new Uint8Array(await subtle().digest('SHA-256', asBufferSource(transcript)));
    const keys = await deriveDirectionalKeys(
      xPair.privateKey,
      peerEphemeral,
      transcriptHash,
      requiredPsk ? fromBase64Url(requiredPsk) : null,
    );
    this.cipher = new FrameCipher(this.sid, keys.deviceToClient, keys.clientToDevice, DIR_DEVICE_TO_CLIENT, DIR_CLIENT_TO_DEVICE);

    return {
      v: 1,
      sid: this.sid,
      devicePublicKey: this.identity.publicKey,
      deviceEphemeralKey,
      deviceNonce,
      signature,
    };
  }

  async seal(plaintext: Uint8Array): Promise<Uint8Array> {
    if (!this.cipher) throw new RemoteProtocolError('not_established', 'Handshake incomplete');
    return this.cipher.seal(plaintext);
  }

  async open(frame: Uint8Array): Promise<Uint8Array> {
    if (!this.cipher) throw new RemoteProtocolError('not_established', 'Handshake incomplete');
    return this.cipher.open(frame);
  }

  destroy(): void {
    this.cipher?.destroy();
    this.cipher = null;
  }
}
