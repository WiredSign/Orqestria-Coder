/**
 * The floating card that travels with a drag — ContentTrail's "floating cursor clone"
 * (resources/views/ads/task-board/index.blade.php 4471-4521, used from onChoose/onStart 4884-4905):
 * a clean copy of the card at 70 % size and opacity, tilted 2°, 14 px below and right of the
 * pointer, that grows in and shrinks away.
 *
 * ContentTrail used it for people only; agents carried a full-size copy (multiplayer-cursors
 * 102-120). Here both use this one, so an agent's move looks like a person's.
 */
import { eventPoint as pointOf } from '../dom';

/** The clone's top-left corner sits this far below and right of the pointer. */
export const DRAG_CLONE_OFFSET = 14;
/** ContentTrail's exit transition before the clone is removed. */
const LEAVE_MS = 200;

/** A copy of the card without ids, focus or ARIA wiring, and without board state classes. */
export function createDragClone(card: HTMLElement, width = card.getBoundingClientRect().width): HTMLElement {
  const clone = card.cloneNode(true) as HTMLElement;
  clone.classList.remove('kanban-ghost', 'kanban-drag', 'kanban-card--leaving', 'kanban-card--pop', 'is-locked', 'is-pending', 'is-rejected');
  clone.classList.add('kanban-cursor-clone');
  for (const attr of ['id', 'tabindex', 'role', 'aria-labelledby', 'aria-describedby', 'aria-keyshortcuts']) clone.removeAttribute(attr);
  clone.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
  clone.setAttribute('aria-hidden', 'true');
  clone.style.width = `${width}px`;
  clone.style.transform = '';
  clone.style.transition = '';
  clone.style.opacity = '';
  return clone;
}

/** Grows an attached clone in from its hidden state (small, transparent, more tilted). */
export function showDragClone(clone: HTMLElement): void {
  void clone.offsetWidth; // flush styles so the entrance transition starts from the hidden state
  clone.classList.add('is-visible');
}

/** Shrinks the clone away and removes it; at once when motion is reduced. */
export function dismissDragClone(clone: HTMLElement, reducedMotion: boolean): void {
  if (reducedMotion || !clone.isConnected) {
    clone.remove();
    return;
  }
  clone.classList.remove('is-visible', 'is-dropping');
  clone.classList.add('is-leaving');
  setTimeout(() => clone.remove(), LEAVE_MS);
}


/**
 * The clone for a person's drag: taken when the card is chosen (before Sortable turns it into
 * the dashed placeholder), shown when the drag starts, and moved with the pointer.
 */
export class PointerDragClone {
  private pending: HTMLElement | null = null;
  private clone: HTMLElement | null = null;
  private last: { x: number; y: number } | null = null;
  private readonly onMove = (event: Event) => {
    const point = pointOf(event);
    if (point) this.place(point);
  };

  constructor(private readonly reducedMotion: () => boolean) {}

  get element(): HTMLElement | null {
    return this.clone;
  }

  /** onChoose: copy the card as it looks now. */
  prepare(card: HTMLElement, event?: Event | null): void {
    this.pending = createDragClone(card);
    this.last = pointOf(event) ?? this.last;
  }

  /** onStart: show the copy under the pointer and follow it. */
  start(event?: Event | null): void {
    const clone = this.pending;
    this.pending = null;
    if (!clone) return;
    this.clone = clone;
    clone.classList.add('kanban-cursor-clone--pointer');
    if (this.reducedMotion()) clone.style.transition = 'none';
    this.place(pointOf(event) ?? this.last ?? { x: 0, y: 0 });
    document.body.appendChild(clone);
    showDragClone(clone);
    document.addEventListener('pointermove', this.onMove);
    document.addEventListener('mousemove', this.onMove);
    document.addEventListener('touchmove', this.onMove, { passive: true });
  }

  /** onUnchoose / onEnd: let it go. */
  end(): void {
    document.removeEventListener('pointermove', this.onMove);
    document.removeEventListener('mousemove', this.onMove);
    document.removeEventListener('touchmove', this.onMove);
    this.pending = null;
    if (this.clone) dismissDragClone(this.clone, this.reducedMotion());
    this.clone = null;
  }

  private place(point: { x: number; y: number }): void {
    this.last = point;
    if (!this.clone) return;
    this.clone.style.left = `${point.x + DRAG_CLONE_OFFSET}px`;
    this.clone.style.top = `${point.y + DRAG_CLONE_OFFSET}px`;
  }
}
