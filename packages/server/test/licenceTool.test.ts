/**
 * The issuing tool's logic (scripts/licenceTool.ts, licence keys design "The issuing tool"):
 * issuing one key or a batch, the end date, withdrawing, the status file and the list as CSV.
 */
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { checkKey, publicKeyOf, verifyJws, type TrustedKey } from '../src/licence/key.ts';
import { endOf, issue, keychainAddLine, parseCsv, statusFile, toCsv, withdraw, type KeyRow } from '../../../scripts/licenceTool.ts';

const { privateKey } = generateKeyPairSync('ed25519');
const trusted: TrustedKey[] = [{ kid: 'orq-test', publicKey: publicKeyOf(privateKey) }];
const NOW = new Date('2026-10-23T18:00:00Z');
const base = { kid: 'orq-test', privateKey, now: NOW, ends: new Date('2026-12-22T18:00:00Z') };

describe('licence tool', () => {
  it('issues one key that checks out, and adds it to the list', () => {
    const existing: KeyRow[] = [{ serial: 'ORQ-0000-0001', name: 'Old', email: '', channel: 'friend', plan: 'full', issued: NOW.toISOString(), ends: NOW.toISOString(), withdrawn: '' }];
    const { rows, keys } = issue({ ...base, rows: existing, count: 1, name: 'Kiss Péter', email: 'peter@example.com', channel: 'friend' });
    expect(keys).toHaveLength(1);
    const checked = checkKey(keys[0]!.key, trusted);
    expect(checked.ok && checked.claims).toEqual({ sn: keys[0]!.serial.replace(/^ORQ-|-/g, ''), name: 'Kiss Péter', src: 'friend', plan: 'full', iat: NOW.getTime() / 1000, exp: base.ends.getTime() / 1000 });
    expect(keys[0]!.key).not.toContain('peter@example.com');
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual({ serial: keys[0]!.serial, name: 'Kiss Péter', email: 'peter@example.com', channel: 'friend', plan: 'full', issued: NOW.toISOString(), ends: base.ends.toISOString(), withdrawn: '' });
    expect(keys[0]!.serial).toMatch(/^ORQ-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  });

  it('issues a batch without names and never repeats a serial', () => {
    const serials = ['AAAAAAAA', 'AAAAAAAA', '00000001', 'BBBBBBBB', 'CCCCCCCC'];
    const existing: KeyRow[] = [{ serial: 'ORQ-0000-0001', name: '', email: '', channel: 'x', plan: 'full', issued: '', ends: '', withdrawn: '' }];
    const { rows, keys } = issue({ ...base, rows: existing, count: 3, channel: 'eszerzodes', newSerial: () => serials.shift()! });
    expect(keys.map((k) => k.serial)).toEqual(['ORQ-AAAA-AAAA', 'ORQ-BBBB-BBBB', 'ORQ-CCCC-CCCC']);
    for (const k of keys) {
      const checked = checkKey(k.key, trusted);
      expect(checked.ok && checked.claims.name).toBeUndefined();
      expect(checked.ok && checked.claims.src).toBe('eszerzodes');
    }
    expect(rows.slice(1).every((r) => r.name === '' && r.email === '' && r.channel === 'eszerzodes')).toBe(true);
    const fifty = issue({ ...base, rows: [], count: 50, channel: 'partner' });
    expect(new Set(fifty.keys.map((k) => k.serial)).size).toBe(50);
  });

  it('ends a day given by date at its last second in Budapest, summer and winter', () => {
    expect(endOf({ until: '2026-12-31' }, NOW).toISOString()).toBe('2026-12-31T22:59:59.000Z');
    expect(endOf({ until: '2027-07-31' }, NOW).toISOString()).toBe('2027-07-31T21:59:59.000Z');
    expect(endOf({ days: 60 }, NOW).toISOString()).toBe(new Date(NOW.getTime() + 60 * 86_400_000).toISOString());
    expect(() => endOf({}, NOW)).toThrow();
    expect(() => endOf({ until: '31.12.2026' }, NOW)).toThrow();
  });

  it('withdraws a key by either form of its serial, and the status file lists it, signed', () => {
    const { rows, keys } = issue({ ...base, rows: [], count: 2, channel: 'friend' });
    const after = withdraw(rows, keys[0]!.serial.replace(/^ORQ-|-/g, '').toLowerCase(), NOW);
    expect(after[0]!.withdrawn).toBe(NOW.toISOString());
    expect(after[1]!.withdrawn).toBe('');
    expect(() => withdraw(rows, 'ORQ-ZZZZ-ZZZZ', NOW)).toThrow();
    const body = JSON.parse(statusFile(after, NOW, 'orq-test', privateKey)) as { status: string };
    const checked = verifyJws(body.status, trusted);
    expect(checked.ok && checked.payload).toEqual({ iat: NOW.getTime() / 1000, withdrawn: [keys[0]!.serial.replace(/^ORQ-|-/g, '')] });
  });

  it('keeps names with commas, quotes, accents and line breaks through CSV', () => {
    const rows: KeyRow[] = [
      { serial: 'ORQ-0000-0001', name: 'Kovács, "Kati"', email: 'kati@example.com', channel: 'friend', plan: 'full', issued: NOW.toISOString(), ends: NOW.toISOString(), withdrawn: '' },
      { serial: 'ORQ-0000-0002', name: 'Line\nbreak Ödön', email: '', channel: 'eszerzodes', plan: 'full', issued: NOW.toISOString(), ends: NOW.toISOString(), withdrawn: NOW.toISOString() },
    ];
    const csv = toCsv(rows);
    expect(csv.split('\n')[0]).toBe('serial,name,email,channel,plan,issued,ends,withdrawn');
    expect(parseCsv(csv)).toEqual(rows);
    expect(parseCsv('')).toEqual([]);
  });

  it("writes the Keychain command for security's standard input, never for its arguments", () => {
    expect(keychainAddLine({ service: 'orqestria-licence-issuer', account: 'orq-1', label: 'Orqestria licence issuer', secret: 'orq-1:MC4CAQAwBQYDK2Vw_-x' }))
      .toBe('add-generic-password -s "orqestria-licence-issuer" -a "orq-1" -l "Orqestria licence issuer" -w "orq-1:MC4CAQAwBQYDK2Vw_-x"\n');
    for (const secret of ['a"b', 'a\\b', 'a\nb', '']) expect(() => keychainAddLine({ service: 's', account: 'a', label: 'l', secret })).toThrow();
  });
});
