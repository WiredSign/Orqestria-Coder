/**
 * Licence keys (licence keys design, "My calls"): an Ed25519 compact JWS behind `ORQ1.`, checked on
 * the Mac with the issuers' public keys. A key pair made here stands in for the real issuer.
 */
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { checkKey, displayCode, displaySerial, KEY_PREFIX, newSerial, normaliseCode, normaliseKey, publicKeyOf, signKey, type LicenceClaims, type TrustedKey } from '../src/licence/key.ts';
import { TRUSTED_KEYS } from '../src/licence/trusted.ts';

const { privateKey } = generateKeyPairSync('ed25519');
const trusted: TrustedKey[] = [{ kid: 'test-1', publicKey: publicKeyOf(privateKey) }];
const claims: LicenceClaims = { sn: '7K2M9QXP', name: 'Kiss Péter', src: 'friend', plan: 'full', iat: 1_792_000_000, exp: 1_797_000_000 };

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

describe('licence keys', () => {
  it('signs and checks a key', () => {
    const key = signKey(claims, 'test-1', privateKey);
    expect(key.startsWith(KEY_PREFIX)).toBe(true);
    expect(checkKey(key, trusted)).toEqual({ ok: true, kid: 'test-1', claims });
  });

  it('accepts a key wrapped over lines with spaces', () => {
    const key = signKey(claims, 'test-1', privateKey);
    const wrapped = key.replace(/.{60}/g, (chunk) => `${chunk}\n  `) + ' \n';
    expect(checkKey(wrapped, trusted)).toEqual({ ok: true, kid: 'test-1', claims });
  });

  it('refuses an edited payload', () => {
    const [header, , signature] = signKey(claims, 'test-1', privateKey).slice(KEY_PREFIX.length).split('.');
    const edited = `${KEY_PREFIX}${header}.${b64({ ...claims, exp: claims.exp + 86_400 })}.${signature}`;
    expect(checkKey(edited, trusted)).toEqual({ ok: false, reason: 'signature' });
  });

  it('refuses an unknown issuer', () => {
    expect(checkKey(signKey(claims, 'other', privateKey), trusted)).toEqual({ ok: false, reason: 'unknown_issuer' });
  });

  it('refuses text that is not a key', () => {
    for (const text of ['hello', '', 'ORQ1.a.b', 'ORQ1.a.b.c']) expect(checkKey(text, trusted)).toEqual({ ok: false, reason: 'format' });
    const { sn: _sn, ...withoutSerial } = claims;
    expect(checkKey(signKey(withoutSerial as LicenceClaims, 'test-1', privateKey), trusted)).toEqual({ ok: false, reason: 'format' });
    const { exp: _exp, ...withoutEnd } = claims;
    expect(checkKey(signKey(withoutEnd as LicenceClaims, 'test-1', privateKey), trusted)).toEqual({ ok: false, reason: 'format' });
  });

  it('accepts a key without a name and ignores unknown claims', () => {
    const { name: _name, ...unnamed } = claims;
    const result = checkKey(signKey({ ...unnamed, seats: 3 } as LicenceClaims, 'test-1', privateKey), trusted);
    expect(result.ok).toBe(true);
    expect(result.ok && result.claims.name).toBeUndefined();
    expect(result.ok && result.claims.sn).toBe(claims.sn);
  });

  it('makes serials and shows them grouped', () => {
    for (let i = 0; i < 50; i++) expect(newSerial()).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(newSerial(() => Buffer.alloc(8))).toBe('00000000');
    expect(displaySerial('7K2M9QXP')).toBe('ORQ-7K2M-9QXP');
  });

  it('signs the way PHP sodium checks: 64 bytes over header.payload', () => {
    const [header, payload, signature] = signKey(claims, 'test-1', privateKey).slice(KEY_PREFIX.length).split('.') as [string, string, string];
    const sig = Buffer.from(signature, 'base64url');
    expect(sig).toHaveLength(64);
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'EdDSA', typ: 'orq-licence', kid: 'test-1' });
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: trusted[0]!.publicKey }, format: 'jwk' });
    expect(verify(null, Buffer.from(`${header}.${payload}`), publicKey, sig)).toBe(true);
  });

  it('finds the key in what an email client makes of it: zero-width characters, quote markers, quotes', () => {
    const key = signKey(claims, 'test-1', privateKey);
    const zeroWidth = key.replace(/(.{40})/g, '$1\u200B').replace(/(.{97})/, '$1\u00AD') + '\uFEFF';
    const quoted = key.replace(/(.{60})/g, '$1\n> ').replace(/^/, '> ');
    for (const pasted of [zeroWidth, quoted, `"${key}"`, `\`${key}\``, `Your key: ${key}  Thanks!`]) {
      expect(checkKey(pasted, trusted)).toEqual({ ok: true, kid: 'test-1', claims });
    }
    expect(normaliseKey(`  ${key}\n`)).toBe(key);
    expect(normaliseKey('no key here')).toBeNull();
  });

  it('takes a null name as no name, as a PHP signer may write it', () => {
    const result = checkKey(signKey({ ...claims, name: null } as unknown as LicenceClaims, 'test-1', privateKey), trusted);
    expect(result.ok).toBe(true);
    expect(result.ok && 'name' in result.claims).toBe(false);
  });

  it('trusts the orq-1 issuer, a 32-byte Ed25519 public key', () => {
    expect(TRUSTED_KEYS.map((key) => key.kid)).toEqual(['orq-1']);
    expect(Buffer.from(TRUSTED_KEYS[0]!.publicKey, 'base64url')).toHaveLength(32);
    expect(() => createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: TRUSTED_KEYS[0]!.publicKey }, format: 'jwk' })).not.toThrow();
  });

  it('reads a perpetual licence with sup, dev, hw and c4', () => {
    const perpetual: LicenceClaims = { sn: 'ABCDEFGH', name: 'Kiss Péter', src: 'friend', plan: 'perpetual', iat: 1_792_900_000, sup: 1_824_436_000, dev: 'dev-1', hw: 'hw-1', c4: 'ABCD' };
    expect(checkKey(signKey(perpetual, 'test-1', privateKey), trusted)).toEqual({ ok: true, kid: 'test-1', claims: perpetual });
    const trial: LicenceClaims = { sn: 'ABCDEFGJ', src: 'friend', plan: 'trial', iat: 1_792_900_000, exp: 1_794_100_000, dev: 'dev-1' };
    expect(checkKey(signKey(trial, 'test-1', privateKey), trusted)).toEqual({ ok: true, kid: 'test-1', claims: trial });
  });

  it('refuses a perpetual licence without sup, and a trial without exp', () => {
    const { exp: _exp, ...noEnd } = claims;
    expect(checkKey(signKey({ ...noEnd, plan: 'perpetual' } as LicenceClaims, 'test-1', privateKey), trusted)).toEqual({ ok: false, reason: 'format' });
    expect(checkKey(signKey({ ...noEnd, plan: 'trial' } as LicenceClaims, 'test-1', privateKey), trusted)).toEqual({ ok: false, reason: 'format' });
  });

  it('reads signed annual and unlimited lifetime plans while refusing contradictory lifetime expiry', () => {
    const annual = { ...claims, plan: 'annual' } as LicenceClaims;
    expect(checkKey(signKey(annual, 'test-1', privateKey), trusted)).toEqual({ ok: true, kid: 'test-1', claims: annual });
    const { exp: _exp, ...base } = claims;
    const lifetime = { ...base, plan: 'lifetime' } as LicenceClaims;
    expect(checkKey(signKey(lifetime, 'test-1', privateKey), trusted)).toEqual({ ok: true, kid: 'test-1', claims: lifetime });
    expect(checkKey(signKey({ ...lifetime, exp: 123 } as unknown as LicenceClaims, 'test-1', privateKey), trusted)).toEqual({ ok: false, reason: 'format' });
    expect(checkKey(signKey({ ...lifetime, sup: 123 } as unknown as LicenceClaims, 'test-1', privateKey), trusted)).toEqual({ ok: false, reason: 'format' });
  });

  it('still reads the legacy full key', () => {
    expect(checkKey(signKey(claims, 'test-1', privateKey), trusted)).toEqual({ ok: true, kid: 'test-1', claims });
  });

  it('normalises codes as people type and paste them', () => {
    expect(normaliseCode('orq-9m2t-3972-abcd')).toBe('9M2T3972ABCD');
    expect(normaliseCode(' 9M2T 3972 ABCD ')).toBe('9M2T3972ABCD');
    expect(normaliseCode('9M2T-3972-ABCO')).toBe('9M2T3972ABC0');
    expect(normaliseCode('9m2t-l97i-abcd')).toBe('9M2T1971ABCD');
    expect(normaliseCode('9M2T3972ABC')).toBeNull();
    expect(normaliseCode('ORQ-9M2T-3972-ABCD-EXTRA')).toBeNull();
    expect(displayCode('9M2T3972ABCD')).toBe('ORQ-9M2T-3972-ABCD');
  });

  it('takes null dev, hw and c4 as absent, as a PHP signer writes them', () => {
    const signed = { sn: 'ABCDEFGH', name: 'Kiss Péter', src: 'friend', plan: 'perpetual', iat: 1_792_900_000, sup: 1_824_436_000, dev: 'dev-1', hw: null, c4: null };
    const result = checkKey(signKey(signed as unknown as LicenceClaims, 'test-1', privateKey), trusted);
    expect(result.ok).toBe(true);
    expect(result.ok && result.claims).toEqual({ sn: 'ABCDEFGH', name: 'Kiss Péter', src: 'friend', plan: 'perpetual', iat: 1_792_900_000, sup: 1_824_436_000, dev: 'dev-1' });
  });

  it('reads a plan it does not know as a key that ends at exp, so apps already out keep working', () => {
    const result = checkKey(signKey({ ...claims, plan: 'future' } as unknown as LicenceClaims, 'test-1', privateKey), trusted);
    expect(result.ok && result.claims.plan).toBe('full');
    expect(checkKey(signKey({ sn: 'ABCDEFGH', src: 'x', plan: 'seat', iat: 1 } as unknown as LicenceClaims, 'test-1', privateKey), trusted)).toEqual({ ok: false, reason: 'format' });
  });
});
