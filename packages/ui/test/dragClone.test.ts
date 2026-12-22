import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiPresence } from '../src/presence/ai-presence';
import { createDragClone, PointerDragClone } from '../src/render/dragClone';

function card(): HTMLElement {
  const el = document.createElement('article');
  el.className = 'kanban-card is-locked';
  el.id = 'card-1';
  el.dataset.taskId = 'w1';
  el.setAttribute('role', 'listitem');
  el.setAttribute('tabindex', '0');
  el.setAttribute('aria-labelledby', 'card-title-1');
  el.innerHTML = '<h3 class="kanban-card__title" id="card-title-1">Cache the build status</h3>';
  return el;
}

const mouse = (type: string, x: number, y: number) => new MouseEvent(type, { clientX: x, clientY: y, bubbles: true });

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('floating drag card', () => {
  it('copies the card without ids, focus, ARIA wiring or board state', () => {
    const clone = createDragClone(card(), 280);
    expect(clone.classList.contains('kanban-cursor-clone')).toBe(true);
    expect(clone.classList.contains('is-locked')).toBe(false);
    expect(clone.id).toBe('');
    expect(clone.querySelector('[id]')).toBeNull();
    for (const attr of ['role', 'tabindex', 'aria-labelledby']) expect(clone.hasAttribute(attr)).toBe(false);
    expect(clone.getAttribute('aria-hidden')).toBe('true');
    expect(clone.style.width).toBe('280px');
    expect(clone.textContent).toBe('Cache the build status');
  });

  it('follows the pointer 14 px below and right of it, from the card as it was when chosen', () => {
    const original = document.body.appendChild(card());
    const drag = new PointerDragClone(() => false);
    drag.prepare(original, mouse('pointerdown', 10, 10));
    original.classList.add('kanban-ghost'); // what Sortable does next
    drag.start(mouse('mousemove', 100, 50));
    const clone = drag.element!;
    expect(clone.parentElement).toBe(document.body);
    expect(clone.classList.contains('kanban-ghost')).toBe(false);
    expect(clone.classList.contains('is-visible')).toBe(true);
    expect([clone.style.left, clone.style.top]).toEqual(['114px', '64px']);
    document.dispatchEvent(mouse('mousemove', 300, 220));
    expect([clone.style.left, clone.style.top]).toEqual(['314px', '234px']);
  });

  it('starts where the card was chosen when the start event has no position', () => {
    const drag = new PointerDragClone(() => false);
    drag.prepare(document.body.appendChild(card()), mouse('pointerdown', 40, 60));
    drag.start(new Event('start'));
    expect([drag.element!.style.left, drag.element!.style.top]).toEqual(['54px', '74px']);
  });

  it('shrinks away when the drag ends, and stops following', () => {
    const drag = new PointerDragClone(() => false);
    drag.prepare(document.body.appendChild(card()));
    drag.start(mouse('mousemove', 0, 0));
    const clone = drag.element!;
    drag.end();
    expect(clone.classList.contains('is-leaving')).toBe(true);
    document.dispatchEvent(mouse('mousemove', 500, 500));
    expect(clone.style.left).toBe('14px');
    vi.advanceTimersByTime(200);
    expect(clone.isConnected).toBe(false);
  });

  it('goes at once under reduced motion, and a click without a drag shows nothing', () => {
    const drag = new PointerDragClone(() => true);
    drag.prepare(document.body.appendChild(card()));
    drag.end();
    expect(document.querySelector('.kanban-cursor-clone')).toBeNull();
    drag.prepare(document.querySelector<HTMLElement>('.kanban-card')!);
    drag.start(mouse('mousemove', 0, 0));
    drag.end();
    expect(document.querySelector('.kanban-cursor-clone')).toBeNull();
  });

  it('is what an agent carries when it moves a card, and it settles into the slot', async () => {
    const board = document.body.appendChild(document.createElement('div'));
    const from = board.appendChild(document.createElement('div'));
    const to = board.appendChild(document.createElement('div'));
    const moved = from.appendChild(card());
    const presence = new AiPresence({ board, reducedMotion: () => false });
    const done = presence.dragCardTo({ id: 'leo', name: 'Leo' }, moved, to);

    const clone = document.querySelector<HTMLElement>('.ai-cursor > .kanban-cursor-clone')!;
    expect(clone).not.toBeNull();
    expect(clone.classList.contains('is-visible')).toBe(true);
    expect(clone.querySelector('[id]')).toBeNull();
    expect(moved.parentElement).toBe(to);
    expect(moved.classList.contains('kanban-ghost')).toBe(true);

    await vi.advanceTimersByTimeAsync(1300);
    expect(clone.classList.contains('is-dropping')).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    await done;
    expect(document.querySelector('.kanban-cursor-clone')).toBeNull();
    expect(moved.classList.contains('kanban-ghost')).toBe(false);
    presence.destroy();
  });
});
