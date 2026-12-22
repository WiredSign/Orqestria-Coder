import { m } from '@orqestria/i18n';
import { h } from './dom.ts';

export type Platform = 'ios' | 'android' | 'other';
export type PhoneInfo = {
  platform: Platform; standalone: boolean; device?: string | undefined; os?: string | undefined; browser?: string | undefined;
};
type Hints = { model?: string; platformVersion?: string };

export const standalone = (): boolean => window.matchMedia?.('(display-mode: standalone)').matches === true || // i18n-ignore: machine text or product name
  (navigator as Navigator & { standalone?: boolean }).standalone === true;

export function describePhone(ua: string, touches: number, hints: Hints = {}, installed = false): PhoneInfo {
  const ipad = /iPad/.test(ua) || (/Macintosh/.test(ua) && touches > 1);
  const ios = ipad || /iPhone|iPod/.test(ua);
  const android = /Android/.test(ua);
  const platform = ios ? 'ios' : android ? 'android' : 'other';
  const version = (s?: string) => s && /^\d{1,3}([_.]\d{1,3}){0,3}$/.test(s) ? s.replace(/_/g, '.').replace(/(\.0)+$/, '') : '';
  const withVersion = (name: string, v?: string) => [name, version(v)].filter(Boolean).join(' ');
  const browserTokens = [
    ['Edge', /Edg(?:A|iOS)?\/([\d.]+)/], ['Samsung Internet', /SamsungBrowser\/([\d.]+)/], // i18n-ignore: machine text or product name
    ['Opera', /(?:OPR|OPiOS)\/([\d.]+)/], ['Firefox', /(?:Firefox|FxiOS)\/([\d.]+)/], // i18n-ignore: machine text or product name
    ['Chrome', /(?:CriOS|Chrome)\/([\d.]+)/], ['Safari', /Version\/([\d.]+).*Safari\//], // i18n-ignore: machine text or product name
  ] as const;
  const found = browserTokens.find(([, pattern]) => pattern.test(ua));
  const browser = found ? withVersion(found[0], found[1].exec(ua)?.[1]) : undefined;
  let device: string | undefined;
  let os: string | undefined;
  if (ios) {
    device = ipad ? 'Apple iPad' : /iPod/.test(ua) ? 'Apple iPod' : 'Apple iPhone'; // i18n-ignore: machine text or product name
    // From Safari 26 the iOS version can be frozen, and iPad's desktop mode may claim macOS.
    const reported = /OS ([\d_]+)/.exec(ua)?.[1];
    const frozen = /Macintosh/.test(ua) || /Version\/(?:2[6-9]|[3-9]\d)\./.test(ua) || reported === '18_6';
    os = withVersion(ipad ? 'iPadOS' : 'iOS', frozen ? undefined : reported);
  } else if (android) {
    const model = hints.model?.trim();
    device = model && model !== 'K' && model.length <= 64 ? model : 'Android'; // i18n-ignore: machine text or product name
    const reported = /Android ([\d.]+)/.exec(ua)?.[1];
    os = withVersion('Android', version(hints.platformVersion) || (/Android 10; K\b/.test(ua) ? undefined : reported)); // i18n-ignore: machine text or product name
  } else if (/Mac/.test(ua)) { device = 'Mac'; os = 'macOS'; } // i18n-ignore: machine text or product name
  else if (/Windows/.test(ua)) os = 'Windows'; // i18n-ignore: machine text or product name
  return { device, os, browser, platform, standalone: installed };
}

export async function collectPhoneInfo(): Promise<PhoneInfo> {
  const ua = navigator.userAgent;
  let hints: Hints = {};
  const data = (navigator as Navigator & { userAgentData?: { getHighEntropyValues(keys: string[]): Promise<Hints> } }).userAgentData;
  if (/Android/.test(ua) && data?.getHighEntropyValues) {
    try {
      hints = await Promise.race([data.getHighEntropyValues(['model', 'platformVersion']), new Promise<Hints>((resolve) => setTimeout(() => resolve({}), 700))]);
    } catch { /* pairing works without the extra data */ }
  }
  return describePhone(ua, navigator.maxTouchPoints, hints, standalone());
}

/** The 6-digit comparison code the person matches with the one on the computer. */
export function codeCard(code: string, hint: string): HTMLElement {
  const group = (s: string) => h('span', { class: 'phone-code__group' },
    ...Array.from(s, (digit) => h('span', { class: 'phone-code__digit' }, digit)));
  return h('div', { class: 'phone-code', role: 'status' },
    h('div', { class: 'phone-code__label' }, m.phone_pair_code()),
    h('strong', { class: 'phone-code__digits', dir: 'ltr', 'aria-label': code.split('').join(' ') },
      group(code.slice(0, 3)), ' ', group(code.slice(3))),
    h('div', { class: 'phone-code__hint' }, hint));
}
