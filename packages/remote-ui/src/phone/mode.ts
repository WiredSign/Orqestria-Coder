/**
 * Phone mode: the app is served by the desktop's own HTTPS gateway on `<16 chars>.remote.apps.orqestria.com`.
 * The phone build (`index.html`) boots the phone shell on any host; this tells the shared UI that it runs there.
 */
export const PHONE_HOST = /^[a-z0-9]+\.remote\.apps\.orqestria\.com$/i;

export function isPhoneHost(host: string = window.location.hostname): boolean {
  return PHONE_HOST.test(host);
}
