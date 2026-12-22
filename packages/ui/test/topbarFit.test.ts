import { describe, expect, it } from 'vitest';
import { fitTopbar } from '../app/topbarFit';

/**
 * A topbar whose items end at `needs[level]` pixels at each fit level and that has `room` of them.
 * What pokes out of an item (the bell's unread count, an open menu) reaches `poke` pixels past the
 * items, so the bar's scroll width is wider than its items.
 */
function topbar(needs: number[], room: { width: number }, poke = 0): HTMLElement {
  const bar = document.createElement('div');
  const itemsEnd = () => needs[Number(bar.dataset.fit ?? '0')]!;
  const box = (right: number) => ({ left: 0, right, top: 0, bottom: 40, width: right, height: 40, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  bar.getBoundingClientRect = () => box(room.width);
  Object.defineProperty(bar, 'clientWidth', { get: () => room.width });
  Object.defineProperty(bar, 'scrollWidth', { get: () => Math.max(room.width, itemsEnd() + poke) });
  const search = document.createElement('div');
  search.getBoundingClientRect = () => box(160);
  const bell = document.createElement('div');
  bell.getBoundingClientRect = () => box(itemsEnd());
  bar.append(search, bell);
  return bar;
}

describe('the topbar fit', () => {
  it('lets the least needed items give way one level at a time until the row fits', () => {
    const bar = topbar([1200, 1100, 900, 700], { width: 1000 });
    fitTopbar(bar);
    expect(bar.dataset.fit).toBe('2');
  });

  it('shows everything again once there is room', () => {
    const room = { width: 1000 };
    const bar = topbar([1200, 1100, 900, 700], room);
    fitTopbar(bar);
    room.width = 1300;
    fitTopbar(bar);
    expect(bar.dataset.fit).toBe('0');
  });

  it('stops at the last level when even that does not fit', () => {
    const bar = topbar([1200, 1100, 900, 700], { width: 600 });
    fitTopbar(bar);
    expect(bar.dataset.fit).toBe('3');
  });

  it('keeps everything when only what pokes out of an item, like the bell\'s unread count, passes the edge', () => {
    const bar = topbar([990, 900, 800, 700], { width: 1000 }, 16);
    fitTopbar(bar);
    expect(bar.dataset.fit).toBe('0');
  });
});
