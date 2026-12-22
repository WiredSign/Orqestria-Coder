/**
 * Licence keys (licence keys design, "My calls"): a signed document the app checks itself, with no
 * network. A key is `ORQ1.` and a compact JWS (`header.payload.signature`, base64url, `alg: EdDSA`),
 * signed with Ed25519 by an issuer whose public key the app carries, so a key cannot be forged or
 * edited into another. PHP's `sodium_crypto_sign_detached` over the same `header.payload` makes the
 * same signature, which is how the account server will issue keys later. The issuing script
 * (scripts/licenceTool.ts) and the runtime share this file.
 */
import { createPublicKey, randomBytes, sign, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';

export const KEY_PREFIX = 'ORQ1.';

/**
 * What a licence says (perpetual licence design, licence v2); times are Unix seconds. `perpetual`
 * works for good and covers the builds released up to `sup` (updates until); `trial` works until
 * `exp`; `full` is a key of the licence keys design, read as a trial that is not tied to a Mac.
 * `annual` is paid use until `exp`; `lifetime` has unlimited use and updates, without an end.
 * `dev` and `hw` tie a licence to the Mac it was activated on; `c4` is the code's last four.
 */
export type LicencePlan = 'perpetual' | 'trial' | 'full' | 'annual' | 'remote' | 'team' | 'lifetime';

interface ClaimsBase {
  sn: string;
  name?: string;
  src: string;
  iat: number;
  dev?: string;
  hw?: string;
  c4?: string;
}

export type LicenceClaims = (ClaimsBase & { plan: 'perpetual'; sup: number })
  | (ClaimsBase & { plan: 'trial' | 'full' | 'annual' | 'remote' | 'team'; exp: number })
  | (ClaimsBase & { plan: 'lifetime' });

/** An issuer the app trusts: `publicKey` is the raw 32-byte Ed25519 key, base64url. */
export interface TrustedKey {
  kid: string;
  publicKey: string;
}

export type JwsCheck = { ok: true; kid: string; payload: unknown } | { ok: false; reason: 'format' | 'unknown_issuer' | 'signature' };
export type KeyCheck = { ok: true; kid: string; claims: LicenceClaims } | { ok: false; reason: 'format' | 'unknown_issuer' | 'signature' };

/** Crockford's base32: no I, L, O or U, so a serial read aloud or retyped is not mistaken. */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const SERIAL = /^[0-9A-HJKMNP-TV-Z]{8}$/;
/** A whole key: the prefix, two base64url segments and an Ed25519 signature (64 bytes, 86 characters). */
const KEY_PATTERN = new RegExp(`${KEY_PREFIX.replace('.', '\\.')}[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]{86}`);
/** What email clients slip into copied text: zero-width spaces and joiners, word joiners, byte-order marks, soft hyphens. */
const INVISIBLE = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;

/** A typed or pasted character as a code character: I and L read as 1, O as 0, U as V; null for anything else. */
const CODE_LOOKALIKES: Record<string, string> = { I: '1', L: '1', O: '0', U: 'V' };

const headerSchema = z.object({ alg: z.literal('EdDSA'), kid: z.string().min(1) });
// Unknown claims are dropped, so a key the account server adds claims to still passes in an app already out.
const baseClaims = {
  sn: z.string().regex(SERIAL),
  // A signer that writes `"name": null` for a batch key (PHP may) means no name.
  name: z.string().min(1).nullish(),
  src: z.string().min(1),
  iat: z.number().int(),
  // A PHP signer writes null for a claim it has no value for (a Mac without a hardware fingerprint): absent.
  dev: z.string().min(1).nullish(),
  hw: z.string().min(1).nullish(),
  c4: z.string().min(1).nullish(),
};
// The plan is read leniently: a plan the account server adds later still works in an app already out,
// as a licence that ends at `exp`. Perpetual uses `sup`; the known lifetime plan has no end.
const claimsSchema = z.object({ ...baseClaims, plan: z.string().min(1), sup: z.number().int().nullish(), exp: z.number().int().nullish() });

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

function decodeJson(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

/** A compact JWS over `payload`, without the key prefix (the status file uses it bare). */
export function signJws(payload: object, kid: string, privateKey: KeyObject): string {
  const signingInput = `${encode({ alg: 'EdDSA', typ: 'orq-licence', kid })}.${encode(payload)}`;
  return `${signingInput}.${sign(null, Buffer.from(signingInput), privateKey).toString('base64url')}`;
}

/** Checks a compact JWS against the trusted issuers; the payload is only parsed once the signature holds. */
export function verifyJws(text: string, trusted: TrustedKey[]): JwsCheck {
  const parts = text.split('.');
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return { ok: false, reason: 'format' };
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  let kid: string;
  try {
    kid = headerSchema.parse(decodeJson(headerPart)).kid;
  } catch {
    return { ok: false, reason: 'format' };
  }
  const signature = Buffer.from(signaturePart, 'base64url');
  if (signature.length !== 64) return { ok: false, reason: 'format' };
  const issuer = trusted.find((key) => key.kid === kid);
  if (!issuer) return { ok: false, reason: 'unknown_issuer' };
  let valid = false;
  try {
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: issuer.publicKey }, format: 'jwk' });
    valid = verify(null, Buffer.from(`${headerPart}.${payloadPart}`), publicKey, signature);
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: 'signature' };
  try {
    return { ok: true, kid, payload: decodeJson(payloadPart) };
  } catch {
    return { ok: false, reason: 'format' };
  }
}

export function signKey(claims: LicenceClaims, kid: string, privateKey: KeyObject): string {
  return KEY_PREFIX + signJws(claims, kid, privateKey);
}

/**
 * The key in pasted text, as an email client may have left it: wrapped over lines, quoted with `> `,
 * between quotes or words, with invisible characters inside. Null when no whole key is there.
 */
export function normaliseKey(text: string): string | null {
  const joined = text.replace(INVISIBLE, '').replace(/^[ \t]*(>[ \t]*)+/gm, '').replace(/\s+/g, '');
  return KEY_PATTERN.exec(joined)?.[0] ?? null;
}

/** Checks a pasted key (normaliseKey finds it in the text first). */
export function checkKey(text: string, trusted: TrustedKey[]): KeyCheck {
  const compact = normaliseKey(text);
  if (!compact) return { ok: false, reason: 'format' };
  const checked = verifyJws(compact.slice(KEY_PREFIX.length), trusted);
  if (!checked.ok) return checked;
  const parsed = claimsSchema.safeParse(checked.payload);
  if (!parsed.success) return { ok: false, reason: 'format' };
  const { sn, name, src, iat, dev, hw, c4, plan, sup, exp } = parsed.data;
  const base = { sn, ...(name ? { name } : {}), src, iat, ...(dev ? { dev } : {}), ...(hw ? { hw } : {}), ...(c4 ? { c4 } : {}) };
  if (plan === 'perpetual') return typeof sup === 'number' ? { ok: true, kid: checked.kid, claims: { ...base, plan, sup } } : { ok: false, reason: 'format' };
  if (plan === 'lifetime') return exp == null && sup == null ? { ok: true, kid: checked.kid, claims: { ...base, plan } } : { ok: false, reason: 'format' };
  if (typeof exp !== 'number') return { ok: false, reason: 'format' };
  return { ok: true, kid: checked.kid, claims: { ...base, plan: plan === 'annual' || plan === 'trial' || plan === 'remote' || plan === 'team' ? plan : 'full', exp } };
}

/** Eight random characters of Crockford's base32 (40 bits). */
export function newSerial(random: (n: number) => Buffer = randomBytes): string {
  const bytes = random(8);
  return Array.from({ length: 8 }, (_, i) => CROCKFORD[bytes[i]! & 31]).join('');
}

export function codeChar(c: string): string | null {
  const upper = c.toUpperCase();
  const read = CODE_LOOKALIKES[upper] ?? upper;
  return read.length === 1 && CROCKFORD.includes(read) ? read : null;
}

/**
 * The 12 characters of an activation code as people type or paste it: any case, with or without
 * dashes and spaces, with the look-alike letters read as their digits, with or without `ORQ`.
 */
export function normaliseCode(text: string): string | null {
  const chars = [...text].map(codeChar).filter((c): c is string => c !== null).join('');
  // "ORQ" reads as "0RQ" through the look-alikes.
  const code = chars.length === 15 && chars.startsWith('0RQ') ? chars.slice(3) : chars;
  return code.length === 12 ? code : null;
}

/** How people see a code: `ORQ-9M2T-3972-ABCD`. */
export function displayCode(code12: string): string {
  return `ORQ-${code12.slice(0, 4)}-${code12.slice(4, 8)}-${code12.slice(8)}`;
}

/** How people see a serial: `ORQ-7K2M-9QXP`. */
export function displaySerial(sn: string): string {
  return `ORQ-${sn.slice(0, 4)}-${sn.slice(4)}`;
}

/** The raw public key of an issuer's private key, base64url: the line `trusted.ts` carries. */
export function publicKeyOf(privateKey: KeyObject): string {
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' });
  if (typeof jwk.x !== 'string') throw new Error('Not an Ed25519 key.'); // i18n-ignore: a developer error of the issuing script
  return jwk.x;
}
