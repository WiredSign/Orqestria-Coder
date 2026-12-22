/**
 * This installation's hosting device key (orqestria-account docs/api/hosting-v1.md, "Device keys and
 * signatures"): an Ed25519 key whose secret form is `<d>.<x>`, the private and public halves in
 * base64url, kept only in the protected store (keyStore.ts). Signatures are base64url too.
 */
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';

const SECRET = /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/;

export function generateDeviceKey(): { secret: string; publicKey: string } {
  const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  if (typeof jwk.d !== 'string' || typeof jwk.x !== 'string') throw new Error('Ed25519 key export without its halves.');
  return { secret: `${jwk.d}.${jwk.x}`, publicKey: jwk.x };
}

/** A secret this module made: two 32-byte halves. */
export function isDeviceSecret(value: unknown): value is string {
  return typeof value === 'string' && SECRET.test(value);
}

export function publicKeyOf(secret: string): string {
  return secret.slice(secret.indexOf('.') + 1);
}

export function signWith(secret: string, message: string): string {
  const [d, x] = secret.split('.');
  const key = createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d, x }, format: 'jwk' });
  return sign(null, Buffer.from(message, 'utf8'), key).toString('base64url');
}
