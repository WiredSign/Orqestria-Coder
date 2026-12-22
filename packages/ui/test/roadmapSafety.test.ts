import { afterEach, expect, it, vi } from 'vitest';
import { editingDone, renderRoadmapPage, roadmapOnEvent } from '../app/roadmap';
import { renderDetails } from '../app/roadmap/details';
import { openItemMenu } from '../app/roadmap/menu';
import { renderTree } from '../app/roadmap/tree';
import { showUndo, UNDO_MS } from '../app/roadmap/undo';
import { ApiError, type OrqestriaClient, type RoadmapItem, type RoadmapSnapshot } from '../src/client/api';

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const button = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)!;
const part = (id = 'i1', over: Partial<RoadmapItem> = {}): RoadmapItem => ({ id, projectId: 'p1', parentId: null, position: 0, title: id, description: '', kind: 'page', route: null, committed: true, origin: 'person', sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null, ...over });
const snapshot = (items = [part()]): RoadmapSnapshot => ({ plan: { projectId: 'p1', goal: 'Goal', audience: '', releaseGoal: '', release: 1, version: 1, updatedAt: null }, items, notes: [], proposals: [], archived: [], goalSuggestion: null, criteria: [], links: [], thumbnails: {}, ai: [], progress: { total: { percent: null, verified: 0, count: 0, unassessed: [] }, items: {}, criteria: {}, lost: [] }, checking: { running: [], last: null }, live: {} });
function setup(over: Partial<OrqestriaClient> = {}, snap = snapshot()) {
  const root = document.body.appendChild(document.createElement('div'));
  const client = { roadmap: vi.fn(async () => snap), roadmapLeftovers: vi.fn(async () => ({ branches: [], uncommitted: [], checkedAt: '' })), archiveRoadmapItem: vi.fn(async () => ({ archived: ['i1'], eventId: 8 })), undoRoadmap: vi.fn(async () => ({ undone: 'roadmap.item_archived', itemIds: ['i1'] })), ...over } as unknown as OrqestriaClient;
  const deps = { client, projectId: 'p1', openWorkItem: vi.fn(), openConversation: vi.fn(), openGit: vi.fn() };
  return { root, client, deps };
}
afterEach(() => { document.dispatchEvent(new Event('pointercancel')); vi.useRealTimers(); vi.restoreAllMocks(); document.body.replaceChildren(); localStorage.clear(); });

it('Undo preserves another unsaved description and refreshes after it closes', async () => {
  vi.useFakeTimers();
  const t = setup();
  await renderRoadmapPage(t.root, t.deps);
  (t.root.querySelector('.rm-dots') as HTMLButtonElement).click();
  button(document, 'Archive').click();
  button(document.querySelector('dialog')!, 'Archive').click();
  await vi.advanceTimersByTimeAsync(400);
  (t.root.querySelector('.rm-dots') as HTMLButtonElement).click();
  button(document, 'Details').click();
  const field = t.root.querySelector<HTMLTextAreaElement>('.rm-details__description textarea')!;
  field.value = 'Keep this draft'; field.dispatchEvent(new Event('input'));
  const loads = vi.mocked(t.client.roadmap).mock.calls.length;
  button(t.root, 'Undo').click(); await flush();
  expect(t.client.undoRoadmap).toHaveBeenCalledWith('p1', 8);
  expect(t.root.contains(field)).toBe(true);
  expect(field.value).toBe('Keep this draft');
  expect(t.client.roadmap).toHaveBeenCalledTimes(loads);
  field.value = ''; field.dispatchEvent(new Event('input')); await flush();
  expect(t.client.roadmap).toHaveBeenCalledTimes(loads + 1);
});

it('a snapshot requested before editing cannot replace the new draft', async () => {
  const t = setup(); await renderRoadmapPage(t.root, t.deps);
  let answer!: (s: RoadmapSnapshot) => void;
  vi.mocked(t.client.roadmap).mockImplementationOnce(() => new Promise((r) => { answer = r; }));
  const loading = renderRoadmapPage(t.root, t.deps);
  button(t.root, 'Who is it for?').click();
  const field = t.root.querySelector<HTMLTextAreaElement>('.rm-goal__editor textarea')!;
  field.value = 'A new draft'; answer(snapshot()); await loading;
  expect(t.root.contains(field)).toBe(true);
  expect(field.value).toBe('A new draft');
});

it('an explicit conflict discard releases its own editor and loads the saved goal', async () => {
  const t = setup({ updateRoadmapPlan: vi.fn(async () => { throw new ApiError(409, 'version_conflict', 'Changed', { currentVersion: 2, current: { goal: 'Someone else saved' } }); }) });
  await renderRoadmapPage(t.root, t.deps);
  const next = snapshot(); next.plan.goal = 'Someone else saved';
  vi.mocked(t.client.roadmap).mockResolvedValue(next);
  (t.root.querySelector('.rm-goal__text') as HTMLElement).click();
  const field = t.root.querySelector<HTMLTextAreaElement>('.rm-goal__field')!; field.value = 'Mine';
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await flush();
  button(t.root, 'Discard mine').click(); await flush();
  expect(t.root.querySelector('.rm-goal__field')).toBeNull();
  expect(t.root.querySelector('.rm-goal__text')?.textContent).toBe('Someone else saved');
});

it('a redraw keeps keyboard focus on Undo and its timeout suspended', async () => {
  vi.useFakeTimers();
  const t = setup(); await renderRoadmapPage(t.root, t.deps);
  showUndo(t.root, 'Moved.', async () => undefined);
  const undo = button(t.root, 'Undo'); undo.focus();
  await renderRoadmapPage(t.root, t.deps);
  expect(document.activeElement).toBe(undo);
  await vi.advanceTimersByTimeAsync(UNDO_MS + 100);
  expect(t.root.contains(undo)).toBe(true);
});

it('leaving the pointer does not release Undo while it still has keyboard focus', () => {
  vi.useFakeTimers(); const host = document.body.appendChild(document.createElement('div'));
  showUndo(host, 'Moved.', async () => undefined); const toast = host.querySelector('.rm-toast')!;
  button(host, 'Undo').focus(); toast.dispatchEvent(new Event('pointerenter')); toast.dispatchEvent(new Event('pointerleave'));
  vi.advanceTimersByTime(UNDO_MS + 100); expect(host.contains(toast)).toBe(true);
});

it('runtime events wait for a drag; Escape ends only the drag and releases the refresh', async () => {
  vi.useFakeTimers(); const t = setup(); await renderRoadmapPage(t.root, t.deps);
  (t.root.querySelector('.rm-handle') as HTMLElement).dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 0 }));
  document.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 20 }));
  roadmapOnEvent('roadmap.item_changed'); await vi.advanceTimersByTimeAsync(400);
  expect(t.client.roadmap).toHaveBeenCalledTimes(1);
  const escape = vi.fn(); document.addEventListener('keydown', escape);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); await flush();
  document.removeEventListener('keydown', escape);
  expect(escape).not.toHaveBeenCalled();
  expect(t.client.roadmap).toHaveBeenCalledTimes(2);
});

it.each(['run.finished', 'preview.finished', 'tests.finished', 'chat.task_updated', 'integration.completed'])('refreshes live state for %s', async (event) => {
  vi.useFakeTimers(); const t = setup(); await renderRoadmapPage(t.root, t.deps);
  roadmapOnEvent(event); await vi.advanceTimersByTimeAsync(400);
  expect(t.client.roadmap).toHaveBeenCalledTimes(2);
});

it('confirms the whole subtree only after showing its applicable criterion count', async () => {
  const parent = part(); const child = part('child', { parentId: parent.id });
  const confirmRoadmapItem = vi.fn(async () => ({ confirmed: 3 }));
  const ctx = { projectId: 'p1', planVersion: 17, client: { confirmRoadmapItem } as unknown as OrqestriaClient, items: [parent, child], onChanged: vi.fn(), openDetails: vi.fn(), reducedMotion: true, progress: { [parent.id]: { percent: 0, verified: 0, count: 3, chip: 'planned' as const } } };
  const anchor = document.body.appendChild(document.createElement('button'));
  openItemMenu(parent, anchor, ctx); button(document, 'I tried it, it works').click(); await flush();
  expect(confirmRoadmapItem).not.toHaveBeenCalled();
  const dialog = document.querySelector('dialog')!;
  expect(dialog.textContent).toContain('3 criteria'); expect(dialog.textContent).toContain('under it');
  button(dialog, 'Cancel').click(); await flush(); expect(confirmRoadmapItem).not.toHaveBeenCalled();
  openItemMenu(parent, anchor, ctx); button(document, 'I tried it, it works').click();
  button(document.querySelector('dialog')!, 'I tried it, it works').click(); await flush();
  expect(confirmRoadmapItem).toHaveBeenCalledWith('p1', parent.id, 17);
});

it('accepts long main-part text while limiting only the derived title', async () => {
  const createRoadmapItem = vi.fn(async () => part()); const container = document.body.appendChild(document.createElement('div'));
  renderTree(container, { projectId: 'p1', items: [], open: new Set(), client: { createRoadmapItem, roadmapKey: () => 'k' } as unknown as OrqestriaClient, onChanged: vi.fn(), onMenu: vi.fn(), onToggle: vi.fn() });
  button(container, '+ New main part').click(); const field = container.querySelector('textarea')!;
  expect(field.maxLength).toBe(5000);
  const text = 'A main part\n' + 'detail '.repeat(80); field.value = text;
  button(container, 'Add').click(); await flush();
  expect(createRoadmapItem).toHaveBeenCalledWith('p1', expect.objectContaining({ title: 'A main part', description: text.trim() }), 'k');
});

it.each([false, true])('keeps the Idea label even when linked work is active (own commitment %s)', (committed) => {
  const a = part('idea', { committed }); const container = document.body.appendChild(document.createElement('div'));
  renderTree(container, { projectId: 'p1', items: [a], open: new Set(), client: {} as OrqestriaClient, onChanged: vi.fn(), onMenu: vi.fn(), onToggle: vi.fn(), progress: { [a.id]: { percent: null, verified: 0, count: 0, chip: 'idea' } }, live: { [a.id]: { working: 'Leo', waiting: null, workTitle: 'Work' } } });
  expect(container.querySelector('.rm-chip')?.textContent).toBe('Idea');
});

it('links an existing project work item from Details without offering an existing link twice', async () => {
  const client = { board: vi.fn(async () => ({ projectId: 'p1', cards: [{ id: 'w1', title: 'Already linked', state: 'ready' }, { id: 'w2', title: 'Existing work', state: 'ready' }] })), linkRoadmapWorkItem: vi.fn(async () => ({ linked: true })) } as unknown as OrqestriaClient;
  const container = document.body.appendChild(document.createElement('div')); const onChanged = vi.fn();
  renderDetails(container, part(), { notes: [], links: [{ itemId: 'i1', workItemId: 'w1', title: 'Already linked', state: 'ready', type: 'task', createdAt: '' }] }, { projectId: 'p1', client, onChanged });
  button(container, 'Link existing work').click(); await flush();
  expect(client.board).toHaveBeenCalledWith('p1');
  const select = container.querySelector('select')!;
  expect([...select.options].map((o) => o.value)).toEqual(['w2']);
  button(container, 'Link').click(); await flush();
  expect(client.linkRoadmapWorkItem).toHaveBeenCalledWith('p1', 'i1', 'w2'); expect(onChanged).toHaveBeenCalled();
});
