/**
 * Short-lived, single-use EdDSA RelayTickets (`typ: "orq-remote-ticket-v1"`).
 *
 * Issued by `orqestria-account` (Laravel PHP `sodium_crypto_sign_detached`) and verified by the
 * stateless WebSocket Relay without database access.
 */
import { fromBase64Url, toBase64Url, utf8Decode, utf8Encode } from './base64url.ts';
import { ed25519Sign, ed25519Verify } from './crypto.ts';

export interface RelayTrustedKey {
  kid: string;
  publicKey: string;
}

export type RelayTicketClaims =
  | {
      jti: string;
      role: 'device';
      sub: string;
      iat: number;
      exp: number;
    }
  | {
      jti: string;
      role: 'client';
      sub: string;
      sid: string;
      clientLabel: string;
      iat: number;
      exp: number;
    };

export type RelayTicketCheck =
  | { ok: true; claims: RelayTicketClaims }
  | { ok: false; reason: 'format' | 'unknown_issuer' | 'signature' | 'expired' };

export const RELAY_TICKET_TYP = 'orq-remote-ticket-v1';

export async function signRelayTicket(claims: RelayTicketClaims, kid: string, issuerSecret: string): Promise<string> {
  const header = toBase64Url(utf8Encode(JSON.stringify({ alg: 'EdDSA', typ: RELAY_TICKET_TYP, kid })));
  const payload = toBase64Url(utf8Encode(JSON.stringify(claims)));
  const signingInput = `${header}.${payload}`;
  const sig = await ed25519Sign(issuerSecret, utf8Encode(signingInput));
  return `${signingInput}.${sig}`;
}

export async function verifyRelayTicket(
  token: string,
  trustedKeys: readonly RelayTrustedKey[],
  nowSec = Math.floor(Date.now() / 1000),
): Promise<RelayTicketCheck> {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !p || !/^[A-Za-z0-9_-]+$/.test(p))) {
    return { ok: false, reason: 'format' };
  }
  const [headerPart, payloadPart, sigPart] = parts as [string, string, string];
  let header: { alg?: unknown; typ?: unknown; kid?: unknown };
  try {
    header = JSON.parse(utf8Decode(fromBase64Url(headerPart))) as typeof header;
  } catch {
    return { ok: false, reason: 'format' };
  }
  if (header.alg !== 'EdDSA' || header.typ !== RELAY_TICKET_TYP || typeof header.kid !== 'string' || !header.kid) {
    return { ok: false, reason: 'format' };
  }
  const issuer = trustedKeys.find((k) => k.kid === header.kid);
  if (!issuer) return { ok: false, reason: 'unknown_issuer' };

  const valid = await ed25519Verify(issuer.publicKey, utf8Encode(`${headerPart}.${payloadPart}`), sigPart);
  if (!valid) return { ok: false, reason: 'signature' };

  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(utf8Decode(fromBase64Url(payloadPart))) as unknown;
    if (!parsed || typeof parsed !== 'object') return { ok: false, reason: 'format' };
    raw = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, reason: 'format' };
  }

  if (
    typeof raw.jti !== 'string' || !raw.jti ||
    typeof raw.sub !== 'string' || !raw.sub ||
    typeof raw.iat !== 'number' || !Number.isInteger(raw.iat) ||
    typeof raw.exp !== 'number' || !Number.isInteger(raw.exp)
  ) {
    return { ok: false, reason: 'format' };
  }
  if (nowSec > raw.exp || raw.iat > nowSec + 60) {
    return { ok: false, reason: 'expired' };
  }

  if (raw.role === 'device') {
    return {
      ok: true,
      claims: { jti: raw.jti, role: 'device', sub: raw.sub, iat: raw.iat, exp: raw.exp },
    };
  }
  if (raw.role === 'client' && typeof raw.sid === 'string' && raw.sid && typeof raw.clientLabel === 'string') {
    return {
      ok: true,
      claims: {
        jti: raw.jti,
        role: 'client',
        sub: raw.sub,
        sid: raw.sid,
        clientLabel: raw.clientLabel.slice(0, 120),
        iat: raw.iat,
        exp: raw.exp,
      },
    };
  }
  return { ok: false, reason: 'format' };
}
