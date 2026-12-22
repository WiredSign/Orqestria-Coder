import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const webauthn = vi.hoisted(() => ({
  supported: true,
  startRegistration: vi.fn(async () => ({ id: 'cred-1', type: 'public-key' })),
  startAuthentication: vi.fn(async () => ({ id: 'cred-1', type: 'public-key' })),
}));
vi.mock('@simplewebauthn/browser', () => ({
  browserSupportsWebAuthn: () => webauthn.supported,
  startRegistration: webauthn.startRegistration,
  startAuthentication: webauthn.startAuthentication,
}));

const device = vi.hoisted(() => ({ key: null as unknown, signed: [] as string[] }));
vi.mock('../src/phone/deviceKey.ts', () => ({
  loadDeviceKey: async () => device.key,
  ensureDeviceKey: async () => { device.key ??= { fake: true }; return device.key; },
  publicJwk: async () => ({ kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }),
  signWithDevice: async (_pair: unknown, data: string) => { device.signed.push(data); return `sig(${data})`; },
}));

import { m } from '@orqestria/i18n';
import { startPhone } from '../src/phone/phone.ts';
import { isPhoneHost } from '../src/phone/mode.ts';

type Call = { path: string; method: string; body: Record<string, unknown>; auth: string | null };
let calls: Call[];
let routes: Record<string, (body: Record<string, unknown>) => Response | Promise<Response>>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const flush = () => new Promise((r) => setTimeout(r, 0));
async function until(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`Timed out waiting for ${label}; page: ${document.body.textContent}; calls: ${JSON.stringify(calls.map((c) => c.path))}`);
}
const text = (root: HTMLElement) => root.textContent ?? '';
const buttonWith = (root: HTMLElement, label: string) => [...root.querySelectorAll('button')].find((b) => b.textContent?.includes(label)) as HTMLButtonElement | undefined;

let root: HTMLElement;

beforeEach(() => {
  // A phone's screen (happy-dom's default window is a computer's).
  (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM.setViewport({ width: 390, height: 844 });
  calls = [];
  routes = {};
  device.key = null;
  device.signed = [];
  webauthn.supported = true;
  webauthn.startRegistration.mockClear();
  webauthn.startAuthentication.mockClear();
  sessionStorage.clear();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  document.body.innerHTML = '<div id="phone-root"></div>';
  root = document.getElementById('phone-root')!;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const headers = new Headers(init?.headers);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ path, method: init?.method ?? 'GET', body, auth: headers.get('authorization') });
    const route = routes[path];
    if (!route) return json({ error: 'not found' }, 404);
    return route(body);
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('isPhoneHost', () => {
  it('matches the per-desktop subdomains only', () => {
    expect(isPhoneHost('abcd1234efgh5678.remote.apps.orqestria.com')).toBe(true);
    expect(isPhoneHost('remote.apps.orqestria.com')).toBe(false);
    expect(isPhoneHost('orqestria.com')).toBe(false);
    expect(isPhoneHost('evil.example.com')).toBe(false);
  });
});

describe('pairing', () => {
  let state = 'claimed';
  const happyRoutes = (initial: string) => {
    state = initial;
    routes['/remote/pair/claim'] = () => json({ claimToken: 'claim-1', comparisonCode: '123456' });
    routes['/remote/pair/status'] = () => json({ state });
    routes['/remote/pair/options'] = () => json({ challengeId: 'ch-1', options: { challenge: 'CHAL', user: { name: 'me' } } });
    routes['/remote/pair/finish'] = () => json({ device: { id: 'd1', name: 'x' } });
  };

  it('claims with the device key, shows the comparison code, waits for the computer, then creates the passkey', async () => {
    happyRoutes('claimed');
    window.location.hash = '#pair=ABCD2345EFGH6789';
    startPhone(root, { pollMs: 1 });

    await until(() => text(root).includes('123'), 'comparison code');
    expect(text(root)).toContain(m.phone_pair_check_phone());
    expect(window.location.hash).toBe('');
    const claim = calls.find((c) => c.path === '/remote/pair/claim')!;
    expect(claim.body.code).toBe('ABCD2345EFGH6789');
    expect(claim.body.deviceKey).toEqual({ kty: 'EC', crv: 'P-256', x: 'x', y: 'y' });
    expect(typeof claim.body.name).toBe('string');

    await until(() => calls.filter((c) => c.path === '/remote/pair/status').length >= 2, 'status polling');
    expect(calls.find((c) => c.path === '/remote/pair/status')!.body).toEqual({ claimToken: 'claim-1' });
    expect(buttonWith(root, m.phone_pair_create())).toBeUndefined();

    state = 'confirmed';
    await until(() => !!buttonWith(root, m.phone_pair_create()), 'create button');

    buttonWith(root, m.phone_pair_create())!.click();
    await until(() => text(root).includes(m.phone_pair_done()), 'done screen');
    expect(device.signed).toEqual(['orqestria-phone-pair:CHAL']);
    const finish = calls.find((c) => c.path === '/remote/pair/finish')!;
    expect(finish.body).toMatchObject({ claimToken: 'claim-1', challengeId: 'ch-1', deviceSignature: 'sig(orqestria-phone-pair:CHAL)', prepareInstall: false });
    expect(localStorage.getItem('orqestria.phoneCredential')).toBe('cred-1');
    expect(buttonWith(root, m.phone_login())).toBeTruthy();
  });

  it('shows the computer declining', async () => {
    happyRoutes('rejected');
    window.location.hash = '#pair=ABCD2345EFGH6789';
    startPhone(root, { pollMs: 1 });
    await until(() => text(root).includes(m.phone_pair_rejected()), 'rejected');
  });

  it('shows a friendly message when the computer is unreachable', async () => {
    routes['/remote/pair/claim'] = () => json({ error: 'bad gateway' }, 502);
    window.location.hash = '#pair=ABCD2345EFGH6789';
    startPhone(root, { pollMs: 1 });
    await until(() => text(root).includes(m.phone_unreachable()), 'unreachable');
  });

  it('shows the passkey notice when the browser cannot do passkeys', async () => {
    webauthn.supported = false;
    window.location.hash = '#pair=ABCD2345EFGH6789';
    startPhone(root);
    await until(() => text(root).includes(m.phone_unsupported()), 'unsupported');
    expect(calls).toHaveLength(0);
  });
});

describe('sign-in and the app', () => {
  const loginRoutes = () => {
    routes['/remote/login/options'] = () => json({ challengeId: 'lc-1', options: { challenge: 'LCHAL' } });
    routes['/remote/login'] = () => json({ token: 'tok-1', device: { id: 'd1', name: 'x' } });
  };

  it('opens only the shared project discussion on an invited desktop', async () => {
    device.key = {};
    loginRoutes();
    routes['/remote/login'] = () => json({ token: 'tok-1', member: true });
    routes['/remote/workspace'] = () => json({
      name: 'Dana', actor: 'member:1', projects: [{ id: 'p', name: 'Solar' }], projectId: 'p',
      entries: [{ id: 5, name: 'Ari', actor: 'member:2', action: 'request', text: 'Review panels', at: new Date().toISOString() }],
    });
    const go = vi.fn();
    startPhone(root, { desktop: () => true, go });
    await until(() => !!buttonWith(root, m.phone_login()));
    buttonWith(root, m.phone_login())!.click();
    await until(() => text(root).includes('Review panels') || go.mock.calls.length > 0);
    expect(go).not.toHaveBeenCalled();
    expect(text(root)).toContain('Ari');
    expect(text(root)).toContain('Dana');
    expect(buttonWith(root, 'Add to board')).toBeUndefined();
    buttonWith(root, 'Approve')!.click();
    await flush();
    expect(calls.at(-1)).toMatchObject({ path: '/remote/workspace', auth: 'Bearer tok-1', body: { action: 'approve', requestId: 5, projectId: 'p' } });
  });

  it('on a computer screen the signed-in session opens the full desktop UI instead of the phone app', async () => {
    device.key = { fake: true };
    localStorage.setItem('orqestria.phoneCredential', 'cred-1');
    loginRoutes();
    const mountApp = vi.fn();
    const go = vi.fn();
    startPhone(root, { mountApp, desktop: () => true, go });
    await until(() => !!buttonWith(root, m.phone_login()), 'login button');

    buttonWith(root, m.phone_login())!.click();
    await until(() => go.mock.calls.length > 0, 'desktop');
    expect(go).toHaveBeenCalledWith('/app/?surface=desktop');
    expect(sessionStorage.getItem('orqestria.owner-token')).toBe('tok-1');
    expect(mountApp).not.toHaveBeenCalled();
  });

  it('asks to pair first when there is no device key', async () => {
    startPhone(root);
    await until(() => text(root).includes(m.phone_not_paired()), 'not paired');
  });

  it('signs in with the passkey and the device key, stores the token for this tab and mounts the app', async () => {
    device.key = { fake: true };
    localStorage.setItem('orqestria.phoneCredential', 'cred-1');
    loginRoutes();
    const mountApp = vi.fn(async (_root: HTMLElement, _token: string) => ({ destroy: vi.fn() }));
    startPhone(root, { mountApp });
    await until(() => !!buttonWith(root, m.phone_login()), 'login button');

    buttonWith(root, m.phone_login())!.click();
    await until(() => mountApp.mock.calls.length > 0, 'mount');
    expect(mountApp.mock.calls[0]![1]).toBe('tok-1');
    expect(sessionStorage.getItem('orqestria.phoneSession')).toBe('tok-1');
    expect(device.signed).toEqual(['orqestria-phone-login:LCHAL']);
    expect(webauthn.startAuthentication).toHaveBeenCalledWith({
      optionsJSON: { challenge: 'LCHAL', allowCredentials: [{ id: 'cred-1', type: 'public-key' }] },
    });
    const login = calls.find((c) => c.path === '/remote/login')!;
    expect(login.body).toMatchObject({ challengeId: 'lc-1', deviceSignature: 'sig(orqestria-phone-login:LCHAL)' });
    expect(login.auth).toBeNull();
  });

  it('greets a paired phone with Welcome back, the product name and a fingerprint sign-in button', async () => {
    device.key = { fake: true };
    localStorage.setItem('orqestria.phoneCredential', 'cred-1');
    startPhone(root);
    await until(() => !!buttonWith(root, m.phone_login()), 'login button');
    expect(root.querySelector('h1')!.textContent).toBe(m.phone_welcome_back());
    const brand = root.querySelector('.phone-gate__brand')!;
    expect(brand.querySelector<HTMLImageElement>('img.phone-gate__name')!.alt).toBe('Orqestria');
    expect(brand.querySelector('.phone-gate__orb img')!.getAttribute('src')).toBe('/remote/splash.png');
    expect(brand.textContent).toContain('Coder');
    expect(buttonWith(root, m.phone_login())!.querySelector('svg.phone-gate__fingerprint')).not.toBeNull();
  });

  it('shows the error and offers another try when the passkey fails', async () => {
    device.key = { fake: true };
    loginRoutes();
    webauthn.startAuthentication.mockRejectedValueOnce(new Error('cancelled'));
    startPhone(root, { mountApp: vi.fn() });
    await until(() => !!buttonWith(root, m.phone_login()), 'login button');
    buttonWith(root, m.phone_login())!.click();
    await until(() => text(root).includes(m.phone_login_failed()), 'failure text');
    expect(buttonWith(root, m.phone_login())).toBeTruthy();
  });

  it('goes straight into the app when this tab already has a token', async () => {
    sessionStorage.setItem('orqestria.phoneSession', 'tok-9');
    const mountApp = vi.fn(async (_root: HTMLElement, _token: string) => ({ destroy: vi.fn() }));
    startPhone(root, { mountApp });
    await until(() => mountApp.mock.calls.length > 0, 'mount');
    expect(mountApp.mock.calls[0]![1]).toBe('tok-9');
    expect(calls).toHaveLength(0);
  });

  it('an unreachable computer gets the sign-in screen\'s look, and reconnecting runs the light around the mark', async () => {
    device.key = { fake: true };
    sessionStorage.setItem('orqestria.phoneSession', 'tok-1');
    let reachable = false;
    routes['/api/projects'] = () => (reachable ? new Promise<Response>(() => {}) : json({ error: 'bad gateway' }, 502));
    startPhone(root);
    await until(() => text(root).includes(m.phone_unreachable()), 'unreachable screen');
    const gate = root.querySelector<HTMLElement>('.phone-gate')!;
    expect(gate.querySelector('.phone-gate__orb img')!.getAttribute('src')).toBe('/remote/splash.png');
    expect(gate.querySelector('img.phone-gate__name')).not.toBeNull();
    expect(text(gate)).toContain('Coder');
    expect(text(gate)).not.toContain(m.remote_ui_offline());
    const retry = buttonWith(root, m.remote_ui_reconnect())!;
    expect(retry.className).toContain('phone-button');
    reachable = true;
    retry.click();
    // While it connects again: the same branded screen, busy, with no button to press twice.
    await until(() => root.querySelector('.phone-gate.is-busy') !== null, 'busy reconnect');
    expect(buttonWith(root, m.remote_ui_reconnect())).toBeFalsy();
  });

  it('runs the real app over the direct client, and a 401 sends the person back to sign-in', async () => {
    device.key = { fake: true };
    sessionStorage.setItem('orqestria.phoneSession', 'tok-1');
    routes['/api/projects'] = () => json({ error: 'unauthorized' }, 401);
    startPhone(root);
    await until(() => text(root).includes(m.phone_locked()), 'locked sign-in screen');
    expect(sessionStorage.getItem('orqestria.phoneSession')).toBeNull();
    // The desktop menu (/app/) loads beside it; the first API call carries the phone session.
    expect(calls.find((c) => c.path.startsWith('/api/'))).toMatchObject({ path: '/api/projects', auth: 'Bearer tok-1' });
    expect(buttonWith(root, m.phone_login())).toBeTruthy();
  });

  it('shows the app with its areas, My devices and sign-out, and revokes another device', async () => {
    sessionStorage.setItem('orqestria.phoneSession', 'tok-1');
    routes['/api/projects'] = () => json([{ id: 'p1', name: 'Shop' }]);
    routes['/api/projects/p1/chat'] = () => json([]);
    routes['/api/projects/p1/approvals?state=pending'] = () => json([]);
    routes['/api/projects/p1/board'] = () => json({ lastEventId: 0, cards: [] });
    routes['/api/projects/p1/git/changes'] = () => json([]);
    routes['/api/events/stream?projectId=p1'] = () => new Response(new ReadableStream({ start() { /* stays open */ } }), { status: 200 });
    routes['/remote/apps'] = () => json({ apps: [] });
    let devices = [
      { id: 'd1', name: 'iPhone (Safari)', createdAt: '2026-12-01T10:00:00Z', lastUsedAt: null, current: true },
      { id: 'd2', name: 'Android (Chrome)', createdAt: '2026-12-02T10:00:00Z', lastUsedAt: '2026-12-03T10:00:00Z', current: false },
    ];
    routes['/remote/devices'] = () => json({ devices });
    routes['/remote/devices/revoke'] = (body) => { devices = devices.filter((d) => d.id !== body.id); return new Response(null, { status: 204 }); };
    routes['/remote/logout'] = () => new Response(null, { status: 204 });
    window.confirm = vi.fn(() => true);

    startPhone(root);
    await until(() => !!root.querySelector('[data-tab="devices"]'), 'app tabs');
    expect(root.querySelector('.rui-shell')?.getAttribute('data-platform')).toBe('phone');
    (root.querySelector('[data-tab="devices"]') as HTMLButtonElement).click();
    await until(() => root.querySelectorAll('[data-device]').length === 2, 'devices');
    expect(text(root)).toContain(m.phone_devices_title());

    (root.querySelector('[data-device="d2"] button') as HTMLButtonElement).click();
    await until(() => root.querySelectorAll('[data-device]').length === 1, 'device revoked');
    const revoke = calls.find((c) => c.path === '/remote/devices/revoke')!;
    expect(revoke.body).toEqual({ id: 'd2' });
    expect(revoke.auth).toBe('Bearer tok-1');

    buttonWith(root, m.phone_logout())!.click();
    await until(() => !!calls.find((c) => c.path === '/remote/logout'), 'logout call');
    expect(sessionStorage.getItem('orqestria.phoneSession')).toBeNull();
    await flush();
  });
});
