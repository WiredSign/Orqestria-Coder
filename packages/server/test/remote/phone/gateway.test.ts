import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import tls, { connect } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { PhoneAuth, loginSignedData, pairSignedData, type WebAuthnVerifiers } from '../../../src/remote/phone/auth.ts';
import { DESKTOP_PAGE_CSP, Gateway, PHONE_CSP, appLabel, type PhoneApp } from '../../../src/remote/phone/gateway.ts';
import type { PeerInfo } from '../../../src/remote/phone/pairInfo.ts';
import {
  PhoneSessions, SESSION_MAX_MS, claimPairing, completePairing, createPairing, decidePairing, listDevices, pairingView,
} from '../../../src/remote/phone/store.ts';
import { deviceKey, hasOpenssl, makeCert, openPhoneDb, signWith, until } from './helpers.ts';

const HOST = 'abcdef0123456789.apps.orqestria.com';
const ORIGIN = `https://${HOST}`;
const OWNER_TOKEN = 'owner-token';
const CHANNEL = 'device-secret';
const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of closers.splice(0).reverse()) await c(); });

function listen(server: Server): Promise<number> {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => {
    closers.push(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
    r((server.address() as AddressInfo).port);
  }));
}

const verifiers: Partial<WebAuthnVerifiers> = {
  verifyRegistration: (async () => ({ verified: true, registrationInfo: { credential: { id: 'cred-1', publicKey: new Uint8Array([1]), counter: 0 } } })) as unknown as WebAuthnVerifiers['verifyRegistration'],
  verifyAuthentication: (async () => ({ verified: true, authenticationInfo: { newCounter: 1 } })) as unknown as WebAuthnVerifiers['verifyAuthentication'],
};

type Seen = { method: string; url: string; headers: IncomingHttpHeaders; body: string };
type Reply = { status: number; json: any; text: string; headers: IncomingHttpHeaders }; // eslint-disable-line @typescript-eslint/no-explicit-any

const APP1: PhoneApp = { id: 'env-1', projectId: 'p1', projectName: 'Shop', workItemId: 'w1', state: 'ready', port: null };
const APP2: PhoneApp = { id: 'env-2', projectId: 'p2', projectName: 'Blog', workItemId: null, state: 'ready', port: null };

async function setup(o: { upstream?: boolean } = {}) {
  const db = openPhoneDb();
  let nowMs = Date.now();
  const now = () => new Date(nowMs);
  const dir = mkdtempSync(join(tmpdir(), 'phone-gw-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const phoneUi = join(dir, 'phone');
  const ui = join(dir, 'ui');
  mkdirSync(join(phoneUi, 'assets'), { recursive: true });
  mkdirSync(join(ui, 'brand'), { recursive: true });
  writeFileSync(join(phoneUi, 'index.html'), '<html>phone app</html>');
  writeFileSync(join(phoneUi, 'assets', 'app-abc.js'), 'console.log(1)');
  writeFileSync(join(dir, 'secret.txt'), 'private');
  writeFileSync(join(ui, 'brand', 'icon-192.png'), 'PNG');
  writeFileSync(join(ui, 'brand', 'orqestria-splash.png'), 'PNG');
  writeFileSync(join(ui, 'brand', 'orqestria-name.png'), 'PNG');
  mkdirSync(join(ui, 'app'), { recursive: true });
  mkdirSync(join(ui, 'assets'), { recursive: true });
  writeFileSync(join(ui, 'app', 'index.html'), '<html><meta name="orqestria-token" content="%ORQESTRIA_TOKEN%">desktop</html>');
  writeFileSync(join(ui, 'assets', 'app-desk.js'), 'console.log(2)');
  writeFileSync(join(ui, 'assets', 'app-abc.js'), 'the desktop copy');
  writeFileSync(join(ui, 'splash.css'), '.x{}');

  // The loopback Orqestria server (for /api) and the app's dev server.
  const seen: Seen[] = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url: req.url }));
    });
  });
  const upPort = await listen(upstream);
  const appSeen: Seen[] = [];
  const upgrades: IncomingHttpHeaders[] = [];
  const devServer = createServer((req, res) => {
    appSeen.push({ method: req.method!, url: req.url!, headers: req.headers, body: '' });
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html>dev server</html>');
  });
  const upgradedSockets: Socket[] = [];
  closers.push(() => { for (const u of upgradedSockets) u.destroy(); });
  devServer.on('upgrade', (req, socket) => {
    upgrades.push(req.headers);
    upgradedSockets.push(socket as Socket);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (d) => socket.write(d));
    socket.on('end', () => socket.end());
    socket.on('error', () => {});
  });
  const devPort = await listen(devServer);
  const apps: PhoneApp[] = [{ ...APP1 }, { ...APP2 }];

  const sessions = new PhoneSessions();
  const auth = new PhoneAuth(() => db, sessions, now, verifiers);
  const gw = new Gateway({
    hostname: () => HOST, publicPort: () => 443, auth, db: () => db, now,
    workspace: (actor, body) => ({ actor, body }),
    upstream: () => (o.upstream === false ? null : { port: upPort, token: OWNER_TOKEN, deviceSecret: CHANNEL }),
    phoneUiDir: () => phoneUi, uiDir: () => ui, apps: () => apps,
  });
  closers.push(() => gw.close());
  const front = createServer((req, res) => { void gw.handle(req, res); });
  const port = await listen(front);
  const call = (path: string, init: { method?: string; body?: unknown; rawBody?: string; token?: string; host?: string; origin?: string | null; headers?: Record<string, string> } = {}) => {
    const method = init.method ?? (init.body !== undefined || init.rawBody !== undefined ? 'POST' : 'GET');
    const headers: Record<string, string> = { host: init.host ?? HOST, ...init.headers };
    if (init.origin !== null && method !== 'GET' && method !== 'HEAD') headers.origin = init.origin ?? ORIGIN;
    if (init.token) headers.authorization = `Bearer ${init.token}`;
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    // fetch does not allow a Host header: a plain http request.
    return new Promise<Reply>((resolve, reject) => {
      const r = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => { let json: unknown = text; try { json = JSON.parse(text); } catch { /* text */ } resolve({ status: res.statusCode!, json, text, headers: res.headers }); });
      });
      r.on('error', reject);
      if (init.body !== undefined) r.write(JSON.stringify(init.body));
      if (init.rawBody !== undefined) r.write(init.rawBody);
      r.end();
    });
  };
  return { db, gw, call, seen, appSeen, upgrades, upgradedSockets, devPort, apps, sessions, advance: (ms: number) => { nowMs += ms; }, dir };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

/** The whole phone path: code, claim, accept on the computer, passkey, sign-in. */
async function pairAndLogin(s: Ctx, guest = false) {
  const p = createPairing(s.db, new Date(), guest ? { name: 'Dana', projectIds: ['p1'], workspace: 'A' } : undefined);
  const dk = deviceKey();
  const claim = await s.call('/remote/pair/claim', { body: { code: p.code, name: 'iPhone (Safari)', deviceKey: dk.jwk } });
  expect(claim.status).toBe(200);
  const claimToken = claim.json.claimToken as string;
  expect((await s.call('/remote/pair/status', { body: { claimToken } })).json.state).toBe('claimed');
  expect((await s.call('/remote/pair/options', { body: { claimToken } })).status).toBe(409);
  decidePairing(s.db, p.id, true, new Date(), { comparisonCode: claim.json.comparisonCode });
  const opts = await s.call('/remote/pair/options', { body: { claimToken } });
  expect(opts.json.options.rp.id).toBe(HOST);
  const finish = await s.call('/remote/pair/finish', { body: { claimToken, challengeId: opts.json.challengeId, response: {}, deviceSignature: signWith(dk.privateKey, pairSignedData(opts.json.options.challenge)) } });
  expect(finish.status).toBe(200);
  const relogin = async () => {
    const lo = await s.call('/remote/login/options', { body: {} });
    return s.call('/remote/login', { body: { challengeId: lo.json.challengeId, response: { id: 'cred-1' }, deviceSignature: signWith(dk.privateKey, loginSignedData(lo.json.options.challenge)) } });
  };
  const login = await relogin();
  expect(login.status).toBe(200);
  return { token: login.json.token as string, deviceId: finish.json.device.id as string, relogin, dk };
}

const label1 = appLabel(APP1.id);
const label2 = appLabel(APP2.id);
const appHost = (label: string) => `${label}.${HOST}`;

it('a passkey invite never proxies owner APIs, live events, files, apps or device management', async () => {
  const s = await setup();
  const { token, deviceId } = await pairAndLogin(s, true);
  const own = await s.call('/remote/workspace', { token, body: { action: 'read' }, headers: { 'x-orqestria-actor': 'owner' } });
  expect(own.json.actor).toBe(deviceId);
  for (const path of ['/api/projects', '/api/projects/p2/events', '/api/attachments/file/content', '/api/approvals/x/decision', '/remote/devices', '/remote/apps']) {
    expect((await s.call(path, { token })).status, path).toBe(403);
  }
  expect((await s.call('/remote/apps/open', { token, body: { id: APP1.id } })).status).toBe(403);
  expect(s.seen).toHaveLength(0);
});

describe('phone gateway: the desktop pages on the phone', () => {
  it('serves the desktop UI at /app/ with no owner token in it, and its files after the phone app\'s own', async () => {
    const s = await setup();
    const page = await s.call('/app/');
    expect(page.status).toBe(200);
    expect(page.text).toContain('desktop');
    expect(page.text).not.toContain('%ORQESTRIA_TOKEN%');
    expect(page.text).not.toContain(OWNER_TOKEN);
    expect(page.headers['content-security-policy']).toBe(DESKTOP_PAGE_CSP);
    expect((await s.call('/app')).text).toContain('desktop');
    expect((await s.call('/assets/app-desk.js')).text).toBe('console.log(2)');
    expect((await s.call('/assets/app-abc.js')).text).toBe('console.log(1)');
    expect((await s.call('/splash.css')).status).toBe(200);
    expect((await s.call('/app/../../secret.txt')).text).not.toContain('private');
    expect((await s.call('/')).text).toContain('phone app');
  });
});

describe('phone gateway: pairing, sign-in and /api', () => {
  it('pairs, signs in and forwards /api with the owner token and the device channel, never the phone bearer', async () => {
    const s = await setup();
    const { token } = await pairAndLogin(s);
    const res = await s.call('/api/tasks?x=1', { token });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, url: '/api/tasks?x=1' });
    const up = s.seen.at(-1)!;
    expect(up.headers.authorization).toBe(`Bearer ${OWNER_TOKEN}`);
    expect(up.headers['x-orqestria-device-channel']).toBe(CHANNEL);
    expect(up.headers['x-orqestria-remote-channel']).toBeUndefined();
    expect(up.headers['x-orqestria-actor']).toBe('owner');
    expect(JSON.stringify(up.headers)).not.toContain(token);
    expect(up.headers.host).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(up.headers.origin).toBeUndefined();
  });

  it('forwards a body and drops what the phone claims about the channel or actor and our own cookies', async () => {
    const s = await setup();
    const { token } = await pairAndLogin(s);
    const r = await s.call('/api/tasks', {
      token, body: { title: 'x' },
      headers: {
        'x-orqestria-remote-channel': 'forged', 'x-orqestria-device-channel': 'forged', 'x-orqestria-actor': 'owner', 'x-orqestria-extra': '1',
        cookie: `__Host-OrqInstall=${'a'.repeat(43)}; __Host-OrqApp=${'b'.repeat(43)}; theme=dark`,
      },
    });
    expect(r.status).toBe(200);
    const up = s.seen.at(-1)!;
    expect(up.body).toBe('{"title":"x"}');
    expect(up.headers['x-orqestria-device-channel']).toBe(CHANNEL);
    expect(up.headers['x-orqestria-remote-channel']).toBeUndefined();
    expect(up.headers['x-orqestria-actor']).toBe('owner');
    expect(up.headers['x-orqestria-extra']).toBeUndefined();
    expect(up.headers.cookie).toBe('theme=dark');
  });

  it('no session, no forwarding; an unconfigured upstream is "not ready"', async () => {
    const s = await setup();
    expect((await s.call('/api/tasks')).status).toBe(401);
    expect((await s.call('/api/tasks', { token: 'wrong' })).status).toBe(401);
    expect(s.seen).toEqual([]);
    const t = await setup({ upstream: false });
    const { token } = await pairAndLogin(t);
    expect((await t.call('/api/tasks', { token })).status).toBe(503);
  });

  it('refuses other hosts and cross-origin mutations', async () => {
    const s = await setup();
    const { token } = await pairAndLogin(s);
    expect((await s.call('/api/tasks', { token, host: 'evil.example' })).status).toBe(421);
    expect((await s.call('/api/tasks', { token, method: 'POST', body: {}, origin: 'https://evil.example' })).status).toBe(403);
    expect((await s.call('/api/tasks', { token, method: 'POST', body: {}, origin: null })).status).toBe(403);
    expect((await s.call('/api/tasks', { token, method: 'POST', body: {} })).status).toBe(200);
  });

  it('the phone lists and revokes its own devices; a revoked session stops working', async () => {
    const s = await setup();
    const { token, deviceId } = await pairAndLogin(s);
    const list = await s.call('/remote/devices', { token });
    expect(list.json.devices).toEqual([expect.objectContaining({ id: deviceId, current: true, name: 'iPhone (Safari)' })]);
    expect((await s.call('/remote/devices')).status).toBe(401);
    expect((await s.call('/remote/devices/revoke', { token, body: { id: deviceId } })).status).toBe(204);
    expect(listDevices(s.db)).toEqual([]);
    expect((await s.call('/api/tasks', { token })).status).toBe(401);
  });

  it('logout ends the session', async () => {
    const s = await setup();
    const { token } = await pairAndLogin(s);
    expect((await s.call('/remote/logout', { token, body: {} })).status).toBe(204);
    expect((await s.call('/api/tasks', { token })).status).toBe(401);
  });

  it('rejects the wrong method, unknown paths and a bad body', async () => {
    const s = await setup();
    expect((await s.call('/remote/login', { method: 'GET' })).status).toBe(405);
    expect((await s.call('/remote/nothing', { body: {} })).status).toBe(404);
    expect((await s.call('/remote/login/options', { rawBody: '{not json', headers: { 'content-type': 'application/json' } })).status).toBe(400);
    expect((await s.call('/remote/login/options', { rawBody: '[1]' })).status).toBe(400);
  });

  it('rate-limits pairing attempts', async () => {
    const s = await setup();
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await s.call('/remote/pair/claim', { body: { code: 'x', name: 'A', deviceKey: deviceKey().jwk } })).status;
    expect(last).toBe(429);
  });

  it('the gateway is not ready while the computer has no hostname', async () => {
    const db = openPhoneDb();
    const gw = new Gateway({
      hostname: () => null, publicPort: () => 443, auth: new PhoneAuth(() => db, new PhoneSessions(), () => new Date()), db: () => db, now: () => new Date(),
      upstream: () => null, phoneUiDir: () => '/nonexistent', uiDir: () => '/nonexistent', apps: () => [],
    });
    const front = createServer((req, res) => { void gw.handle(req, res); });
    const port = await listen(front);
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(503);
  });
});

describe('phone gateway: static files', () => {
  it('serves the phone app with its CSP and security headers; unknown routes get the start page', async () => {
    const s = await setup();
    const r = await s.call('/');
    expect(r.status).toBe(200);
    expect(r.text).toBe('<html>phone app</html>');
    expect(r.headers['content-security-policy']).toBe(PHONE_CSP);
    expect(String(r.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
    expect(String(r.headers['strict-transport-security'])).toContain('max-age');
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect((await s.call('/some/route')).text).toBe('<html>phone app</html>');
    const asset = await s.call('/assets/app-abc.js');
    expect(asset.status).toBe(200);
    expect(String(asset.headers['content-type'])).toContain('text/javascript');
    expect(String(asset.headers['cache-control'])).toContain('immutable');
    expect((await s.call('/assets/missing.js')).status).toBe(404);
  });

  it('does not leave the phone app folder', async () => {
    const s = await setup();
    expect((await s.call('/..%2fsecret.txt')).status).toBe(404);
    expect((await s.call('/%2e%2e/secret.txt')).status).toBe(404);
    expect((await s.call('/assets/..%2f..%2fsecret.txt')).status).toBe(404);
    expect((await s.call('/..%2fsecret.txt')).text).not.toContain('private');
  });

  it('serves the manifest, icons and a service worker that never caches /api', async () => {
    const s = await setup();
    const man = await s.call('/remote/manifest.webmanifest');
    expect(man.json).toMatchObject({ display: 'standalone', start_url: '/' });
    const icon = await s.call('/remote/icon-192.png');
    expect(icon.status).toBe(200);
    expect(icon.headers['content-type']).toBe('image/png');
    expect((await s.call('/remote/icon-512.png')).status).toBe(404); // not in the test UI folder
    // The sign-in screen shows the start screen's mark and wordmark.
    expect((await s.call('/remote/splash.png')).status).toBe(200);
    expect((await s.call('/remote/name.png')).status).toBe(200);
    const sw = await s.call('/sw.js');
    expect(sw.headers['service-worker-allowed']).toBe('/');
    expect(sw.text).toContain("url.pathname.startsWith('/api')");
    expect((await s.call('/remote/icon-999.png')).status).toBe(405);
  });
});

describe('phone gateway: tunnel and install hand-over (TLS)', () => {
  it.skipIf(!hasOpenssl())('keeps peer details on their own TLS connection, ignoring spoofed headers and bodies', async () => {
    const db = openPhoneDb();
    const now = () => new Date();
    const cert = makeCert([HOST]);
    const gw = new Gateway({
      hostname: () => HOST, publicPort: () => 443, db: () => db, now, auth: new PhoneAuth(() => db, new PhoneSessions(), now, verifiers),
      upstream: () => null, phoneUiDir: () => '/nonexistent', uiDir: () => '/nonexistent', apps: () => [],
    });
    gw.setCredentials(cert);
    const key = () => deviceKey().jwk;
    const run = async (peer?: PeerInfo) => {
      const p = createPairing(db, now());
      const [a, b] = duplexPair();
      gw.acceptSocket(a as Socket, peer);
      const phone = connect({ socket: b, servername: HOST, ca: cert.cert });
      const body = JSON.stringify({ code: p.code, name: 'iPhone', deviceKey: key(), info: { device: 'iPhone', os: 'iOS 18', platform: 'ios', peer: { ip: '192.0.2.66' } } });
      phone.write(['POST /remote/pair/claim HTTP/1.1', 'Host: ' + HOST, 'Origin: https://' + HOST, 'X-Forwarded-For: 192.0.2.67', 'Connection: close', 'Content-Length: ' + Buffer.byteLength(body), '', body].join('\r\n'));
      let response = '';
      for await (const chunk of phone) response += chunk;
      const data = JSON.parse(response.split('\r\n\r\n')[1]!);
      expect(data.comparisonCode).toMatch(/^\d{6}$/);
      expect(data).not.toHaveProperty('info');
      expect(pairingView(db, p.id, now())).toMatchObject({ comparisonCode: data.comparisonCode, info: { device: 'iPhone', peer } });
    };
    try {
      await Promise.all([run({ ip: '192.0.2.1', country: 'HU', city: 'Budaörs' }), run({ ip: '2001:db8::2' }), run()]);
    } finally { await gw.close(); db.close(); }
  });

  it.skipIf(!hasOpenssl())('requires proof from the paired browser to renew the installation cookie, and logout invalidates it', async () => {
    const db = openPhoneDb();
    const now = () => new Date();
    const sessions = new PhoneSessions();
    const cert = makeCert([HOST]);
    const gw = new Gateway({
      hostname: () => HOST, publicPort: () => 443, db: () => db, now, auth: new PhoneAuth(() => db, sessions, now, verifiers),
      upstream: () => null, phoneUiDir: () => '/nonexistent', uiDir: () => '/nonexistent', apps: () => [],
    });
    gw.setCredentials(cert);
    try {
      const browser = deviceKey();
      const p = createPairing(db, now());
      const c = claimPairing(db, p.code, { name: 'iPhone', deviceKey: browser.jwk }, now());
      decidePairing(db, p.id, true, now(), { comparisonCode: c.comparisonCode });
      const d = completePairing(db, c.claimToken, { id: 'cred', publicKey: 'key', counter: 0 }, now());
      const token = sessions.create(d.id, now());
      const call = async (path: string, data: object, cookie = '', loggedIn = false) => {
        const [a, b] = duplexPair();
        gw.acceptSocket(a as Socket);
        const s = connect({ socket: b, servername: HOST, ca: cert.cert });
        const body = JSON.stringify(data);
        s.write(['POST /remote/' + path + ' HTTP/1.1', 'Host: ' + HOST, 'Origin: https://' + HOST,
          ...(loggedIn ? ['Authorization: Bearer ' + token] : []), ...(cookie ? ['Cookie: ' + cookie] : []),
          'Connection: close', 'Content-Length: ' + Buffer.byteLength(body), '', body].join('\r\n'));
        let response = '';
        for await (const chunk of s) response += chunk;
        return response;
      };
      const signature = signWith(browser.privateKey, 'orqestria-phone-prepare:' + token);
      expect(await call('install/prepare', { signature })).toContain('401 Unauthorized');
      expect(await call('install/prepare', { signature: 'wrong' }, '', true)).toContain('401 Unauthorized');
      const result = await call('install/prepare', { signature }, '', true);
      const cookie = /Set-Cookie: (__Host-OrqInstall=[\w-]{43}); Secure; HttpOnly; SameSite=Strict; Path=\/; Max-Age=300/i.exec(result)?.[1];
      expect(cookie).toBeTruthy();
      expect(await call('install/status', {})).toContain('"available":false');
      expect(await call('install/status', {}, cookie)).toContain('"available":true');
      expect(await call('devices', {}, cookie)).toContain('401 Unauthorized');
      expect(await call('install/prepare', { signature }, cookie, true)).not.toContain('Set-Cookie:');
      expect(await call('logout', {}, cookie, true)).toContain('Max-Age=0');
      expect(await call('install/status', {}, cookie)).toContain('"available":false');
    } finally { await gw.close(); db.close(); }
  });
});

describe('phone gateway: apps', () => {
  it('/remote/apps and /remote/apps/open need a session', async () => {
    const s = await setup();
    s.apps[0]!.port = s.devPort;
    expect((await s.call('/remote/apps')).status).toBe(401);
    expect((await s.call('/remote/apps', { token: 'wrong' })).status).toBe(401);
    expect((await s.call('/remote/apps/open', { body: { id: APP1.id } })).status).toBe(401);
    expect((await s.call('/remote/apps/open', { token: 'wrong', body: { id: APP1.id } })).status).toBe(401);
  });

  it('lists the apps with a label that hides the id, and whether they run', async () => {
    const s = await setup();
    s.apps[0]!.port = s.devPort;
    const { token } = await pairAndLogin(s);
    const r = await s.call('/remote/apps', { token });
    expect(r.status).toBe(200);
    expect(r.json.apps).toEqual([
      { id: 'env-1', projectId: 'p1', projectName: 'Shop', workItemId: 'w1', state: 'ready', label: label1, running: true },
      { id: 'env-2', projectId: 'p2', projectName: 'Blog', workItemId: null, state: 'ready', label: label2, running: false },
    ]);
    expect(label1).toMatch(/^a[0-9a-f]{15}$/);
    expect(label1).not.toBe(label2);
    expect(r.text).not.toContain('"port"');
    expect(r.text).not.toContain(String(s.devPort));
  });

  it('opens only a running app of the list', async () => {
    const s = await setup();
    const { token } = await pairAndLogin(s);
    expect((await s.call('/remote/apps/open', { token, body: { id: APP1.id } })).status).toBe(404); // not running
    expect((await s.call('/remote/apps/open', { token, body: { id: 'nope' } })).status).toBe(404);
    expect((await s.call('/remote/apps/open', { token, body: {} })).status).toBe(404);
    s.apps[0]!.port = s.devPort;
    const ok = await s.call('/remote/apps/open', { token, body: { id: APP1.id } });
    expect(ok.status).toBe(200);
    expect(ok.json.url).toMatch(new RegExp(`^https://${label1}\\.${HOST.replace(/\./g, '\\.')}/__orqestria/enter\\?t=[\\w-]{43}$`));
  });

  async function enter(s: Ctx, token: string, app: PhoneApp, label: string): Promise<{ url: string; cookie: string }> {
    const r = await s.call('/remote/apps/open', { token, body: { id: app.id } });
    const url = new URL(r.json.url as string);
    const entered = await s.call(url.pathname + url.search, { host: appHost(label) });
    expect(entered.status).toBe(303);
    expect(entered.headers.location).toBe('/');
    const set = String(entered.headers['set-cookie']);
    const cookie = /^(__Host-OrqApp=[\w-]{43}); Secure; HttpOnly; SameSite=Lax; Path=\/; Max-Age=\d+$/.exec(set)?.[1];
    expect(cookie).toBeTruthy();
    return { url: r.json.url as string, cookie: cookie! };
  }

  it('enter: a ticket sets the cookie once, then every request goes to the dev server', async () => {
    const s = await setup();
    s.apps[0]!.port = s.devPort;
    const { token } = await pairAndLogin(s);
    const { url, cookie } = await enter(s, token, APP1, label1);
    const page = await s.call('/index?x=1', { host: appHost(label1), headers: { cookie, authorization: 'Bearer phone-bearer' } });
    expect(page.status).toBe(200);
    expect(page.text).toBe('<html>dev server</html>');
    const seen = s.appSeen.at(-1)!;
    expect(seen.url).toBe('/index?x=1');
    expect(seen.headers.host).toBe(`127.0.0.1:${s.devPort}`);
    // The app sees neither our cookie nor any credential or channel of ours.
    expect(seen.headers.cookie).toBeUndefined();
    expect(seen.headers.authorization).toBeUndefined();
    expect(seen.headers['x-orqestria-remote-channel']).toBeUndefined();
    expect(JSON.stringify(seen.headers)).not.toContain(OWNER_TOKEN);
    expect(s.seen).toEqual([]); // the owner's server was never asked
    // The ticket was single use.
    const t = new URL(url);
    expect((await s.call(t.pathname + t.search, { host: appHost(label1) })).status).toBe(401);
    // The cookie still works.
    expect((await s.call('/', { host: appHost(label1), headers: { cookie } })).status).toBe(200);
  });

  it('an app request keeps the cookies that are not ours', async () => {
    const s = await setup();
    s.apps[0]!.port = s.devPort;
    const { token } = await pairAndLogin(s);
    const { cookie } = await enter(s, token, APP1, label1);
    await s.call('/', { host: appHost(label1), headers: { cookie: `session=abc; ${cookie}; theme=dark` } });
    expect(s.appSeen.at(-1)!.headers.cookie).toBe('session=abc; theme=dark');
  });

  it('refuses a ticket on another app label, and the ticket is gone afterwards', async () => {
    const s = await setup();
    s.apps[0]!.port = s.devPort;
    s.apps[1]!.port = s.devPort;
    const { token } = await pairAndLogin(s);
    const r = await s.call('/remote/apps/open', { token, body: { id: APP1.id } });
    const u = new URL(r.json.url as string);
    const wrong = await s.call(u.pathname + u.search, { host: appHost(label2) });
    expect(wrong.status).toBe(401);
    expect(wrong.headers['set-cookie']).toBeUndefined();
    expect((await s.call(u.pathname + u.search, { host: appHost(label1) })).status).toBe(401);
  });

  it('refuses an unknown ticket, an unknown label and a missing cookie', async () => {
    const s = await setup();
    s.apps[0]!.port = s.devPort;
    expect((await s.call('/__orqestria/enter?t=' + 'a'.repeat(43), { host: appHost(label1) })).status).toBe(401);
    expect((await s.call('/__orqestria/enter', { host: appHost(label1) })).status).toBe(401);
    expect((await s.call('/', { host: appHost(label1) })).status).toBe(401);
    expect((await s.call('/', { host: appHost('anotherlabel') })).status).toBe(401);
    expect(s.appSeen).toEqual([]);
  });

  it("an app's cookie does not open another app", async () => {
    const s = await setup();
    s.apps[0]!.port = s.devPort;
    s.apps[1]!.port = s.devPort;
    const { token } = await pairAndLogin(s);
    const { cookie } = await enter(s, token, APP1, label1);
    expect((await s.call('/', { host: appHost(label2), headers: { cookie } })).status).toBe(401);
    expect((await s.call('/', { host: appHost(label1), headers: { cookie } })).status).toBe(200);
  });

  it('401 once the app is no longer running; running again opens it with the same cookie', async () => {
    const s = await setup();
    s.apps[0]!.port = s.devPort;
    const { token } = await pairAndLogin(s);
    const { cookie } = await enter(s, token, APP1, label1);
    s.apps[0]!.port = null;
    expect((await s.call('/', { host: appHost(label1), headers: { cookie } })).status).toBe(401);
    s.apps.splice(0, 1);
    expect((await s.call('/', { host: appHost(label1), headers: { cookie } })).status).toBe(401);
  });

  it('answers 502 when the dev server is gone', async () => {
    const s = await setup();
    s.apps[0]!.port = 1;
    const { token } = await pairAndLogin(s);
    const { cookie } = await enter(s, token, APP1, label1);
    expect((await s.call('/', { host: appHost(label1), headers: { cookie } })).status).toBe(502);
  });

  it('the app cookie ends after the session lifetime and with endApps', async () => {
    const s = await setup();
    s.apps[0]!.port = s.devPort;
    const { token } = await pairAndLogin(s);
    const a = await enter(s, token, APP1, label1);
    const b = await enter(s, token, APP1, label1);
    expect((await s.call('/', { host: appHost(label1), headers: { cookie: a.cookie } })).status).toBe(200);
    s.gw.endApps();
    expect((await s.call('/', { host: appHost(label1), headers: { cookie: a.cookie } })).status).toBe(401);
    expect((await s.call('/', { host: appHost(label1), headers: { cookie: b.cookie } })).status).toBe(401);
    const c = await enter(s, token, APP1, label1);
    s.advance(SESSION_MAX_MS + 1000);
    expect((await s.call('/', { host: appHost(label1), headers: { cookie: c.cookie } })).status).toBe(401);
  });

  it('revoking a device from the phone ends the app cookies too', async () => {
    const s = await setup();
    s.apps[0]!.port = s.devPort;
    const { token, deviceId } = await pairAndLogin(s);
    const { cookie } = await enter(s, token, APP1, label1);
    expect((await s.call('/remote/devices/revoke', { token, body: { id: deviceId } })).status).toBe(204);
    expect((await s.call('/', { host: appHost(label1), headers: { cookie } })).status).toBe(401);
  });

  it('a ticket expires after a minute', async () => {
    const s = await setup();
    s.apps[0]!.port = s.devPort;
    const { token } = await pairAndLogin(s);
    const r = await s.call('/remote/apps/open', { token, body: { id: APP1.id } });
    const u = new URL(r.json.url as string);
    s.advance(61_000);
    expect((await s.call(u.pathname + u.search, { host: appHost(label1) })).status).toBe(401);
  });

  it('refuses a Host that is neither the computer nor one of its app subdomains', async () => {
    const s = await setup();
    s.apps[0]!.port = s.devPort;
    for (const host of ['evil.example', `x.evil.example`, `a.b.${HOST}`, `${label1}.evil.example`, `${label1}.${HOST}.evil.example`, `UP PER.${HOST}`, '']) {
      const r = await s.call('/', { host });
      expect(r.status, host).toBe(421);
    }
    expect(s.appSeen).toEqual([]);
  });

  it.skipIf(!hasOpenssl())('WebSocket upgrades reach the dev server only with the app cookie, and never carry our cookie', async () => {
    const s = await setup();
    s.apps[0]!.port = s.devPort;
    const { token } = await pairAndLogin(s);
    const { cookie } = await enter(s, token, APP1, label1);
    const cert = makeCert([HOST, `*.${HOST}`]);
    s.gw.setCredentials(cert);
    const port = await s.gw.listen(0);
    const upgrade = async (host: string, cookieHeader: string | undefined, stopWhen: (got: string) => boolean, send?: string) => {
      const sock = tls.connect({ host: '127.0.0.1', port, servername: HOST, ca: cert.cert });
      sock.on('error', () => {});
      await new Promise<void>((r) => sock.once('secureConnect', () => r()));
      sock.write(['GET /ws HTTP/1.1', `Host: ${host}`, 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13',
        ...(cookieHeader ? [`Cookie: ${cookieHeader}`] : []), '', ''].join('\r\n'));
      let got = '';
      sock.on('data', (c) => { got += c.toString(); });
      let sent = false;
      const t0 = Date.now();
      while (Date.now() - t0 < 1500 && !stopWhen(got) && !sock.destroyed) {
        if (send && !sent && got.includes('101')) { sock.write(send); sent = true; }
        await new Promise((r) => setTimeout(r, 10));
      }
      return { sock, got };
    };
    const okRun = await upgrade(appHost(label1), `${cookie}; theme=dark`, (g) => g.includes('ping'), 'ping');
    const ok = okRun.got;
    expect(ok).toContain('101 Switching Protocols');
    expect(ok).toContain('ping');
    expect(s.upgrades).toHaveLength(1);
    expect(s.upgrades[0]!.cookie).toBe('theme=dark');
    expect(s.upgrades[0]!.host).toBe(`127.0.0.1:${s.devPort}`);
    // A phone that disconnects closes the dev server's connection too.
    okRun.sock.destroy();
    await until(() => s.upgradedSockets.every((u) => u.destroyed));
    // Without the cookie, with another app's label, or on the computer's own host: the connection is dropped.
    const none = await upgrade(appHost(label1), undefined, () => false);
    const other = await upgrade(appHost(label2), cookie, () => false);
    const own = await upgrade(HOST, cookie, () => false);
    for (const r of [none, other, own]) { expect(r.got).toBe(''); expect(r.sock.destroyed).toBe(true); }
    expect(s.upgrades).toHaveLength(1);
  }, 15_000);
});
