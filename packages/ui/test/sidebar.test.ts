import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initNavGroups, initSidebarToggle, isSidebarCollapsed, setNavBadge, setNavPercent } from '../app/sidebar';
import indexHtml from '../app/index.html?raw';

const sidebarCss = readFileSync(join(import.meta.dirname, '..', 'src', 'sidebar.css'), 'utf8');

function shell(): { app: HTMLElement; collapse: HTMLButtonElement; expand: HTMLButtonElement } {
  const app = document.createElement('div');
  app.className = 'cai-app';
  app.innerHTML = `
    <aside id="cai-sidebar"><button type="button" id="collapse" data-sidebar-toggle>Collapse</button></aside>
    <main><button type="button" id="expand" data-sidebar-toggle>Expand</button></main>`;
  document.body.appendChild(app);
  return {
    app,
    collapse: app.querySelector<HTMLButtonElement>('#collapse')!,
    expand: app.querySelector<HTMLButtonElement>('#expand')!,
  };
}

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('Sidebar toggle', () => {
  it('uses a closed drawer on narrow screens, restores desktop preference and closes with Escape', () => {
    let matches = true; let changed!: () => void;
    vi.spyOn(window, 'matchMedia').mockImplementation(() => ({ get matches() { return matches; }, addEventListener: (_name: string, fn: () => void) => { changed = fn; } }) as unknown as MediaQueryList);
    const { app, collapse, expand } = shell(); initSidebarToggle(app);
    expect(isSidebarCollapsed(app)).toBe(true); expect(expand.getAttribute('aria-expanded')).toBe('false');
    expand.click(); expect(isSidebarCollapsed(app)).toBe(false); expect(document.activeElement).toBe(collapse);
    app.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(isSidebarCollapsed(app)).toBe(true); expect(document.activeElement).toBe(expand);
    expect(localStorage.getItem('orqestria.sidebar')).toBeNull();
    matches = false; changed(); expect(isSidebarCollapsed(app)).toBe(false);
  });
  it('starts expanded and collapses to the icon rail', () => {
    const { app, collapse } = shell();
    initSidebarToggle(app);
    expect(isSidebarCollapsed(app)).toBe(false);
    collapse.click();
    expect(app.dataset.sidebarSize).toBe('sm');
    expect(app.classList.contains('has-sidebar-motion')).toBe(true);
  });

  it('moves focus to the button that stays visible', () => {
    const { app, collapse, expand } = shell();
    initSidebarToggle(app);
    collapse.click();
    expect(document.activeElement).toBe(expand);
    expand.click();
    expect(isSidebarCollapsed(app)).toBe(false);
    expect(document.activeElement).toBe(collapse);
  });

  it('remembers the choice without animating it on load', () => {
    const first = shell();
    initSidebarToggle(first.app);
    first.collapse.click();
    first.app.remove();

    const second = shell();
    initSidebarToggle(second.app);
    expect(isSidebarCollapsed(second.app)).toBe(true);
    expect(second.app.classList.contains('has-sidebar-motion')).toBe(false);
    second.expand.click();
    expect(localStorage.getItem('orqestria.sidebar')).toBeNull();
  });
});

describe('Sidebar menu groups (ContentTrail)', () => {
  // The real sidebar menu, so the first start is checked as it ships.
  const markup = indexHtml.match(/<nav aria-label="Main"[^>]*>[\s\S]*?<\/nav>/)![0];
  const menu = () => {
    const holder = document.createElement('div');
    holder.innerHTML = markup;
    document.body.appendChild(holder);
    const nav = holder.querySelector<HTMLElement>('.cai-nav')!;
    initNavGroups(nav);
    const title = (name: string) => [...nav.querySelectorAll<HTMLButtonElement>('.cai-nav__title')].find((b) => b.textContent === name)!;
    const open = () => [...nav.querySelectorAll<HTMLButtonElement>('.cai-nav__title')].filter((b) => b.getAttribute('aria-expanded') === 'true').map((b) => b.textContent);
    return { holder, nav, title, open };
  };
  const flush = () => new Promise((resolve) => setTimeout(resolve));

  it('opens recurring tasks from beside New task, without a separate sidebar entry', () => {
    const shell = document.createElement('div');
    shell.innerHTML = indexHtml.match(/<body>([\s\S]*?)<\/body>/)![1]!;
    expect(shell.querySelector('.cai-sidebar a[href="#/scheduled"]')).toBeNull();
    const link = shell.querySelector<HTMLAnchorElement>('.cai-page-header__actions a[href="#/scheduled"]');
    expect(link).not.toBeNull();
    expect(link!.querySelector('[data-i18n="schedule_title"]')).not.toBeNull();
    expect(link!.nextElementSibling?.id).toBe('new-item');
    expect(link!.classList.contains('cai-button--dark')).toBe(false);
  });

  it('scrolls the menu inside the sidebar when it is taller than the window', () => {
    expect(sidebarCss).toMatch(/\.cai-sidebar > nav \{[^}]*flex: 1[^}]*min-height: 0[^}]*overflow-y: auto/);
  });

  it('keeps the bars above the topbar in view with it while the page scrolls', () => {
    document.body.innerHTML = indexHtml.match(/<body>([\s\S]*?)<\/body>/)![1]!;
    const masthead = document.querySelector('main.cai-main > .cai-masthead');
    expect(masthead?.parentElement?.firstElementChild).toBe(masthead);
    expect(masthead?.querySelector(':scope > .cai-topbar')).not.toBeNull();
    expect(sidebarCss).toMatch(/\.cai-masthead \{[^}]*position: sticky;[^}]*top: 0;/);
    // The bars' own margins stay inside, so they never push the page down by a scroll's worth.
    expect(sidebarCss).toMatch(/\.cai-masthead \{[^}]*display: flow-root;/);
    expect(sidebarCss).not.toMatch(/\.cai-topbar \{[^}]*position: sticky/);
  });

  it('lets the Mac window\'s frosted glass show through the sidebar', () => {
    expect(sidebarCss).toMatch(/:root\[data-window="mac"\],\s*:root\[data-window="mac"\] body,\s*:root\[data-window="mac"\] \.cai-app \{[^}]*background: transparent/);
    expect(sidebarCss).toMatch(/:root\[data-window="mac"\] \.cai-sidebar \{[^}]*background: linear-gradient\(165deg, rgb\(238 242 255 \/ 26%\) 0%, rgb\(237 233 254 \/ 16%\) 52%, rgb\(245 243 255 \/ 24%\) 100%\)/);
    expect(sidebarCss).toMatch(/:root\[data-window="mac"\] \.cai-sidebar \{[^}]*--cai-nav-text: #1e293b/);
    expect(sidebarCss).toMatch(/:root\[data-window="mac"\] \.project-switcher__button \{[^}]*background: rgb\(255 255 255 \/ 32%\)/);
    expect(sidebarCss).toMatch(/:root\[data-window="mac"\] \.cai-nav a\[aria-current="page"\] \{[^}]*background: rgb\(255 255 255 \/ 34%\)/);
    expect(sidebarCss).not.toMatch(/prefers-color-scheme:\s*dark/);
  });

  it('shows in the folded sidebar only the groups that are open', () => {
    expect(sidebarCss).toMatch(/\.cai-app\[data-sidebar-size="sm"\] \.cai-nav__group:has\(> \.cai-nav__title\[aria-expanded="false"\]\) \{[^}]*display: none/);
    expect(sidebarCss).not.toMatch(/\.cai-app\[data-sidebar-size="sm"\] \.cai-nav__title \+ \.cai-nav__items \{[^}]*display: block/);
  });

  it('opens only Main on the first start, each title naming the items it folds', () => {
    const { nav, open } = menu();
    expect(open()).toEqual(['Main']);
    for (const title of nav.querySelectorAll('.cai-nav__title')) {
      expect(document.getElementById(title.getAttribute('aria-controls')!)?.tagName).toBe('UL');
    }
  });

  it('lists Workflows in Settings, after the skill library, then Telegram and System', () => {
    const { nav } = menu();
    expect([...nav.querySelectorAll('#nav-group-settings a')].map((a) => [a.id, a.getAttribute('href'), a.textContent])).toEqual([
      ['nav-dashboard', '#/dashboard', 'Dashboard'],
      ['nav-security', '#/security', 'Security settings'],
      ['nav-team', '#/team', 'AI team'],
      ['nav-catalog', '#/catalog', 'Extension catalog'],
      ['nav-skills', '#/skills', 'Skill library'],
      ['nav-workflows', '#/workflows', 'Workflows'],
      ['nav-telegram', '#/telegram', 'Telegram'],
      ['nav-external-agents', '#/external-agents', 'External agents'],
      ['nav-remote', '#/remote', 'Remote Control'],
      ['nav-system', '#/system', 'System'],
    ]);
    expect(nav.querySelector('#nav-workflows i')!.className).toBe('bx bx-git-repo-forked');
  });

  it('lists the Roadmap right under the Task Manager', () => {
    const { nav } = menu();
    const roadmap = nav.querySelector<HTMLAnchorElement>('#nav-roadmap')!;
    expect(roadmap.getAttribute('href')).toBe('#/roadmap');
    expect(roadmap.querySelector('.bx-sitemap')).not.toBeNull();
    expect(roadmap.textContent).toBe('Roadmap');
    expect(roadmap.closest('li')!.previousElementSibling!.querySelector('a')!.id).toBe('nav-board');
  });

  it('lists Git in Project, in the same three groups', () => {
    const { nav } = menu();
    expect([...nav.querySelectorAll<HTMLElement>('.cai-nav__group')].map((g) => g.dataset.navGroup)).toEqual(['main', 'project', 'settings']);
    const git = nav.querySelector<HTMLAnchorElement>('#nav-git')!;
    expect(git.getAttribute('href')).toBe('#/git');
    expect(git.querySelector('.bx-git-branch')).not.toBeNull();
    expect(git.textContent).toBe('Version Control');
    expect([...nav.querySelectorAll('#nav-group-main a')].map((a) => a.id)).toEqual(['nav-hub', 'nav-board', 'nav-roadmap', 'nav-archive']);
    expect([...nav.querySelectorAll('#nav-group-project a')].map((a) => a.id)).toEqual([
      'nav-git',
      'nav-knowledge',
      'nav-project-skills',
      'nav-project-security',
      'nav-project-status',
      'nav-project-telegram',
      'nav-errors',
      'nav-integrations',
      'nav-publish',
    ]);
    const security = nav.querySelector<HTMLAnchorElement>('#nav-project-security')!;
    expect(security.getAttribute('href')).toBe('#/project-security');
    expect(security.textContent).toBe('Security');
    const publish = nav.querySelector<HTMLAnchorElement>('#nav-publish')!;
    expect(publish.getAttribute('href')).toBe('#/publish');
    expect(publish.querySelector('.bx-rocket')).not.toBeNull();
    expect(publish.textContent).toBe('Publish');
  });

  it('folds and unfolds a group and remembers it', () => {
    const first = menu();
    first.title('Settings').click();
    first.title('Main').click();
    expect(first.open()).toEqual(['Settings']);
    first.holder.remove();

    expect(menu().open()).toEqual(['Settings']);
  });

  it('opens the group of a page that opens while it is folded, but not on a repeat of the same page', async () => {
    const { nav, title, open } = menu();
    title('Main').click();
    // The Agent Hub is the current page in the markup: setting it again is a repeat.
    nav.querySelector('#nav-hub')!.setAttribute('aria-current', 'page');
    await flush();
    expect(open()).toEqual([]);

    nav.querySelector('#nav-hub')!.removeAttribute('aria-current');
    nav.querySelector('#nav-system')!.setAttribute('aria-current', 'page');
    await flush();
    expect(open()).toEqual(['Settings']);
    expect(JSON.parse(localStorage.getItem('orqestria.nav.groups')!)).toEqual({ main: false, project: false, settings: true });
  });
});

describe('Menu item counts (ContentTrail)', () => {
  it('puts a count at the right of a menu item, updates it, and removes it at 0', () => {
    const link = document.createElement('a');
    link.innerHTML = '<i class="bx bx-columns"></i><span>Board</span>';
    setNavBadge(link, 1, 'blocked');
    const badge = () => link.querySelector<HTMLElement>('.cai-nav__badge');
    expect(badge()?.textContent).toBe('1 blocked');
    expect(badge()?.firstChild?.textContent).toBe('1');
    expect(badge()?.title).toBe('1 blocked');
    setNavBadge(link, 3, 'blocked');
    expect(link.querySelectorAll('.cai-nav__badge')).toHaveLength(1);
    expect(badge()?.title).toBe('3 blocked');
    setNavBadge(link, 0, 'blocked');
    expect(badge()).toBeNull();
    expect(link.textContent).toBe('Board');
  });

  it('shows a blue count before the red one, each on its own', () => {
    const link = document.createElement('a');
    link.innerHTML = '<i class="bx bx-bot"></i><span>Agent Hub</span>';
    setNavBadge(link, 2, 'waiting for you');
    setNavBadge(link, 3, 'in progress', 'blue');
    const pills = () => [...link.querySelectorAll<HTMLElement>('.cai-nav__badge')].map((b) => `${b.dataset.tone} ${b.title}`);
    expect(pills()).toEqual(['blue 3 in progress', 'red 2 waiting for you']);
    setNavBadge(link, 0, 'waiting for you');
    expect(pills()).toEqual(['blue 3 in progress']);
  });

  it('shows a percentage in small typography at the right of the Roadmap menu item and removes it when null', () => {
    const link = document.createElement('a');
    link.innerHTML = '<i class="bx bx-sitemap"></i><span>Roadmap</span>';
    setNavPercent(link, 32, 'Progress');
    const pct = () => link.querySelector<HTMLElement>('.cai-nav__pct');
    expect(pct()?.firstChild?.textContent).toBe('32%');
    expect(pct()?.title).toBe('Progress: 32%');
    setNavPercent(link, 0, 'Progress');
    expect(pct()?.firstChild?.textContent).toBe('0%');
    setNavPercent(link, null, 'Progress');
    expect(pct()).toBeNull();
    expect(link.textContent).toBe('Roadmap');
  });
});
