/**
 * The phone's frame, after Orqestria Legal's mobile frame: a thin header with the project's name, and a
 * floating glass bar at the bottom with four areas around a raised main button.
 *
 * - The main button is the desktop sidebar's call to action: it shows the action picked for it and starts it;
 *   the small arrow on its edge opens the menu of actions (the pick is remembered on this phone).
 * - "More" opens a sheet with the areas that do not fit in the bar (changes, running apps, devices) and,
 *   under them, every page of the desktop's sidebar in its groups (desktopMenu.ts).
 * - The header's name opens the project sheet, as does the Projects action.
 *
 * The frame is built once per app and updated on every redraw, so an open sheet survives a refresh.
 */
import { m } from '@orqestria/i18n';
import type { DesktopGroup } from './desktopMenu.ts';
import { h } from './dom.ts';

export type PhoneArea = 'hub' | 'inbox' | 'board' | 'changes' | 'more' | 'devices';
export type MainAction = 'chat' | 'projects';

export interface PhoneNavState {
  area: PhoneArea;
  counts: { inbox: number; board: number; changes: number; apps: number };
  projects: Array<{ id: string; name: string }>;
  projectId: string;
  hasApps: boolean;
  hasDevices: boolean;
  /** The desktop's pages (desktopMenu.ts); empty until read. */
  desktop: DesktopGroup[];
}

export interface PhoneNavActions {
  area(area: PhoneArea): void;
  newChat(): void;
  project(id: string): void;
  /** Opens a desktop page by its route (`/system`). */
  desktop(route: string): void;
}

export interface PhoneNav {
  head: HTMLElement;
  /** Everything that floats over the page: scrim, sheets and the bar. */
  layer: HTMLElement;
  update(state: PhoneNavState): void;
}

const ACTION_KEY = 'orqestria.phone.mainAction';
const SHEET_MS = 380;
const ORDER: readonly MainAction[] = ['chat', 'projects'];

const NS = 'http://www.w3.org/2000/svg';
/** A line icon on a 24-unit grid; each entry is a path, or a circle as `c:x,y,r`. */
function glyph(parts: string[], className = ''): SVGSVGElement {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', `rui-m-icon ${className}`.trim());
  for (const part of parts) {
    if (part.startsWith('c:')) {
      const [cx, cy, r] = part.slice(2).split(',');
      const circle = document.createElementNS(NS, 'circle');
      circle.setAttribute('cx', cx!);
      circle.setAttribute('cy', cy!);
      circle.setAttribute('r', r!);
      svg.append(circle);
    } else {
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('d', part);
      svg.append(path);
    }
  }
  return svg;
}

const ICON = {
  hub: () => glyph(['M4 4h6v6H4z', 'M14 4h6v6h-6z', 'M4 14h6v6H4z', 'M14 14h6v6h-6z']),
  inbox: () => glyph(['M4 13l2.2-7.2A1 1 0 0 1 7.2 5h9.6a1 1 0 0 1 1 .8L20 13v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z', 'M4 13h4.5l1.5 2.5h4l1.5-2.5H20']),
  board: () => glyph(['M4 5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z', 'M9.5 4v16', 'M14.5 4v16']),
  more: () => glyph(['c:6,12,1.4', 'c:12,12,1.4', 'c:18,12,1.4'], 'rui-m-icon--fill'),
  close: () => glyph(['M6 6l12 12', 'M18 6L6 18']),
  chat: () => glyph(['M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9l-5 4z', 'M12 7.5v5', 'M9.5 10h5']),
  projects: () => glyph(['M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5z']),
  changes: () => glyph(['c:6,6,2', 'c:6,18,2', 'c:18,8,2', 'M6 8v8', 'M18 10c0 4-6 3-11 6.5']),
  apps: () => glyph(['M3 6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', 'M3 9h18', 'M10 14l2 2 4-4']),
  devices: () => glyph(['M7 4a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2z', 'M11 18.5h2']),
  check: () => glyph(['M5 12.5l4.5 4.5L19 7.5'], 'rui-m-check'),
  up: () => glyph(['M7 14l5-5 5 5']),
  down: () => glyph(['M8 10l4 4 4-4'], 'rui-m-head__chevron'),
};

const ACTION: Record<MainAction, { icon: () => SVGSVGElement; label: () => string }> = {
  chat: { icon: ICON.chat, label: () => m.hub_history_new_chat() },
  projects: { icon: ICON.projects, label: () => m.shell_nav_projects() },
};

function remembered(): MainAction {
  try {
    return localStorage.getItem(ACTION_KEY) === 'chat' ? 'chat' : 'projects';
  } catch {
    return 'projects';
  }
}

function remember(action: MainAction): void {
  try { localStorage.setItem(ACTION_KEY, action); } catch { /* storage unavailable: Projects leads next time */ }
}

const buzz = () => { try { navigator.vibrate?.(8); } catch { /* not supported */ } };

/** Two letters of a project's name, for its folder mark. */
function monogram(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean); // i18n-ignore: whitespace split of a name
  const letters = words.length > 1 ? `${words[0]![0]}${words[1]![0]}` : (words[0] ?? '').slice(0, 2);
  return letters.toUpperCase();
}

export function createPhoneNav(on: PhoneNavActions): PhoneNav {
  let state: PhoneNavState = { area: 'hub', counts: { inbox: 0, board: 0, changes: 0, apps: 0 }, projects: [], projectId: '', hasApps: false, hasDevices: false, desktop: [] };
  let action = remembered();

  // ---- header: the project's name ----
  const placeName = h('span', { class: 'rui-m-head__name' });
  const place = h('button', { type: 'button', class: 'rui-m-head__place', 'aria-haspopup': 'dialog' }, placeName, ICON.down());
  place.addEventListener('click', () => openSheet('projects', place));
  const head = h('header', { class: 'rui-m-head' }, place);

  // ---- bar ----
  const badge = () => h('span', { class: 'rui-m-badge', hidden: true });
  const tab = (area: PhoneArea, icon: () => SVGSVGElement, label: string) => {
    const count = badge();
    const b = h('button', { type: 'button', class: 'rui-m-tab', 'data-tab': area },
      h('span', { class: 'rui-m-tab__icon' }, icon(), count), h('span', { class: 'rui-m-tab__label' }, label));
    b.addEventListener('click', () => { closeSheets(false); on.area(area); });
    return { b, count };
  };
  const hub = tab('hub', ICON.hub, m.phone_tab_hub());
  const inbox = tab('inbox', ICON.inbox, m.remote_ui_tab_inbox());
  const board = tab('board', ICON.board, m.remote_ui_tab_board());

  const mainIcon = h('span', { class: 'rui-m-main__icon' });
  const main = h('button', { type: 'button', class: 'rui-m-main' }, h('span', { class: 'rui-m-main__ring', 'aria-hidden': 'true' }), mainIcon);
  main.addEventListener('click', () => { buzz(); run(action); });
  const pick = h('button', { type: 'button', class: 'rui-m-main-pick', 'aria-label': m.phone_main_action_menu(), title: m.phone_main_action_menu(), 'aria-haspopup': 'dialog', 'aria-expanded': 'false' }, ICON.up());
  pick.addEventListener('click', () => (openName === 'actions' ? closeSheets() : openSheet('actions', pick)));
  const mainWrap = h('div', { class: 'rui-m-main-wrap' }, main, pick);

  const moreDot = h('span', { class: 'rui-m-more__dot', hidden: true });
  const more = h('button', { type: 'button', class: 'rui-m-tab rui-m-more', 'aria-haspopup': 'dialog', 'aria-expanded': 'false' },
    h('span', { class: 'rui-m-tab__icon' }, ICON.more(), ICON.close(), moreDot), h('span', { class: 'rui-m-tab__label' }, m.phone_tab_more()));
  more.addEventListener('click', () => (openName === 'more' ? closeSheets() : openSheet('more', more)));

  const lens = h('span', { class: 'rui-m-lens', 'aria-hidden': 'true' });
  const bar = h('nav', { class: 'rui-m-bar', 'aria-label': m.phone_nav_label() }, lens, hub.b, inbox.b, mainWrap, board.b, more);

  // ---- sheets ----
  const scrim = h('div', { class: 'rui-m-scrim', hidden: true });
  scrim.addEventListener('click', () => closeSheets());
  const sheet = (name: string, label: string) => h('div', { class: 'rui-m-sheet', 'data-sheet': name, role: 'dialog', 'aria-label': label, hidden: true });
  const sheets = {
    more: sheet('more', m.phone_tab_more()),
    actions: sheet('actions', m.phone_main_action_menu()),
    projects: sheet('projects', m.shell_nav_projects()),
  };
  type SheetName = keyof typeof sheets;
  const grabber = () => h('span', { class: 'rui-m-grabber', 'aria-hidden': 'true' });

  const tile = (area: PhoneArea, icon: () => SVGSVGElement, label: string, count: number) => {
    const b = h('button', { type: 'button', class: 'rui-m-tile', 'data-tab': area },
      h('span', { class: 'rui-m-tile__icon' }, icon(), count > 0 ? h('span', { class: 'rui-m-badge' }, String(count)) : null),
      h('span', { class: 'rui-m-tile__label' }, label));
    b.addEventListener('click', () => { closeSheets(false); on.area(area); });
    return b;
  };
  const desktopTile = (item: DesktopGroup['items'][number]) => {
    const b = h('button', { type: 'button', class: 'rui-m-tile', 'data-route': item.route },
      h('span', { class: 'rui-m-tile__icon' }, h('i', { class: `bx ${item.icon}`, 'aria-hidden': 'true' })),
      h('span', { class: 'rui-m-tile__label' }, item.label));
    b.addEventListener('click', () => { closeSheets(false); on.desktop(item.route); });
    return b;
  };
  const drawMore = () => {
    sheets.more.replaceChildren(grabber(), h('div', { class: 'rui-m-grid' },
      tile('changes', ICON.changes, m.remote_ui_tab_changes(), state.counts.changes),
      state.hasApps ? tile('more', ICON.apps, m.phone_apps_title(), state.counts.apps) : null,
      state.hasDevices ? tile('devices', ICON.devices, m.phone_devices_title(), 0) : null),
    ...state.desktop.flatMap((group) => [
      h('p', { class: 'rui-m-sheet__group' }, group.label),
      h('div', { class: 'rui-m-grid' }, ...group.items.map(desktopTile)),
    ]));
  };
  const row = (attrs: Record<string, string>, mark: Node, label: string, checked: boolean, run: () => void) => {
    const b = h('button', { type: 'button', class: 'rui-m-row', ...attrs }, mark, h('span', { class: 'rui-m-row__name' }, label), checked ? ICON.check() : null);
    b.addEventListener('click', run);
    return b;
  };
  const drawActions = () => {
    sheets.actions.replaceChildren(grabber(), ...ORDER.map((a) => row(
      { 'data-action': a, role: 'menuitemradio', 'aria-checked': String(a === action) },
      h('span', { class: 'rui-m-row__plain' }, ACTION[a].icon()), ACTION[a].label(), a === action,
      () => { action = a; remember(a); drawMain(); closeSheets(false); run(a); })));
  };
  const drawProjects = () => {
    sheets.projects.replaceChildren(grabber(), h('p', { class: 'rui-m-sheet__title' }, m.shell_nav_projects()), ...state.projects.map((p) => row(
      { 'data-project': p.id, ...(p.id === state.projectId ? { 'aria-current': 'true' } : {}) },
      h('span', { class: 'rui-m-folder', 'aria-hidden': 'true' }, monogram(p.name)), p.name, p.id === state.projectId,
      () => { closeSheets(false); if (p.id !== state.projectId) on.project(p.id); })));
  };
  const drawers: Record<SheetName, () => void> = { more: drawMore, actions: drawActions, projects: drawProjects };

  const closeTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
  const hideLater = (el: HTMLElement) => {
    clearTimeout(closeTimers.get(el));
    closeTimers.set(el, setTimeout(() => { el.hidden = true; closeTimers.delete(el); }, SHEET_MS));
  };
  let openName: SheetName | null = null;
  let opener: HTMLElement | null = null;
  function openSheet(name: SheetName, from: HTMLElement): void {
    closeSheets(false);
    drawers[name]();
    const s = sheets[name];
    clearTimeout(closeTimers.get(s));
    clearTimeout(closeTimers.get(scrim));
    openName = name;
    s.hidden = false;
    scrim.hidden = false;
    opener = from;
    from.setAttribute('aria-expanded', 'true');
    requestAnimationFrame(() => { s.dataset.open = ''; scrim.dataset.open = ''; });
    s.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
  }
  function closeSheets(restoreFocus = true): void {
    if (!openName) return;
    openName = null;
    for (const s of Object.values(sheets)) {
      if (s.hidden) continue;
      delete s.dataset.open;
      hideLater(s);
    }
    delete scrim.dataset.open;
    hideLater(scrim);
    for (const b of [more, pick, place]) b.setAttribute('aria-expanded', 'false');
    if (restoreFocus) opener?.focus({ preventScroll: true });
    opener = null;
  }
  // Pulled down, a sheet closes.
  for (const s of Object.values(sheets)) {
    let y0: number | null = null;
    s.addEventListener('pointerdown', (e) => { if (s.scrollTop <= 0) y0 = e.clientY; });
    s.addEventListener('pointermove', (e) => { if (y0 !== null) s.style.setProperty('--pull', `${Math.max(0, e.clientY - y0)}px`); });
    const end = (e: PointerEvent) => {
      if (y0 === null) return;
      const dy = e.clientY - y0;
      y0 = null;
      s.style.removeProperty('--pull');
      if (dy > 80) closeSheets();
    };
    s.addEventListener('pointerup', end);
    s.addEventListener('pointercancel', end);
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheets(); });

  function run(a: MainAction): void {
    if (a === 'projects') openSheet('projects', main);
    else { closeSheets(false); on.newChat(); }
  }
  function drawMain(): void {
    mainIcon.replaceChildren(ACTION[action].icon());
    main.setAttribute('aria-label', ACTION[action].label());
    main.title = ACTION[action].label();
  }

  const setCount = (el: HTMLElement, n: number) => {
    el.textContent = n > 0 ? String(n) : '';
    el.hidden = n <= 0;
  };
  const placeLens = () => {
    const current = [hub.b, inbox.b, board.b, more].find((b) => b.hasAttribute('aria-current') || b.hasAttribute('data-active'));
    bar.toggleAttribute('data-has-active', Boolean(current));
    if (!current) return;
    lens.style.setProperty('--x', `${current.offsetLeft}px`);
    lens.style.setProperty('--w', `${current.offsetWidth}px`);
  };
  window.addEventListener('resize', placeLens);

  drawMain();
  const layer = h('div', { class: 'rui-m-chrome' }, scrim, sheets.more, sheets.actions, sheets.projects, bar);

  return {
    head,
    layer,
    update(next) {
      state = next;
      const name = next.projects.find((p) => p.id === next.projectId)?.name ?? '';
      placeName.textContent = name;
      place.hidden = !name;
      for (const t of [hub, inbox, board]) {
        if (t.b.dataset.tab === next.area) t.b.setAttribute('aria-current', 'page');
        else t.b.removeAttribute('aria-current');
      }
      more.toggleAttribute('data-active', next.area === 'changes' || next.area === 'more' || next.area === 'devices');
      setCount(inbox.count, next.counts.inbox);
      setCount(board.count, next.counts.board);
      moreDot.hidden = next.counts.changes + next.counts.apps === 0;
      drawMore();
      if (openName && openName !== 'more') drawers[openName]();
      placeLens();
      requestAnimationFrame(placeLens);
    },
  };
}
