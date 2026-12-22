import type { KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DomainError } from '../../../src/errors.ts';
import { CHALLENGE_TTL_MS, MAX_CHALLENGES, PhoneAuth, loginSignedData, pairSignedData, type WebAuthnVerifiers } from '../../../src/remote/phone/auth.ts';
import { PhoneSessions, claimPairing, createPairing, decidePairing, listDevices, revokeDevice } from '../../../src/remote/phone/store.ts';
import { deviceKey as keys, openPhoneDb, signWith } from './helpers.ts';

const RP = { id: 'abc.apps.orqestria.com', origin: 'https://abc.apps.orqestria.com', name: 'Orqestria' };

/** A fake authenticator that checks it is asked for the requested challenge, origin and rpId. */
function fakeVerifiers(calls: unknown[]): Partial<WebAuthnVerifiers> {
  return {
    verifyRegistration: (async (o: { response: { ok?: boolean } }) => {
      calls.push(o);
      return o.response.ok
        ? { verified: true, registrationInfo: { credential: { id: 'cred-1', publicKey: new Uint8Array([1, 2, 3]), counter: 0 } } }
        : { verified: false };
    }) as unknown as WebAuthnVerifiers['verifyRegistration'],
    verifyAuthentication: (async (o: { response: { ok?: boolean } }) => {
      calls.push(o);
      return { verified: Boolean(o.response.ok), authenticationInfo: { newCounter: 5 } };
    }) as unknown as WebAuthnVerifiers['verifyAuthentication'],
  };
}

async function setup(confirm = true) {
  const db = openPhoneDb();
  let now = new Date('2026-12-03T10:00:00Z');
  const sessions = new PhoneSessions();
  const calls: unknown[] = [];
  const auth = new PhoneAuth(() => db, sessions, () => now, fakeVerifiers(calls));
  const dk = keys();
  const p = createPairing(db, now);
  const { claimToken, comparisonCode } = claimPairing(db, p.code, { name: 'iPhone', deviceKey: dk.jwk }, now);
  if (confirm) decidePairing(db, p.id, true, now, { comparisonCode });
  return { db, auth, dk, claimToken, calls, advance: (ms: number) => { now = new Date(now.getTime() + ms); } };
}

async function rejects(p: Promise<unknown>, status: number) {
  const e = await p.then(() => null, (err: unknown) => err);
  expect(e).toBeInstanceOf(DomainError);
  expect((e as DomainError).status).toBe(status);
}

async function register(s: Awaited<ReturnType<typeof setup>>) {
  const { challengeId, options } = await s.auth.registrationOptions(RP, s.claimToken, 'Orqestria');
  const challenge = (options as { challenge: string }).challenge;
  return s.auth.register(RP, { claimToken: s.claimToken, challengeId, response: { ok: true }, deviceSignature: signWith(s.dk.privateKey, pairSignedData(challenge)) });
}

describe('signed data prefixes', () => {
  it('are specific to Orqestria phone access', () => {
    expect(pairSignedData('c')).toBe('orqestria-phone-pair:c');
    expect(loginSignedData('c')).toBe('orqestria-phone-login:c');
  });
});

describe('passkey registration', () => {
  it('uses distinct passkey handles for Safari and the installed app', async () => {
    const s = await setup();
    const now = new Date('2026-12-03T10:00:00Z');
    const p = createPairing(s.db, now);
    const app = claimPairing(s.db, p.code, { name: 'iPhone (app)', deviceKey: keys().jwk }, now);
    decidePairing(s.db, p.id, true, now, { comparisonCode: app.comparisonCode });
    const handle = async (token: string) => {
      const { options } = await s.auth.registrationOptions(RP, token, 'Orqestria');
      return (options as { user: { id: string } }).user.id;
    };
    const safari = await handle(s.claimToken);
    expect(await handle(app.claimToken)).not.toBe(safari);
    expect(await handle(s.claimToken)).toBe(safari);
    s.db.close();
  });

  it('needs the confirmation on the computer first', async () => {
    const s = await setup(false);
    await rejects(s.auth.registrationOptions(RP, s.claimToken, 'Orqestria'), 409);
  });

  it('creates the device with the verified credential, checked against our relying party', async () => {
    const s = await setup();
    const device = await register(s);
    expect(listDevices(s.db).map((d) => d.id)).toEqual([device.id]);
    expect(s.calls[0]).toMatchObject({ expectedOrigin: RP.origin, expectedRPID: RP.id, requireUserVerification: true });
  });

  it('refuses a signature from another device key, and a reused challenge', async () => {
    const s = await setup();
    const { challengeId, options } = await s.auth.registrationOptions(RP, s.claimToken, 'Orqestria');
    const challenge = (options as { challenge: string }).challenge;
    await rejects(s.auth.register(RP, { claimToken: s.claimToken, challengeId, response: { ok: true }, deviceSignature: signWith(keys().privateKey, pairSignedData(challenge)) }), 401);
    // The challenge was used up by the first attempt.
    await rejects(s.auth.register(RP, { claimToken: s.claimToken, challengeId, response: { ok: true }, deviceSignature: signWith(s.dk.privateKey, pairSignedData(challenge)) }), 401);
    expect(listDevices(s.db)).toEqual([]);
  });

  it('refuses a challenge issued for another claim', async () => {
    const s = await setup();
    const now = new Date('2026-12-03T10:00:00Z');
    const p = createPairing(s.db, now);
    const other = claimPairing(s.db, p.code, { name: 'B', deviceKey: keys().jwk }, now);
    decidePairing(s.db, p.id, true, now, { comparisonCode: other.comparisonCode });
    const { challengeId, options } = await s.auth.registrationOptions(RP, s.claimToken, 'Orqestria');
    const challenge = (options as { challenge: string }).challenge;
    await rejects(s.auth.register(RP, { claimToken: other.claimToken, challengeId, response: { ok: true }, deviceSignature: signWith(s.dk.privateKey, pairSignedData(challenge)) }), 401);
  });

  it('refuses an unverified passkey and an expired challenge', async () => {
    const s = await setup();
    let o = await s.auth.registrationOptions(RP, s.claimToken, 'Orqestria');
    let ch = (o.options as { challenge: string }).challenge;
    await rejects(s.auth.register(RP, { claimToken: s.claimToken, challengeId: o.challengeId, response: { ok: false }, deviceSignature: signWith(s.dk.privateKey, pairSignedData(ch)) }), 401);
    o = await s.auth.registrationOptions(RP, s.claimToken, 'Orqestria');
    ch = (o.options as { challenge: string }).challenge;
    s.advance(CHALLENGE_TTL_MS + 1);
    await rejects(s.auth.register(RP, { claimToken: s.claimToken, challengeId: o.challengeId, response: { ok: true }, deviceSignature: signWith(s.dk.privateKey, pairSignedData(ch)) }), 401);
    await rejects(s.auth.register(RP, { claimToken: s.claimToken, challengeId: 42, response: { ok: true }, deviceSignature: 'x' }), 401);
  });
});

describe('phone sign-in', () => {
  async function login(s: Awaited<ReturnType<typeof setup>>, o: { key?: KeyObject; ok?: boolean; id?: string } = {}) {
    const { challengeId, options } = await s.auth.loginOptions(RP);
    const challenge = (options as { challenge: string }).challenge;
    return s.auth.login(RP, {
      challengeId,
      response: { id: o.id ?? 'cred-1', ok: o.ok ?? true },
      deviceSignature: signWith(o.key ?? s.dk.privateKey, loginSignedData(challenge)),
    });
  }

  it('passkey plus device key opens a session', async () => {
    const s = await setup();
    await register(s);
    const { token, device, primary } = await login(s);
    expect(primary).toBe(true);
    expect(s.auth.session(token)?.deviceId).toBe(device.id);
    expect(listDevices(s.db)[0]!.lastUsedAt).not.toBeNull();
    expect(s.calls.at(-1)).toMatchObject({ expectedOrigin: RP.origin, expectedRPID: RP.id, requireUserVerification: true });
  });

  it('requires the one-time cookie, a verified passkey and the new local key, then keeps a single revocable device', async () => {
    const s = await setup();
    const d = await register(s);
    const app = keys();
    const ticket = s.auth.sessions.prepareInstall(d.id, new Date(d.createdAt));
    const options = (t?: string) => s.auth.loginOptions(RP, { ticket: t, deviceKey: app.jwk });
    await rejects(options(), 401);
    await rejects(options('x'.repeat(43)), 401);
    const proof = async (ok = true, privateKey = app.privateKey) => {
      const request = await options(ticket);
      const { challenge, allowCredentials } = request.options as { challenge: string; allowCredentials: { id: string }[] };
      expect(allowCredentials.map((c) => c.id)).toEqual(['cred-1']);
      return { challengeId: request.challengeId, response: { id: 'cred-1', ok }, installTicket: ticket,
        deviceSignature: signWith(privateKey, 'orqestria-phone-install:' + challenge) };
    };
    await rejects(s.auth.login(RP, { ...await proof(), installTicket: undefined }), 401);
    await rejects(s.auth.login(RP, await proof(false)), 401);
    await rejects(s.auth.login(RP, await proof(true, keys().privateKey)), 401);
    await rejects(login(s, { key: app.privateKey }), 401);
    const first = await proof();
    const second = await proof();
    const results = await Promise.allSettled([s.auth.login(RP, first), s.auth.login(RP, second)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    await rejects(options(ticket), 401);
    const web = await login(s);
    const home = await login(s, { key: app.privateKey });
    expect(web.primary).toBe(true);
    expect(home.primary).toBe(false);
    expect(home.device.id).toBe(d.id);
    expect(listDevices(s.db)).toHaveLength(1);
    revokeDevice(s.db, d.id, new Date());
    expect(s.auth.session(web.token)).toBeNull();
    expect(s.auth.session(home.token)).toBeNull();
    await rejects(login(s, { key: app.privateKey }), 401);
    s.db.close();
  });

  it('rejects expired, replaced and cancelled home screen transfers', async () => {
    const s = await setup();
    const d = await register(s);
    const opts = (ticket: string) => s.auth.loginOptions(RP, { ticket, deviceKey: keys().jwk });
    const issue = () => s.auth.sessions.prepareInstall(d.id, new Date(d.createdAt));
    const first = issue();
    const active = issue();
    await rejects(opts(first), 401);
    s.auth.sessions.endAll();
    await rejects(opts(active), 401);
    const expired = issue();
    s.advance(300_000);
    await rejects(opts(expired), 401);
    s.db.close();
  });

  it('the passkey alone is not enough: a wrong device key is refused', async () => {
    const s = await setup();
    await register(s);
    await rejects(login(s, { key: keys().privateKey }), 401);
    await rejects(login(s, { ok: false }), 401);
    await rejects(login(s, { id: 'unknown' }), 401);
  });

  it('a registration challenge cannot be used to sign in', async () => {
    const s = await setup();
    await register(s);
    const now = new Date('2026-12-03T10:00:00Z');
    const p = createPairing(s.db, now);
    const other = claimPairing(s.db, p.code, { name: 'B', deviceKey: keys().jwk }, now);
    decidePairing(s.db, p.id, true, now, { comparisonCode: other.comparisonCode });
    const reg = await s.auth.registrationOptions(RP, other.claimToken, 'Orqestria');
    const challenge = (reg.options as { challenge: string }).challenge;
    await rejects(s.auth.login(RP, {
      challengeId: reg.challengeId, response: { id: 'cred-1', ok: true }, deviceSignature: signWith(s.dk.privateKey, loginSignedData(challenge)),
    }), 401);
  });

  it('a revoked device cannot sign in, and its open session ends', async () => {
    const s = await setup();
    const d = await register(s);
    const { token } = await login(s);
    revokeDevice(s.db, d.id, new Date());
    expect(s.auth.session(token)).toBeNull();
    await rejects(login(s), 401);
  });

  it('a sign-in challenge is single use and expires', async () => {
    const s = await setup();
    await register(s);
    const { challengeId, options } = await s.auth.loginOptions(RP);
    const challenge = (options as { challenge: string }).challenge;
    const input = { challengeId, response: { id: 'cred-1', ok: true }, deviceSignature: signWith(s.dk.privateKey, loginSignedData(challenge)) };
    await s.auth.login(RP, input);
    await rejects(s.auth.login(RP, input), 401);
    const late = await s.auth.loginOptions(RP);
    s.advance(CHALLENGE_TTL_MS + 1);
    await rejects(s.auth.login(RP, { ...input, challengeId: late.challengeId }), 401);
  });
  it('keeps at most MAX_CHALLENGES open challenges, dropping the oldest', async () => {
    const s = await setup();
    await register(s);
    const first = await s.auth.loginOptions(RP);
    for (let i = 0; i < MAX_CHALLENGES; i += 1) await s.auth.loginOptions(RP);
    const challenge = (first.options as { challenge: string }).challenge;
    await rejects(s.auth.login(RP, { challengeId: first.challengeId, response: { id: 'cred-1', ok: true }, deviceSignature: signWith(s.dk.privateKey, loginSignedData(challenge)) }), 401);
    await login(s);
  });
});
