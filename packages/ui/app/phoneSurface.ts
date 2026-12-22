/**
 * The desktop pages opened from the phone app (remote/phone gateway, `/app/?surface=phone`): the phone
 * app's menu is the navigation, so the sidebar goes (phone.css hides it) and the top bar starts with a
 * way back to the phone app. The tab remembers it, so hash navigation and reloads keep the look.
 * `?surface=desktop` is a computer screen on the same address: the whole desktop UI, as the installed app.
 */
import { m } from '@orqestria/i18n';
import type { OrqestriaClient } from '../src/client/api';

const SURFACE_KEY = 'orqestria.surface';

export function applyPhoneSurface(doc: Document = document, search = doc.defaultView?.location.search ?? ''): boolean {
  const storage = doc.defaultView?.sessionStorage;
  let phone = false;
  try {
    const asked = new URLSearchParams(search).get('surface');
    if (asked === 'phone') storage?.setItem(SURFACE_KEY, 'phone');
    if (asked === 'desktop') storage?.removeItem(SURFACE_KEY);
    phone = storage?.getItem(SURFACE_KEY) === 'phone';
  } catch { phone = new URLSearchParams(search).get('surface') === 'phone'; }
  if (!phone) return false;
  doc.documentElement.dataset.surface = 'phone';
  const topbar = doc.querySelector('.cai-topbar');
  if (topbar && !topbar.querySelector('.cai-phone-back')) {
    const back = doc.createElement('a');
    back.className = 'cai-phone-back';
    back.href = '/';
    const icon = doc.createElement('i');
    icon.className = 'bx bx-chevron-left'; // i18n-ignore: icon class
    icon.setAttribute('aria-hidden', 'true');
    const label = doc.createElement('span');
    label.textContent = m.phone_desktop_back();
    back.append(icon, label);
    topbar.prepend(back);
  }
  return true;
}

/**
 * On the computer's own address (the phone gateway serves this page with no owner token in it) the page
 * runs on a passkey session; once that expires or is revoked, the passkey sign-in at `/` opens it again.
 * The keys are the phone app's (remote-ui phone/session.ts) and this page's own.
 */
export function signInAgainOnRemote(client: OrqestriaClient, doc: Document = document, go: (url: string) => void = (url) => doc.defaultView?.location.replace(url)): void {
  client.onUnauthorized = () => {
    try {
      const storage = doc.defaultView?.sessionStorage;
      storage?.removeItem('orqestria.owner-token');
      storage?.removeItem('orqestria.phoneSession');
      storage?.setItem('orqestria.phoneLocked', '1');
    } catch { /* storage blocked */ }
    go('/');
  };
}

/** The page came from the phone gateway: its start page has the token placeholder emptied. */
export function onRemoteAddress(doc: Document = document): boolean {
  return doc.querySelector<HTMLMetaElement>('meta[name="orqestria-token"]')?.content.trim() === '';
}
