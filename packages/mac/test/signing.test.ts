import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { chooseSigning, dmgName, notaryAuth, notaryOutcome, savedNotaryKey } from '../scripts/signing.ts';

const COMPANY = 'Developer ID Application: Wiredsign Zartkoruen Mukodo Reszvenytarsasag (AB12CD34EF)';
const listing = (...names: string[]) => [
  ...names.map((name, i) => `  ${i + 1}) ${String(i).repeat(40)} "${name}"`),
  `     ${names.length} valid identities found`,
].join('\n');

describe('choosing how the Mac app is signed', () => {
  it('makes a test build when the keychain holds no Developer ID', () => {
    expect(chooseSigning(listing('Apple Development: Gábor (XYZ9876543)'), {})).toEqual({ kind: 'test' });
    expect(chooseSigning('     0 valid identities found', {})).toEqual({ kind: 'test' });
  });

  it("signs with the company's Developer ID and the default notary profile", () => {
    expect(chooseSigning(listing('Apple Development: Gábor (XYZ9876543)', COMPANY), {})).toEqual({
      kind: 'developer-id', identity: COMPANY, team: 'AB12CD34EF', notaryProfile: 'orqestria-notary',
    });
  });

  it('takes the identity and notary profile named in the environment', () => {
    const other = 'Developer ID Application: Other Kft (ZZ99ZZ99ZZ)';
    expect(chooseSigning(listing(COMPANY, other), { ORQESTRIA_MAC_IDENTITY: 'ZZ99ZZ99ZZ', ORQESTRIA_NOTARY_PROFILE: 'mine' }))
      .toEqual({ kind: 'developer-id', identity: other, team: 'ZZ99ZZ99ZZ', notaryProfile: 'mine' });
  });

  it('refuses to guess between two Developer IDs, or to fall back when the named one is missing', () => {
    const other = 'Developer ID Application: Other Kft (ZZ99ZZ99ZZ)';
    expect(() => chooseSigning(listing(COMPANY, other), {})).toThrow('ORQESTRIA_MAC_IDENTITY');
    expect(() => chooseSigning(listing(COMPANY), { ORQESTRIA_MAC_IDENTITY: 'ZZ99ZZ99ZZ' })).toThrow('ZZ99ZZ99ZZ');
    expect(() => chooseSigning(listing(), { ORQESTRIA_MAC_IDENTITY: 'AB12CD34EF' })).toThrow('AB12CD34EF');
  });
});

describe('signing in to the notary service', () => {
  const KEY = { ORQESTRIA_NOTARY_KEY: '/keys/AuthKey_ABC123DEF4.p8', ORQESTRIA_NOTARY_KEY_ID: 'ABC123DEF4', ORQESTRIA_NOTARY_ISSUER: '11111111-2222-3333-4444-555555555555' };

  it('uses the API key file itself when one is named: the keychain profile cannot be read while the screen is locked', () => {
    // 2026-11-19: with the Mac locked, notarytool answered "No Keychain password item found for profile" although the
    // profile was there; the same request with --key, --key-id and --issuer went through. Releases run unattended.
    const signing = chooseSigning(listing(COMPANY), KEY);
    expect(signing).toEqual({ kind: 'developer-id', identity: COMPANY, team: 'AB12CD34EF', notaryProfile: 'orqestria-notary',
      notaryKey: { path: '/keys/AuthKey_ABC123DEF4.p8', keyId: 'ABC123DEF4', issuer: '11111111-2222-3333-4444-555555555555' } });
    if (signing.kind !== 'developer-id') throw new Error('expected a Developer ID signing');
    expect(notaryAuth(signing)).toEqual(['--key', '/keys/AuthKey_ABC123DEF4.p8', '--key-id', 'ABC123DEF4', '--issuer', '11111111-2222-3333-4444-555555555555']);
  });

  it('uses the keychain profile when no key is named', () => {
    const signing = chooseSigning(listing(COMPANY), { ORQESTRIA_NOTARY_PROFILE: 'mine' });
    if (signing.kind !== 'developer-id') throw new Error('expected a Developer ID signing');
    expect(notaryAuth(signing)).toEqual(['--keychain-profile', 'mine']);
  });

  it('refuses half a key instead of falling back to the profile', () => {
    expect(() => chooseSigning(listing(COMPANY), { ORQESTRIA_NOTARY_KEY: KEY.ORQESTRIA_NOTARY_KEY })).toThrow('ORQESTRIA_NOTARY_ISSUER');
    expect(() => chooseSigning(listing(COMPANY), { ...KEY, ORQESTRIA_NOTARY_KEY: ' ' })).toThrow('ORQESTRIA_NOTARY_KEY');
  });

  it("reads the key this Mac's releases saved, and nothing from a missing or unusable file", () => {
    const home = mkdtempSync(join(tmpdir(), 'orq-notary-'));
    try {
      expect(savedNotaryKey(home)).toEqual({});
      mkdirSync(join(home, '.appstoreconnect'));
      const file = join(home, '.appstoreconnect', 'orqestria-notary.json');
      writeFileSync(file, JSON.stringify({ key: '/keys/AuthKey_ABC123DEF4.p8', keyId: 'ABC123DEF4', issuer: KEY.ORQESTRIA_NOTARY_ISSUER }));
      expect(savedNotaryKey(home)).toEqual(KEY);
      writeFileSync(file, JSON.stringify({ key: '/keys/AuthKey_ABC123DEF4.p8' }));
      expect(savedNotaryKey(home)).toEqual({});
      writeFileSync(file, 'not json');
      expect(savedNotaryKey(home)).toEqual({});
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

describe('naming the dmg', () => {
  it('labels only an unsigned build a test build', () => {
    expect(dmgName('0.5.1200', { kind: 'test' })).toBe('Orqestria-0.5.1200-test.dmg');
    expect(dmgName('0.5.1200', { kind: 'developer-id', identity: COMPANY, team: 'AB12CD34EF', notaryProfile: 'p' })).toBe('Orqestria-0.5.1200.dmg');
  });
});

describe("reading Apple's notarization answer", () => {
  it('accepts only an Accepted submission', () => {
    expect(notaryOutcome('{"id":"abc-1","status":"Accepted","message":"Processing complete"}')).toEqual({ id: 'abc-1', accepted: true, status: 'Accepted' });
    expect(notaryOutcome('{"id":"abc-2","status":"Invalid","message":"Processing complete"}')).toEqual({ id: 'abc-2', accepted: false, status: 'Invalid' });
  });

  it('treats an answer without a status as a failure, not a pass', () => {
    expect(notaryOutcome('Error: HTTP status code: 401')).toEqual({ id: null, accepted: false, status: 'Error: HTTP status code: 401' });
  });
});
