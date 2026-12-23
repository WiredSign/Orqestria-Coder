import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventStore } from '../../../src/events.ts';
import { DomainError } from '../../../src/errors.ts';
import { m, verbatim } from '@orqestria/i18n';
import { PhoneAccess, type PhoneAccessOptions } from '../../../src/remote/phone/access.ts';
import { appLabel, type PhoneApp } from '../../../src/remote/phone/gateway.ts';
import { HostClientError } from '../../../src/remote/phone/hostClient.ts';
import { claimPairing, completePairing, createPairing, decidePairing } from '../../../src/remote/phone/store.ts';
import { deviceKey, hasOpenssl, makeCert, openPhoneDb } from './helpers.ts';
import { request as httpRequest } from 'node:http';

const HOST = 'abcdef0123456789.apps.orqestria.com';
const TXT = ['A'.repeat(43), 'B'.repeat(43)];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const c of cleanups.splice(0).reverse()) await c();
});

const ok = hasOpenssl();
// A certificate good for 200 days (no renewal due) and one near its end.
const FRESH = ok ? makeCert([HOST, `*.${HOST}`], [], 200) : { cert: '', key: '' };
const EXPIRING = ok ? makeCert([HOST, `*.${HOST}`], [], 2) : { cert: '', key: '' };

function fakes(cert = FRESH) {
  const calls: string[] = [];
  const obtained: Array<{ hostnames: string[]; accountKeyPem?: string; directoryUrl: string }> = [];
  const hostClient = {
    check: vi.fn(async (): Promise<string | null> => null),
    register: async () => { calls.push('register'); return { hostname: HOST, relayToken: 'rt' }; },
    setAcmeTxt: async (v: string[]) => { calls.push(`setTxt:${v.length}`); },
    clearAcmeTxt: async () => { calls.push('clearTxt'); },
    release: async () => { calls.push('release'); },
  };
  const obtain = (async (o: { hostnames: string[]; accountKeyPem?: string; directoryUrl: string; setTxt(v: string[]): Promise<void>; clearTxt(): Promise<void> }) => {
    calls.push('obtain');
    obtained.push({ hostnames: o.hostnames, directoryUrl: o.directoryUrl, ...(o.accountKeyPem ? { accountKeyPem: o.accountKeyPem } : {}) });
    await o.setTxt(TXT);
    await o.clearTxt();
    return { certPem: cert.cert, keyPem: cert.key, accountKeyPem: 'acct-key', notAfter: '2099-01-01T00:00:00Z' };
  }) as unknown as PhoneAccessOptions['obtain'];
  const tunnel = ((o: { hostname: string; token: string; relayHost: string; relayPort: number }) => {
    calls.push(`tunnel:${o.hostname}:${o.token}:${o.relayHost}:${o.relayPort}`);
    return { stop: async () => { calls.push('tunnel-stop'); }, state: () => 'connected' as const };
  }) as unknown as PhoneAccessOptions['tunnel'];
  return { calls, obtained, hostClient, obtain, tunnel };
}

function make(o: { dir?: string; db?: ReturnType<typeof openPhoneDb>; f?: ReturnType<typeof fakes>; apps?: () => PhoneApp[]; env?: NodeJS.ProcessEnv; upstream?: PhoneAccessOptions['upstream']; now?: () => Date } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'phone-access-'));
  if (!o.dir) cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = o.db ?? openPhoneDb();
  const f = o.f ?? fakes();
  const file = join(dir, 'phone-access.json');
  const r = new PhoneAccess({
    file, db: () => db, now: o.now ?? (() => new Date()),
    team: { events: new EventStore(db), owner: () => 'Owner A', createTask: () => 'item-1' },
    accountCall: async () => { throw new Error('the account must not be called'); },
    upstream: o.upstream ?? (() => null), phoneUiDir: () => join(dir, 'phone'), uiDir: () => join(dir, 'ui'),
    apps: o.apps ?? (() => []), env: o.env ?? {},
    hostClient: f.hostClient, obtain: f.obtain, tunnel: f.tunnel,
  });
  cleanups.push(() => r.close());
  return { r, f, db, dir, file };
}

async function ready(r: PhoneAccess): Promise<void> {
  await vi.waitFor(() => expect(r.status().state).not.toBe('preparing'));
}

describe.skipIf(!ok)('phone access', () => {
  it('enabling registers the hostname, orders one certificate for the host and its wildcard, opens the tunnel; disabling releases it', async () => {
    const { r, f, file } = make();
    expect(r.status()).toEqual({ enabled: false, state: 'off', hostname: null, tunnel: null, error: null });
    expect(r.publicOrigin()).toBeNull();
    await r.setEnabled(true);
    await ready(r);
    expect(r.status()).toMatchObject({ enabled: true, state: 'ready', hostname: HOST, tunnel: 'connected', error: null });
    expect(f.calls).toEqual(['register', 'obtain', 'setTxt:2', 'clearTxt', `tunnel:${HOST}:rt:orqestria.com:8444`]);
    expect(f.obtained[0]).toMatchObject({ hostnames: [HOST, `*.${HOST}`], directoryUrl: 'https://acme-v02.api.letsencrypt.org/directory' });
    expect(r.publicOrigin()).toBe(`https://${HOST}`);
    // The key material lives in a private file, nowhere else.
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ enabled: true, hostname: HOST, relayToken: 'rt', acmeAccountKey: 'acct-key' });
    await r.setEnabled(false);
    expect(r.status()).toMatchObject({ enabled: false, state: 'off', hostname: null, tunnel: null });
    expect(f.calls.slice(-2)).toEqual(['tunnel-stop', 'release']);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ enabled: false, hostname: null, relayToken: null, certPem: null, keyPem: null });
    expect(r.publicOrigin()).toBeNull();
  });

  it('the environment sets the relay, the phone port and the ACME directory', async () => {
    const { r, f } = make({ env: { ORQESTRIA_RELAY_HOST: 'relay.test', ORQESTRIA_RELAY_PORT: '9000', ORQESTRIA_PHONE_PORT: '443', ORQESTRIA_ACME_DIRECTORY: 'https://acme.test/dir' } });
    await r.setEnabled(true);
    await ready(r);
    expect(f.calls.at(-1)).toBe(`tunnel:${HOST}:rt:relay.test:9000`);
    expect(f.obtained[0]!.directoryUrl).toBe('https://acme.test/dir');
    expect(r.publicOrigin()).toBe(`https://${HOST}`);
  });

  it('a restart reuses the stored hostname and certificate', async () => {
    const a = make();
    await a.r.setEnabled(true);
    await ready(a.r);
    await a.r.close();
    const b = make({ dir: a.dir, db: a.db });
    b.r.start();
    await ready(b.r);
    expect(b.r.status().state).toBe('ready');
    expect(b.f.calls).toEqual([`tunnel:${HOST}:rt:orqestria.com:8444`]);
  });

  it('says that a plan is missing when this computer has none, instead of a passing fault', async () => {
    const { r, f } = make();
    Object.assign(f.hostClient, { register: async () => { throw new DomainError('conflict', m.srv_remote_licence_required(), { reason: 'licence_ineligible' }); } });
    await r.setEnabled(true);
    await ready(r);
    expect(r.status()).toMatchObject({ enabled: true, state: 'error', error: 'licence_ineligible' });
  });

  it('refuses a cached host after revocation and closes an existing tunnel when its lease fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const a = make();
    await a.r.setEnabled(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(a.r.status().state).toBe('ready');
    a.f.hostClient.check.mockRejectedValue(new HostClientError('licence_ineligible'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.r.status()).toMatchObject({ state: 'error', tunnel: null, error: 'licence_ineligible' });
    expect(a.f.calls).toContain('tunnel-stop');
    await a.r.close();
    const b = make({ dir: a.dir, db: a.db });
    b.f.hostClient.check.mockRejectedValue(new HostClientError('unauthenticated'));
    b.r.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(b.r.status()).toMatchObject({ state: 'error', tunnel: null, error: 'unauthenticated' });
    expect(b.f.calls).toEqual([]);
  });

  it('keeps a confirmed tunnel for ten minutes while the account cannot answer, then closes it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let at = Date.now();
    const pass = async (ms: number) => { at += ms; await vi.advanceTimersByTimeAsync(ms); };
    const { r, f } = make({ now: () => new Date(at) });
    f.hostClient.check.mockResolvedValue('host-1');
    await r.setEnabled(true);
    await vi.advanceTimersByTimeAsync(10);
    f.hostClient.check.mockRejectedValue(new HostClientError('unavailable'));
    for (let i = 0; i < 4; i++) await pass(60_000);
    f.hostClient.check.mockRejectedValue(new DomainError('conflict', m.srv_remote_unreachable(), { reason: 'account_unreachable' }));
    for (let i = 0; i < 4; i++) await pass(60_000);
    expect(r.status()).toMatchObject({ state: 'ready', tunnel: 'connected', error: null });
    expect(r.teamAvailable).toBe(true);
    for (let i = 0; i < 3; i++) await pass(60_000);
    expect(r.status()).toMatchObject({ state: 'error', tunnel: null, error: 'unavailable' });
  });

  it('lets the tunnel reconnect during a short account outage, but not after a refusal', async () => {
    const f = fakes();
    let reconnect!: () => Promise<void>;
    const { r } = make({ f: { ...f, tunnel: ((o: { beforeReconnect: () => Promise<void> }) => {
      reconnect = o.beforeReconnect;
      return { stop: async () => {}, state: () => 'connected' as const };
    }) as unknown as PhoneAccessOptions['tunnel'] } });
    await r.setEnabled(true);
    await ready(r);
    f.hostClient.check.mockRejectedValue(new HostClientError('unavailable'));
    await expect(reconnect()).resolves.toBeUndefined();
    f.hostClient.check.mockRejectedValue(new HostClientError('licence_ineligible'));
    await expect(reconnect()).rejects.toThrow('licence_ineligible');
    f.hostClient.check.mockRejectedValue(new HostClientError('unavailable'));
    await expect(reconnect()).rejects.toThrow('unavailable');
  });

  it('one host shares a project with four people, keeps attribution and revokes live sessions', async () => {
    const { r, f, db } = make();
    for (const id of ['books', 'lab']) {
      db.prepare("INSERT INTO projects(id,name,repo_path,default_branch,created_at,updated_at) VALUES (?,?,?,'main','2026','2026')").run(id, id, '/' + id);
    }
    await r.setEnabled(true);
    await ready(r);
    expect(() => r.invite('Dana', ['books'])).toThrow(DomainError);
    await r.setEnabled(false);
    f.hostClient.check.mockResolvedValue('host-1');
    await r.setEnabled(true);
    await ready(r);
    const members = ['Dana', 'Ari', 'Kai', 'Lea'].map((name) => {
      const invite = r.invite(name, ['books']);
      const code = new URLSearchParams(new URL(invite.url).hash.slice(1)).get('pair');
      const claim = claimPairing(db, code, { name: 'Owner A', deviceKey: deviceKey().jwk }, new Date());
      r.decide(invite.id, true, { comparisonCode: claim.comparisonCode });
      const device = completePairing(db, claim.claimToken, { id: name, publicKey: 'key', counter: 0 }, new Date());
      return { id: device.id, token: r.sessions.create(device.id, new Date()) };
    });
    const [a, b] = [members[0]!, members[1]!];
    expect(r.teamMembers()).toHaveLength(4);
    const post = (who: string, input: object) => r.workspace(who, { projectId: 'books', ...input });
    post('owner', { action: 'message', text: 'welcome' });
    post('owner', { action: 'message', projectId: 'lab', text: 'private' });
    const view = post(a.id, { action: 'request', text: 'Check the account totals' });
    expect(view.projects.map((p) => p.id)).toEqual(['books']);
    expect(JSON.stringify(view)).not.toContain('private');
    expect(view.entries.map((entry) => entry.name)).toEqual(['Owner A', 'Dana']);
    const requestId = view.entries[1]!.id;
    post(b.id, { action: 'message', text: 'Reviewed' });
    for (const member of [a, b]) post(member.id, { action: 'approve', requestId });
    expect(() => post(a.id, { action: 'queue', requestId })).toThrow(DomainError);
    expect(() => post(a.id, { action: 'deploy' })).toThrow(DomainError);
    expect(() => post(a.id, { action: 'read', projectId: 'lab' })).toThrow(DomainError);
    expect(() => post(a.id, { action: 'message', text: 'x', actor: 'owner' })).toThrow(DomainError);
    const audit = post('owner', { action: 'queue', requestId });
    expect(audit.entries.map((e) => e.actor)).toEqual(['owner', a.id, b.id, a.id, b.id, 'owner']);
    expect(audit.entries.at(-1)?.workItemId).toBe('item-1');
    expect(() => post('owner', { action: 'queue', requestId })).toThrow(DomainError);
    r.setProjects(a.id, ['lab']);
    expect(() => post(a.id, { action: 'read' })).toThrow(DomainError);
    expect(r.auth.session(b.token)).toBeTruthy();
    r.removeMember(b.id);
    expect(r.auth.session(b.token)).toBeNull();
    expect(() => post(b.id, { action: 'read' })).toThrow(DomainError);
    expect(post('owner', { action: 'read' }).entries).toEqual(audit.entries);
  });

  it('start does nothing while phone access is off', async () => {
    const { r, f } = make();
    r.start();
    expect(r.status().state).toBe('off');
    expect(f.calls).toEqual([]);
  });

  it('renews a certificate that ends soon, with the stored account key', async () => {
    const f = fakes(EXPIRING);
    const a = make({ f });
    await a.r.setEnabled(true);
    await ready(a.r);
    await a.r.close();
    const g = fakes(FRESH);
    const b = make({ dir: a.dir, db: a.db, f: g });
    b.r.start();
    await ready(b.r);
    expect(g.calls.slice(0, 3)).toEqual(['obtain', 'setTxt:2', 'clearTxt']);
    expect(g.obtained[0]).toMatchObject({ hostnames: [HOST, `*.${HOST}`], accountKeyPem: 'acct-key' });
    expect(JSON.parse(readFileSync(b.file, 'utf8')).certPem).toBe(FRESH.cert);
  });

  it('reports the failure kind, stays off the network, and retries after 15 minutes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = fakes();
    let fail: Error | null = new HostClientError('licence_ineligible');
    f.hostClient.register = async () => { f.calls.push('register'); if (fail) throw fail; return { hostname: HOST, relayToken: 'rt' }; };
    const { r } = make({ f });
    await r.setEnabled(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(r.status()).toMatchObject({ state: 'error', error: 'licence_ineligible', tunnel: null });
    expect(r.publicOrigin()).toBeNull();
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(f.calls.filter((c) => c === 'register')).toHaveLength(1);
    fail = null;
    await vi.advanceTimersByTimeAsync(60_000 + 100);
    expect(r.status()).toMatchObject({ state: 'ready', error: null });
  });

  it('a certificate failure is reported as "certificate"; a domain error as "unavailable"', async () => {
    const f = fakes();
    f.obtain = (async () => { throw new Error('acme:network'); }) as never;
    const a = make({ f });
    await a.r.setEnabled(true);
    await ready(a.r);
    expect(a.r.status()).toMatchObject({ state: 'error', error: 'certificate' });
    const g = fakes();
    g.hostClient.register = async () => { throw new DomainError('internal_error', verbatim('boom')); };
    const b = make({ f: g });
    await b.r.setEnabled(true);
    await ready(b.r);
    expect(b.r.status()).toMatchObject({ state: 'error', error: 'unavailable' });
  });

  it('pairing needs a ready hostname; the QR code carries the code after #', async () => {
    const { r, db } = make();
    expect(() => r.createPairing()).toThrowError(DomainError);
    await r.setEnabled(true);
    await ready(r);
    const p = r.createPairing();
    expect(p.url).toMatch(new RegExp(`^https://${HOST.replace(/\./g, '\\.')}/#pair=[A-Za-z0-9_-]{43}$`));
    expect(p.qrSvg).toContain('<svg');
    const code = p.url.split('#pair=')[1]!;
    claimPairing(db, code, { name: 'iPhone', deviceKey: deviceKey().jwk }, new Date());
    expect(r.pairing(p.id)).toMatchObject({ state: 'claimed', deviceName: 'iPhone' });
    r.decide(p.id, false);
    expect(r.pairing(p.id).state).toBe('rejected');
  });

  function pairDevice(db: ReturnType<typeof openPhoneDb>, credId: string) {
    const p = createPairing(db, new Date());
    const c = claimPairing(db, p.code, { name: `phone ${credId}`, deviceKey: deviceKey().jwk }, new Date());
    decidePairing(db, p.id, true, new Date(), { comparisonCode: c.comparisonCode });
    return completePairing(db, c.claimToken, { id: credId, publicKey: 'k', counter: 0 }, new Date());
  }

  it('revoking a phone ends its sessions and the app cookies; revokeAll ends everything', async () => {
    const { r, db } = make();
    await r.setEnabled(true);
    await ready(r);
    const a = pairDevice(db, 'c1');
    const b = pairDevice(db, 'c2');
    expect(r.devices().map((d) => d.id)).toEqual([a.id, b.id]);
    const ta = r.sessions.create(a.id, new Date());
    const tb = r.sessions.create(b.id, new Date());
    r.revoke(a.id);
    expect(r.auth.session(ta)).toBeNull();
    expect(r.auth.session(tb)?.deviceId).toBe(b.id);
    expect(r.devices().map((d) => d.id)).toEqual([b.id]);
    r.revokeAll();
    expect(r.auth.session(tb)).toBeNull();
    expect(r.devices()).toEqual([]);
  });

  it('turning it off ends sessions and stops the gateway', async () => {
    const { r, db } = make();
    await r.setEnabled(true);
    await ready(r);
    const d = pairDevice(db, 'c1');
    const t = r.sessions.create(d.id, new Date());
    await r.setEnabled(false);
    expect(r.auth.session(t)).toBeNull();
    expect(() => r.createPairing()).toThrowError(DomainError);
  });

  it('the gateway serves the app list through the access object, cached for a few seconds, and opens an app', async () => {
    const dev = createServer((_req, res) => res.end('dev'));
    await new Promise<void>((r2) => dev.listen(0, '127.0.0.1', r2));
    cleanups.push(() => new Promise<void>((done) => { dev.closeAllConnections(); dev.close(() => done()); }));
    const port = (dev.address() as AddressInfo).port;
    let asked = 0;
    const apps: PhoneApp[] = [{ id: 'env-1', projectId: 'p1', projectName: 'Shop', workItemId: null, state: 'ready', port }];
    const { r, db } = make({ apps: () => { asked++; return apps; }, env: { ORQESTRIA_PHONE_PORT: '443' } });
    await r.setEnabled(true);
    await ready(r);
    const d = pairDevice(db, 'c1');
    const token = r.sessions.create(d.id, new Date());
    const front = createServer((req, res) => { void r.gateway.handle(req, res); });
    await new Promise<void>((r2) => front.listen(0, '127.0.0.1', r2));
    cleanups.push(() => new Promise<void>((done) => { front.closeAllConnections(); front.close(() => done()); }));
    const call = (path: string, host: string, body?: unknown, bearer?: string) => new Promise<{ status: number; json: any }>((resolve, reject) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      const headers: Record<string, string> = { host, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(body ? { origin: `https://${HOST}`, 'content-type': 'application/json' } : {}) };
      const q = httpRequest({ host: '127.0.0.1', port: (front.address() as AddressInfo).port, path, method: body ? 'POST' : 'GET', headers }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => { let json: unknown = text; try { json = JSON.parse(text); } catch { /* text */ } resolve({ status: res.statusCode!, json }); });
      });
      q.on('error', reject);
      if (body) q.write(JSON.stringify(body));
      q.end();
    });
    const list = await call('/remote/apps', HOST, undefined, token);
    expect(list.json.apps).toEqual([expect.objectContaining({ id: 'env-1', running: true, label: appLabel('env-1') })]);
    await call('/remote/apps', HOST, undefined, token);
    expect(asked).toBe(1);
    const open = await call('/remote/apps/open', HOST, { id: 'env-1' }, token);
    expect(open.status).toBe(200);
    expect(open.json.url).toMatch(new RegExp(`^https://${appLabel('env-1')}\\.${HOST.replace(/\./g, '\\.')}/__orqestria/enter\\?t=`));
  });
});
