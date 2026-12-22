/**
 * The phone gateway: the computer's own HTTPS entrance for a paired phone (ported from Orqestria Legal;
 * design: docs/superpowers/specs/2026-12-10-telefonos-eleres-legal-modell-design.hu.md).
 *
 * TLS ends here; the relay only sees encrypted bytes. On `<host>` the gateway
 * - serves the phone app (packages/remote-ui `dist-phone`) with its own CSP, the manifest and service worker;
 * - handles pairing and sign-in (`/remote/*`);
 * - serves the desktop UI at `/app/` (the desktop's pages, opened from the phone app's menu), its files after
 *   the phone app's own;
 * - forwards `/api/*` with a valid phone session to the loopback server, tagged with the device channel
 *   secret, so `http.ts` applies the phone's boundary (`scope.ts` allowDeviceRequest).
 * On `<label>.<host>` it serves a running app (a launch environment's dev server) after a one-time ticket
 * from a signed-in phone set that subdomain's own cookie. Requests for any other Host are refused.
 */
import { createHash, randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { connect as netConnect, type AddressInfo, type Socket } from 'node:net';
import { extname, join, normalize, relative } from 'node:path';
import type { Duplex } from 'node:stream';
import { m } from '@orqestria/i18n';
import type { Db } from '../../db.ts';
import { DomainError } from '../../errors.ts';
import type { PhoneAuth, RelyingParty } from './auth.ts';
import { pairInfo, peerInfo, type PeerInfo } from './pairInfo.ts';
import { claimPairing, claimStatus, deviceById, isMember, listDevices, PAIRING_TTL_MS, revokeDevice, SESSION_MAX_MS, verifyDeviceSignature } from './store.ts';

/** The phone app's CSP: like the desktop app's, with a service worker; no frames. */
export const PHONE_CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "media-src 'self' blob:",
  "font-src 'self' data:", "connect-src 'self'", "worker-src 'self'", "manifest-src 'self'", "frame-ancestors 'none'",
  "base-uri 'none'", "form-action 'self'", "object-src 'none'",
].join('; ');

/** The desktop pages on the phone: the desktop app's CSP (PDF decoders, catalog pictures) without frames. */
export const DESKTOP_PAGE_CSP = [ // i18n-ignore: CSP directives
  "default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://orqestria.com/catalog/assets/", "media-src 'self' blob:", "font-src 'self' data:", // i18n-ignore: CSP directives
  "connect-src 'self'", "worker-src 'self' blob:", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'", // i18n-ignore: CSP directives
].join('; ');

/**
 * The phone app's service worker: caches only the app's code (hashed `/assets/*` and the start page), never
 * project data; it leaves `/api` and `/remote` alone.
 */
export const SERVICE_WORKER = `const SHELL = 'orqestria-phone-v1';
self.addEventListener('install', (e) => { e.waitUntil(caches.open(SHELL).then((c) => c.add('/')).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== SHELL).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api') || url.pathname.startsWith('/remote')) return;
  if (url.pathname.startsWith('/assets/')) {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(SHELL).then((c) => c.put(req, copy)); }
      return res;
    })));
    return;
  }
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then((res) => {
      if (res.ok && url.pathname === '/') { const copy = res.clone(); caches.open(SHELL).then((c) => c.put('/', copy)); }
      return res;
    }).catch(() => caches.match('/')));
  }
});
`;

// Product name and colours, not translated (AGENTS.md: names of products stay as they are).
export const MANIFEST = {
  name: 'Orqestria', // i18n-ignore: product name
  short_name: 'Orqestria', // i18n-ignore: product name
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: '#0f1117',
  theme_color: '#0f1117',
  icons: [
    { src: '/remote/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/remote/icon-512.png', sizes: '512x512', type: 'image/png' },
  ],
};

/** The manifest's icons and the sign-in screen's brand images, from the built desktop UI. */
const ICONS: Record<string, string> = {
  '/remote/icon-192.png': 'brand/icon-192.png',
  '/remote/icon-512.png': 'brand/icon-512.png',
  '/remote/icon-180.png': 'apple-touch-icon.png',
  // The start screen's mark and wordmark, on the sign-in screen.
  '/remote/splash.png': 'brand/orqestria-splash.png',
  '/remote/name.png': 'brand/orqestria-name.png',
};

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
};

/** A running app the phone may open: a launch environment with a dev server on this computer. */
export interface PhoneApp {
  id: string;
  projectId: string;
  projectName: string;
  workItemId: string | null;
  state: string;
  /** The loopback port its dev server listens on; null while it has none. */
  port: number | null;
}

export interface GatewayOptions {
  hostname: () => string | null;
  /** The port the phone sees (443, or the relay's phone port). */
  publicPort: () => number;
  auth: PhoneAuth;
  workspace?: (actor: string, input: unknown) => unknown;
  db: () => Db;
  now: () => Date;
  /** Where `/api/*` goes: the loopback server, its owner token and the device channel secret. */
  upstream: () => { port: number; token: string; deviceSecret: string } | null;
  /** The built phone app and the built desktop UI (its pages at `/app/`, and the icons). */
  phoneUiDir: () => string;
  uiDir: () => string;
  /** The running apps (launch environments). */
  apps: () => PhoneApp[];
  log?: (msg: string) => void;
}

const MAX_BODY = 1024 * 1024;
/** Pairing and sign-in attempts per minute (through the relay every phone shares one address). */
const ATTEMPTS_PER_MINUTE = 30;
const INSTALL_COOKIE = '__Host-OrqInstall';
const APP_COOKIE = '__Host-OrqApp';

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': String(Buffer.byteLength(text)) });
  res.end(text);
}

function sendText(res: ServerResponse, type: string, text: string, extra: Record<string, string> = {}): void {
  res.writeHead(200, { 'content-type': type, 'content-length': String(Buffer.byteLength(text)), ...extra });
  res.end(text);
}

const badRequest = (): DomainError => new DomainError('validation_error', m.srv_remote_phone_bad_request());
const unauthorized = (): DomainError => new DomainError('unauthorized', m.srv_remote_phone_unauthorized());

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => { size += c.length; if (size <= MAX_BODY) chunks.push(c); });
    req.on('end', () => {
      if (size > MAX_BODY) return reject(new DomainError('payload_too_large', m.srv_remote_phone_bad_request()));
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const v = JSON.parse(raw) as unknown;
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw badRequest();
        resolve(v as Record<string, unknown>);
      } catch { reject(badRequest()); }
    });
    req.on('error', reject);
  });
}

const bearer = (req: IncomingMessage): string | null => /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? null;
const cookie = (req: IncomingMessage, name: string): string | undefined =>
  new RegExp(`(?:^|;\\s*)${name}=([\\w-]{43})(?:;|$)`).exec(req.headers.cookie ?? '')?.[1];
function installCookie(res: ServerResponse, ticket = ''): void {
  res.setHeader('Set-Cookie', `${INSTALL_COOKIE}=${ticket}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${ticket ? PAIRING_TTL_MS / 1000 : 0}`);
}

/** The DNS label of an app's subdomain: stable for the app, carries nothing about it. */
export function appLabel(appId: string): string {
  return `a${createHash('sha256').update(`orqestria-phone-app:${appId}`).digest('hex').slice(0, 15)}`;
}

const sha = (v: string): string => createHash('sha256').update(v).digest('hex');

export class Gateway {
  readonly #o: GatewayOptions;
  #server: HttpsServer | null = null;
  readonly #tunnelPeer = new AsyncLocalStorage<{ peer?: PeerInfo }>();
  #attempts: { minute: number; count: number } = { minute: 0, count: 0 };
  /** App subdomain cookies (hash → app and expiry); in memory, like phone sessions. */
  readonly #appCookies = new Map<string, { appId: string; expires: number }>();

  constructor(o: GatewayOptions) {
    this.#o = o;
  }

  #rp(): RelyingParty | null {
    const host = this.#o.hostname();
    if (!host) return null;
    const port = this.#o.publicPort();
    return { id: host, origin: port === 443 ? `https://${host}` : `https://${host}:${port}`, name: 'Orqestria' }; // i18n-ignore: product name
  }

  #limited(): boolean {
    const minute = Math.floor(this.#o.now().getTime() / 60_000);
    if (this.#attempts.minute !== minute) this.#attempts = { minute, count: 0 };
    this.#attempts.count += 1;
    return this.#attempts.count > ATTEMPTS_PER_MINUTE;
  }

  /** The app a subdomain Host names, or undefined when Host is the computer itself or foreign. */
  #appHost(host: string, rp: RelyingParty): { label: string } | null | undefined {
    const bare = host.replace(/:\d+$/, '');
    if (bare === rp.id) return undefined;
    const suffix = `.${rp.id}`;
    if (!bare.endsWith(suffix)) return null;
    const label = bare.slice(0, -suffix.length);
    return /^[a-z0-9-]{1,63}$/.test(label) ? { label } : null;
  }

  #appByLabel(label: string): PhoneApp | null {
    return this.#o.apps().find((a) => appLabel(a.id) === label) ?? null;
  }

  /** One request from a phone (tests may mount it on a plain HTTP server). */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('strict-transport-security', 'max-age=31536000');
    const rp = this.#rp();
    if (!rp) return sendJson(res, 503, { error: m.srv_remote_phone_not_ready() });
    const host = (req.headers.host ?? '').toLowerCase();
    const app = this.#appHost(host, rp);
    if (app === null) return sendJson(res, 421, { error: m.srv_remote_phone_bad_request() });
    if (app) return this.#serveApp(req, res, rp, app.label);

    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('cross-origin-resource-policy', 'same-origin');
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD' && req.headers.origin !== rp.origin) return sendJson(res, 403, { error: m.srv_remote_phone_bad_request() });

    let path: string;
    try { path = new URL(req.url ?? '/', rp.origin).pathname; } catch { return sendJson(res, 404, { error: m.srv_remote_phone_bad_request() }); }

    try {
      if (method === 'GET' || method === 'HEAD') {
        if (path === '/sw.js') return sendText(res, 'text/javascript; charset=utf-8', SERVICE_WORKER, { 'service-worker-allowed': '/', 'cache-control': 'no-cache' });
        if (path === '/remote/manifest.webmanifest') return sendText(res, 'application/manifest+json', JSON.stringify(MANIFEST), { 'cache-control': 'no-cache' });
        const icon = ICONS[path];
        if (icon) {
          const bytes = await readFile(join(this.#o.uiDir(), icon)).catch(() => null);
          if (!bytes) return sendJson(res, 404, { error: m.srv_remote_phone_bad_request() });
          res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400', 'content-length': String(bytes.length) });
          return void res.end(bytes);
        }
      }
      if (path.startsWith('/remote/')) return await this.#remote(req, res, rp, method, path);
      if (path === '/api' || path.startsWith('/api/')) return await this.#proxy(req, res);
      if ((method === 'GET' || method === 'HEAD') && await this.#static(res, path)) return;
      return sendJson(res, 404, { error: m.srv_remote_phone_bad_request() });
    } catch (error) {
      if (error instanceof DomainError) return sendJson(res, error.status, { error: error.message });
      this.#o.log?.(`phone gateway: unexpected error (${method} ${path}): ${error instanceof Error ? error.message : String(error)}`);
      return sendJson(res, 500, { error: m.srv_remote_phone_bad_request() });
    }
  }

  /**
   * The built phone app; any path without a file extension gets its start page. `/app/` is the desktop
   * UI's start page (without the owner token: the page signs in with the phone's session, which this
   * gateway swaps for the owner token), and a file the phone app lacks comes from the desktop UI.
   */
  async #static(res: ServerResponse, pathname: string): Promise<boolean> {
    if (pathname === '/app' || pathname === '/app/') {
      const page = await readFile(join(this.#o.uiDir(), 'app', 'index.html')).catch(() => null);
      if (!page) return false;
      const html = page.toString('utf8').replace('%ORQESTRIA_TOKEN%', '');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': DESKTOP_PAGE_CSP, 'cache-control': 'no-cache' }).end(html);
      return true;
    }
    if (pathname === '/' || !extname(pathname)) return this.#file(res, this.#o.phoneUiDir(), 'index.html', pathname);
    return (await this.#file(res, this.#o.phoneUiDir(), pathname, pathname)) || this.#file(res, this.#o.uiDir(), pathname, pathname);
  }

  async #file(res: ServerResponse, dir: string, target: string, pathname: string): Promise<boolean> {
    let file: string;
    try { file = normalize(join(dir, decodeURIComponent(target))); } catch { return false; }
    const rel = relative(dir, file);
    if (rel.startsWith('..') || rel.includes('..')) return false;
    const content = await readFile(file).catch(() => null);
    if (!content) return false;
    const type = CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
    const headers: Record<string, string> = { 'content-type': type };
    if (type.startsWith('text/html')) {
      headers['content-security-policy'] = PHONE_CSP;
      headers['cache-control'] = 'no-cache';
    } else {
      headers['cache-control'] = pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    }
    res.writeHead(200, headers).end(content);
    return true;
  }

  #session(req: IncomingMessage) {
    const session = this.#o.auth.session(bearer(req));
    if (session && isMember(session.deviceId)) throw new DomainError('forbidden', m.srv_remote_forbidden());
    return session;
  }

  async #remote(req: IncomingMessage, res: ServerResponse, rp: RelyingParty, method: string, path: string): Promise<void> {
    const o = this.#o;
    if (method !== 'POST' && !(method === 'GET' && (path === '/remote/devices' || path === '/remote/apps'))) return sendJson(res, 405, { error: m.srv_remote_phone_bad_request() });
    const guarded = ['/remote/pair/claim', '/remote/login', '/remote/pair/finish', '/remote/install/prepare'];
    if (guarded.includes(path) && this.#limited()) return sendJson(res, 429, { error: m.srv_remote_phone_rate_limited() });
    const body = method === 'POST' ? await readJson(req) : {};
    const prepareInstall = (id: string) => {
      // When Safari signs in again, keep a hand-over the home-screen icon already copied.
      const current = cookie(req, INSTALL_COOKIE);
      if (current && o.auth.sessions.installDevice(current, o.now()) === id) return;
      installCookie(res, o.auth.sessions.prepareInstall(id, o.now()));
    };
    switch (path) {
      case '/remote/pair/claim': {
        const now = o.now();
        const tunnel = this.#tunnelPeer.getStore();
        const peer = tunnel ? tunnel.peer : peerInfo({ ip: req.socket.remoteAddress });
        const info = pairInfo(body.info, peer, now);
        return sendJson(res, 200, claimPairing(o.db(), body.code, { name: body.name, deviceKey: body.deviceKey, info }, now));
      }
      case '/remote/pair/status': {
        const { state } = claimStatus(o.db(), body.claimToken, o.now());
        return sendJson(res, 200, { state });
      }
      case '/remote/pair/options':
        return sendJson(res, 200, await o.auth.registrationOptions(rp, body.claimToken, 'Orqestria')); // i18n-ignore: passkey label is the product name
      case '/remote/pair/finish': {
        const device = await o.auth.register(rp, { claimToken: body.claimToken, challengeId: body.challengeId, response: body.response, deviceSignature: body.deviceSignature });
        if (body.prepareInstall === true) prepareInstall(device.id);
        return sendJson(res, 200, { device: { id: device.id, name: device.name } });
      }
      case '/remote/install/prepare': {
        const token = bearer(req);
        const session = o.auth.session(token);
        const d = session && deviceById(o.db(), session.deviceId);
        if (!d || d.revokedAt || typeof body.signature !== 'string' ||
          !verifyDeviceSignature(d.deviceKey, 'orqestria-phone-prepare:' + token, body.signature)) {
          throw unauthorized();
        }
        prepareInstall(d.id);
        return sendJson(res, 204, undefined);
      }
      case '/remote/install/status': {
        const id = o.auth.sessions.installDevice(cookie(req, INSTALL_COOKIE), o.now());
        const device = id && deviceById(o.db(), id);
        return sendJson(res, 200, { available: !!device && !device.revokedAt });
      }
      case '/remote/login/options': {
        const home = body.home === true ? { ticket: cookie(req, INSTALL_COOKIE), deviceKey: body.deviceKey } : undefined;
        return sendJson(res, 200, await o.auth.loginOptions(rp, home));
      }
      case '/remote/login': {
        const ticket = cookie(req, INSTALL_COOKIE);
        const { token, device, primary } = await o.auth.login(rp, { challengeId: body.challengeId, response: body.response,
          deviceSignature: body.deviceSignature, ...(ticket ? { installTicket: ticket } : {}) });
        if (primary && body.prepareInstall === true) prepareInstall(device.id);
        else if (ticket && !primary) installCookie(res);
        return sendJson(res, 200, { token, device: { id: device.id, name: device.name }, ...(isMember(device.id) ? { member: true } : {}) });
      }
      case '/remote/workspace': {
        const session = o.auth.session(bearer(req));
        if (!session || !o.workspace) throw unauthorized();
        return sendJson(res, 200, o.workspace(isMember(session.deviceId) ? session.deviceId : 'owner', body));
      }
      case '/remote/logout': {
        const session = o.auth.session(bearer(req));
        if (session) o.auth.sessions.cancelInstall(session.deviceId);
        installCookie(res);
        o.auth.sessions.end(bearer(req));
        return sendJson(res, 204, undefined);
      }
      case '/remote/devices': {
        const session = this.#session(req);
        if (!session) throw unauthorized();
        return sendJson(res, 200, { devices: listDevices(o.db()).map((d) => ({ ...d, current: d.id === session.deviceId })) });
      }
      case '/remote/devices/revoke': {
        const session = this.#session(req);
        if (!session) throw unauthorized();
        if (typeof body.id !== 'string') throw badRequest();
        revokeDevice(o.db(), body.id, o.now());
        o.auth.sessions.endDevice(body.id);
        // App cookies are not tied to a device: end them all, as the computer's own revoke does.
        this.endApps();
        return sendJson(res, 204, undefined);
      }
      case '/remote/apps': {
        if (!this.#session(req)) throw unauthorized();
        const apps = o.apps().map(({ id, projectId, projectName, workItemId, state, port }) =>
          ({ id, projectId, projectName, workItemId, state, label: appLabel(id), running: port !== null }));
        return sendJson(res, 200, { apps });
      }
      case '/remote/apps/open': {
        if (!this.#session(req)) throw unauthorized();
        const app = typeof body.id === 'string' ? o.apps().find((a) => a.id === body.id) : undefined;
        if (!app || app.port === null) throw new DomainError('not_found', m.srv_remote_phone_app_not_running());
        const ticket = o.auth.sessions.appTicket(app.id, o.now());
        const port = o.publicPort();
        const origin = `https://${appLabel(app.id)}.${rp.id}${port === 443 ? '' : `:${port}`}`;
        return sendJson(res, 200, { url: `${origin}/__orqestria/enter?t=${encodeURIComponent(ticket)}` });
      }
      default:
        return sendJson(res, 404, { error: m.srv_remote_phone_bad_request() });
    }
  }

  /** An app's subdomain: the one-time entry sets its cookie; afterwards every request goes to its dev server. */
  async #serveApp(req: IncomingMessage, res: ServerResponse, rp: RelyingParty, label: string): Promise<void> {
    const now = this.#o.now();
    let url: URL;
    try { url = new URL(req.url ?? '/', rp.origin); } catch { return sendJson(res, 404, { error: m.srv_remote_phone_bad_request() }); }
    if (url.pathname === '/__orqestria/enter') {
      const appId = this.#o.auth.sessions.takeAppTicket(url.searchParams.get('t'), now);
      const app = appId ? this.#appByLabel(label) : null;
      if (!appId || !app || app.id !== appId) return sendJson(res, 401, { error: m.srv_remote_phone_unauthorized() });
      const value = randomBytes(32).toString('base64url');
      for (const [h, c] of this.#appCookies) if (c.expires <= now.getTime()) this.#appCookies.delete(h);
      this.#appCookies.set(sha(value), { appId, expires: now.getTime() + SESSION_MAX_MS });
      res.writeHead(303, {
        location: '/',
        'set-cookie': `${APP_COOKIE}=${value}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_MS / 1000}`,
        'cache-control': 'no-store',
      });
      return void res.end();
    }
    const target = this.#appTarget(req, label);
    if (!target) return sendJson(res, 401, { error: m.srv_remote_phone_unauthorized() });
    await this.#forward(req, res, target, {});
  }

  /** The dev server port an app request may reach: valid cookie for this very app, app still running. */
  #appTarget(req: IncomingMessage, label: string): number | null {
    const value = cookie(req, APP_COOKIE);
    const entry = value ? this.#appCookies.get(sha(value)) : undefined;
    if (!entry || entry.expires <= this.#o.now().getTime()) return null;
    const app = this.#appByLabel(label);
    if (!app || app.id !== entry.appId || app.port === null) return null;
    return app.port;
  }

  async #proxy(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.#session(req)) throw unauthorized();
    const up = this.#o.upstream();
    if (!up) return sendJson(res, 503, { error: m.srv_remote_phone_not_ready() });
    await this.#forward(req, res, up.port, {
      authorization: `Bearer ${up.token}`, // i18n-ignore: auth header
      'x-orqestria-device-channel': up.deviceSecret,
      'x-orqestria-actor': 'owner',
    });
  }

  #headersFor(req: IncomingMessage, port: number, extra: Record<string, string>): Record<string, string | string[]> {
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || ['authorization', 'host', 'origin', 'referer', 'connection', 'upgrade'].includes(k) || k.startsWith('x-orqestria-')) continue; // keyword-ok: HTTP header names (machine text)
      if (k === 'cookie') {
        // Our own cookies never reach the app or the API.
        const rest = String(v).split(/;\s*/).filter((c) => c && !c.startsWith(`${APP_COOKIE}=`) && !c.startsWith(`${INSTALL_COOKIE}=`));
        if (rest.length) headers.cookie = rest.join('; ');
        continue;
      }
      headers[k] = v;
    }
    headers.host = `127.0.0.1:${port}`;
    return { ...headers, ...extra };
  }

  async #forward(req: IncomingMessage, res: ServerResponse, port: number, extra: Record<string, string>): Promise<void> {
    await new Promise<void>((resolve) => {
      const up = httpRequest({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: this.#headersFor(req, port, extra) }, (upRes) => {
        const out: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(upRes.headers)) if (v !== undefined && k !== 'connection' && k !== 'transfer-encoding') out[k] = v;
        res.writeHead(upRes.statusCode ?? 502, out);
        upRes.pipe(res);
        upRes.on('end', resolve);
        upRes.on('error', () => { res.destroy(); resolve(); });
      });
      up.on('error', () => {
        if (!res.headersSent) sendJson(res, 502, { error: m.srv_remote_phone_app_not_running() });
        else res.destroy();
        resolve();
      });
      res.on('close', () => { up.destroy(); resolve(); });
      req.pipe(up);
    });
  }

  /** WebSocket upgrades: only an app subdomain with a valid cookie (dev servers' live reload). */
  #upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const rp = this.#rp();
    const app = rp ? this.#appHost((req.headers.host ?? '').toLowerCase(), rp) : null;
    const port = app ? this.#appTarget(req, app.label) : null;
    if (!port) { socket.destroy(); return; }
    const upstream: Socket = netConnect(port, '127.0.0.1', () => {
      const headers = this.#headersFor(req, port, { connection: 'Upgrade', upgrade: String(req.headers.upgrade ?? 'websocket') });
      const lines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1`];
      for (const [k, v] of Object.entries(headers)) for (const one of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${one}`);
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    const close = () => { upstream.destroy(); socket.destroy(); };
    upstream.on('error', close);
    socket.on('error', close);
  }

  #https(creds: { cert: string; key: string }): HttpsServer {
    if (!this.#server) {
      this.#server = createHttpsServer({ ...creds, minVersion: 'TLSv1.2' }, (req, res) => {
        this.handle(req, res).catch(() => { if (!res.headersSent) sendJson(res, 500, {}); else res.destroy(); });
      });
      this.#server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => this.#upgrade(req, socket, head));
      this.#server.on('tlsClientError', () => { /* a bad handshake: nothing to log */ });
    } else {
      this.#server.setSecureContext(creds);
    }
    return this.#server;
  }

  setCredentials(creds: { cert: string; key: string }): void {
    this.#https(creds);
  }

  /** A raw connection from the relay tunnel: TLS ends here. */
  acceptSocket(socket: Socket, peer?: PeerInfo): void {
    const server = this.#server;
    if (!server) { socket.destroy(); return; }
    this.#tunnelPeer.run({ peer }, () => server.emit('connection', socket));
  }

  /** Tests only: listen directly. */
  listen(port: number, host = '127.0.0.1'): Promise<number> {
    const server = this.#server;
    if (!server) return Promise.reject(new Error('no certificate'));
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => { server.off('error', reject); resolve((server.address() as AddressInfo).port); });
    });
  }

  /** Ends every app subdomain's cookie (phone access off, or a device revoked). */
  endApps(): void {
    this.#appCookies.clear();
  }

  async close(): Promise<void> {
    this.#appCookies.clear();
    const server = this.#server;
    this.#server = null;
    if (!server) return;
    await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); });
  }
}
