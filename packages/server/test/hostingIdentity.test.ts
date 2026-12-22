/**
 * A1 of the hosting plan: this installation's device key, its protected store, the project marker and
 * reconnecting a project to its VPS, against a fake account server that checks signatures the way
 * orqestria-account does (docs/api/hosting-v1.md).
 */
import { createPublicKey, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DomainError } from '../src/errors.ts';
import { HostingClient, type HostingFetch } from '../src/publish/hosting/client.ts';
import { challengeMessage, redeemMessage, requestMessage, type HostingTarget } from '../src/publish/hosting/contract.ts';
import { HostingDevice } from '../src/publish/hosting/identity.ts';
import { KeyStoreUnavailable, macKeychainStore, type HostingKeyStore } from '../src/publish/hosting/keyStore.ts';
import { MARKER_FILE, readMarker } from '../src/publish/hosting/projectMarker.ts';
import { HostingService } from '../src/publish/hosting/service.ts';
import { cleanup, scratchDir } from './helpers.ts';

const LICENCE = 'K7Q2M9XD';
const BASE = 'https://account.example.test/api/v1';

function memoryStore(): HostingKeyStore & { secret: string | null; broken: boolean } {
  return {
    secret: null,
    broken: false,
    async read() { if (this.broken) throw new KeyStoreUnavailable('locked'); return this.secret; },
    async write(secret) { if (this.broken) throw new KeyStoreUnavailable('locked'); this.secret = secret; },
    async remove() { this.secret = null; },
  };
}

const verifies = (publicKey: string, message: string, signature: string): boolean =>
  verify(null, Buffer.from(message), createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' }), Buffer.from(signature, 'base64url'));

function target(over: Partial<HostingTarget>): HostingTarget {
  return {
    targetId: 'tgt_1', projectId: null, hostname: 'lumen-crm.hosting.example', state: 'live', paymentLock: false, adminLock: false,
    dueAt: null, graceEndsAt: null, stoppedAt: null, archiveEligibleAt: null, ...over,
  };
}

/** The account server's hosting routes, as far as these tests need them. */
function fakeServer(targets: HostingTarget[] = []) {
  const challenges = new Map<string, { publicKey: string; code: string | null }>();
  const subjects = new Map<string, { publicKey: string; revoked: boolean }>();
  const calls: string[] = [];
  const challengeBodies: Array<Record<string, unknown>> = [];
  let clockSkewMs = 0;
  let checkoutAt = 'https://account.example.test/account/hosting/checkout/Xq3vT9bWm2LpR7cZ0dKf8hJ4nYs6Ua1EoGi5Ct-_wB0';
  const answer = (status: number, body: unknown) => ({
    ok: status < 300, status,
    headers: { get: (name: string) => (name.toLowerCase() === 'date' ? new Date(Date.now() + clockSkewMs).toUTCString() : null) },
    text: async () => JSON.stringify(body),
  });
  const fetch: HostingFetch = async (url, init) => {
    const { pathname } = new URL(url);
    const body = typeof init.body === 'string' ? init.body : '';
    const json = body ? JSON.parse(body) as Record<string, unknown> : {};
    calls.push(`${init.method} ${pathname}`);
    const serverNow = Math.floor((Date.now() + clockSkewMs) / 1000);
    if (pathname.endsWith('/hosting/device-challenges')) {
      challengeBodies.push(json);
      if (typeof json.licence !== 'string') return answer(422, { error: 'invalid_request' });
      if (Math.abs(serverNow - (json.signedAt as number)) > 300) return answer(401, { error: 'unauthenticated' });
      if (!verifies(json.publicKey as string, challengeMessage(json.licenceId as string, json.publicKey as string, json.signedAt as number), json.proof as string)) return answer(401, { error: 'unauthenticated' });
      const challengeId = `chl_${challenges.size + 1}`;
      challenges.set(challengeId, { publicKey: json.publicKey as string, code: null });
      return answer(201, { challengeId, expiresAt: new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d+Z$/, 'Z'), accountUrl: 'https://account.example.test/account/licences/42' });
    }
    const redeem = /\/device-challenges\/([^/]+)\/redeem$/.exec(pathname);
    if (redeem) {
      if (Math.abs(serverNow - (json.signedAt as number)) > 300) return answer(401, { error: 'unauthenticated' });
      const challenge = challenges.get(redeem[1]!);
      if (!challenge || challenge.code !== json.code || !verifies(challenge.publicKey, redeemMessage(redeem[1]!, json.signedAt as number), json.proof as string)) return answer(422, { error: 'recovery_code_invalid' });
      const subjectId = `dev_${subjects.size + 1}`;
      subjects.set(subjectId, { publicKey: challenge.publicKey, revoked: false });
      challenge.code = null;
      return answer(201, { subjectId, licenceId: LICENCE });
    }
    const headers = new Headers(init.headers);
    const subject = subjects.get(headers.get('X-Orqestria-Subject') ?? '');
    const message = requestMessage(init.method ?? 'GET', pathname, Number(headers.get('X-Orqestria-Timestamp')), body);
    const signedOk = Boolean(subject && !subject.revoked && verifies(subject.publicKey, message, headers.get('X-Orqestria-Signature') ?? ''));
    const licenceOk = headers.get('X-Orqestria-Licence') === 'ORQ1.signed-licence-of-this-mac';
    if (pathname.endsWith(`/hosting/licences/${LICENCE}`)) {
      if (!signedOk && !licenceOk) return answer(401, { error: 'unauthenticated' });
      return answer(200, { licenceId: LICENCE, quota: { entitled: 2, available: 2 - targets.length, reserved: 0, used: targets.length }, paymentLock: false, adminLock: false, dueAt: null, graceEndsAt: null, stoppedAt: null, archiveEligibleAt: null, targets });
    }
    if (pathname.endsWith('/hosting/checkout-handoffs')) {
      if (!signedOk && !licenceOk) return answer(401, { error: 'unauthenticated' });
      if (json.licenceId !== LICENCE) return answer(403, { error: 'forbidden' });
      return answer(201, { checkoutUrl: checkoutAt, expiresAt: new Date(Date.now() + 1_800_000).toISOString().replace(/\.\d+Z$/, 'Z') });
    }
    if (!signedOk) return answer(401, { error: 'unauthenticated' });
    if (pathname.endsWith('/hosting/projects/reconnect')) {
      const found = targets.find((t) => t.targetId === json.targetId);
      if (!found) return answer(404, { error: 'target_not_found' });
      if (found.projectId !== null && found.projectId !== json.projectId && json.confirm !== true) return answer(409, { error: 'confirmation_required' });
      found.projectId = json.projectId as string;
      return answer(200, found);
    }
    return answer(404, { error: 'invalid' });
  };
  return {
    fetch, calls, subjects, challengeBodies,
    /** The code the licence owner's web account would show. */
    issue(challengeId: string): string { const code = '48213907'; challenges.get(challengeId)!.code = code; return code; },
    revokeAll(): void { for (const subject of subjects.values()) subject.revoked = true; },
    skewClock(ms: number): void { clockSkewMs = ms; },
    /** Where the next checkout link points. */
    checkoutAt(url: string): void { checkoutAt = url; },
  };
}

let dirs: string[] = [];
afterEach(() => { for (const dir of dirs) cleanup(dir); dirs = []; });

function setup(targets: HostingTarget[] = []) {
  const home = scratchDir();
  dirs.push(home);
  const store = memoryStore();
  const server = fakeServer(targets);
  const deviceFile = join(home, 'hosting-device.json');
  const device = () => new HostingDevice({ file: deviceFile, store });
  const client = (d = device()) => new HostingClient({ base: BASE, device: d, fetch: server.fetch });
  const projects = new Map<string, { id: string; name: string; repoPath: string }>();
  const addProject = (id: string, name: string) => {
    const repoPath = join(home, id);
    mkdirSync(repoPath, { recursive: true });
    projects.set(id, { id, name, repoPath });
    return repoPath;
  };
  let licenceText: string | null = 'ORQ1.signed-licence-of-this-mac';
  const withoutLicenceText = () => { licenceText = null; };
  const service = (d = device()) => new HostingService({
    device: d,
    client: client(d),
    licenceId: () => LICENCE,
    licenceText: () => licenceText,
    deviceName: () => 'Studio Mac',
    projects: { get: (id) => projects.get(id)!, list: () => [...projects.values()] },
  });
  const register = async (s = service()) => {
    const request = await s.connect();
    await s.confirm(server.issue(request.challengeId));
  };
  return { home, store, server, device, client, service, register, addProject, deviceFile, withoutLicenceText };
}

const reasonOf = async (promise: Promise<unknown>): Promise<string | undefined> => {
  try {
    await promise;
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    return ((error as DomainError).details as { reason?: string } | undefined)?.reason;
  }
};

describe('hosting device key', () => {
  it('keeps its key and its confirmation across restarts', async () => {
    const t = setup();
    await t.register();

    const again = t.device();
    expect((await again.status()).state).toBe('registered');
    expect((await t.client(again).overview(LICENCE)).licenceId).toBe(LICENCE);
  });

  it('shows the same fingerprint the licence page shows, and keeps the request across restarts', async () => {
    const t = setup();
    const request = await t.service().connect();

    expect(request.fingerprint).toMatch(/^[0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4}$/);
    expect(request.accountUrl).toBe('https://account.example.test/account/licences/42');
    expect(await t.device().status()).toMatchObject({ state: 'pending', fingerprint: request.fingerprint });
  });

  it('asks for a new confirmation with a new key when the kept key is lost', async () => {
    const t = setup();
    await t.register();
    const before = (await t.device().status()).fingerprint;
    t.store.secret = null;

    expect((await t.device().status()).state).toBe('unregistered');
    expect(await reasonOf(t.client().overview(LICENCE))).toBe('not_registered');
    const request = await t.service().connect();
    expect(request.fingerprint).not.toBe(before);
  });

  it('says when the protected store cannot be used and never keeps the key anywhere else', async () => {
    const t = setup();
    t.store.broken = true;

    expect((await t.device().status()).state).toBe('store_unavailable');
    expect(await reasonOf(t.service().connect())).toBe('store_unavailable');
    expect(existsSync(t.deviceFile) ? readFileSync(t.deviceFile, 'utf8') : '').not.toMatch(/[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}/);
  });

  it('drops a revoked key, so the next confirmation uses a new one', async () => {
    const t = setup();
    await t.register();
    const before = (await t.device().status()).fingerprint;
    t.server.revokeAll();

    expect(await reasonOf(t.client().overview(LICENCE))).toBe('unauthenticated');
    expect((await t.device().status()).state).toBe('unregistered');
    expect((await t.service().connect()).fingerprint).not.toBe(before);
  });

  it('keeps the key when the refusal comes from a clock that is off', async () => {
    const t = setup();
    await t.register();
    t.server.revokeAll();
    t.server.skewClock(10 * 60_000);

    expect(await reasonOf(t.client().overview(LICENCE))).toBe('clock');
    expect((await t.device().status()).state).toBe('registered');
  });

  it('makes a new key for every new request, so a lost answer never strands this computer', async () => {
    const t = setup();
    const first = await t.service().connect();
    const second = await t.service().connect();

    expect(second.fingerprint).not.toBe(first.fingerprint);
  });

  it('never replaces a confirmed key when asked to connect again', async () => {
    const t = setup();
    await t.register();
    const before = await t.device().status();

    expect(await reasonOf(t.service().connect())).toBe('already_registered');
    expect(await t.device().status()).toEqual(before);
  });

  it('sends the activated licence with a request, and asks for one without it', async () => {
    const t = setup();
    await t.service().connect();
    expect(t.server.challengeBodies.at(-1)?.licence).toBe('ORQ1.signed-licence-of-this-mac');

    t.withoutLicenceText();
    expect(await reasonOf(t.service().connect())).toBe('no_licence');
  });

  it('reads a proof refused for a clock that is off as the clock, not as a wrong code', async () => {
    const t = setup();
    t.server.skewClock(10 * 60_000);

    expect(await reasonOf(t.service().connect())).toBe('clock');
  });

  it('refuses a wrong code and stays waiting', async () => {
    const t = setup();
    await t.service().connect();

    expect(await reasonOf(t.service().confirm('00000000'))).toBe('recovery_code_invalid');
    expect((await t.device().status()).state).toBe('pending');
  });
});

describe('the macOS Keychain store', () => {
  it('reads with find-generic-password, writes through stdin and reports a locked Keychain', async () => {
    const secret = `${'A'.repeat(43)}.${'B'.repeat(43)}`;
    const runs: Array<{ args: string[]; input?: string }> = [];
    let exitCode = 44;
    const store = macKeychainStore('/Users/someone/.orqestria', async (_binary, args, options) => {
      runs.push({ args, ...(options.input ? { input: options.input } : {}) });
      return { exitCode, signal: null, timedOut: false, cancelled: false, durationMs: 1, stdout: exitCode === 0 ? `${secret}\n` : '', stderr: '', truncated: false };
    });

    expect(await store.read()).toBeNull();
    exitCode = 0;
    expect(await store.read()).toBe(secret);
    await store.write(secret);
    expect(runs.at(-1)!.args).toEqual(['-i']);
    expect(runs.at(-1)!.input).toContain(`-w '${secret}'`);
    expect(runs.flatMap((r) => r.args).join(' ')).not.toContain(secret);
    exitCode = 51;
    await expect(store.read()).rejects.toBeInstanceOf(KeyStoreUnavailable);
  });
});

describe('project marker and reconnecting', () => {
  it('chooses from the licence own VPSs without a marker, binds it and writes a marker of two fields', async () => {
    const t = setup([target({ targetId: 'tgt_free', projectId: null })]);
    await t.register();
    const repo = t.addProject('p1', 'Lumen CRM');

    const before = await t.service().view('p1');
    expect(before.project).toMatchObject({ projectId: null, copyOf: null, targets: [] });
    expect(before.overview?.targets.map((v) => v.targetId)).toEqual(['tgt_free']);

    const bound = await t.service().reconnect('p1', 'tgt_free', false);
    const marker = JSON.parse(readFileSync(join(repo, MARKER_FILE), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(marker).sort()).toEqual(['projectId', 'schemaVersion']);
    expect(marker).toEqual({ projectId: bound.projectId, schemaVersion: 1 });
    expect((await t.service().view('p1')).project.targets.map((v) => v.targetId)).toEqual(['tgt_free']);
    expect(t.server.calls.filter((call) => call.includes('/operations'))).toEqual([]);
  });

  it('restores a folder to the VPS that still names a project only after confirmation, without asking the server', async () => {
    const t = setup([target({ targetId: 'tgt_old', projectId: 'prj_lost1' })]);
    await t.register();
    const repo = t.addProject('p1', 'Lumen CRM');

    expect(await reasonOf(t.service().reconnect('p1', 'tgt_old', false))).toBe('confirmation_required');
    expect(readMarker(repo)).toBeNull();
    await t.service().reconnect('p1', 'tgt_old', true);

    expect(readMarker(repo)).toEqual({ projectId: 'prj_lost1' });
    expect(t.server.calls.filter((call) => call.includes('/reconnect'))).toEqual([]);
  });

  it('needs confirmation to take over a VPS another project holds', async () => {
    const t = setup([target({ targetId: 'tgt_held', projectId: 'prj_other' })]);
    await t.register();
    t.addProject('p0', 'Harbor Books');
    writeFileSync(join(t.addProject('p1', 'Lumen CRM'), '.orqestria-placeholder'), '');
    mkdirSync(join(t.home, 'p0', '.orqestria'), { recursive: true });
    writeFileSync(join(t.home, 'p0', MARKER_FILE), JSON.stringify({ projectId: 'prj_other', schemaVersion: 1 }));

    expect(await reasonOf(t.service().reconnect('p1', 'tgt_held', false))).toBe('confirmation_required');
    const taken = await t.service().reconnect('p1', 'tgt_held', true);
    expect(taken.projectId).not.toBe('prj_other');
  });

  it('reports a copied marker instead of following it', async () => {
    const t = setup([target({ targetId: 'tgt_live', projectId: 'prj_same' })]);
    await t.register();
    for (const id of ['p1', 'p2']) {
      const repo = t.addProject(id, id === 'p1' ? 'Lumen CRM' : 'Lumen CRM copy');
      mkdirSync(join(repo, '.orqestria'), { recursive: true });
      writeFileSync(join(repo, MARKER_FILE), JSON.stringify({ projectId: 'prj_same', schemaVersion: 1 }));
    }

    const copy = await t.service().view('p2');
    expect(copy.project).toMatchObject({ projectId: 'prj_same', copyOf: 'Lumen CRM', targets: [] });

    await t.service().separate('p2');
    expect(readMarker(join(t.home, 'p2'))?.projectId).not.toBe('prj_same');
    expect((await t.service().view('p1')).project.copyOf).toBeNull();
  });

  it('ignores a marker that is not one of ours', () => {
    const repo = join(scratchDir(), 'r');
    dirs.push(repo);
    mkdirSync(join(repo, '.orqestria'), { recursive: true });
    writeFileSync(join(repo, MARKER_FILE), JSON.stringify({ projectId: 'prj_x', schemaVersion: 1, server: 'https://evil.example' }));

    expect(readMarker(repo)).toBeNull();
  });
});

describe('buying server places', () => {
  it('asks orqestria.com for a link bound to the licence, and takes only one on the account server', async () => {
    const s = setup();
    await s.register();
    const link = await s.service().checkout();
    expect(link.checkoutUrl).toMatch(/^https:\/\/account\.example\.test\/account\/hosting\/checkout\/[A-Za-z0-9_-]{43}$/);
    expect(s.server.calls).toContain('POST /api/v1/hosting/checkout-handoffs');

    // A link the browser opens never leads anywhere but the account server.
    s.server.checkoutAt('https://elsewhere.example/account/hosting/checkout/abc');
    expect(await reasonOf(s.service().checkout())).toBe('unreachable');
  });

  it('reads free server places and opens checkout with an activated licence before the computer is confirmed', async () => {
    const s = setup([target({ targetId: 'tgt_free', projectId: null })]);
    s.addProject('p1', 'Lumen CRM');

    const unpaired = await s.service().view('p1');
    expect(unpaired.device.state).toBe('unregistered');
    expect(unpaired.overview?.quota).toEqual({ entitled: 2, available: 1, reserved: 0, used: 1 });
    expect((await s.service().checkout()).checkoutUrl).toMatch(/^https:\/\/account\.example\.test\/account\/hosting\/checkout\/[A-Za-z0-9_-]{43}$/);

    // Reconnecting still needs a confirmed device key.
    expect(await reasonOf(s.service().reconnect('p1', 'tgt_free', false))).toBe('not_registered');

    s.withoutLicenceText();
    expect(await reasonOf(s.service().checkout())).toBe('not_registered');
  });
});

