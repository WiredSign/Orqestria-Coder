/**
 * The licence state (licence keys design): the stored key, a clock that cannot be turned back, and
 * the signed status file on orqestria.com. A fake clock and a fake fetch stand in for time and the
 * network, so nothing here leaves the machine.
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DomainError } from '../src/errors.ts';
import { publicKeyOf, signJws, signKey, type LicenceClaims, type TrustedKey } from '../src/licence/key.ts';
import type { Device } from '../src/licence/device.ts';
import { LicenceService, licenceRequired, type ReleaseEntry, type StatusFetch } from '../src/licence/service.ts';
import { cleanup, scratchDir } from './helpers.ts';

const DAY = 86_400_000;
const { privateKey } = generateKeyPairSync('ed25519');
const trusted: TrustedKey[] = [{ kid: 'test-1', publicKey: publicKeyOf(privateKey) }];
const START = Date.parse('2026-11-01T10:00:00Z');
const URL = 'https://orqestria.test/licences/status.json';

function key(overrides: Partial<LicenceClaims> = {}): string {
  return signKey({ sn: '7K2M9QXP', name: 'Kiss Péter', src: 'friend', plan: 'full', iat: START / 1000, exp: (START + 30 * DAY) / 1000, ...overrides } as LicenceClaims, 'test-1', privateKey);
}

function status(withdrawn: string[], signer = privateKey, iat = START / 1000): string {
  return JSON.stringify({ status: signJws({ iat, withdrawn }, 'test-1', signer) });
}

/** A licence the account server issued for a Mac. */
function issued(overrides: Partial<Record<string, unknown>> = {}): string {
  return signKey({ sn: 'P3RP3TV4', name: 'Kiss Péter', src: 'friend', plan: 'perpetual', iat: START / 1000, sup: Date.parse('2027-03-01T00:00:00Z') / 1000, dev: 'dev-this', hw: 'hw-this', c4: 'ABCD', ...overrides } as LicenceClaims, 'test-1', privateKey);
}

/** A fetch that answers with `body` and a `Date` header, or fails. */
function fakeFetch(answer: { body: string; date?: number } | 'offline') {
  return vi.fn<StatusFetch>(async () => {
    if (answer === 'offline') throw new Error('offline');
    return { ok: true, status: 200, headers: { get: (name: string) => (name.toLowerCase() === 'date' && answer.date !== undefined ? new Date(answer.date).toUTCString() : null) }, text: async () => answer.body };
  });
}

let dir: string | undefined;
const services: LicenceService[] = [];
afterEach(() => {
  for (const s of services.splice(0)) s.stop();
  if (dir) cleanup(dir);
  dir = undefined;
});

/** A service on a scratch secrets folder with a clock the test moves. */
const THIS_MAC: Device = { id: 'dev-this', name: 'This Mac', hw: 'hw-this' };

function make(o: { refresh?: (key: string) => Promise<string | null>; required?: boolean; fetch?: StatusFetch; secretsDir?: string; buildDate?: string | null; releases?: () => Promise<ReleaseEntry[]> } = {}) {
  dir ??= scratchDir();
  const clock = { now: START, mono: 0 };
  const service = new LicenceService({
    secretsDir: o.secretsDir ?? join(dir, 'secrets'),
    required: o.required ?? true,
    trusted,
    statusUrl: o.fetch ? URL : null,
    buildDate: o.buildDate ?? null,
    device: THIS_MAC,
    ...(o.releases ? { releases: o.releases } : {}),
    ...(o.refresh ? { refresh: o.refresh } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    now: () => clock.now,
    monotonic: () => clock.mono,
  });
  services.push(service);
  return { service, clock };
}

describe('licence service', () => {
  it('not required: allows agents and reports not_required', () => {
    const { service } = make({ required: false });
    expect(service.state()).toMatchObject({ status: 'not_required', required: false });
    expect(service.allowsAgents()).toBe(true);
  });

  it('required without a key: missing, and agents not allowed', () => {
    const { service } = make();
    expect(service.state()).toEqual({ status: 'missing', required: true, serial: null, name: null, channel: null, endsAt: null, plan: null, supportUntil: null, code4: null, lastCovered: null });
    expect(service.allowsAgents()).toBe(false);
  });

  it('activates a valid key that a new service on the same folder still has, kept owner-only', () => {
    const { service } = make();
    const state = service.activate(key());
    const expected = { status: 'valid', required: true, serial: 'ORQ-7K2M-9QXP', name: 'Kiss Péter', channel: 'friend', endsAt: new Date(START + 30 * DAY).toISOString(), plan: 'trial', supportUntil: null, code4: null, lastCovered: null };
    expect(state).toEqual(expected);
    expect(service.allowsAgents()).toBe(true);
    const file = join(dir!, 'secrets', 'licence.key');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).toBe(key());
    expect(make().service.state()).toEqual(expected);
  });

  it('is ending within 3 days, then ended after exp', () => {
    const { service, clock } = make();
    service.activate(key());
    clock.now = START + 27 * DAY - 1000;
    expect(service.state().status).toBe('valid');
    clock.now = START + 27 * DAY + 1000;
    expect(service.state().status).toBe('ending');
    expect(service.allowsAgents()).toBe(true);
    clock.now = START + 30 * DAY;
    expect(service.state().status).toBe('ended');
    expect(service.allowsAgents()).toBe(false);
  });

  it('refuses a non-key, an ended key and a withdrawn key, and keeps the stored key', async () => {
    const { service } = make({ fetch: fakeFetch({ body: status(['W1THDRWN']) }) });
    service.activate(key());
    await service.refreshStatus();
    const refused = (text: string) => {
      try {
        service.activate(text);
      } catch (error) {
        expect(error).toBeInstanceOf(DomainError);
        return { code: (error as DomainError).code, reason: (error as DomainError).details?.reason, message: (error as Error).message };
      }
      throw new Error('accepted');
    };
    expect(refused('not a key')).toEqual({ code: 'validation_error', reason: 'invalid', message: 'This is not an Orqestria licence key. Check that you pasted all of it.' });
    expect(refused(key({ sn: 'ENDEDKEY', exp: (START - DAY) / 1000 }))).toMatchObject({ reason: 'ended', message: expect.stringMatching(/^This licence key ended on .*2026\.$/) });
    expect(refused(key({ sn: 'W1THDRWN' }))).toEqual({ code: 'validation_error', reason: 'withdrawn', message: 'This licence key is no longer valid.' });
    expect(service.state()).toMatchObject({ status: 'valid', serial: 'ORQ-7K2M-9QXP' });
  });

  it('makes a stored key withdrawn when a verified status file lists it', async () => {
    const { service } = make({ fetch: fakeFetch({ body: status(['7K2M9QXP']) }) });
    service.activate(key());
    await service.refreshStatus();
    expect(service.state().status).toBe('withdrawn');
    expect(service.allowsAgents()).toBe(false);
  });

  it('changes nothing when the status file cannot be reached or is forged', async () => {
    const offline = make({ fetch: fakeFetch('offline') });
    offline.service.activate(key());
    await offline.service.refreshStatus();
    expect(offline.service.state().status).toBe('valid');
    const forger = generateKeyPairSync('ed25519').privateKey;
    const forged = make({ fetch: fakeFetch({ body: status(['7K2M9QXP'], forger), date: START + 400 * DAY }) });
    forged.service.activate(key());
    await forged.service.refreshStatus();
    expect(forged.service.state().status).toBe('valid');
  });

  it('keeps an ended key ended when the clock is turned back', () => {
    const { service, clock } = make();
    service.activate(key());
    clock.now = START + 31 * DAY;
    expect(service.state().status).toBe('ended');
    clock.now = START - 365 * DAY;
    expect(service.state().status).toBe('ended');
    // Also after a restart on the same folder, offline.
    const again = make();
    again.clock.now = START - 365 * DAY;
    expect(again.service.state().status).toBe('ended');
  });

  it('counts time while running even if the clock goes back', () => {
    const { service, clock } = make();
    service.activate(key());
    clock.now = START - 30 * DAY;
    clock.mono = 31 * DAY;
    expect(service.state().status).toBe('ended');
  });

  it('puts a forward clock jump right with the next trusted Date', async () => {
    const fetch = fakeFetch({ body: status([]), date: START + DAY });
    const { service, clock } = make({ fetch });
    service.activate(key());
    clock.now = START + 365 * DAY;
    expect(service.state().status).toBe('ended');
    await service.refreshStatus();
    expect(service.state().status).toBe('valid');
    // The correction holds after a restart too, while the clock is still a year ahead.
    const again = make({ fetch });
    again.clock.now = START + 365 * DAY;
    expect(again.service.state().status).toBe('valid');
  });

  it('tells its listeners once per status change', () => {
    const { service, clock } = make();
    const seen: string[] = [];
    service.onChange((state) => seen.push(state.status));
    service.activate(key());
    service.state();
    clock.now = START + 28 * DAY;
    service.state();
    service.state();
    clock.now = START + 31 * DAY;
    service.state();
    expect(seen).toEqual(['valid', 'ending', 'ended']);
  });

  it('ships Solo without a local licence gate and keeps explicit legacy checkout checks', () => {
    const release = { version: '0.5.800', commit: 'abc1234', label: '0.5.800 (abc1234)', source: 'release' as const, date: '2026-11-01' };
    const checkout = { ...release, source: 'git' as const };
    expect(licenceRequired(release, {})).toBe(false);
    expect(licenceRequired(release, { ORQESTRIA_LICENCE: 'required' })).toBe(false);
    expect(licenceRequired(release, { ORQESTRIA_BACKEND: 'scripted' })).toBe(false);
    expect(licenceRequired(checkout, {})).toBe(false);
    expect(licenceRequired(checkout, { ORQESTRIA_LICENCE: 'required' })).toBe(true);
  });

  it('retains the optional signed service status across restart and never stops local work at expiry', async () => {
    const fetch = fakeFetch('offline');
    const { service, clock } = make({ required: false, fetch });
    expect(service.activate(key())).toMatchObject({ status: 'valid', required: false, serial: 'ORQ-7K2M-9QXP' });
    expect(make({ required: false }).service.state().status).toBe('valid');
    clock.now += 31 * DAY;
    expect(service.state().status).toBe('ended');
    await service.refreshIfBlocked();
    expect(fetch).not.toHaveBeenCalled();
    expect(service.allowsAgents()).toBe(true);
  });

  it('shows a withdrawn service licence without withdrawing Solo', async () => {
    const { service } = make({ required: false, fetch: fakeFetch({ body: status(['7K2M9QXP']) }) });
    service.activate(key());
    await service.refreshStatus();
    expect(service.state()).toMatchObject({ status: 'withdrawn', required: false });
    expect(service.allowsAgents()).toBe(true);
  });

  it('keeps the original support date but includes new local builds for perpetual owners', () => {
    const { service } = make({ required: false, buildDate: '2028-04-04' });
    expect(service.install(issued())).toMatchObject({
      required: false, status: 'valid', plan: 'perpetual', supportUntil: '2027-03-01T00:00:00.000Z',
    });
    expect(service.allowsAgents()).toBe(true);
  });

  it('starts without a key when the key file cannot be read', () => {
    dir = scratchDir();
    mkdirSync(join(dir, 'secrets', 'licence.key'), { recursive: true });
    const { service } = make();
    expect(service.state().status).toBe('missing');
  });

  it('reads the status file soon when the key looks ended, at most once a minute', async () => {
    const fetch = fakeFetch({ body: status([]), date: START + DAY });
    const { service, clock } = make({ fetch });
    service.activate(key());
    clock.now = START + 365 * DAY;
    expect(service.state().status).toBe('ended');
    await service.refreshIfBlocked();
    expect(service.state().status).toBe('valid');
    expect(fetch).toHaveBeenCalledTimes(1);
    // A valid key does not ask, and a blocked one asks again only after a minute.
    await service.refreshIfBlocked();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reads the status file before taking a pasted key, at most once a minute', async () => {
    const fetch = fakeFetch({ body: status([]), date: START + DAY });
    const { service, clock } = make({ fetch });
    clock.now = START + 365 * DAY;
    await service.refreshSoon();
    expect(service.activate(key()).status).toBe('valid');
    await service.refreshSoon();
    expect(fetch).toHaveBeenCalledTimes(1);
    clock.mono += 61_000;
    await service.refreshSoon();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('a perpetual licence covers builds up to its support date', () => {
    for (const [buildDate, status] of [['2027-03-01', 'valid'], ['2027-03-02', 'not_covered'], [null, 'valid']] as const) {
      dir = undefined;
      const { service } = make({ buildDate });
      service.install(issued());
      expect(service.state().status, String(buildDate)).toBe(status);
      expect(service.allowsAgents()).toBe(status === 'valid');
    }
    const { service } = make({ buildDate: '2027-01-10' });
    expect(service.install(issued())).toMatchObject({ plan: 'perpetual', supportUntil: '2027-03-01T00:00:00.000Z', code4: 'ABCD', endsAt: null });
  });

  it('a licence for another device or hardware is other_device and blocks agents', () => {
    for (const other of [{ dev: 'dev-other' }, { hw: 'hw-other' }]) {
      dir = undefined;
      const { service } = make();
      // Copied over from another Mac, as Migration Assistant would.
      mkdirSync(join(dir!, 'secrets'), { recursive: true });
      writeFileSync(join(dir!, 'secrets', 'licence.key'), issued(other));
      const again = make().service;
      expect(again.state().status).toBe('other_device');
      expect(again.allowsAgents()).toBe(false);
      expect(service).toBeDefined();
    }
  });

  it('the legacy full key keeps working as before', () => {
    const { service, clock } = make({ buildDate: '2027-06-01' });
    service.activate(key({ exp: Date.parse('2027-12-31T22:59:59Z') / 1000 }));
    clock.now = Date.parse('2027-06-01T10:00:00Z');
    expect(service.state()).toMatchObject({ status: 'valid', plan: 'trial', supportUntil: null });
  });

  it('install refuses a licence for another device and keeps the stored one', () => {
    const { service } = make();
    service.install(issued());
    expect(() => service.install(issued({ sn: 'TH3RMAC1', dev: 'dev-other' }))).toThrow(expect.objectContaining({ details: { reason: 'other_device' } }));
    expect(service.state().serial).toBe('ORQ-P3RP-3TV4');
  });

  it('not_covered finds the newest release up to sup', async () => {
    const releases = async (): Promise<ReleaseEntry[]> => [
      { version: '0.5.950', date: '2027-03-05', download: 'https://x/0.5.950' },
      { version: '0.5.940', date: '2027-02-28', download: 'https://x/0.5.940' },
      { version: '0.5.930', date: '2027-01-31', download: 'https://x/0.5.930' },
    ];
    const { service } = make({ buildDate: '2027-03-05', releases });
    service.install(issued());
    expect(service.state()).toMatchObject({ status: 'not_covered', lastCovered: null });
    await service.refreshIfBlocked();
    expect(service.state().lastCovered).toEqual({ version: '0.5.940', download: 'https://x/0.5.940' });
  });

  it('withdrawn serials only accumulate, and an older status file is ignored', async () => {
    const answers = [status(['AAAAAAAA'], privateKey, START / 1000 + 10), status([], privateKey, START / 1000 + 20), status(['7K2M9QXP'], privateKey, START / 1000 + 5)];
    const fetch = vi.fn<StatusFetch>(async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => answers.shift()! }));
    const { service } = make({ fetch });
    service.activate(key());
    await service.refreshStatus();
    await service.refreshStatus();
    // The newer, empty list does not bring AAAAAAAA back; the older one naming this key is ignored.
    await service.refreshStatus();
    expect(service.state().status).toBe('valid');
    expect(() => service.activate(key({ sn: 'AAAAAAAA' }))).toThrow(DomainError);
  });

  it('runs a licence with hw while the hardware probe gives nothing, and asks it again a minute later', () => {
    dir = scratchDir();
    const clock = { now: START, mono: 0 };
    const answers: Device[] = [{ id: 'dev-this', name: 'This Mac', hw: null }, { id: 'dev-this', name: 'This Mac', hw: 'hw-other' }];
    let probes = 0;
    const service = new LicenceService({ secretsDir: join(dir, 'secrets'), required: true, trusted, statusUrl: null, now: () => clock.now, monotonic: () => clock.mono, device: () => answers[Math.min(probes++, 1)]! });
    services.push(service);
    service.install(issued());
    expect(service.state().status).toBe('valid');
    expect(service.state().status).toBe('valid');
    expect(probes).toBe(1);
    clock.mono += 61_000;
    expect(service.state().status).toBe('other_device');
  });

  it('while past support, asks for a renewed licence soon and fetches the releases once', async () => {
    let releaseReads = 0;
    const releases = async (): Promise<ReleaseEntry[]> => {
      releaseReads++;
      return [];
    };
    const renewed = issued({ sup: Date.parse('2028-03-01T00:00:00Z') / 1000, iat: START / 1000 + 60 });
    const refresh = vi.fn(async () => renewed);
    dir = scratchDir();
    const clock = { now: START, mono: 0 };
    const service = new LicenceService({ secretsDir: join(dir, 'secrets'), required: true, trusted, statusUrl: null, now: () => clock.now, monotonic: () => clock.mono, device: THIS_MAC, buildDate: '2027-06-01', releases, refresh });
    services.push(service);
    service.install(issued());
    expect(service.state().status).toBe('not_covered');
    await service.refreshIfBlocked();
    expect(refresh).toHaveBeenCalledOnce();
    expect(service.state().status).toBe('valid');
    expect(releaseReads).toBeLessThanOrEqual(1);
  });
});


describe('purchased licence terms', () => {
  it('accepts a signed Remote to Team change on this host but not on another host', async () => {
    const exp = (START + 31 * DAY) / 1000;
    const next = { plan: 'team', exp, sup: null, iat: START / 1000 + 1 };
    const refresh = vi.fn().mockResolvedValueOnce(issued({ ...next, dev: 'other' })).mockResolvedValueOnce(issued(next));
    const { service } = make({ required: false, refresh });
    expect(service.install(issued({ plan: 'remote', exp, sup: null })).plan).toBe('remote');
    await service.refreshLicence();
    expect(service.state().plan).toBe('remote');
    await service.refreshLicence();
    expect(service.state().plan).toBe('team');
  });

  it('annual use expires and is not labelled as a trial', () => {
    const { service, clock } = make();
    service.install(issued({ plan: 'annual', sup: null, exp: (START + 365 * DAY) / 1000 }));
    expect(service.state()).toMatchObject({ plan: 'annual', status: 'valid', supportUntil: null });
    clock.now = START + 365 * DAY;
    expect(service.allowsAgents()).toBe(false);
    expect(service.state().status).toBe('ended');
  });

  it('fully paid mentoring has lifetime use and covers future updates', () => {
    const { service, clock } = make({ buildDate: '2055-01-01' });
    service.install(issued({ plan: 'lifetime', sup: null, exp: null }));
    clock.now = Date.parse('2055-01-01T00:00:00Z');
    expect(service.state()).toMatchObject({ plan: 'lifetime', status: 'valid', endsAt: null, supportUntil: null });
    expect(service.allowsAgents()).toBe(true);
  });
});
