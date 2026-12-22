/**
 * Talking to the account server (perpetual licence design): activating a code, moving a licence to
 * this Mac, refreshing it, and the offer. A fake fetch stands in for orqestria.com.
 */
import { generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DomainError } from '../src/errors.ts';
import { LicenceAccount, type AccountFetch, type Offer } from '../src/licence/account.ts';
import type { Device } from '../src/licence/device.ts';
import { publicKeyOf, signKey, type LicenceClaims, type TrustedKey } from '../src/licence/key.ts';
import { LicenceService } from '../src/licence/service.ts';
import { cleanup, scratchDir } from './helpers.ts';

const { privateKey } = generateKeyPairSync('ed25519');
const trusted: TrustedKey[] = [{ kid: 'test-1', publicKey: publicKeyOf(privateKey) }];
const THIS_MAC: Device = { id: 'dev-this', name: 'This Mac', hw: 'hw-this' };
const BASE = 'https://account.test/api/v1';
const nowS = Math.floor(Date.now() / 1000);
const licence = (overrides: Record<string, unknown> = {}) => signKey({ sn: 'P3RP3TV4', name: 'Kiss Péter', src: 'friend', plan: 'perpetual', iat: nowS, sup: nowS + 365 * 86_400, dev: 'dev-this', hw: 'hw-this', c4: 'ABCD', ...overrides } as LicenceClaims, 'test-1', privateKey);
const OFFER: Offer = {
  prices: [{ currency: 'HUF', licence: 350000, renewal: 50000, net: true }],
  buyUrl: 'https://orqestria.com/price', renewUrl: 'https://orqestria.com/price',
  terms: { url: 'https://orqestria.com/terms', version: '2026-10-25' }, privacy: { url: 'https://orqestria.com/privacy', version: '2026-10-25' },
  support: 'info@contenttrail.com',
};
const ACCEPTED = { terms: '2026-10-25', privacy: '2026-10-25' };

let dir: string | undefined;
afterEach(() => {
  if (dir) cleanup(dir);
  dir = undefined;
});

/** A fake server answering each path with the next queued answer; 'offline' throws like a network error. */
function fakeServer(answers: Record<string, Array<{ status: number; body: unknown } | 'offline'>>) {
  return vi.fn<AccountFetch>(async (url) => {
    const path = url.slice(BASE.length);
    const next = answers[path]?.shift();
    if (!next || next === 'offline') throw new TypeError('fetch failed');
    return { ok: next.status < 400, status: next.status, json: async () => next.body };
  });
}

function make(fetch: AccountFetch) {
  dir ??= scratchDir();
  const account = new LicenceAccount({ base: BASE, fetch, device: () => THIS_MAC, appVersion: '0.5.900', offerFile: join(dir, 'licence-offer.json') });
  const service = new LicenceService({ secretsDir: join(dir, 'secrets'), required: true, trusted, statusUrl: null, device: THIS_MAC, refresh: (text) => account.refresh(text) });
  return { account, service };
}

const reasonOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    return (error as DomainError).details;
  }
  throw new Error('resolved');
};

describe('licence account', () => {
  it.each(['activate', 'move', 'refresh'] as const)('reports current descriptive data on each %s without changing device identity', async (operation) => {
    const endpoint = `/licences/${operation}`;
    const fetch = fakeServer({ [endpoint]: [{ status: 200, body: { licence: licence() } }, { status: 200, body: { licence: licence() } }] });
    dir = scratchDir();
    let currentName = 'First name';
    let currentMac = '02:AA:BB:CC:DD:01';
    const account = new LicenceAccount({
      base: BASE, fetch, device: () => THIS_MAC, appVersion: '0.5.900', offerFile: join(dir, 'offer.json'),
      describeDevice: () => ({ name: currentName, deviceMetadata: {
        model: 'Mac15,7', osName: 'macOS', osVersion: '15.2', architecture: 'arm64',
        macAddresses: [{ interface: 'en0', address: currentMac }],
      } }),
    });
    const signed = licence();
    const send = () => operation === 'activate' ? account.activate('ORQ-ABCD-EFGH-JKMN', ACCEPTED)
      : operation === 'move' ? account.move('ORQ-ABCD-EFGH-JKMN', 'old-device', ACCEPTED) : account.refresh(signed);
    await send();
    currentName = 'Renamed computer';
    currentMac = '02:AA:BB:CC:DD:02';
    await send();
    const first = JSON.parse(String(fetch.mock.calls[0]![1].body));
    const second = JSON.parse(String(fetch.mock.calls[1]![1].body));
    expect(first).toMatchObject({ deviceName: 'First name', deviceMetadata: { macAddresses: [{ interface: 'en0', address: '02:AA:BB:CC:DD:01' }] } });
    expect(second).toMatchObject({ deviceName: 'Renamed computer', appVersion: '0.5.900', deviceMetadata: {
      model: 'Mac15,7', osName: 'macOS', osVersion: '15.2', architecture: 'arm64',
      macAddresses: [{ interface: 'en0', address: '02:AA:BB:CC:DD:02' }],
    } });
    if (operation === 'refresh') {
      expect(second.licence).toBe(signed);
      expect(second).not.toHaveProperty('deviceId');
      expect(second).not.toHaveProperty('hw');
    } else {
      expect(second).toMatchObject({ deviceId: 'dev-this', hw: 'hw-this', code: 'ORQ-ABCD-EFGH-JKMN', accepted: ACCEPTED });
    }
    expect(THIS_MAC).toEqual({ id: 'dev-this', name: 'This Mac', hw: 'hw-this' });
  });

  it('still activates when optional descriptive probes fail', async () => {
    const fetch = fakeServer({ '/licences/activate': [{ status: 200, body: { licence: licence() } }] });
    dir = scratchDir();
    const account = new LicenceAccount({ base: BASE, fetch, device: () => THIS_MAC, appVersion: '0.5.900', offerFile: join(dir, 'offer.json'), describeDevice: () => { throw new Error('unavailable'); } });
    expect(await account.activate('ORQ-ABCD-EFGH-JKMN', ACCEPTED)).toBeTruthy();
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual({ code: 'ORQ-ABCD-EFGH-JKMN', deviceId: 'dev-this', deviceName: 'This Mac', hw: 'hw-this', appVersion: '0.5.900', accepted: ACCEPTED });
  });

  it('activates with the normalised code, this Mac and the accepted versions, and the licence installs', async () => {
    const fetch = fakeServer({ '/licences/activate': [{ status: 200, body: { licence: licence() } }] });
    const { account, service } = make(fetch);
    const text = await account.activate('orq-abcd-efgh-jkmn', ACCEPTED);
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual({ code: 'ORQ-ABCD-EFGH-JKMN', deviceId: 'dev-this', deviceName: 'This Mac', hw: 'hw-this', appVersion: '0.5.900', accepted: ACCEPTED });
    expect(fetch.mock.calls[0]![1].method).toBe('POST');
    expect(service.install(text)).toMatchObject({ status: 'valid', plan: 'perpetual', code4: 'ABCD' });
  });

  it('refuses a code that cannot be one without asking the server', async () => {
    const fetch = fakeServer({});
    const { account } = make(fetch);
    expect(await reasonOf(account.activate('ORQ-ABCD-EFGH', ACCEPTED))).toEqual({ reason: 'invalid' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('turns each server error into its reason, too_many_devices with the Macs', async () => {
    const devices = [{ id: 'd1', name: 'iMac', lastSeen: '2026-10-20T10:00:00Z' }, { id: 'd2', name: 'MacBook', lastSeen: '2026-10-24T10:00:00Z' }];
    const fetch = fakeServer({
      '/licences/activate': [
        { status: 404, body: { error: 'invalid' } },
        { status: 410, body: { error: 'withdrawn' } },
        { status: 410, body: { error: 'trial_ended' } },
        { status: 409, body: { error: 'too_many_devices', devices } },
        { status: 422, body: { error: 'terms_outdated' } },
        { status: 429, body: { error: 'rate_limited' } },
        { status: 503, body: {} },
      ],
      '/licences/move': [{ status: 409, body: { error: 'too_many_moves' } }],
    });
    const { account } = make(fetch);
    const code = 'ORQ-ABCD-EFGH-JKMN';
    for (const reason of ['invalid', 'withdrawn', 'trial_ended']) expect(await reasonOf(account.activate(code, ACCEPTED))).toEqual({ reason });
    expect(await reasonOf(account.activate(code, ACCEPTED))).toEqual({ reason: 'too_many_devices', devices });
    for (const reason of ['terms_outdated', 'rate_limited', 'unreachable']) expect(await reasonOf(account.activate(code, ACCEPTED))).toEqual({ reason });
    expect(await reasonOf(account.move(code, 'd1', ACCEPTED))).toEqual({ reason: 'too_many_moves' });
  });

  it('offline: unreachable, and what is stored does not change', async () => {
    const { account, service } = make(fakeServer({ '/licences/activate': ['offline'] }));
    expect(await reasonOf(account.activate('ORQ-ABCD-EFGH-JKMN', ACCEPTED))).toEqual({ reason: 'unreachable' });
    expect(service.state().status).toBe('missing');
  });

  it('moves the licence from another Mac to this one', async () => {
    const fetch = fakeServer({ '/licences/move': [{ status: 200, body: { licence: licence() } }] });
    const { account } = make(fetch);
    await account.move('ORQ-ABCD-EFGH-JKMN', 'd1', ACCEPTED);
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toMatchObject({ code: 'ORQ-ABCD-EFGH-JKMN', fromDeviceId: 'd1', deviceId: 'dev-this' });
  });

  it('caches the offer and serves the cache offline', async () => {
    const { account } = make(fakeServer({ '/offer': [{ status: 200, body: OFFER }, 'offline'] }));
    expect(await account.offer()).toEqual(OFFER);
    expect(await account.offer()).toEqual(OFFER);
    const fresh = new LicenceAccount({ base: BASE, fetch: fakeServer({ '/offer': ['offline'] }), device: () => THIS_MAC, appVersion: '0.5.900', offerFile: join(dir!, 'licence-offer.json') });
    expect(await fresh.offer()).toEqual(OFFER);
  });

  it('without a server there is no offer and nothing is asked', async () => {
    const fetch = fakeServer({});
    dir = scratchDir();
    const account = new LicenceAccount({ base: null, fetch, device: () => THIS_MAC, appVersion: '0.5.900', offerFile: join(dir, 'licence-offer.json') });
    expect(await account.offer()).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refresh installs a newer licence, ignores unchanged, and makes a withdrawn licence withdrawn', async () => {
    const renewed = licence({ sup: nowS + 2 * 365 * 86_400 });
    const fetch = fakeServer({ '/licences/refresh': [{ status: 200, body: { unchanged: true } }, { status: 200, body: { licence: renewed } }, 'offline', { status: 410, body: { error: 'withdrawn' } }] });
    const { service } = make(fetch);
    service.install(licence());
    const before = service.state().supportUntil;
    await service.refreshLicence();
    expect(service.state().supportUntil).toBe(before);
    await service.refreshLicence();
    expect(service.state().supportUntil).toBe(new Date((nowS + 2 * 365 * 86_400) * 1000).toISOString());
    await service.refreshLicence();
    expect(service.state().status).toBe('valid');
    await service.refreshLicence();
    expect(service.state().status).toBe('withdrawn');
  });

  it('a withdrawn refresh drops only this licence document: a new one for the same serial works again', async () => {
    const fetch = fakeServer({ '/licences/refresh': [{ status: 410, body: { error: 'withdrawn' } }] });
    const { service } = make(fetch);
    service.install(licence());
    await service.refreshLicence();
    expect(service.state().status).toBe('withdrawn');
    // Moved back to this Mac: the server signs a new document with the same serial.
    expect(service.install(licence({ iat: nowS + 60 })).status).toBe('valid');
    const again = make(fetch).service;
    expect(again.state().status).toBe('valid');
  });

  it('a released refresh says the licence moved to another Mac', async () => {
    const { service } = make(fakeServer({ '/licences/refresh': [{ status: 410, body: { error: 'released' } }] }));
    service.install(licence());
    await service.refreshLicence();
    expect(service.state().status).toBe('other_device');
  });

  it('refresh never installs a licence that shortens support, is older, or is another licence', async () => {
    const shorter = licence({ sup: nowS + 100 * 86_400, iat: nowS + 10 });
    const older = licence({ sup: nowS + 3 * 365 * 86_400, iat: nowS - 10 });
    const other = licence({ sn: 'TH3RMAC1', sup: nowS + 3 * 365 * 86_400, iat: nowS + 10 });
    const fetch = fakeServer({ '/licences/refresh': [{ status: 200, body: { licence: shorter } }, { status: 200, body: { licence: older } }, { status: 200, body: { licence: other } }] });
    const { service } = make(fetch);
    service.install(licence());
    const before = service.state();
    for (let i = 0; i < 3; i++) await service.refreshLicence();
    expect(service.state()).toEqual(before);
  });

  it('upgrades a paid annual licence to lifetime without changing its code or device', async () => {
    const annual = licence({ plan: 'annual', sup: null, exp: nowS + 365 * 86_400 });
    const lifetime = licence({ plan: 'lifetime', sup: null, exp: null, iat: nowS + 60 });
    const { service } = make(fakeServer({ '/licences/refresh': [{ status: 200, body: { licence: lifetime } }] }));
    service.install(annual);
    await service.refreshLicence();
    expect(service.state()).toMatchObject({ plan: 'lifetime', status: 'valid', endsAt: null, supportUntil: null, code4: 'ABCD' });
    expect(service.licenceText()).toBe(lifetime);
    expect(make(fakeServer({})).service.state()).toMatchObject({ plan: 'lifetime', status: 'valid' });
  });

  it('refuses stale, foreign or unbound lifetime upgrades and never downgrades a lifetime licence', async () => {
    const annual = licence({ plan: 'annual', sup: null, exp: nowS + 365 * 86_400 });
    const lifetime = (overrides: Record<string, unknown> = {}) => licence({ plan: 'lifetime', sup: null, exp: null, iat: nowS + 60, ...overrides });
    const invalid = [lifetime({ iat: nowS - 1 }), lifetime({ sn: 'TH3RMAC1' }), lifetime({ dev: 'other-device' }), lifetime({ hw: 'other-hardware' }), lifetime({ dev: null, hw: null }), lifetime({ hw: null })];
    const fetch = fakeServer({ '/licences/refresh': invalid.map(text => ({ status: 200, body: { licence: text } })) });
    const { service } = make(fetch);
    service.install(annual);
    for (const ignored of invalid) {
      await service.refreshLicence();
      expect(service.licenceText()).toBe(annual);
    }
    const current = lifetime();
    service.install(current);
    const downgrade = licence({ plan: 'annual', sup: null, exp: nowS + 999 * 86_400, iat: nowS + 120 });
    const lower = fakeServer({ '/licences/refresh': [{ status: 200, body: { licence: downgrade } }] });
    const persisted = make(lower).service;
    await persisted.refreshLicence();
    expect(persisted.licenceText()).toBe(current);
    expect(persisted.state()).toMatchObject({ plan: 'lifetime', endsAt: null });
  });

  it('reports the annual licence_ended refusal without calling it a trial or network error', async () => {
    const { account } = make(fakeServer({ '/licences/activate': [{ status: 410, body: { error: 'licence_ended' } }] }));
    expect(await reasonOf(account.activate('ORQ-ABCD-EFGH-JKMN', ACCEPTED))).toEqual({ reason: 'licence_ended' });
  });

  it('reads an offer leniently: bad prices dropped, addresses fall back, only https', async () => {
    const sloppy = {
      prices: [{ currency: 'HUF', licence: '350000', renewal: 50000, net: true }, { currency: 'USD', licence: 1, renewal: 1, net: true }, { currency: 'EUR', licence: 'lots', renewal: 1, net: true }],
      buyUrl: 'orqestria.com/price', renewUrl: 'javascript:alert(1)',
      terms: { url: 'data:text/html,hi', version: '2026-10-25' }, privacy: { url: 'https://orqestria.com/privacy', version: '2026-10-25' },
      support: '',
    };
    const { account } = make(fakeServer({ '/offer': [{ status: 200, body: sloppy }] }));
    expect(await account.offer()).toEqual({
      prices: [{ currency: 'HUF', licence: 350000, renewal: 50000, net: true }],
      buyUrl: 'https://orqestria.com/price', renewUrl: 'https://orqestria.com/price',
      terms: { url: 'https://orqestria.com/terms', version: '2026-10-25' }, privacy: { url: 'https://orqestria.com/privacy', version: '2026-10-25' },
      support: 'info@contenttrail.com',
    });
  });

  it('has no offer without the versions of the terms', async () => {
    const { account } = make(fakeServer({ '/offer': [{ status: 200, body: { ...OFFER, terms: { url: OFFER.terms.url } } }] }));
    expect(await account.offer()).toBeNull();
  });
});
