import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderRoadmapPage } from '../app/roadmap';
import { openItemMenu } from '../app/roadmap/menu';
import { openMoveDialog } from '../app/roadmap/moveDialog';
import { renderTree, type TreeContext } from '../app/roadmap/tree';
import { showUndo, UNDO_MS } from '../app/roadmap/undo';
import { ApiError, type OrqestriaClient, type RoadmapItem } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = async () => {
  for (let i = 0; i < 8; i++) await tick();
};

let n = 0;
const item = (title: string, parentId: string | null, over: Partial<RoadmapItem> = {}): RoadmapItem => ({
  id: `i${(n += 1)}`, projectId: 'p1', parentId, position: 0, title, description: '', kind: 'capability', route: null, committed: true,
  origin: 'person', sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null, ...over,
});
const button = (root: ParentNode, label: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label)!;

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('the Undo toast', () => {
  it('undoes and says so', async () => {
    const host = document.body.appendChild(document.createElement('div'));
    const undo = vi.fn(async () => undefined);
    showUndo(host, 'Added.', undo);
    const toast = host.querySelector('.rm-toast')!;
    expect(toast.getAttribute('role')).toBe('status');
    expect(toast.textContent).toContain('Added.');
    button(toast, 'Undo').click();
    await flush();
    expect(undo).toHaveBeenCalledTimes(1);
    expect(toast.textContent).toContain('Undone.');
    expect(button(toast, 'Undo')).toBeUndefined();
  });

  it("shows the runtime's words when it refuses", async () => {
    const host = document.body.appendChild(document.createElement('div'));
    showUndo(host, 'Moved.', async () => {
      throw new ApiError(409, 'conflict', 'That has changed since, so it cannot be undone.', null);
    });
    button(host, 'Undo').click();
    await flush();
    expect(host.querySelector('.rm-toast')!.textContent).toContain('That has changed since, so it cannot be undone.');
  });

  it('goes after ten seconds, but stays while the pointer is on it; a new one replaces it', () => {
    vi.useFakeTimers();
    const host = document.body.appendChild(document.createElement('div'));
    showUndo(host, 'Archived.', async () => undefined);
    expect(UNDO_MS).toBe(10_000);
    const toast = host.querySelector('.rm-toast')!;
    toast.dispatchEvent(new Event('pointerenter'));
    vi.advanceTimersByTime(UNDO_MS + 100);
    expect(host.querySelector('.rm-toast')).not.toBeNull();
    toast.dispatchEvent(new Event('pointerleave'));
    vi.advanceTimersByTime(UNDO_MS + 100);
    expect(host.querySelector('.rm-toast')).toBeNull();
    showUndo(host, 'A.', async () => undefined);
    showUndo(host, 'B.', async () => undefined);
    expect(host.querySelectorAll('.rm-toast')).toHaveLength(1);
    expect(host.textContent).toContain('B.');
  });
});

describe('what offers Undo', () => {
  it('adding an idea', async () => {
    n = 0;
    const main = item('Ügyfelek', null, { kind: 'group' });
    const container = document.body.appendChild(document.createElement('div'));
    const onUndoable = vi.fn();
    const client = { createRoadmapItem: vi.fn(async () => ({ ...item('Export', main.id), eventId: 7 })), roadmapKey: () => 'k1' } as unknown as OrqestriaClient;
    const ctx: TreeContext = { projectId: 'p1', items: [main], open: new Set([main.id]), client, onChanged: vi.fn(), onMenu: vi.fn(), onToggle: vi.fn(), onUndoable };
    renderTree(container, ctx);
    button(container, '+ Add here').click();
    const field = container.querySelector('textarea')!;
    field.value = 'Export';
    button(container, 'Add').click();
    await flush();
    expect(onUndoable).toHaveBeenCalledWith(7, 'Added.');
  });

  it('archiving and moving', async () => {
    n = 0;
    const a = item('A', null);
    const b = item('B', null);
    const onUndoable = vi.fn();
    const client = {
      archiveRoadmapItem: vi.fn(async () => ({ archived: [a.id], eventId: 8 })),
      moveRoadmapItem: vi.fn(async () => ({ ...b, eventId: 9 })),
    } as unknown as OrqestriaClient;
    const ctx = { projectId: 'p1', planVersion: 1, client, items: [a, b], onChanged: vi.fn(), openDetails: vi.fn(), reducedMotion: true, onUndoable };
    const anchor = document.body.appendChild(document.createElement('button'));
    openItemMenu(a, anchor, ctx);
    button(document.querySelector('[role="menu"]')!, 'Archive').click();
    button(document.querySelector('dialog.delete-confirm-overlay')!, 'Archive').click();
    await flush();
    expect(onUndoable).toHaveBeenCalledWith(8, 'Archived.');

    const dialog = openMoveDialog(b, [a, b], ctx);
    const target = dialog.querySelector<HTMLInputElement>(`input[type="radio"][value="${a.id}"]`)!;
    target.checked = true;
    target.dispatchEvent(new Event('change', { bubbles: true }));
    button(dialog, 'Move').click();
    await flush();
    expect(onUndoable).toHaveBeenCalledWith(9, 'Moved.');
  });

  it('a reload of the page keeps the toast and its Undo', async () => {
    n = 0;
    const a = item('A', null);
    const snap = { plan: { projectId: 'p1', goal: 'Cél', audience: '', releaseGoal: '', release: 1, version: 3, updatedAt: null }, items: [a], notes: [], proposals: [], archived: [], goalSuggestion: null, criteria: [], links: [], thumbnails: {}, ai: [], progress: { total: { percent: null, verified: 0, count: 0, unassessed: [] }, items: {}, criteria: {}, lost: [] }, checking: { running: [], last: null }, live: {} };
    const client = {
      roadmap: vi.fn(async () => snap),
      roadmapLeftovers: vi.fn(async () => ({ branches: [], uncommitted: [], checkedAt: '' })),
      archiveRoadmapItem: vi.fn(async () => ({ archived: [a.id], eventId: 8 })),
      undoRoadmap: vi.fn(async () => ({ undone: 'roadmap.item_archived', itemIds: [a.id] })),
    } as unknown as OrqestriaClient;
    const root = document.body.appendChild(document.createElement('div'));
    const deps = { client, projectId: 'p1', openWorkItem: vi.fn(), openConversation: vi.fn(), openGit: vi.fn() };
    await renderRoadmapPage(root, deps);
    (root.querySelector('.rm-dots') as HTMLButtonElement).click();
    button(document.querySelector('[role="menu"]')!, 'Archive').click();
    button(document.querySelector('dialog.delete-confirm-overlay')!, 'Archive').click();
    await flush();
    expect(client.roadmap).toHaveBeenCalledTimes(2);
    button(root.querySelector('.rm-toast')!, 'Undo').click();
    await flush();
    expect(client.undoRoadmap).toHaveBeenCalledWith('p1', 8);
    expect(client.roadmap).toHaveBeenCalledTimes(3);
  });
});
