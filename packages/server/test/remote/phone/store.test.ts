import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MAX_DEVICES, PAIRING_TTL_MS, PhoneSessions, SESSION_IDLE_MS, SESSION_MAX_MS,
  claimPairing, claimStatus, completePairing, createPairing, decidePairing, deviceById, listDevices, pairingView,
  recordLogin, revokeAllDevices, revokeDevice, verifyDeviceSignature,
} from '../../../src/remote/phone/store.ts';
import { deviceKey, expectDomain, openPhoneDb } from './helpers.ts';

const T0 = new Date('2026-12-03T10:00:00Z');
const later = (ms: number) => new Date(T0.getTime() + ms);
const CRED = { id: 'cred-1', publicKey: 'pk', counter: 0 };

function paired(db: ReturnType<typeof openPhoneDb>, credId = 'cred-1') {
  const p = createPairing(db, T0);
  const { claimToken, comparisonCode } = claimPairing(db, p.code, { name: 'iPhone (Safari)', deviceKey: deviceKey().jwk }, T0);
  decidePairing(db, p.id, true, T0, { comparisonCode });
  return completePairing(db, claimToken, { ...CRED, id: credId }, T0);
}

describe('phone pairing', () => {
  it('keeps invited identities out of owner devices and their five-device allowance', () => {
    const db = openPhoneDb();
    for (let i = 0; i < MAX_DEVICES + 2; i++) {
      const p = createPairing(db, T0, { name: 'Reviewer ' + i, projectIds: ['p1'], workspace: 'A' });
      const { claimToken, comparisonCode } = claimPairing(db, p.code, { name: 'Browser', deviceKey: deviceKey().jwk }, T0);
      decidePairing(db, p.id, true, T0, { comparisonCode });
      const device = completePairing(db, claimToken, { ...CRED, id: 'guest-' + i }, T0);
      expect(device.id).toBe(p.id);
      expect(deviceById(db, device.id)?.name).toBe('Reviewer ' + i);
      expect(listDevices(db)).toEqual([]);
    }
    const owner = paired(db);
    expect(listDevices(db)).toEqual([owner]);
  });

  it('runs waiting, claimed, confirmed, done and creates the device', () => {
    const db = openPhoneDb();
    const p = createPairing(db, T0);
    expect(pairingView(db, p.id, T0).state).toBe('waiting');
    const { claimToken, comparisonCode } = claimPairing(db, p.code, { name: ' iPhone  (Safari) ', deviceKey: deviceKey().jwk }, T0);
    expect(pairingView(db, p.id, T0)).toMatchObject({ state: 'claimed', deviceName: 'iPhone (Safari)', comparisonCode });
    expect(claimStatus(db, claimToken, T0).state).toBe('claimed');
    decidePairing(db, p.id, true, T0, { comparisonCode });
    expect(claimStatus(db, claimToken, T0).state).toBe('confirmed');
    const device = completePairing(db, claimToken, CRED, T0);
    expect(device.name).toBe('iPhone (Safari)');
    expect(listDevices(db).map((d) => d.id)).toEqual([device.id]);
    expect(pairingView(db, p.id, T0)).toMatchObject({ state: 'done', deviceId: device.id });
    // The claim token is void once the pairing is closed.
    expectDomain(() => claimStatus(db, claimToken, T0), 401);
  });

  it('stores only the hash of the code', () => {
    const db = openPhoneDb();
    const p = createPairing(db, T0);
    const row = db.prepare('SELECT code_hash FROM phone_pairings').get() as { code_hash: string };
    expect(row.code_hash).not.toContain(p.code);
    expect(p.code.length).toBeGreaterThanOrEqual(43);
  });

  it('a code works once: a second phone is refused', () => {
    const db = openPhoneDb();
    const p = createPairing(db, T0);
    claimPairing(db, p.code, { name: 'A', deviceKey: deviceKey().jwk }, T0);
    expectDomain(() => claimPairing(db, p.code, { name: 'B', deviceKey: deviceKey().jwk }, T0), 404);
  });

  it('refuses an expired or unknown code', () => {
    const db = openPhoneDb();
    const p = createPairing(db, T0);
    expectDomain(() => claimPairing(db, p.code, { name: 'A', deviceKey: deviceKey().jwk }, later(PAIRING_TTL_MS)), 404);
    expectDomain(() => claimPairing(db, 'no-such-code', { name: 'A', deviceKey: deviceKey().jwk }, T0), 404);
    expectDomain(() => claimPairing(db, 42, { name: 'A', deviceKey: deviceKey().jwk }, T0), 404);
    expect(pairingView(db, p.id, later(PAIRING_TTL_MS)).state).toBe('expired');
  });

  it('cannot complete without confirmation on the computer, nor after a rejection', () => {
    const db = openPhoneDb();
    const p = createPairing(db, T0);
    const { claimToken } = claimPairing(db, p.code, { name: 'A', deviceKey: deviceKey().jwk }, T0);
    expectDomain(() => completePairing(db, claimToken, CRED, T0), 409);
    decidePairing(db, p.id, false, T0);
    expect(claimStatus(db, claimToken, T0).state).toBe('rejected');
    expectDomain(() => completePairing(db, claimToken, CRED, T0), 409);
    expect(listDevices(db)).toEqual([]);
  });

  it('accepting needs the comparison code shown on the computer', () => {
    const db = openPhoneDb();
    const p = createPairing(db, T0);
    const { comparisonCode } = claimPairing(db, p.code, { name: 'A', deviceKey: deviceKey().jwk }, T0);
    expect(comparisonCode).toMatch(/^\d{6}$/);
    expectDomain(() => decidePairing(db, p.id, true, T0), 409);
    expectDomain(() => decidePairing(db, p.id, true, T0, { comparisonCode: comparisonCode === '123456' ? '123457' : '123456' }), 409);
    expectDomain(() => decidePairing(db, p.id, true, T0, { comparisonCode, name: ' ' }), 400);
    expectDomain(() => decidePairing(db, p.id, true, T0, { comparisonCode, name: 'a‮b' }), 400);
    decidePairing(db, p.id, true, T0, { comparisonCode, name: '  My   phone ' });
    expect(pairingView(db, p.id, T0)).toMatchObject({ state: 'confirmed', deviceName: 'My phone' });
    expect(pairingView(db, p.id, T0)).not.toHaveProperty('comparisonCode');
  });

  it('an unknown pairing is not found; a decided one cannot be decided again', () => {
    const db = openPhoneDb();
    expectDomain(() => pairingView(db, 'nope', T0), 404);
    expectDomain(() => decidePairing(db, 'nope', false, T0), 404);
    const p = createPairing(db, T0);
    expectDomain(() => decidePairing(db, p.id, false, T0), 409); // still waiting
    claimPairing(db, p.code, { name: 'A', deviceKey: deviceKey().jwk }, T0);
    decidePairing(db, p.id, false, T0);
    expectDomain(() => decidePairing(db, p.id, false, T0), 409);
  });

  it('rejects private keys, other curves and bad names', () => {
    const db = openPhoneDb();
    const p = createPairing(db, T0);
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    expectDomain(() => claimPairing(db, p.code, { name: 'A', deviceKey: privateKey.export({ format: 'jwk' }) }, T0), 400);
    const k384 = generateKeyPairSync('ec', { namedCurve: 'P-384' }).publicKey.export({ format: 'jwk' });
    expectDomain(() => claimPairing(db, p.code, { name: 'A', deviceKey: k384 }, T0), 400);
    expectDomain(() => claimPairing(db, p.code, { name: 'A', deviceKey: null }, T0), 400);
    expectDomain(() => claimPairing(db, p.code, { name: '', deviceKey: deviceKey().jwk }, T0), 400);
    expectDomain(() => claimPairing(db, p.code, { name: 'x'.repeat(81), deviceKey: deviceKey().jwk }, T0), 400);
  });

  it(`allows at most ${MAX_DEVICES} active devices`, () => {
    const db = openPhoneDb();
    for (let i = 0; i < MAX_DEVICES; i++) paired(db, `c${i}`);
    const p = createPairing(db, T0);
    const { comparisonCode } = claimPairing(db, p.code, { name: 'A', deviceKey: deviceKey().jwk }, T0);
    expectDomain(() => decidePairing(db, p.id, true, T0, { comparisonCode }), 409);
  });

  it('revoking hides the device; revoking twice or an unknown id is not found', () => {
    const db = openPhoneDb();
    const d = paired(db);
    expectDomain(() => revokeDevice(db, 'nope', T0), 404);
    revokeDevice(db, d.id, T0);
    expect(listDevices(db)).toEqual([]);
    expect(deviceById(db, d.id)?.revokedAt).toBe(T0.toISOString());
    expectDomain(() => revokeDevice(db, d.id, T0), 404);
  });

  it('revokeAll revokes every active device and a revoked device cannot record a login', () => {
    const db = openPhoneDb();
    const a = paired(db, 'c1');
    paired(db, 'c2');
    revokeAllDevices(db, T0);
    expect(listDevices(db)).toEqual([]);
    expectDomain(() => recordLogin(db, a.id, 3, T0), 401);
  });

  it('recordLogin stores the counter and a home-screen key next to the device key', () => {
    const db = openPhoneDb();
    const d = paired(db);
    const home = deviceKey().jwk;
    recordLogin(db, d.id, 7, later(1000), home);
    const stored = deviceById(db, d.id)!;
    expect(stored).toMatchObject({ credentialCounter: 7, lastUsedAt: later(1000).toISOString() });
    expect(stored.deviceKey.homeKey).toEqual(home);
    expect(stored.deviceKey.kty).toBe('EC');
    recordLogin(db, d.id, 8, later(2000));
    expect(deviceById(db, d.id)!.deviceKey.homeKey).toEqual(home);
  });

  it('keeps the pairing details out of the database', () => {
    const db = openPhoneDb();
    const p = createPairing(db, T0);
    const info = { claimedAt: T0.toISOString(), platform: 'ios' as const, standalone: true, peer: { ip: '192.0.2.20' } };
    const { claimToken } = claimPairing(db, p.code, { name: 'A', deviceKey: deviceKey().jwk, info }, T0);
    expect(pairingView(db, p.id, T0)).toMatchObject({ info });
    expect(JSON.stringify(db.prepare('SELECT * FROM phone_pairings').all())).not.toContain('192.0.2.20');
    expect(claimToken).toBeTruthy();
    // After the code expires the details are gone.
    expect(pairingView(db, p.id, later(PAIRING_TTL_MS))).not.toHaveProperty('info');
  });
});

describe('device key signature', () => {
  it('verifies a WebCrypto-style P-256 signature and rejects a wrong one', () => {
    const { jwk, privateKey } = deviceKey();
    const sig = sign('sha256', Buffer.from('challenge'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    expect(verifyDeviceSignature(jwk, 'challenge', sig)).toBe(true);
    expect(verifyDeviceSignature(jwk, 'other', sig)).toBe(false);
    expect(verifyDeviceSignature(deviceKey().jwk, 'challenge', sig)).toBe(false);
    expect(verifyDeviceSignature(jwk, 'challenge', 'garbage')).toBe(false);
  });
});

describe('phone sessions', () => {
  const alive = () => true;

  it('expires after 30 minutes idle, and is refreshed by use', () => {
    const s = new PhoneSessions();
    const t = s.create('d1', T0);
    expect(s.check(t, later(SESSION_IDLE_MS - 1000), alive)?.deviceId).toBe('d1');
    expect(s.check(t, later(2 * SESSION_IDLE_MS - 2000), alive)).not.toBeNull();
    expect(s.check(t, later(3 * SESSION_IDLE_MS), alive)).toBeNull();
  });

  it('ends after 12 hours even when in use', () => {
    const s = new PhoneSessions();
    const t = s.create('d1', T0);
    for (let at = 0; at < SESSION_MAX_MS; at += SESSION_IDLE_MS / 2) expect(s.check(t, later(at), alive)).not.toBeNull();
    expect(s.check(t, later(SESSION_MAX_MS + 1), alive)).toBeNull();
  });

  it('a revoked device loses its session at the next request', () => {
    const s = new PhoneSessions();
    const t = s.create('d1', T0);
    expect(s.check(t, T0, () => false)).toBeNull();
    expect(s.check(t, T0, alive)).toBeNull();
  });

  it('endDevice, end and endAll close sessions; unknown tokens fail', () => {
    const s = new PhoneSessions();
    const a = s.create('d1', T0);
    const b = s.create('d2', T0);
    const c = s.create('d3', T0);
    s.endDevice('d1');
    expect(s.check(a, T0, alive)).toBeNull();
    s.end(b);
    expect(s.check(b, T0, alive)).toBeNull();
    s.endAll();
    expect(s.check(c, T0, alive)).toBeNull();
    expect(s.check('nope', T0, alive)).toBeNull();
    expect(s.check(null, T0, alive)).toBeNull();
    expect(s.check('x'.repeat(101), T0, alive)).toBeNull();
  });

  it('home-screen hand-over tickets: one per device, expire, cancel, endAll', () => {
    const s = new PhoneSessions();
    const first = s.prepareInstall('d1', T0);
    const second = s.prepareInstall('d1', T0);
    expect(s.installDevice(first, T0)).toBeUndefined();
    expect(s.installDevice(second, T0)).toBe('d1');
    expect(s.installDevice(second, later(PAIRING_TTL_MS))).toBeUndefined();
    const third = s.prepareInstall('d1', T0);
    s.cancelInstall('d1');
    expect(s.installDevice(third, T0)).toBeUndefined();
    const fourth = s.prepareInstall('d2', T0);
    s.endAll();
    expect(s.installDevice(fourth, T0)).toBeUndefined();
  });

  it('app tickets are single use, expire after a minute and end with endAll', () => {
    const s = new PhoneSessions();
    const t = s.appTicket('app-1', T0);
    expect(s.takeAppTicket(t, T0)).toBe('app-1');
    expect(s.takeAppTicket(t, T0)).toBeNull();
    const late = s.appTicket('app-1', T0);
    expect(s.takeAppTicket(late, later(61_000))).toBeNull();
    const cleared = s.appTicket('app-2', T0);
    s.endAll();
    expect(s.takeAppTicket(cleared, T0)).toBeNull();
    expect(s.takeAppTicket(null, T0)).toBeNull();
    expect(s.takeAppTicket('x'.repeat(101), T0)).toBeNull();
  });
});
