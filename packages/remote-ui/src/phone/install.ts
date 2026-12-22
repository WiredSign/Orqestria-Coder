import { m } from '@orqestria/i18n';
import { h } from './dom.ts';
import { plusIcon } from './icons.ts';
import { describePhone, standalone, type Platform } from './pairInfo.ts';

type InstallPrompt = Event & { prompt(): Promise<unknown> };
let deferred: InstallPrompt | null = null;
let installed = false;
let listening = false;
let prepare: (() => void) | undefined;

// The browser lets the install event be used once, from a tap.
export function listenForInstall(onPrepare?: () => void): void {
  if (onPrepare) prepare = onPrepare;
  if (listening) return;
  listening = true;
  window.addEventListener('beforeinstallprompt', (e) => {
    if (typeof (e as InstallPrompt).prompt !== 'function') return;
    e.preventDefault();
    deferred = e as InstallPrompt;
  });
  window.addEventListener('appinstalled', () => {
    installed = true;
    deferred = null;
    document.querySelectorAll('[data-install-app], .phone-install-dialog, .phone-install-actions').forEach((el) => el.remove());
  });
}

/** Outlined rounded square with an arrow up: the Safari share mark. */
function shareIcon(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '23');
  svg.setAttribute('height', '23');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M8 9H6a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-9a2 2 0 0 0-2-2h-2M12 15V2m-4 4 4-4 4 4');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.8');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

/** Three steps, switchable between iPhone and Android. */
export function installGuide(platform: Platform): HTMLElement {
  const list = h('ol', { class: 'phone-install__steps', 'aria-live': 'polite' });
  const ios = h('button', { type: 'button' }, 'iPhone / iPad'); // i18n-ignore: machine text or product name
  const android = h('button', { type: 'button' }, 'Android'); // i18n-ignore: product name
  const choose = (apple: boolean) => {
    ios.setAttribute('aria-pressed', String(apple));
    android.setAttribute('aria-pressed', String(!apple));
    const steps = apple ? [m.phone_install_ios1(), m.phone_install_ios2(), m.phone_install_ios3()]
      : [m.phone_install_android1(), m.phone_install_android2(), m.phone_install_android3()];
    list.replaceChildren(...steps.map((text, i) => h('li', {},
      h('b', { class: 'phone-install__mark', 'aria-hidden': 'true' }, String(i + 1)),
      h('span', {}, text, apple && i === 0 ? h('small', {}, m.phone_install_ios_share_hint()) : null))));
  };
  ios.addEventListener('click', () => choose(true));
  android.addEventListener('click', () => choose(false));
  choose(platform !== 'android');
  return h('section', { class: 'phone-install' },
    h('h3', {}, m.phone_install_heading()),
    h('div', { class: 'phone-install__switch', role: 'group', 'aria-label': m.phone_install_platform() }, ios, android),
    list);
}

function showGuide(afterShare = false): void {
  if (document.querySelector('.phone-install-dialog')) return;
  const done = h('button', { type: 'button', class: 'phone-button' }, m.phone_install_confirm());
  const platform = describePhone(navigator.userAgent, navigator.maxTouchPoints).platform;
  const share = platform === 'ios' && !afterShare ? shareButton(false) : null;
  const dialog = h('dialog', { class: 'phone-install-dialog', 'aria-label': m.phone_install_add() },
    installGuide(platform),
    afterShare ? h('p', { class: 'phone-install__fallback' }, m.phone_install_share_missing()) : null,
    h('div', { class: 'phone-install__actions' }, share, done));
  done.addEventListener('click', () => typeof dialog.close === 'function' ? dialog.close() : dialog.remove());
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.open = true;
}

/** The system share sheet can differ from Safari's own menu; it offers only this app's start address. */
function shareButton(compact: boolean, onOpen?: () => void): HTMLButtonElement | null {
  if (typeof navigator.share !== 'function') return null;
  const data = { url: new URL('/', window.location.origin).href };
  if (navigator.canShare && !navigator.canShare(data)) return null;
  const label = m.phone_install_share();
  const button = h('button', { type: 'button', class: 'phone-button phone-button--light', 'aria-label': label, title: label },
    shareIcon(), compact ? null : label);
  button.addEventListener('click', async () => {
    onOpen?.();
    if (compact) prepare?.();
    button.disabled = true;
    try { await navigator.share(data); }
    catch {
      // Without a system install, Safari's own menu still works.
      if (compact) showGuide(true);
      else if (!button.closest('dialog')?.querySelector('.phone-install__fallback')) {
        button.parentElement?.before(h('p', { class: 'phone-install__fallback' }, m.phone_install_share_missing()));
      }
    } finally { button.disabled = false; }
  });
  return button;
}

export function installButton(onOpen?: () => void): HTMLButtonElement | null {
  if (installed || standalone()) return null;
  const button = h('button', { type: 'button', class: 'phone-add-app', 'data-install-app': '', 'aria-haspopup': 'dialog' },
    h('img', { src: '/remote/icon-180.png', width: 26, height: 26, alt: '' }), h('span', {}, m.phone_install_add()), plusIcon('phone-add-app__plus'));
  button.addEventListener('click', async () => {
    onOpen?.();
    const evt = deferred;
    if (!evt) { prepare?.(); showGuide(); return; }
    deferred = null;
    button.disabled = true;
    try { await evt.prompt(); } catch { showGuide(); }
    finally { button.disabled = false; }
  });
  return button;
}

export function installActions(onOpen?: () => void): HTMLElement | null {
  const button = installButton(onOpen);
  if (!button || describePhone(navigator.userAgent, navigator.maxTouchPoints).platform !== 'ios') return button;
  const share = shareButton(true, onOpen);
  return share ? h('div', { class: 'phone-install-actions' }, button, share) : button;
}
