/**
 * The desktop's pages on the phone. The menu comes from the desktop UI's own sidebar (served by the
 * phone gateway at `/app/`), so a page added to the desktop appears here without a change; a page opens
 * as the desktop page itself (`/app/?surface=phone#/route`, the desktop's phoneSurface.ts), signed in
 * with this phone's session, which the gateway swaps for the computer's owner token.
 */
import { message } from '@orqestria/i18n';

export interface DesktopItem { route: string; label: string; icon: string }
export interface DesktopGroup { label: string; items: DesktopItem[] }

const text = (el: Element | null): string => {
  if (!el) return '';
  const key = el.getAttribute('data-i18n');
  return (key ? message(key) : undefined) ?? el.textContent?.trim() ?? '';
};

/** The desktop sidebar's groups and pages; `skip` are routes the phone shows itself (its bar). */
export function readDesktopMenu(html: string, skip: readonly string[]): DesktopGroup[] {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const groups: DesktopGroup[] = [];
  for (const title of doc.querySelectorAll('.cai-nav__title[aria-controls]')) {
    const list = doc.getElementById(title.getAttribute('aria-controls')!);
    if (!list) continue;
    const items: DesktopItem[] = [];
    for (const link of list.querySelectorAll<HTMLAnchorElement>(':scope > li:not([hidden]) > a[href^="#/"]')) {
      const route = link.getAttribute('href')!.slice(1).split('?')[0]!;
      if (skip.includes(route)) continue;
      const icon = [...(link.querySelector('i.bx')?.classList ?? [])].find((c) => c.startsWith('bx') && c !== 'bx') ?? 'bx-window'; // i18n-ignore: icon class
      items.push({ route, label: text(link.querySelector('[data-i18n]') ?? link), icon });
    }
    if (items.length) groups.push({ label: text(title.querySelector('[data-i18n]') ?? title), items });
  }
  return groups;
}

let cached: Promise<DesktopGroup[]> | null = null;

/** The menu, read once per page load; an unreachable desktop UI gives an empty menu, tried again next time. */
export function loadDesktopMenu(skip: readonly string[]): Promise<DesktopGroup[]> {
  cached ??= fetch('/app/', { credentials: 'same-origin' })
    .then((res) => (res.ok ? res.text() : Promise.reject(new Error(String(res.status)))))
    .then((html) => readDesktopMenu(html, skip))
    .catch(() => { cached = null; return []; });
  return cached;
}

/**
 * Opens the desktop UI signed in with this phone session: one of its pages in the phone's look, or (a
 * computer screen on this address) the whole desktop UI as the installed app shows it.
 */
export function openDesktopPage(
  route: string, projectId: string, token: string,
  go: (url: string) => void = (url) => location.assign(url), surface: 'phone' | 'desktop' = 'phone',
): void {
  try {
    // The desktop UI reads its token and project from these (api.ts readToken, main.ts).
    sessionStorage.setItem('orqestria.owner-token', token);
    if (projectId) localStorage.setItem('orqestria.project', projectId);
  } catch { /* storage blocked: the page asks to sign in on the computer */ }
  go(`/app/?surface=${surface}${route ? `#${route}` : ''}`);
}
