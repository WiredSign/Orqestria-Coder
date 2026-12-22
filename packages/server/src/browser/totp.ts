/**
 * Authenticator codes (RFC 6238 TOTP) from the key a site shows when two-factor sign-in is set up,
 * given either as the key itself (base32) or as the `otpauth://totp/…` address of its QR code.
 */
import { m } from '@orqestria/i18n';
import { createHmac } from 'node:crypto';
import { DomainError } from '../errors.ts';

export interface TotpKey {
  secret: string;
  algorithm: 'SHA1' | 'SHA256' | 'SHA512';
  digits: 6 | 7 | 8;
  period: number;
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Bytes(secret: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of secret) {
    const index = BASE32.indexOf(char);
    if (index < 0) throw new DomainError('validation_error', m.srv_mcp_browser_bad_totp());
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The key from what the person pasted; anything that is not one is refused. */
export function parseTotp(input: string): TotpKey {
  const given = input.trim();
  let secret = given;
  let algorithm: TotpKey['algorithm'] = 'SHA1';
  let digits: TotpKey['digits'] = 6;
  let period = 30;
  if (/^otpauth:/i.test(given)) { // keyword-ok: a URI scheme, machine text
    let url: URL;
    try {
      url = new URL(given);
    } catch {
      throw new DomainError('validation_error', m.srv_mcp_browser_bad_totp());
    }
    if (url.host.toLowerCase() !== 'totp') throw new DomainError('validation_error', m.srv_mcp_browser_bad_totp());
    secret = url.searchParams.get('secret') ?? '';
    const alg = (url.searchParams.get('algorithm') ?? 'SHA1').toUpperCase();
    const dig = Number(url.searchParams.get('digits') ?? 6);
    const per = Number(url.searchParams.get('period') ?? 30);
    if ((alg !== 'SHA1' && alg !== 'SHA256' && alg !== 'SHA512') || (dig !== 6 && dig !== 7 && dig !== 8) || !Number.isInteger(per) || per < 1 || per > 300) {
      throw new DomainError('validation_error', m.srv_mcp_browser_bad_totp());
    }
    algorithm = alg;
    digits = dig;
    period = per;
  }
  secret = secret.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  if (secret.length < 16 || base32Bytes(secret).length < 10) throw new DomainError('validation_error', m.srv_mcp_browser_bad_totp());
  return { secret, algorithm, digits, period };
}

/** The code valid at `now` (milliseconds). */
export function totpCode(key: TotpKey, now: number = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / key.period)));
  const mac = createHmac(key.algorithm.toLowerCase(), base32Bytes(key.secret)).update(counter).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const binary = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** key.digits;
  return String(binary).padStart(key.digits, '0');
}
