/**
 * Collapsible sidebar, as in ContentTrail (public/webadmin/js/app.js .vertical-menu-btn,
 * body[data-sidebar-size="sm"]): the menu button in the sidebar header shrinks it to a 70px
 * icon rail, the one in the topbar opens it again, and a hovered or focused item shows its
 * label. Additions: the choice is remembered, and focus moves to the button that stays visible.
 */
import { getLocale } from '@orqestria/i18n';

const KEY = 'orqestria.sidebar';

function remembered(): boolean {
  try {
    return localStorage.getItem(KEY) === 'collapsed';
  } catch {
    return false;
  }
}

function remember(collapsed: boolean): void {
  try {
    if (collapsed) localStorage.setItem(KEY, 'collapsed');
    else localStorage.removeItem(KEY);
  } catch {
    // storage unavailable: the sidebar opens expanded next time
  }
}

export function isSidebarCollapsed(app: HTMLElement): boolean {
  return app.dataset.sidebarSize === 'sm';
}

const GROUPS_KEY = 'orqestria.nav.groups';

function rememberedGroups(): Record<string, boolean> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(GROUPS_KEY) ?? '{}');
    return saved && typeof saved === 'object' ? (saved as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

function rememberGroups(open: Record<string, boolean>): void {
  try {
    localStorage.setItem(GROUPS_KEY, JSON.stringify(open));
  } catch {
    // storage unavailable: the groups open as on the first start next time
  }
}

/**
 * Menu groups that fold up, as in ContentTrail's sidebar (resources/views/templates/webadmin/
 * layouts/sidebar.blade.php, toggleContentMenu and the rest): a click on the group title shows or
 * hides its items, the chevron turns, and the choice is remembered. The markup holds the first
 * start (only Main open). Addition: when a page in a closed group opens, from the search or a
 * link, its group opens so the current page stays visible.
 */
export function initNavGroups(nav: HTMLElement): void {
  const groups = Array.from(nav.querySelectorAll<HTMLElement>('[data-nav-group]'));
  const toggleOf = (group: HTMLElement) => group.querySelector<HTMLButtonElement>('.cai-nav__title')!;
  const isOpen = (group: HTMLElement) => toggleOf(group).getAttribute('aria-expanded') === 'true';
  const save = () => rememberGroups(Object.fromEntries(groups.map((g) => [g.dataset.navGroup!, isOpen(g)])));
  const saved = rememberedGroups();
  for (const group of groups) {
    const toggle = toggleOf(group);
    const open = saved[group.dataset.navGroup!];
    if (typeof open === 'boolean') toggle.setAttribute('aria-expanded', String(open));
    toggle.addEventListener('click', () => {
      toggle.setAttribute('aria-expanded', String(!isOpen(group)));
      save();
    });
  }
  new MutationObserver((records) => {
    for (const record of records) {
      const link = record.target as HTMLElement;
      if (record.oldValue === 'page' || link.getAttribute('aria-current') !== 'page') continue;
      const group = groups.find((g) => g.contains(link));
      if (group && !isOpen(group)) {
        toggleOf(group).setAttribute('aria-expanded', 'true');
        save();
      }
    }
  }).observe(nav, { subtree: true, attributeFilter: ['aria-current'], attributeOldValue: true });
}

export function initSidebarToggle(app: HTMLElement): void {
  // The menu groups fold up too.
  const nav = app.querySelector<HTMLElement>('.cai-nav');
  if (nav) initNavGroups(nav);
  const buttons = Array.from(app.querySelectorAll<HTMLButtonElement>('[data-sidebar-toggle]'));
  const narrow = window.matchMedia('(max-width: 760px)');
  const sidebar = app.querySelector<HTMLElement>('#cai-sidebar');
  const restoreToggleFocus = () => buttons.find((button) => !sidebar?.contains(button))?.focus();
  const apply = (collapsed: boolean) => {
    if (collapsed) app.dataset.sidebarSize = 'sm';
    else delete app.dataset.sidebarSize;
    for (const button of buttons) button.setAttribute('aria-expanded', String(!collapsed));
  };
  // A small screen uses the same buttons as a drawer. Do not overwrite the desktop preference.
  apply(narrow.matches || remembered());
  narrow.addEventListener('change', () => {
    const focusWasInside = sidebar?.contains(document.activeElement);
    apply(narrow.matches || remembered());
    if (focusWasInside && isSidebarCollapsed(app)) restoreToggleFocus();
  });
  const closeNarrow = () => {
    if (!narrow.matches || isSidebarCollapsed(app)) return;
    apply(true); restoreToggleFocus();
  };
  app.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeNarrow(); });
  app.addEventListener('click', (event) => {
    const element = event.target instanceof Element ? event.target : null;
    if (!element || element.closest('[data-sidebar-toggle]')) return;
    if (!sidebar?.contains(element) || element.closest('a[href]')) closeNarrow();
  });
  app.addEventListener('focusin', (event) => {
    if (narrow.matches && !isSidebarCollapsed(app) && event.target instanceof Node && !sidebar?.contains(event.target)) apply(true);
  });
  for (const button of buttons) {
    button.addEventListener('click', () => {
      const collapsed = !isSidebarCollapsed(app);
      // Animate only what the user asked for, not the remembered state applied on load.
      app.classList.add('has-sidebar-motion');
      apply(collapsed);
      if (!narrow.matches) remember(collapsed);
      // The pressed button is hidden in the new state; keep keyboard focus on the visible one.
      buttons.find((b) => b !== button)?.focus();
    });
  }
}

/**
 * A count on a menu item, as ContentTrail's sidebar counts (sidebar.blade.php 353-363): a pill
 * at the item's right edge. `label` says what is counted, in the tooltip and to screen readers
 * ("Task Manager 2 blocked"); 0 removes the pill.
 */
export function setNavBadge(link: HTMLElement, count: number, label: string, tone: 'red' | 'blue' = 'red'): void {
  // One pill per tone: the Agent Hub shows what is in progress in blue, then what waits for the person in red.
  let badge = link.querySelector<HTMLElement>(`.cai-nav__badge[data-tone="${tone}"]`);
  if (count <= 0) {
    badge?.remove();
    return;
  }
  if (!badge) {
    badge = document.createElement('span');
    badge.className = 'cai-nav__badge';
    badge.dataset.tone = tone;
    const red = link.querySelector('.cai-nav__badge[data-tone="red"]');
    if (tone === 'blue' && red) link.insertBefore(badge, red);
    else link.appendChild(badge);
  }
  const spoken = document.createElement('span');
  spoken.className = 'visually-hidden';
  spoken.textContent = ` ${label}`;
  badge.replaceChildren(String(count), spoken);
  badge.title = `${count} ${label}`;
}

/**
 * A completion percentage on the right edge of a sidebar menu item (e.g. Roadmap 32%), in compact
 * tabular typography. Passing null or undefined removes the indicator.
 */
export function setNavPercent(link: HTMLElement, percent: number | null | undefined, label: string): void {
  let pct = link.querySelector<HTMLElement>('.cai-nav__pct');
  if (percent === null || percent === undefined || !Number.isFinite(percent)) {
    pct?.remove();
    return;
  }
  const value = Math.max(0, Math.min(100, Math.floor(percent)));
  const formatted = new Intl.NumberFormat(getLocale(), { style: 'percent', maximumFractionDigits: 0 }).format(value / 100);
  if (!pct) {
    pct = document.createElement('span');
    pct.className = 'cai-nav__pct';
    link.appendChild(pct);
  }
  const spoken = document.createElement('span');
  spoken.className = 'visually-hidden';
  spoken.textContent = ` ${label}`;
  pct.replaceChildren(formatted, spoken);
  pct.title = `${label}: ${formatted}`;
}
