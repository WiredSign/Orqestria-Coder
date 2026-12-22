import { afterEach, describe, expect, it, vi } from 'vitest';
import { dropPlacement, zoneOf } from '../app/roadmap/drag';
import { renderTree, type TreeContext } from '../app/roadmap/tree';
import type { OrqestriaClient, RoadmapItem } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => {
  for (let i = 0; i < 8; i++) await tick();
};

let n = 0;
const item = (title: string, parentId: string | null, position: number, over: Partial<RoadmapItem> = {}): RoadmapItem => ({
  id: `i${(n += 1)}`, projectId: 'p1', parentId, position, title, description: '', kind: 'capability', route: null, committed: true,
  origin: 'person', sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null, ...over,
});

/** A (B (C (D))), X, Y — depth first, as the snapshot gives them. */
function plan() {
  n = 0;
  const a = item('A', null, 0);
  const b = item('B', a.id, 0);
  const c = item('C', b.id, 0);
  const d = item('D', c.id, 0);
  const x = item('X', null, 1);
  const y = item('Y', null, 2);
  return { a, b, c, d, x, y, items: [a, b, c, d, x, y] };
}

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('where a drop lands', () => {
  it('before, after and inside', () => {
    const p = plan();
    expect(dropPlacement(p.items, p.y.id, p.x.id, 'before')).toEqual({ parentId: null, position: 1 });
    expect(dropPlacement(p.items, p.y.id, p.a.id, 'before')).toEqual({ parentId: null, position: 0 });
    expect(dropPlacement(p.items, p.a.id, p.x.id, 'after')).toEqual({ parentId: null, position: 1 });
    expect(dropPlacement(p.items, p.y.id, p.a.id, 'inside')).toEqual({ parentId: p.a.id, position: 1 });
    expect(dropPlacement(p.items, p.y.id, p.b.id, 'after')).toEqual({ parentId: p.a.id, position: 1 });
  });

  it('refuses itself, its descendants and a fifth level', () => {
    const p = plan();
    expect(dropPlacement(p.items, p.b.id, p.b.id, 'inside')).toEqual({ refused: 'self' });
    expect(dropPlacement(p.items, p.b.id, p.d.id, 'after')).toEqual({ refused: 'self' });
    // X with a child is two levels; inside C (level 3) it would reach level 5.
    const x1 = item('X1', p.x.id, 0);
    const items = [p.a, p.b, p.c, p.d, p.x, x1, p.y];
    expect(dropPlacement(items, p.x.id, p.c.id, 'inside')).toEqual({ refused: 'too_deep' });
    expect(dropPlacement(items, p.y.id, p.d.id, 'inside')).toEqual({ refused: 'too_deep' });
  });

  it('dropping where it already is does nothing', () => {
    const p = plan();
    expect(dropPlacement(p.items, p.x.id, p.a.id, 'after')).toBeNull();
    expect(dropPlacement(p.items, p.x.id, p.y.id, 'before')).toBeNull();
  });

  it('the row is cut in quarters: before, inside, after', () => {
    const rect = { top: 100, height: 40 };
    expect(zoneOf(rect, 105)).toBe('before');
    expect(zoneOf(rect, 120)).toBe('inside');
    expect(zoneOf(rect, 135)).toBe('after');
  });
});

describe('dragging a row by its handle', () => {
  function setup() {
    const p = plan();
    const container = document.body.appendChild(document.createElement('div'));
    const moveRoadmapItem = vi.fn(async (_p: string, id: string) => ({ ...p.items.find((i) => i.id === id)!, eventId: 11 }));
    const onUndoable = vi.fn();
    const onChanged = vi.fn();
    const ctx: TreeContext = {
      projectId: 'p1', items: p.items, open: new Set([p.a.id, p.b.id, p.c.id]),
      client: { moveRoadmapItem } as unknown as OrqestriaClient, onChanged, onMenu: vi.fn(), onToggle: vi.fn(), onUndoable,
    };
    renderTree(container, ctx);
    const row = (id: string) => container.querySelector(`[data-id="${id}"] > .rm-row`) as HTMLElement;
    let over: HTMLElement | null = null;
    document.elementFromPoint = () => over;
    for (const r of container.querySelectorAll<HTMLElement>('.rm-row')) r.getBoundingClientRect = () => ({ top: 0, height: 40, left: 0, width: 300, bottom: 40, right: 300, x: 0, y: 0, toJSON: () => ({}) });
    const point = (type: string, y: number, x = 10) => {
      const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 });
      return event;
    };
    const press = (id: string) => row(id).querySelector('.rm-handle')!.dispatchEvent(point('pointerdown', 20));
    const moveTo = (id: string | null, y: number) => {
      over = id ? row(id) : null;
      document.dispatchEvent(point('pointermove', y, 40));
    };
    const release = () => document.dispatchEvent(point('pointerup', 0));
    return { p, row, press, moveTo, release, moveRoadmapItem, onUndoable, onChanged };
  }

  it('shows the insertion line and moves where it was dropped', async () => {
    const t = setup();
    expect(t.row(t.p.y.id).firstElementChild!.classList).toContain('rm-handle');
    t.press(t.p.y.id);
    t.moveTo(t.p.a.id, 35);
    expect(t.row(t.p.a.id).classList).toContain('rm-row--drop-after');
    t.release();
    await flush();
    expect(t.moveRoadmapItem).toHaveBeenCalledWith('p1', t.p.y.id, { parentId: null, position: 1, expectedVersion: 1 });
    expect(t.onUndoable).toHaveBeenCalledWith(11, 'Moved.');
    expect(t.onChanged).toHaveBeenCalled();
  });

  it('a refused target says why and a drop there does nothing', async () => {
    const t = setup();
    t.press(t.p.b.id);
    t.moveTo(t.p.d.id, 20);
    expect(t.row(t.p.d.id).classList).toContain('rm-row--drop-refused');
    expect(t.row(t.p.d.id).title).toBe('The part itself, or a part under it.');
    t.release();
    await flush();
    expect(t.moveRoadmapItem).not.toHaveBeenCalled();
  });

  it('Escape, a drop over nothing or a press without moving do nothing', async () => {
    const t = setup();
    t.press(t.p.y.id);
    t.moveTo(t.p.a.id, 35);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(t.row(t.p.a.id).classList).not.toContain('rm-row--drop-after');
    t.release();
    t.press(t.p.y.id);
    t.moveTo(null, 300);
    t.release();
    t.press(t.p.y.id);
    t.release();
    await flush();
    expect(t.moveRoadmapItem).not.toHaveBeenCalled();
  });
});
