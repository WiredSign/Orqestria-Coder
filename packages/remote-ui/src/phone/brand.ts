/**
 * The phone's brand screen, after Orqestria Legal's sign-in: the start screen's mark (with the running
 * light while something loads), the wordmark and "Coder". Sign-in, pairing and the app's own status
 * (connecting, the computer out of reach) all use it, so every screen before the app looks the same.
 */
import { m } from '@orqestria/i18n';
import { h } from './dom.ts';

export const SPLASH = '/remote/splash.png';
export const NAME = '/remote/name.png';

export function phoneBrand(): HTMLElement {
  return h('div', { class: 'phone-gate__brand' },
    h('div', { class: 'phone-gate__orb' }, h('img', { src: SPLASH, width: 112, height: 112, alt: '' })),
    h('img', { class: 'phone-gate__name', src: NAME, width: 143, height: 30, alt: 'Orqestria' }), // i18n-ignore: product name
    h('span', { class: 'phone-gate__product' }, 'Coder')); // i18n-ignore: product name
}

/** The app's state before its workspace: connecting (busy), or the computer out of reach with a way to retry. */
export type PhoneStatus = { kind: 'connecting' } | { kind: 'offline'; detail?: string; retry(): void };

export function phoneStatusScreen(status: PhoneStatus): HTMLElement {
  const busy = status.kind === 'connecting';
  const text = status.kind === 'connecting' ? m.remote_ui_connecting() : (status.detail || m.phone_unreachable());
  const card = h('div', { class: 'phone-gate__card' }, phoneBrand(),
    h('p', { class: 'phone-gate__msg is-info', role: busy ? 'status' : 'alert' }, text));
  const screen = h('main', { class: `phone-gate${busy ? ' is-busy' : ''}` }, card);
  if (status.kind === 'offline') {
    const retry = h('button', { type: 'button', class: 'phone-button' }, m.remote_ui_reconnect());
    retry.addEventListener('click', () => status.retry());
    card.append(retry);
  }
  return screen;
}
