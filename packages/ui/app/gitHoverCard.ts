/**
 * The Git page's hover cards (ai-dev-spec/GIT-VIEW-DESIGN.md "Quality": an own hover card, opened
 * on hover and on keyboard focus and closed by Escape, following the quota strip's popover). A row
 * gets one with `attachHoverCard`; what it shows comes from `GitPanel.hoverCard` (gitPanel.ts).
 */
import { h } from '../src/dom';

const HOVER_DELAY_MS = 400;
/** Time to move the pointer from a row onto its card, which can be hovered itself (WCAG 1.4.13). */
const HOVER_GRACE_MS = 150;
const HOVER_GAP = 4;
const HOVER_MARGIN = 8;
let hoverCards = 0;
/** How to close each card that is open, loading or waiting for its hover delay. */
const liveHoverCards = new Set<() => void>();
let quietFocus = false;

/** Closes every hover card, and those about to open: the page draws its rows again, or is left. */
export function closeHoverCards(): void {
  for (const close of [...liveHoverCards]) close();
}

/** Focuses a row without opening its hover card: a refresh hands the focus on, the person did not move it. */
export function focusQuietly(el: HTMLElement, options?: FocusOptions): void {
  quietFocus = true;
  try {
    el.focus(options);
  } finally {
    quietFocus = false;
  }
}

/** Under the row's description (above it when the viewport ends), inside the viewport. */
function place(card: HTMLElement, row: HTMLElement): void {
  const rect = row.getBoundingClientRect();
  const left = row.querySelector('.git-cell--description')?.getBoundingClientRect().left ?? rect.left;
  const below = rect.bottom + HOVER_GAP + card.offsetHeight <= window.innerHeight - HOVER_MARGIN;
  card.style.top = `${below ? rect.bottom + HOVER_GAP : Math.max(HOVER_MARGIN, rect.top - HOVER_GAP - card.offsetHeight)}px`;
  card.style.left = `${Math.max(HOVER_MARGIN, Math.min(left, window.innerWidth - card.offsetWidth - HOVER_MARGIN))}px`;
}

/**
 * A hover card for a row: it opens after 400 ms of hovering or at once on keyboard focus. Opened
 * or held by the keyboard focus, it stays until the focus leaves or Escape; opened by the pointer,
 * it closes when the pointer leaves the row and the card, or on Escape. It follows its row when the
 * list scrolls, and the row names it with `aria-describedby`. A press on the row (a click) opens
 * no card. Returns a closer for this row, so a component can remove only its own cards.
 */
export function attachHoverCard(row: HTMLElement, load: () => Promise<HTMLElement>): () => void {
  const id = `git-hover-${++hoverCards}`;
  let card: HTMLElement | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped by every opening and closing, so a card that loads after it was closed is dropped. */
  let turn = 0;
  let pressed = false;
  /** The keyboard focus holds the card open: the pointer leaving does not close it (WCAG 1.4.13). */
  let held = false;

  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') close();
  };
  // Moving through the rows by keyboard scrolls the list, and the card goes along with its row.
  const follow = () => {
    if (card) place(card, row);
  };
  const close = () => {
    clearTimeout(timer);
    turn += 1;
    held = false;
    liveHoverCards.delete(close);
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('scroll', follow, true);
    card?.remove();
    card = null;
    row.removeAttribute('aria-describedby');
  };
  const leave = () => {
    clearTimeout(timer);
    if (!held) timer = setTimeout(close, HOVER_GRACE_MS);
  };
  const open = async () => {
    clearTimeout(timer);
    if (card) return;
    const mine = ++turn;
    liveHoverCards.add(close);
    document.addEventListener('keydown', onKey);
    document.addEventListener('scroll', follow, true);
    let content: HTMLElement;
    try {
      content = await load();
    } catch {
      // No card then: it would only repeat the row, and the bottom panel says why the row's details did not load.
      return;
    }
    if (mine !== turn || !row.isConnected) return;
    card = h('div', { class: 'git-hover', role: 'tooltip', id }, content);
    card.addEventListener('mouseenter', () => clearTimeout(timer));
    card.addEventListener('mouseleave', leave);
    document.body.appendChild(card);
    place(card, row);
    row.setAttribute('aria-describedby', id);
  };

  row.addEventListener('mouseenter', () => {
    clearTimeout(timer);
    if (card) return;
    liveHoverCards.add(close);
    timer = setTimeout(() => void open(), HOVER_DELAY_MS);
  });
  row.addEventListener('mouseleave', leave);
  row.addEventListener('pointerdown', () => {
    pressed = true;
    close();
  });
  row.addEventListener('focus', () => {
    const quiet = quietFocus || pressed;
    pressed = false;
    if (quiet) return;
    held = true;
    void open();
  });
  // A press on a row that has the focus already focuses nothing; the next focus comes after a blur.
  row.addEventListener('blur', () => {
    pressed = false;
    close();
  });
  return close;
}
