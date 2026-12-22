import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDesktopPage, readDesktopMenu } from '../src/phone/desktopMenu.ts';
import { createPhoneNav } from '../src/phone/nav.ts';

const DESKTOP = `<!doctype html><html><body><aside class="cai-sidebar"><nav class="cai-nav">
  <div><button class="cai-nav__title" aria-controls="nav-group-main"><span data-i18n="shell_nav_main">Main</span></button>
    <ul id="nav-group-main">
      <li><a href="#/hub"><i class="bx bx-chat"></i><span data-i18n="shell_nav_hub">Agent Hub</span></a></li>
      <li><a href="#/roadmap"><i class="bx bx-sitemap"></i><span data-i18n="shell_nav_roadmap">Roadmap</span></a></li>
      <li hidden><a href="#/archive"><i class="bx bx-archive"></i><span data-i18n="shell_archive">Archive</span></a></li>
    </ul></div>
  <div><button class="cai-nav__title" aria-controls="nav-group-settings"><span data-i18n="shell_nav_settings">Settings</span></button>
    <ul id="nav-group-settings">
      <li><a href="#/system"><i class="bx bx-cog"></i><span data-i18n="shell_nav_system">System</span></a></li>
      <li><a href="#/brand-new"><i class="bx bx-star"></i><span data-i18n="not_a_known_key">Brand new page</span></a></li>
      <li><a href="https://example.com"><span>Outside</span></a></li>
    </ul></div>
</nav></aside></body></html>`;

afterEach(() => { sessionStorage.clear(); localStorage.clear(); document.body.replaceChildren(); });

describe('the desktop menu on the phone', () => {
  it('reads the desktop sidebar: its groups and pages, translated, without hidden ones or the phone bar\'s own', () => {
    const groups = readDesktopMenu(DESKTOP, ['/hub']);
    expect(groups).toEqual([
      { label: 'Main', items: [{ route: '/roadmap', label: 'Roadmap', icon: 'bx-sitemap' }] },
      { label: 'Settings', items: [
        { route: '/system', label: 'System', icon: 'bx-cog' },
        { route: '/brand-new', label: 'Brand new page', icon: 'bx-star' },
      ] },
    ]);
  });

  it('opens a desktop page signed in with the phone session, in the chosen project', () => {
    const go = vi.fn();
    openDesktopPage('/system', 'p2', 'phone-session', go);
    expect(sessionStorage.getItem('orqestria.owner-token')).toBe('phone-session');
    expect(localStorage.getItem('orqestria.project')).toBe('p2');
    expect(go).toHaveBeenCalledWith('/app/?surface=phone#/system');
  });

  it('opens the full desktop UI for a computer screen', () => {
    const go = vi.fn();
    openDesktopPage('', '', 'phone-session', go, 'desktop');
    expect(sessionStorage.getItem('orqestria.owner-token')).toBe('phone-session');
    expect(go).toHaveBeenCalledWith('/app/?surface=desktop');
  });

  it('the More sheet lists every desktop group under the phone\'s own tiles', () => {
    const desktop = vi.fn();
    const nav = createPhoneNav({ area: () => {}, newChat: () => {}, project: () => {}, desktop });
    document.body.append(nav.head, nav.layer);
    nav.update({
      area: 'hub', counts: { inbox: 0, board: 0, changes: 0, apps: 0 }, projects: [{ id: 'p1', name: 'Shop' }], projectId: 'p1',
      hasApps: false, hasDevices: false, desktop: readDesktopMenu(DESKTOP, ['/hub']),
    });
    (document.querySelector('.rui-m-more') as HTMLButtonElement).click();
    const sheet = document.querySelector('[data-sheet="more"]')!;
    expect([...sheet.querySelectorAll('.rui-m-sheet__group')].map((g) => g.textContent)).toEqual(['Main', 'Settings']);
    expect([...sheet.querySelectorAll('[data-route]')].map((b) => b.getAttribute('data-route'))).toEqual(['/roadmap', '/system', '/brand-new']);
    expect(sheet.querySelector('[data-route="/system"] i.bx.bx-cog')).not.toBeNull();
    (sheet.querySelector('[data-route="/system"]') as HTMLButtonElement).click();
    expect(desktop).toHaveBeenCalledWith('/system');
  });
});
