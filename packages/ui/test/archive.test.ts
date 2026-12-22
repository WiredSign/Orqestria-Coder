import Sortable from 'sortablejs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderArchivePage } from '../app/archive';
import { TaskModal } from '../app/taskModal';
import { BoardController } from '../src/board/controller';
import { DropZones } from '../src/board/dropZones';
import type { ArchivedWorkItem, OrqestriaClient, ServerCard } from '../src/client/api';
import { EventMapper } from '../src/client/mapping';
import { en } from '../src/i18n';
import { confirmAction } from '../src/render/confirmDialog';
import type { ArchiveColumnResult, BoardColumn, MoveResult } from '../src/types';

const tick = () => new Promise((r) => setTimeout(r, 0));
const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
const move = (x: number, y: number) => document.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true }));
const buttonNamed = (name: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name) as HTMLButtonElement;

afterEach(() => document.body.replaceChildren());

describe('drop zones', () => {
  it('rise while dragging, light up under the pointer and report where the card was released', () => {
    const zones = new DropZones(() => en, { trash: true, archive: true });
    document.body.appendChild(zones.el);
    const [trash, archive] = [...zones.el.children] as HTMLElement[];
    trash!.getBoundingClientRect = () => rect(100, 500, 200, 70);
    archive!.getBoundingClientRect = () => rect(320, 500, 200, 70);
    expect(zones.visible).toBe(false);

    zones.show();
    expect(zones.visible).toBe(true);
    move(150, 530);
    expect(trash!.classList.contains('drag-over')).toBe(true);
    expect(trash!.textContent).toBe('Release to delete');
    move(400, 530);
    expect(trash!.classList.contains('drag-over')).toBe(false);
    expect(trash!.textContent).toBe('Drop here to delete');
    expect(archive!.textContent).toBe('Release to archive');
    expect(zones.release()).toBe('archive');
    expect(zones.visible).toBe(false);
    expect(archive!.classList.contains('drag-over')).toBe(false);

    zones.show();
    move(10, 10);
    expect(zones.release(new MouseEvent('mouseup', { clientX: 120, clientY: 520 }))).toBe('trash');
    expect(zones.release()).toBeNull(); // nothing when not shown
  });

  it('shows only the zones the host handles', () => {
    const zones = new DropZones(() => en, { trash: false, archive: true });
    expect([...zones.el.children].map((z) => (z as HTMLElement).dataset.zone)).toEqual(['archive']);
  });
});

describe('confirmation', () => {
  const open = (action: () => Promise<MoveResult>) => confirmAction({
    tone: 'delete', title: 'Delete this work item?', body: 'Gone for good.', confirmLabel: 'Yes, delete', busyLabel: 'Deleting…', cancelLabel: 'Cancel', action, reducedMotion: true,
  });

  it('focuses Cancel and resolves null when cancelled, without running the action', async () => {
    const action = vi.fn(async () => ({ ok: true }) as MoveResult);
    const result = open(action);
    const dialog = document.querySelector('dialog.delete-confirm-overlay') as HTMLDialogElement;
    expect(dialog.open).toBe(true);
    expect(dialog.getAttribute('role')).toBe('alertdialog');
    expect(document.activeElement).toBe(buttonNamed('Cancel'));
    buttonNamed('Cancel').click();
    expect(await result).toBeNull();
    expect(action).not.toHaveBeenCalled();
    expect(document.querySelector('dialog.delete-confirm-overlay')).toBeNull();
  });

  it('shows the busy state while the action runs and stays open with the reason when refused', async () => {
    let answer!: (r: MoveResult) => void;
    const action = vi.fn(() => new Promise<MoveResult>((r) => { answer = r; }));
    const result = open(action);
    buttonNamed('Yes, delete').click();
    expect(buttonNamed('Deleting…').disabled).toBe(true);
    expect(document.querySelector('.dc-icon-ring')!.classList.contains('deleting')).toBe(true);
    answer({ ok: false, reason: 'Cancel the run first' });
    await tick();
    expect(document.querySelector('.dc-error')!.textContent).toBe('Cancel the run first');
    expect(buttonNamed('Yes, delete').disabled).toBe(false);

    action.mockResolvedValueOnce({ ok: true });
    buttonNamed('Yes, delete').click();
    expect(await result).toEqual({ ok: true });
  });

  it('cancels on Escape', async () => {
    const result = open(async () => ({ ok: true }));
    document.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(await result).toBeNull();
  });
});

describe('board events for the archive', () => {
  const card = (over: Partial<ServerCard>): ServerCard => ({
    id: 'x', title: 'X', type: 'task', priority: 'medium', state: 'backlog', phase: null, parent: null, lead: null, reviewers: [], commentCount: 0,
    subtasks: [], workingAgent: null, reviewVerdict: null, dependsOn: [], runState: null, blockedReason: null, pendingApprovalId: null, progress: null, ...over,
  });
  const event = (type: string, payload: Record<string, unknown>) => ({ id: 1, projectId: 'p', type, payload, actor: 'user', createdAt: '' });

  it('removes archived or deleted cards and drops them from their parent', () => {
    const mapper = new EventMapper([
      card({ id: 'p', title: 'Parent', subtasks: [{ id: 'c', title: 'Child', state: 'backlog' }, { id: 'd', title: 'Other', state: 'ready' }] }),
      card({ id: 'c', title: 'Child', parent: { id: 'p', title: 'Parent' } }),
      card({ id: 'd', title: 'Other', parent: { id: 'p', title: 'Parent' } }),
    ], []);
    const out = mapper.map(event('work_item.archived', { workItemId: 'c', workItemIds: ['c'] }));
    expect(out[0]).toEqual({ type: 'task.removed', cardId: 'c' });
    expect(out[1]).toMatchObject({ type: 'task.updated', card: { id: 'p', subtasks: [{ id: 'd' }] } });
    expect(mapper.cards.has('c')).toBe(false);
    expect(mapper.map(event('work_item.deleted', { workItemId: 'p', workItemIds: ['p', 'd'] })).map((e) => e.type)).toEqual(['task.removed', 'task.removed']);
  });

  it('puts restored work items back, parents before their subtasks', () => {
    const mapper = new EventMapper([], []);
    const out = mapper.map(event('work_item.restored', {
      workItemId: 'p',
      workItems: [
        { id: 'p', title: 'Parent', type: 'epic', priority: 'high', state: 'done', parentId: null, dependsOn: [] },
        { id: 'c', title: 'Child', type: 'subtask', priority: 'medium', state: 'done', parentId: 'p', dependsOn: ['p'] },
      ],
    }));
    expect(out).toEqual([
      expect.objectContaining({ type: 'task.created', card: expect.objectContaining({ id: 'p', state: 'done' }) }),
      expect.objectContaining({ type: 'task.created', parentId: 'p', card: expect.objectContaining({ id: 'c', parent: { id: 'p', title: 'Parent' } }) }),
    ]);
    expect(mapper.cards.get('p')!.subtasks).toEqual([{ id: 'c', title: 'Child', state: 'done' }]);
  });
});

describe('dropping a card on a zone', () => {
  const columns: BoardColumn[] = [{ id: 'backlog', title: 'Backlog', color: '#64748b', states: ['backlog'] }, { id: 'ready', title: 'Ready', color: '#3b82f6', states: ['ready'] }];
  let root: HTMLElement;
  let controller: BoardController;
  let onArchiveRequest: ReturnType<typeof vi.fn<(id: string) => Promise<MoveResult>>>;
  let onMoveRequest: ReturnType<typeof vi.fn<() => Promise<MoveResult>>>;

  beforeEach(() => {
    root = document.body.appendChild(document.createElement('div'));
    onArchiveRequest = vi.fn(async () => ({ ok: true }) as MoveResult);
    onMoveRequest = vi.fn(async () => ({ ok: true }) as MoveResult);
    controller = new BoardController({
      root, columns, messages: en, reducedMotion: () => true, onMoveRequest, onArchiveRequest,
      cards: [{ id: 'a', title: 'Card A', type: 'task', priority: 'low', state: 'backlog' }, { id: 'b', title: 'Card B', type: 'task', priority: 'low', state: 'backlog' }],
    });
  });

  afterEach(() => controller.destroy());

  /** Drives Sortable's callbacks the way a drag that ends over the archive zone calls them. */
  function dragToArchive(id: string): void {
    const list = root.querySelector<HTMLElement>('.kanban-cards[data-column-id="backlog"]')!;
    const ready = root.querySelector<HTMLElement>('.kanban-cards[data-column-id="ready"]')!;
    const item = root.querySelector<HTMLElement>(`.kanban-card[data-task-id="${id}"]`)!;
    const options = Sortable.get(list)!.options;
    const zone = document.querySelector<HTMLElement>('.archive-drop-zone')!;
    zone.getBoundingClientRect = () => rect(300, 500, 200, 70);
    options.onChoose!({ item, from: list } as unknown as Sortable.SortableEvent);
    options.onStart!({ item, from: list } as unknown as Sortable.SortableEvent);
    ready.appendChild(item); // Sortable moved the placeholder over a list on the way
    move(350, 520);
    options.onUnchoose!({ item } as unknown as Sortable.SortableEvent);
    options.onEnd!({ item, from: list, to: ready, oldIndex: 0, newIndex: 0 } as unknown as Sortable.SortableEvent);
  }

  it('shows only the zones the host handles, and only while dragging', () => {
    expect(document.querySelector('.trash-drop-zone')).toBeNull();
    const container = document.querySelector('.drop-zones-container')!;
    expect(container.parentElement).toBe(document.body);
    expect(container.classList.contains('visible')).toBe(false);
  });

  it('puts the card back, asks, archives on yes and announces it; nothing is moved', async () => {
    dragToArchive('a');
    const backlog = root.querySelector('.kanban-cards[data-column-id="backlog"]')!;
    expect(backlog.querySelector('[data-task-id="a"]')).not.toBeNull();
    expect(document.querySelector('.drop-zones-container')!.classList.contains('visible')).toBe(false);
    expect(document.querySelector('.dc-title')!.textContent).toBe('Archive this work item?');
    expect(document.querySelector('.dc-body')!.textContent).toContain('“Card A”');
    buttonNamed('Yes, archive').click();
    await tick();
    await tick();
    expect(onArchiveRequest).toHaveBeenCalledWith('a');
    expect(onMoveRequest).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 40));
    expect(root.querySelector('[role="status"]')!.textContent).toBe('“Card A” archived');

    await controller.apply({ sequence: 1, type: 'task.removed', cardId: 'a' });
    expect(root.querySelector('[data-task-id="a"]')).toBeNull();
    expect(root.querySelector('[data-count-for="backlog"]')!.textContent).toBe('1');
  });

  it('leaves the card where it was when the person cancels', async () => {
    dragToArchive('b');
    buttonNamed('Cancel').click();
    await tick();
    expect(onArchiveRequest).not.toHaveBeenCalled();
    expect(root.querySelectorAll('.kanban-cards[data-column-id="backlog"] .kanban-card')).toHaveLength(2);
  });
});

describe('archive all items in a column', () => {
  const columns: BoardColumn[] = [
    { id: 'backlog', title: 'Backlog', color: '#64748b', states: ['backlog'] },
    { id: 'done', title: 'Done', color: '#22c55e', states: ['done'], archiveAll: true },
  ];
  const cards = [
    { id: 'a', title: 'Card A', type: 'task', priority: 'low', state: 'done' },
    { id: 'b', title: 'Card B', type: 'task', priority: 'low', state: 'done' },
    { id: 'c', title: 'Card C', type: 'task', priority: 'low', state: 'backlog' },
  ] as const;
  let root: HTMLElement;
  let controller: BoardController;
  let onArchiveColumn: ReturnType<typeof vi.fn<(columnId: string) => Promise<ArchiveColumnResult>>>;
  const button = (column: string) => root.querySelector<HTMLButtonElement>(`.kanban-column[data-column-id="${column}"] .kanban-column-archive`);

  beforeEach(() => {
    root = document.body.appendChild(document.createElement('div'));
    onArchiveColumn = vi.fn(async () => ({ ok: true, archived: 2, kept: 0 }) as ArchiveColumnResult);
    controller = new BoardController({ root, columns, cards: cards.map((c) => ({ ...c })), messages: en, reducedMotion: () => true, onArchiveColumn });
  });

  afterEach(() => controller.destroy());

  it('shows the button only on columns that allow it, and only when the host handles it', () => {
    expect(button('backlog')).toBeNull();
    expect(button('done')!.getAttribute('aria-label')).toBe('Archive all items in Done');
    expect(button('done')!.hidden).toBe(false);
    controller.destroy();
    root.replaceChildren();
    controller = new BoardController({ root, columns, cards: cards.map((c) => ({ ...c })), messages: en, reducedMotion: () => true });
    expect(button('done')).toBeNull();
  });

  it('asks with the count, archives on yes, announces it, and hides itself once the column is empty', async () => {
    button('done')!.click();
    expect(document.querySelector('.delete-confirm-overlay--archive .dc-title')!.textContent).toBe('Archive everything in Done?');
    expect(document.querySelector('.dc-body')!.textContent).toMatch(/^2 work items and their subtasks leave the board/);
    buttonNamed('Archive all').click();
    await tick();
    await tick();
    expect(onArchiveColumn).toHaveBeenCalledWith('done');
    await new Promise((r) => setTimeout(r, 40));
    expect(root.querySelector('[role="status"]')!.textContent).toBe('2 work items archived');

    await controller.apply({ sequence: 1, type: 'task.removed', cardId: 'a' });
    expect(button('done')!.hidden).toBe(false);
    await controller.apply({ sequence: 2, type: 'task.removed', cardId: 'b' });
    expect(button('done')!.hidden).toBe(true);
    expect(root.querySelector('[data-count-for="backlog"]')!.textContent).toBe('1');
  });

  it('does nothing when cancelled, and keeps the dialog open with the reason when refused', async () => {
    button('done')!.click();
    buttonNamed('Cancel').click();
    await tick();
    expect(onArchiveColumn).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button('done'));

    onArchiveColumn.mockResolvedValueOnce({ ok: false, reason: 'Nothing was archived: the item has an open subtask or run.' });
    button('done')!.click();
    buttonNamed('Archive all').click();
    await tick();
    await tick();
    expect(document.querySelector('.dc-error')!.textContent).toBe('Nothing was archived: the item has an open subtask or run.');
    expect(root.querySelectorAll('.kanban-cards[data-column-id="done"] .kanban-card')).toHaveLength(2);
  });

  it('says how many stayed when only some could be archived', async () => {
    onArchiveColumn.mockResolvedValueOnce({ ok: true, archived: 1, kept: 1 });
    button('done')!.click();
    buttonNamed('Archive all').click();
    await tick();
    await tick();
    await new Promise((r) => setTimeout(r, 40));
    expect(root.querySelector('[role="status"]')!.textContent).toBe('1 work item archived; 1 stayed on the board (open subtasks or runs)');
  });
});

describe('archive view', () => {
  const archived = (over: Partial<ArchivedWorkItem>): ArchivedWorkItem => ({
    id: 'w1', projectId: 'p1', parentId: null, type: 'task', title: 'Old task', description: '', acceptance: [], priority: 'medium', state: 'done', template: null,
    preferredLeadAgentId: null, allocationMode: 'auto', manualReviewerIds: [], approvalPhases: [], source: 'user', version: 2,
    createdAt: '2026-10-01T10:00:00Z', updatedAt: '2026-10-02T10:00:00Z', createdBy: 'user', archivedAt: '2026-10-02T10:00:00Z', parentTitle: null, ...over,
  });

  it('lists work items and epics with their status and restores one', async () => {
    let items = [archived({}), archived({ id: 'w2', title: 'Child', type: 'subtask', state: 'backlog', parentId: 'e1', parentTitle: 'Big epic' }), archived({ id: 'e1', title: 'Big epic', type: 'epic' })];
    const client = {
      archive: vi.fn(async () => items),
      restoreWorkItem: vi.fn(async (id: string) => {
        items = items.filter((i) => i.id !== id);
        return { restored: [id] };
      }),
    } as unknown as OrqestriaClient;
    const root = document.body.appendChild(document.createElement('div'));
    await renderArchivePage(root, { client, projectId: 'p1', messages: en });

    const [work, epics] = [...root.querySelectorAll('.archive-card')] as HTMLElement[];
    expect(work!.querySelector('h2')!.textContent).toBe('Work items');
    expect([...work!.querySelectorAll('.archive-row__title')].map((t) => t.textContent)).toEqual(['Old task', 'Child']);
    expect(work!.querySelector('.archive-row__parent')!.textContent).toBe('Big epic');
    expect([...work!.querySelectorAll('.archive-badge')].map((b) => b.textContent)).toEqual(['Done', 'Backlog']);
    expect(epics!.querySelector('.archive-row__title')!.textContent).toBe('Big epic');

    (work!.querySelector('button[aria-label="Restore “Old task”"]') as HTMLButtonElement).click();
    await tick();
    await tick();
    expect(client.restoreWorkItem).toHaveBeenCalledWith('w1');
    expect([...root.querySelectorAll('.archive-row__title')].map((t) => t.textContent)).toEqual(['Child', 'Big epic']);
  });

  it('says when the archive is empty', async () => {
    const root = document.body.appendChild(document.createElement('div'));
    await renderArchivePage(root, { client: { archive: async () => [] } as unknown as OrqestriaClient, projectId: 'p1', messages: en });
    expect([...root.querySelectorAll('.archive-empty')].map((e) => e.textContent)).toEqual(['No archived items found', 'No archived items found']);
  });
});

describe('task modal menu', () => {
  it('archives and deletes through the same confirmation, then closes', async () => {
    const card: ServerCard = {
      id: 'w1', title: 'Cache it', type: 'task', priority: 'medium', state: 'done', phase: null, parent: null, lead: null, reviewers: [], commentCount: 0,
      subtasks: [], workingAgent: null, reviewVerdict: null, dependsOn: [], runState: null, blockedReason: null, pendingApprovalId: null, progress: null,
    };
    const client = {
      workItem: vi.fn(async () => ({ id: 'w1', projectId: 'p1', parentId: null, type: 'task', title: 'Cache it', description: '', acceptance: [], priority: 'medium', state: 'done', template: null, preferredLeadAgentId: null, allocationMode: 'auto', manualReviewerIds: [], approvalPhases: [], source: 'user', version: 1, createdAt: '2026-10-17T00:00:00Z', updatedAt: '2026-10-17T00:00:00Z', createdBy: 'user' })),
      run: vi.fn(async () => null),
      team: vi.fn(async () => []),
      stale: vi.fn(async () => []),
      conversation: vi.fn(async () => []),
      archiveWorkItem: vi.fn(async () => ({ archived: ['w1'] })),
      deleteWorkItem: vi.fn(async () => ({ deleted: ['w1'] })),
    };
    const modal = new TaskModal({ client: client as unknown as OrqestriaClient, messages: en, card: () => card });
    const item = (name: string) => [...document.querySelectorAll('.td-menu__item')].find((b) => b.textContent?.trim() === name) as HTMLButtonElement;

    await modal.open('w1');
    item('Archive work item').click();
    await tick();
    expect(document.querySelector('.delete-confirm-overlay--archive .dc-title')!.textContent).toBe('Archive this work item?');
    buttonNamed('Yes, archive').click();
    await tick();
    await tick();
    expect(client.archiveWorkItem).toHaveBeenCalledWith('w1');
    expect(modal.openId).toBeNull();

    await modal.open('w1');
    item('Delete work item').click();
    await tick();
    buttonNamed('Yes, delete').click();
    await tick();
    await tick();
    expect(client.deleteWorkItem).toHaveBeenCalledWith('w1');
    expect(modal.openId).toBeNull();
  });
});
