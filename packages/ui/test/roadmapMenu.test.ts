import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderDetails } from '../app/roadmap/details';
import { openItemMenu, renderArchivedParts, type MenuContext } from '../app/roadmap/menu';
import { openMoveDialog, validTargets } from '../app/roadmap/moveDialog';
import type { OrqestriaClient, RoadmapItem, RoadmapNote } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => {
  for (let i = 0; i < 8; i++) await tick();
};

let n = 0;
const item = (title: string, parentId: string | null, over: Partial<RoadmapItem> = {}): RoadmapItem => ({
  id: `i${(n += 1)}`, projectId: 'p1', parentId, position: 0, title, description: '', kind: 'capability', route: null, committed: true,
  origin: 'person', sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null, ...over,
});

function tree() {
  n = 0;
  const a = item('A', null);
  const b = item('B', a.id);
  const c = item('C', b.id);
  const d = item('D', c.id);
  const x = item('X', null);
  const y = item('Y', x.id);
  return { a, b, c, d, x, y, items: [a, b, c, d, x, y] };
}

function context(items: RoadmapItem[], over: Partial<OrqestriaClient> = {}): MenuContext & { client: Record<string, ReturnType<typeof vi.fn>> } {
  const client = {
    updateRoadmapItem: vi.fn(async () => ({})),
    keepRoadmapItemAsNote: vi.fn(async () => ({})),
    moveRoadmapItem: vi.fn(async () => ({})),
    archiveRoadmapItem: vi.fn(async () => ({ archived: [] })),
    restoreRoadmapItem: vi.fn(async () => ({ restored: [] })),
    addRoadmapNote: vi.fn(async () => ({})),
    updateRoadmapNote: vi.fn(async () => ({})),
    archiveRoadmapNote: vi.fn(async () => ({ archived: true })),
    roadmapKey: () => 'roadmap:k1',
    ...over,
  };
  return { projectId: 'p1', planVersion: 1, client: client as never, items, onChanged: vi.fn(), openDetails: vi.fn(), reducedMotion: true } as never;
}

const button = (root: ParentNode, label: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label)!;

afterEach(() => {
  document.body.replaceChildren();
});

describe('moving', () => {
  it('the move dialog disables the part itself, its descendants and too-deep targets', () => {
    const t = tree();
    expect(validTargets(t.b, t.items)).toEqual([
      { parentId: null, depth: 0, disabled: false },
      { parentId: t.a.id, depth: 1, disabled: false },
      { parentId: t.b.id, depth: 2, disabled: 'self' },
      { parentId: t.c.id, depth: 3, disabled: 'self' },
      { parentId: t.d.id, depth: 4, disabled: 'self' },
      { parentId: t.x.id, depth: 1, disabled: false },
      { parentId: t.y.id, depth: 2, disabled: 'too_deep' },
    ]);
  });

  it('moving through the dialog calls move with the chosen parent and position', async () => {
    const t = tree();
    const ctx = context(t.items);
    const dialog = openMoveDialog(t.y, t.items, ctx);
    const targetA = dialog.querySelector<HTMLInputElement>(`input[type="radio"][value="${t.a.id}"]`)!;
    expect(dialog.querySelector<HTMLInputElement>(`input[type="radio"][value="${t.b.id}"]`)!.disabled).toBe(false);
    targetA.checked = true;
    targetA.dispatchEvent(new Event('change', { bubbles: true }));
    const position = dialog.querySelector('select') as HTMLSelectElement;
    expect([...position.options].map((o) => o.textContent)).toEqual(['First', 'After “B”']);
    position.value = '1';
    button(dialog, 'Move').click();
    await flush();
    expect(ctx.client.moveRoadmapItem).toHaveBeenCalledWith('p1', t.y.id, { parentId: t.a.id, position: 1, expectedVersion: 1 });
    expect(ctx.onChanged).toHaveBeenCalled();
  });
});

describe('the "⋯" menu', () => {
  it('Tervbe emelem commits an idea; Jegyzetként megtartom turns it into a note', async () => {
    const t = tree();
    const idea = item('Excel import', t.a.id, { committed: false });
    const ctx = context([...t.items, idea]);
    const anchor = document.body.appendChild(document.createElement('button'));
    openItemMenu(idea, anchor, ctx);
    const menu = document.querySelector('[role="menu"]')!;
    expect([...menu.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)).toEqual(['Details', 'Add to the plan', 'Keep as a note', 'Help me work it out', 'Move…', 'Archive']);
    button(menu, 'Add to the plan').click();
    await flush();
    expect(ctx.client.updateRoadmapItem).toHaveBeenCalledWith('p1', idea.id, { committed: true, expectedVersion: 1 });

    openItemMenu(idea, anchor, ctx);
    button(document.querySelector('[role="menu"]')!, 'Keep as a note').click();
    await flush();
    expect(ctx.client.keepRoadmapItemAsNote).toHaveBeenCalledWith('p1', idea.id, 1);
    expect(ctx.onChanged).toHaveBeenCalledTimes(2);

    openItemMenu(t.a, anchor, ctx);
    expect([...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((b) => b.textContent)).toEqual(['Details', 'Make it', 'Help me work it out', 'Move…', 'Archive']);
  });

  it('archiving a parent says how many go with it, and restore brings them back', async () => {
    const t = tree();
    const ctx = context(t.items);
    const anchor = document.body.appendChild(document.createElement('button'));
    openItemMenu(t.a, anchor, ctx);
    button(document.querySelector('[role="menu"]')!, 'Archive').click();
    const dialog = document.querySelector('dialog.delete-confirm-overlay') as HTMLDialogElement;
    expect(dialog.textContent).toContain('3 more parts go to the archive with it.');
    expect(dialog.textContent).toContain('This part is in the plan: archiving it changes the plan.');
    button(dialog, 'Archive').click();
    await flush();
    expect(ctx.client.archiveRoadmapItem).toHaveBeenCalledWith('p1', t.a.id, 1);
    expect(ctx.onChanged).toHaveBeenCalled();

    const container = document.body.appendChild(document.createElement('div'));
    renderArchivedParts(container, [{ id: t.a.id, title: 'A', archivedAt: '2026-10-25T10:00:00.000Z', count: 4 }], ctx);
    expect(container.textContent).toContain('Archived parts');
    button(container, 'Restore').click();
    await flush();
    expect(ctx.client.restoreRoadmapItem).toHaveBeenCalledWith('p1', t.a.id);
  });

  it('the menu works with the keyboard', () => {
    const t = tree();
    const ctx = context(t.items);
    const anchor = document.body.appendChild(document.createElement('button'));
    openItemMenu(t.a, anchor, ctx);
    const items = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
    expect(document.activeElement).toBe(items[0]);
    expect(anchor.getAttribute('aria-expanded')).toBe('true');
    items[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(items[1]);
    items[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(document.activeElement).toBe(items[0]);
    items[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(anchor);
    expect(anchor.getAttribute('aria-expanded')).toBe('false');
  });
});

describe('details', () => {
  it('shows the description and notes, saves the description and adds and archives notes', async () => {
    const t = tree();
    const part = { ...t.a, description: 'Az ügyfelek kezelése' };
    const notes: RoadmapNote[] = [{ id: 'n1', projectId: 'p1', itemId: part.id, text: 'Rich text kellene', author: 'gabor', version: 1, createdAt: '', updatedAt: '' }];
    const ctx = context(t.items);
    const container = document.body.appendChild(document.createElement('div'));
    renderDetails(container, part, { notes }, ctx);
    const description = container.querySelector('.rm-details__description textarea') as HTMLTextAreaElement;
    expect(description.value).toBe('Az ügyfelek kezelése');
    description.value = 'Az ügyfelek és kapcsolataik kezelése';
    button(container, 'Save').click();
    await flush();
    expect(ctx.client.updateRoadmapItem).toHaveBeenCalledWith('p1', part.id, { description: 'Az ügyfelek és kapcsolataik kezelése', expectedVersion: 1 });

    expect(container.textContent).toContain('Rich text kellene');
    const add = container.querySelector('.rm-details__new-note textarea') as HTMLTextAreaElement;
    add.value = 'Import kellene';
    button(container, 'Add a note').click();
    await flush();
    expect(ctx.client.addRoadmapNote).toHaveBeenCalledWith('p1', part.id, 'Import kellene', 'roadmap:k1');

    (container.querySelector('[aria-label="Archive the note"]') as HTMLButtonElement).click();
    await flush();
    expect(ctx.client.archiveRoadmapNote).toHaveBeenCalledWith('p1', 'n1');
  });
});
