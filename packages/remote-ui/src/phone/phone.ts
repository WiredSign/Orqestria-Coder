/**
 * The phone shell: what the desktop's HTTPS gateway serves on `<id>.remote.apps.orqestria.com`.
 * - `#pair=<code>` (from the QR code on the computer): claim with the device key, wait for the confirmation on the
 *   computer, compare the 6-digit code, then create the passkey;
 * - otherwise sign in with the passkey and the device key; the session token lives in sessionStorage;
 * - a 401 (expired, revoked) clears the token and shows the sign-in screen again.
 * No work data stays on the phone: the service worker caches only the app's own files.
 */
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { getLocale, m } from '@orqestria/i18n';
import { mountRemoteApp, type RemoteAppHandle } from '../app.ts';
import { DirectOrqestriaClient } from '../directClient.ts';
import { phoneBrand, phoneStatusScreen } from './brand.ts';
import { loadDesktopMenu, openDesktopPage } from './desktopMenu.ts';
import { ensureDeviceKey, loadDeviceKey, publicJwk, signWithDevice } from './deviceKey.ts';
import { h } from './dom.ts';
import { mountDiscussion, type Discussion } from './workspace.ts';
import { checkIcon, fingerprintIcon } from './icons.ts';
import { installActions, listenForInstall } from './install.ts';
import { phoneMore } from './more.ts';
import { codeCard, collectPhoneInfo, describePhone, standalone } from './pairInfo.ts';
import {
  CREDENTIAL_KEY, LOCKED_KEY, PhoneError, call, deviceName, installSignedData, loginSignedData, pairSignedData,
  phoneToken, prepareSignedData, setToken,
} from './session.ts';

const POLL_MS = 1500;
const prepareInstall = (): boolean => !standalone() && describePhone(navigator.userAgent, navigator.maxTouchPoints).platform === 'ios';

export interface PhoneOptions {
  /** Replaces the real app mount (tests); gets the root and the token that opened the session. */
  mountApp?: (root: HTMLElement, token: string) => Promise<RemoteAppHandle> | RemoteAppHandle | void;
  pollMs?: number;
  /** A computer screen (wide, fine pointer) gets the whole desktop UI instead of the phone app (tests replace it). */
  desktop?: () => boolean;
  /** Leaves for another page of this address (tests replace it). */
  go?: (url: string) => void;
}

const COMPUTER_SCREEN = '(min-width: 1024px) and (hover: hover) and (pointer: fine)'; // i18n-ignore: media query

/** Starts the phone shell in `root`: pairing, sign-in, then the app. */
export function startPhone(root: HTMLElement, options: PhoneOptions = {}): void {
  const pollMs = options.pollMs ?? POLL_MS;
  let current: RemoteAppHandle | null = null;
  document.documentElement.lang = getLocale();

  const stopApp = () => { current?.destroy(); current = null; };

  /** Expired, revoked or signed out: back to the sign-in screen. */
  const expire = () => {
    if (!phoneToken() && !current) return;
    stopApp();
    setToken(null);
    try { sessionStorage.setItem(LOCKED_KEY, '1'); } catch { /* storage blocked */ }
    void loginScreen();
  };

  const logout = async () => {
    const token = phoneToken();
    stopApp();
    setToken(null);
    if (token) await call('/remote/logout', {}, token).catch(() => undefined);
    void loginScreen();
  };

  const mountApp = options.mountApp ?? ((target: HTMLElement) => {
    const client = new DirectOrqestriaClient({ token: phoneToken, onUnauthorized: expire, locale: getLocale() });
    return mountRemoteApp(target, {
      client,
      platform: 'phone',
      deviceName: 'Orqestria', // i18n-ignore: product name
      moreContent: () => phoneMore({ onUnauthorized: expire, onLogout: () => void logout() }),
      // The bar's own areas (Agents, Task Manager) are not repeated among the desktop's pages, and Remote
      // Control stays on the computer (the phone's boundary, server remote/scope.ts allowDeviceRequest).
      statusScreen: phoneStatusScreen,
      desktopMenu: { load: () => loadDesktopMenu(['/hub', '/board', '/remote']), open: (route, projectId) => openDesktopPage(route, projectId, phoneToken() ?? '') },
    });
  });

  const desktop = options.desktop ?? (() => window.matchMedia?.(COMPUTER_SCREEN).matches ?? false);
  const go = options.go ?? ((url: string) => location.replace(url));

  // Presentation hint only. The gateway derives every permission from the authenticated session.
  const teamKey = 'orqestria.teamMember';
  let member = false;
  try { member = sessionStorage.getItem(teamKey) === '1'; } catch { /* session only */ }
  const openApp = async (token: string) => {
    if (member) {
      current = mountDiscussion(root, body => call<Discussion>('/remote/workspace', body, token), () => void logout());
      return;
    }
    if (desktop()) return openDesktopPage('', '', token, go, 'desktop');
    root.replaceChildren();
    try { current = (await mountApp(root, token)) ?? null; }
    catch { setToken(null); void loginScreen(); }
  };

  // ---- screens -----------------------------------------------------------------------------------------------

  /** The start screen's mark (with its running light while signing in), the wordmark and Coder; a greeting goes below. */
  function gate(greeting: string | null, ...children: Array<Node | null>): HTMLElement {
    const brand = phoneBrand();
    const card = h('main', { class: 'phone-gate', id: 'phone-gate' },
      h('div', { class: 'phone-gate__card' },
        brand,
        greeting ? h('h1', { class: 'phone-gate__title' }, greeting) : null,
        ...children));
    root.replaceChildren(card);
    return card;
  }
  const screen = (...children: Array<Node | null>) => gate(null, ...children);
  const message = (text: string, kind: 'info' | 'error' = 'info') =>
    h('p', { class: `phone-gate__msg is-${kind}`, role: kind === 'error' ? 'alert' : 'status' }, text);
  const button = (label: string | HTMLElement, onClick: (b: HTMLButtonElement) => void, light = false): HTMLButtonElement => {
    const b = h('button', { type: 'button', class: light ? 'phone-button phone-button--light' : 'phone-button' }, label);
    b.addEventListener('click', () => onClick(b));
    return b;
  };

  /** The confirmed claim ends with the passkey and the device-key signature over the registration challenge. */
  async function registerPasskey(claimToken: string, pair: CryptoKeyPair): Promise<void> {
    const { challengeId, options: opts } = await call<{ challengeId: string; options: { challenge: string } }>('/remote/pair/options', { claimToken });
    const response = await startRegistration({ optionsJSON: opts as never });
    const deviceSignature = await signWithDevice(pair, pairSignedData(opts.challenge));
    await call('/remote/pair/finish', { claimToken, challengeId, response, deviceSignature, prepareInstall: prepareInstall() });
    try { localStorage.setItem(CREDENTIAL_KEY, response.id); } catch { /* the authenticator chooses */ }
  }

  async function pairFlow(code: string): Promise<void> {
    if (!browserSupportsWebAuthn()) { screen(message(m.phone_unsupported(), 'error')); return; }
    screen(h('h2', {}, m.phone_pair_title()), message(m.phone_pair_wait_computer()));
    let claimToken: string;
    let pair: CryptoKeyPair;
    try {
      pair = await ensureDeviceKey();
      const info = await collectPhoneInfo();
      const name = info.standalone ? `${info.device ?? 'Phone'} (Orqestria)` : deviceName(); // i18n-ignore: device label
      const claim = await call<{ claimToken: string; comparisonCode: string }>('/remote/pair/claim', {
        code, name, deviceKey: await publicJwk(pair), info,
      });
      if (!/^\d{6}$/.test(claim.comparisonCode)) throw new Error(m.phone_pair_failed());
      claimToken = claim.claimToken;
      screen(h('h2', {}, m.phone_pair_title()), codeCard(claim.comparisonCode, m.phone_pair_check_phone()));
    } catch (e) {
      pairError(e);
      return;
    }

    const create = async (b: HTMLButtonElement) => {
      b.disabled = true;
      try {
        await registerPasskey(claimToken, pair);
        gate(m.phone_pair_done(), loginButton(), installActions());
      } catch (e) {
        b.disabled = false;
        screen(h('h2', {}, m.phone_pair_title()), message(e instanceof PhoneError ? e.message : m.phone_pair_failed(), 'error'),
          button(m.phone_pair_create(), (x) => void create(x)));
      }
    };

    const poll = async (): Promise<void> => {
      let state: string;
      try {
        ({ state } = await call<{ state: string }>('/remote/pair/status', { claimToken }));
      } catch (e) {
        pairError(e);
        return;
      }
      if (state === 'claimed') { window.setTimeout(() => void poll(), pollMs); return; }
      if (state === 'rejected') { pairError(new Error(m.phone_pair_rejected())); return; }
      if (state === 'confirmed') {
        // Creating the passkey needs a tap on iOS, so it starts from a button.
        screen(h('h2', {}, m.phone_pair_title()), h('p', {}, m.phone_pair_create_hint()), button(m.phone_pair_create(), (b) => void create(b)));
        return;
      }
      screen(h('h2', {}, m.phone_pair_title()), message(m.phone_pair_failed(), 'error'));
    };
    await poll();
  }

  function pairError(error: unknown): void {
    const text = error instanceof Error ? error.message : m.phone_pair_failed();
    if (standalone()) manualScreen(text);
    else screen(h('h2', {}, m.phone_pair_title()), message(text, 'error'));
  }

  /** On iOS the home-screen app may not see Safari's IndexedDB: it gets its own key and a code from the computer. */
  function manualScreen(error?: string): void {
    const input = h('input', { type: 'text', class: 'phone-input', autocapitalize: 'characters',
      autocomplete: 'off', autocorrect: 'off', spellcheck: 'false', maxlength: 19, placeholder: 'XXXX XXXX XXXX XXXX', // i18n-ignore: code format
      enterkeyhint: 'go', 'aria-label': m.phone_pair_manual(), 'aria-describedby': 'phone-code-error' });
    const notice = h('p', { class: 'phone-gate__msg is-error', id: 'phone-code-error', role: 'status', hidden: true });
    const clean = () => input.value.toUpperCase().replace(/[\s-]/g, '');
    const submit = button(m.phone_install_activate(), () => void pairFlow(clean()));
    submit.disabled = true;
    input.addEventListener('input', () => {
      const code = clean();
      const atEnd = input.selectionStart === input.value.length;
      if (atEnd && code.length <= 16) input.value = code.match(/.{1,4}/g)?.join(' ') ?? '';
      const invalid = /[^2-9A-HJ-NP-Z]/.test(code);
      input.setAttribute('aria-invalid', String(invalid));
      notice.hidden = !invalid;
      notice.textContent = invalid ? m.phone_pair_manual_characters() : '';
      submit.disabled = !/^[2-9A-HJ-NP-Z]{16}$/.test(code);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && !submit.disabled) submit.click();
    });
    screen(error ? message(error, 'error') : message(m.phone_install_isolated()), h('p', { class: 'phone-gate__hint' }, m.phone_pair_manual_entry()), input, notice, submit);
  }

  function loginButton(home = false): HTMLButtonElement {
    const label = h('span', { 'aria-live': 'polite' }, home ? m.phone_install_login() : m.phone_login());
    const fingerprint = fingerprintIcon('phone-gate__fingerprint');
    const b = button(label, async (el) => {
      el.closest('#phone-gate')?.querySelectorAll('button').forEach((action) => { action.disabled = true; });
      el.setAttribute('aria-busy', 'true');
      el.closest('#phone-gate')?.classList.add('is-busy');
      label.textContent = m.phone_authenticating();
      const token = await login(home);
      if (!token) return;
      el.removeAttribute('aria-busy');
      fingerprint.replaceWith(checkIcon('phone-gate__checkmark'));
      label.textContent = m.phone_authenticated();
      history.replaceState(null, '', '/');
      void openApp(token);
    });
    b.setAttribute('data-login', '');
    b.classList.add('phone-gate__login');
    b.prepend(fingerprint);
    return b;
  }

  async function login(home: boolean): Promise<string | undefined> {
    try {
      const pair = home ? await ensureDeviceKey() : await loadDeviceKey();
      if (!pair) { if (standalone()) manualScreen(); else screen(message(m.phone_not_paired(), 'error')); return; }
      const { challengeId, options: opts } = await call<{ challengeId: string; options: { challenge: string } }>('/remote/login/options',
        home ? { home: true, deviceKey: await publicJwk(pair) } : {});
      let credential: string | null = null;
      try { credential = localStorage.getItem(CREDENTIAL_KEY); } catch { /* no local id */ }
      const optionsJSON = !home && credential ? { ...opts, allowCredentials: [{ id: credential, type: 'public-key' }] } : opts;
      const response = await startAuthentication({ optionsJSON: optionsJSON as never });
      const deviceSignature = await signWithDevice(pair, home ? installSignedData(opts.challenge) : loginSignedData(opts.challenge));
      const { token, member: invited } = await call<{ token: string; member?: boolean }>('/remote/login', { challengeId, response, deviceSignature, prepareInstall: prepareInstall() });
      if (typeof token !== 'string' || !token.trim()) throw new Error('token'); // i18n-ignore: internal sentinel
      try { localStorage.setItem(CREDENTIAL_KEY, response.id); } catch { /* the passkey stays selectable */ }
      member = invited === true;
      try { sessionStorage.setItem(teamKey, member ? '1' : '0'); } catch { /* session only */ }
      setToken(token);
      try { sessionStorage.removeItem(LOCKED_KEY); } catch { /* storage blocked */ }
      return token;
    } catch (e) {
      if (home && e instanceof PhoneError && e.status === 401) { manualScreen(); return; }
      void loginScreen(e instanceof PhoneError ? e.message : m.phone_login_failed());
    }
  }

  async function loginScreen(error?: string): Promise<void> {
    if (!browserSupportsWebAuthn()) { screen(message(m.phone_unsupported(), 'error')); return; }
    const paired = (await loadDeviceKey().catch(() => null)) !== null;
    let credential: string | null = null;
    try { credential = localStorage.getItem(CREDENTIAL_KEY); } catch { /* storage blocked */ }
    if (standalone() && (!paired || !credential)) {
      const status = await call<{ available: boolean }>('/remote/install/status', {}).catch(() => null);
      if (!status && !paired) {
        screen(message(m.phone_unreachable(), 'error'), button(m.phone_retry(), (b) => { b.disabled = true; void loginScreen(); }));
        return;
      }
      if (status?.available) {
        gate(m.phone_welcome(), error ? message(error, 'error') : message(m.phone_install_recognized()),
          loginButton(true), button(m.phone_install_activate(), () => manualScreen(), true));
        return;
      }
    }
    let locked = false;
    try { locked = sessionStorage.getItem(LOCKED_KEY) === '1'; } catch { /* storage blocked */ }
    if (!paired) { if (standalone()) manualScreen(); else screen(message(m.phone_not_paired())); return; }
    // An interrupted pairing can leave an IndexedDB key without a usable passkey.
    const retry = standalone() ? button(m.phone_pair_manual(), () => manualScreen(), true) : null;
    gate(m.phone_welcome_back(),
      ...(error ? [message(error, 'error')] : locked ? [message(m.phone_locked())] : []),
      loginButton(),
      h('p', { class: 'phone-gate__hint' }, m.phone_login_hint()),
      retry ?? installActions());
  }

  // ---- start -------------------------------------------------------------------------------------------------

  listenForInstall(() => {
    const token = phoneToken();
    if (!token || !prepareInstall()) return;
    // Sharing cannot wait for a network call or the tap's permission is lost.
    void loadDeviceKey().then(async (pair) => {
      if (pair) await call('/remote/install/prepare', { signature: await signWithDevice(pair, prepareSignedData(token)) }, token);
    }).catch(() => { /* manual activation stays available */ });
  });
  if ('serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);

  const hash = window.location.hash;
  if (hash.startsWith('#pair=')) {
    const code = decodeURIComponent(hash.slice('#pair='.length));
    // The code does not stay in the address bar or the history.
    window.history.replaceState(null, '', window.location.pathname);
    void pairFlow(code);
    return;
  }
  const token = phoneToken();
  if (token) void openApp(token);
  else void loginScreen();
}
