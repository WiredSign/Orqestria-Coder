import Sortable from 'sortablejs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoardController } from '../src/board/controller';
import { en, hu } from '../src/i18n';
import type { ArchiveColumnResult, BoardCard, BoardColumn, MoveRequest, MoveResult } from '../src/types';

const leo = { id: 'leo', name: 'Leo' };
const mia = { id: 'mia', name: 'Mia' };
const columns: BoardColumn[] = [
  { id: 'backlog', title: 'Backlog', color: '#64748b', states: ['backlog'] },
  { id: 'running', title: 'Running', color: '#f97316', states: ['running'] },
  { id: 'done', title: 'Done', color: '#22c55e', states: ['done'], archiveAll: true },
];
const card = (id: string, extra: Partial<BoardCard> = {}): BoardCard => ({
  id, title: `Card ${id}`, type: 'task', priority: 'medium', state: 'backlog', ...extra,
});
const involvesLeo = (item: BoardCard) => item.lead?.id === leo.id
  || item.reviewers?.some((agent) => agent.id === leo.id) === true
  || item.workingAgent?.id === leo.id;

let root: HTMLElement;
let controller: BoardController;
let onArchiveColumn: ReturnType<typeof vi.fn<(columnId: string) => Promise<ArchiveColumnResult>>>;
let onMoveRequest: ReturnType<typeof vi.fn<(request: MoveRequest) => Promise<MoveResult>>>;
const el = (id: string) => root.querySelector<HTMLElement>(`.kanban-card[data-task-id="${id}"]`)!;
const count = (id: string) => root.querySelector(`[data-count-for="${id}"]`)!.textContent;
const empty = (id: string) => root.querySelector<HTMLElement>(`.kanban-column[data-column-id="${id}"] .kanban-empty`)!;
const visibleIds = () => Array.from(root.querySelectorAll<HTMLElement>('.kanban-cards > .kanban-card:not([hidden])'))
  .map((item) => item.dataset.taskId);
const archiveButton = () => root.querySelector<HTMLButtonElement>('[data-archive-column="done"]')!;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  root = document.body.appendChild(document.createElement('div'));
  onArchiveColumn = vi.fn(async () => ({ ok: true, archived: 2, kept: 0 }));
  onMoveRequest = vi.fn(async () => ({ ok: true }));
  controller = new BoardController({
    root, columns, messages: en, reducedMotion: () => true, onArchiveColumn, onMoveRequest,
    cards: [
      card('lead', { lead: leo }),
      card('other', { lead: mia }),
      card('review', { reviewers: [leo] }),
      card('working', { state: 'running', workingAgent: mia }),
      card('done-leo', { state: 'done', lead: leo }),
      card('done-mia', { state: 'done', lead: mia }),
    ],
  });
});

afterEach(() => {
  controller.destroy();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('board card filters', () => {
  it('keeps hidden cards while updating visible counts and empty columns, then restores them', () => {
    const hiddenCard = el('other');
    controller.setCardFilter(involvesLeo);

    expect(visibleIds()).toEqual(['lead', 'review', 'done-leo']);
    expect(el('other')).toBe(hiddenCard);
    expect(controller.getCard('other')?.lead).toEqual(mia);
    expect(count('backlog')).toBe('2');
    expect(count('running')).toBe('0');
    expect(count('done')).toBe('1');
    expect(empty('running').hidden).toBe(false);
    expect(empty('backlog').hidden).toBe(true);

    controller.setCardFilter(null);
    expect(visibleIds()).toHaveLength(6);
    expect(el('other')).toBe(hiddenCard);
    expect(count('backlog')).toBe('3');
    expect(count('running')).toBe('1');
    expect(empty('running').hidden).toBe(true);
  });

  it('applies authoritative updates and moves to hidden cards without presence animations', async () => {
    const move = vi.spyOn(controller.presence, 'moveToCard');
    const drag = vi.spyOn(controller.presence, 'dragCardTo');
    const circle = vi.spyOn(controller.presence, 'circleCard');
    controller.setCardFilter(involvesLeo);
    await controller.apply({ sequence: 1, type: 'status.changed', cardId: 'other', state: 'running', agent: mia });
    await controller.apply({ sequence: 2, type: 'comment.posted', cardId: 'other', commentId: 'comment-1', isAgent: true, agent: mia });
    await controller.apply({ sequence: 3, type: 'task.updated', card: { ...controller.getCard('other')!, title: 'Updated while hidden' } });

    expect(el('other').hidden).toBe(true);
    expect(el('other').closest('.kanban-cards')?.getAttribute('data-column-id')).toBe('running');
    expect(count('running')).toBe('0');
    expect(move).not.toHaveBeenCalled();
    expect(drag).not.toHaveBeenCalled();
    expect(circle).not.toHaveBeenCalled();

    controller.setCardFilter(null);
    expect(el('other').hidden).toBe(false);
    expect(el('other').textContent).toContain('Updated while hidden');
    expect(el('other').querySelector('.card-comment-num')?.textContent).toBe('1');
    expect(count('running')).toBe('2');
  });

  it('filters newly created cards and re-evaluates changed assignments', async () => {
    const reveal = vi.spyOn(controller.presence, 'revealCard');
    controller.setCardFilter(involvesLeo);
    await controller.apply({ sequence: 1, type: 'task.created', card: card('new-hidden', { lead: mia }), agent: mia });
    expect(el('new-hidden').hidden).toBe(true);
    expect(reveal).not.toHaveBeenCalled();
    expect(count('backlog')).toBe('2');
    await controller.apply({ sequence: 2, type: 'task.created', card: card('new-visible', { reviewers: [leo] }) });
    expect(el('new-visible').hidden).toBe(false);
    expect(count('backlog')).toBe('3');
    await controller.apply({ sequence: 3, type: 'task.updated', card: card('new-hidden', { lead: leo }) });
    expect(el('new-hidden').hidden).toBe(false);
    expect(count('backlog')).toBe('4');
    await controller.apply({ sequence: 4, type: 'task.updated', card: card('lead', { lead: mia }) });
    expect(el('lead').hidden).toBe(true);
    expect(count('backlog')).toBe('3');
  });

  it('shows a working agent involvement immediately and hides it when that work ends', async () => {
    controller.setCardFilter(involvesLeo);
    await controller.apply({ sequence: 1, type: 'work.state', cardId: 'working', working: true, agent: leo });
    expect(el('working').hidden).toBe(false);
    expect(count('running')).toBe('1');
    await controller.apply({ sequence: 2, type: 'work.state', cardId: 'working', working: false, agent: leo });
    expect(el('working').hidden).toBe(true);
    expect(count('running')).toBe('0');
    expect(empty('running').hidden).toBe(false);
  });

  it('keeps the current working agent visible when an earlier overlapping execution finishes', async () => {
    controller.setCardFilter(involvesLeo);
    await controller.apply({ sequence: 1, type: 'work.state', cardId: 'working', working: true, agent: mia });
    await controller.apply({ sequence: 2, type: 'work.state', cardId: 'working', working: true, agent: leo });
    const stopWorking = vi.spyOn(controller.presence, 'stopWorking');
    await controller.apply({ sequence: 3, type: 'work.state', cardId: 'working', working: false, agent: mia });

    expect(controller.getCard('working')?.workingAgent).toEqual(leo);
    expect(el('working').hidden).toBe(false);
    expect(el('working').querySelector('.agent-working-badge')?.textContent).toContain(leo.name);
    expect(count('running')).toBe('1');
    expect(stopWorking).toHaveBeenCalledWith(mia.id, 'working');
    expect(stopWorking).not.toHaveBeenCalledWith(leo.id, 'working');

    await controller.apply({ sequence: 4, type: 'work.state', cardId: 'working', working: false, agent: leo });
    expect(controller.getCard('working')?.workingAgent).toBeNull();
    expect(el('working').hidden).toBe(true);
    expect(count('running')).toBe('0');
  });

  it('preserves the filter and localized empty states on locale rerenders', () => {
    controller.setCardFilter(involvesLeo);
    controller.setMessages(hu);
    expect(visibleIds()).toEqual(['lead', 'review', 'done-leo']);
    expect(count('backlog')).toBe('2');
    expect(empty('running').textContent).toBe(hu.emptyColumn);
    expect(empty('running').hidden).toBe(false);
    expect(archiveButton().hidden).toBe(true);
    controller.setCardFilter(null);
    expect(visibleIds()).toHaveLength(6);
    expect(archiveButton().hidden).toBe(false);
  });

  it('suppresses full-column archive actions while filtered, including after live events', async () => {
    controller.setCardFilter(involvesLeo);
    expect(archiveButton().hidden).toBe(true);
    archiveButton().click();
    expect(document.querySelector('dialog')).toBeNull();
    await controller.apply({ sequence: 1, type: 'task.created', card: card('another-done', { state: 'done', lead: leo }) });
    expect(archiveButton().hidden).toBe(true);
    expect(onArchiveColumn).not.toHaveBeenCalled();

    controller.setCardFilter(null);
    expect(archiveButton().hidden).toBe(false);
    archiveButton().click();
    document.querySelector<HTMLButtonElement>('.dc-btn-delete')!.click();
    await tick();
    expect(onArchiveColumn).toHaveBeenCalledWith('done');
  });

  it('also guards a column archive confirmation opened before filtering changed', async () => {
    archiveButton().click();
    controller.setCardFilter(involvesLeo);
    document.querySelector<HTMLButtonElement>('.dc-btn-delete')!.click();
    await tick();
    expect(onArchiveColumn).not.toHaveBeenCalled();
    document.querySelector<HTMLButtonElement>('.dc-btn-cancel')!.click();
  });

  it('keyboard reordering skips hidden neighbours while preserving canonical positions', async () => {
    controller.setCardFilter(involvesLeo);
    el('lead').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }));
    await tick();
    expect(onMoveRequest).toHaveBeenCalledWith(expect.objectContaining({ cardId: 'lead', toColumnId: 'backlog', toIndex: 2 }));
    expect(visibleIds().slice(0, 2)).toEqual(['review', 'lead']);
    controller.setCardFilter(null);
    expect(visibleIds().slice(0, 3)).toEqual(['other', 'review', 'lead']);
    const list = root.querySelector<HTMLElement>('.kanban-cards')!;
    expect(Sortable.get(list)?.options.draggable).toBe('.kanban-card:not([hidden])');
  });
});
