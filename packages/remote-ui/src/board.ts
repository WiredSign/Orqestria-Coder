/**
 * The board on a phone: its columns ordered by what needs a person (needs you, running, up next,
 * done), one column on screen at a time, swiped or picked from the strip above. It opens where a
 * person is needed; a card opens the desktop's own task page (`#/board/item/<id>`) when the app can
 * show desktop pages, so its details, blocks and approvals read exactly as on the computer.
 */
import { m } from '@orqestria/i18n';

export type BoardColumn = 'attention' | 'running' | 'next' | 'done';
type Card = Record<string, unknown>;

const ORDER: readonly BoardColumn[] = ['attention', 'running', 'next', 'done'];
const ATTENTION = new Set(['blocked', 'waiting_approval', 'failed', 'paused']);
const STATE_TEXT: Record<string, () => string> = {
  blocked: () => m.board_state_blocked(),
  waiting_approval: () => m.board_state_waiting_approval(),
  failed: () => m.board_state_failed(),
  paused: () => m.board_state_paused(),
};
const COLUMN_TEXT: Record<BoardColumn, () => string> = {
  attention: () => m.phone_board_needs_you(),
  running: () => m.board_state_running(),
  next: () => m.phone_board_up_next(),
  done: () => m.board_state_done(),
};

/** The column a card belongs in; null for work that is gone (cancelled). */
export function boardColumn(card: Card): BoardColumn | null {
  const state = String(card.state ?? '');
  if (ATTENTION.has(state) || card.reviewPending === true) return 'attention';
  if (state === 'running' || state === 'validating') return 'running';
  if (state === 'ready' || state === 'backlog') return 'next';
  if (state === 'done') return 'done';
  return null;
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: Array<Node | string | null>): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  for (const child of children) if (child !== null) node.append(child);
  return node;
}

const icon = (name: string) => h('i', { class: `bx ${name}`, 'aria-hidden': 'true' }); // i18n-ignore: icon class

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?';
}

function cardView(card: Card, column: BoardColumn, open: ((id: string) => void) | null): HTMLElement {
  const id = String(card.id ?? '');
  const state = String(card.state ?? '');
  const lead = card.lead as { name?: string } | null | undefined;
  const progress = card.progress as { done?: number; total?: number } | null | undefined;
  const priority = String(card.priority ?? '');
  const comments = Number(card.commentCount ?? 0);

  const flag = column === 'attention'
    ? h('span', { class: 'rui-board__flag' }, card.reviewPending === true && !STATE_TEXT[state] ? m.board_state_review() : (STATE_TEXT[state]?.() ?? state))
    : null;
  const bar = progress && Number(progress.total) > 0
    ? h('div', { class: 'rui-board__progress' },
      h('span', { class: 'rui-board__track' }, h('span', { class: 'rui-board__fill', style: `width:${Math.round((Number(progress.done) / Number(progress.total)) * 100)}%` })),
      h('span', { class: 'rui-board__steps' }, `${Number(progress.done)}/${Number(progress.total)}`))
    : null;
  const urgent = priority === 'urgent' || priority === 'high'
    ? h('span', { class: `rui-board__prio is-${priority}` }, priority === 'urgent' ? m.board_priority_urgent() : m.board_priority_high())
    : null;
  const meta = h('div', { class: 'rui-board__meta' },
    lead?.name ? h('span', { class: 'rui-board__lead' }, h('span', { class: 'rui-board__avatar', 'aria-hidden': 'true' }, initials(lead.name)), lead.name) : null,
    urgent,
    comments > 0 ? h('span', { class: 'rui-board__comments', 'aria-label': `${comments} ${m.board_comments()}` }, icon('bx-message-rounded'), String(comments)) : null);

  const body = [flag, h('span', { class: 'rui-board__title' }, String(card.title ?? id)), bar, meta.childElementCount ? meta : null];
  if (!open) return h('article', { class: 'rui-board__card', 'data-card': id }, ...body);
  const button = h('button', { type: 'button', class: 'rui-board__card', 'data-card': id }, ...body);
  button.addEventListener('click', () => open(id));
  return button;
}

export interface BoardOptions {
  /** The column the person last looked at; a column with no cards falls back to the first that has some. */
  selected: BoardColumn | null;
  onSelect(column: BoardColumn): void;
  /** Opens a card's task page; null where the app cannot show desktop pages. */
  open: ((id: string) => void) | null;
}

export function renderBoard(cards: readonly Card[], options: BoardOptions): HTMLElement {
  const groups = new Map<BoardColumn, Card[]>();
  for (const card of cards) {
    const column = boardColumn(card);
    if (column) groups.set(column, [...(groups.get(column) ?? []), card]);
  }
  const columns = ORDER.filter((c) => groups.has(c));
  const shown = options.selected && columns.includes(options.selected) ? options.selected : columns[0]!;

  const strip = h('div', { class: 'rui-board__tabs', role: 'tablist', 'aria-label': m.phone_board_columns() });
  const track = h('div', { class: 'rui-board__columns' });
  const tabs = new Map<BoardColumn, HTMLButtonElement>();

  const mark = (column: BoardColumn) => {
    for (const [c, tab] of tabs) {
      tab.setAttribute('aria-selected', String(c === column));
      tab.classList.toggle('is-active', c === column);
    }
  };
  const show = (column: BoardColumn, smooth: boolean) => {
    const target = track.querySelector<HTMLElement>(`[data-column="${column}"]`);
    if (target) track.scrollTo?.({ left: target.offsetLeft, behavior: smooth ? 'smooth' : 'auto' });
    tabs.get(column)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  };

  for (const column of columns) {
    const list = groups.get(column)!;
    const tab = h('button', { type: 'button', role: 'tab', class: `rui-board__tab is-${column}`, 'data-col': column },
      h('span', {}, COLUMN_TEXT[column]()), h('span', { class: 'rui-board__count' }, String(list.length)));
    tab.addEventListener('click', () => { mark(column); options.onSelect(column); show(column, true); });
    tabs.set(column, tab);
    strip.append(tab);
    track.append(h('section', { class: 'rui-board__column', 'data-column': column, role: 'tabpanel', 'aria-label': COLUMN_TEXT[column]() },
      ...list.map((card) => cardView(card, column, options.open))));
  }
  mark(shown);

  // A swipe that settles on another column selects it, as a tap on the strip does.
  let settle: ReturnType<typeof setTimeout> | undefined;
  track.addEventListener('scroll', () => {
    clearTimeout(settle);
    settle = setTimeout(() => {
      const width = track.clientWidth || 1;
      const column = columns[Math.min(columns.length - 1, Math.max(0, Math.round(track.scrollLeft / width)))];
      if (column && tabs.get(column)?.getAttribute('aria-selected') !== 'true') { mark(column); options.onSelect(column); show(column, false); }
    }, 90);
  }, { passive: true });

  const board = h('section', { class: 'rui-pane rui-board' }, strip, track);
  requestAnimationFrame(() => show(shown, false));
  return board;
}
