import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoardController } from '../src/board/controller';
import { en } from '../src/i18n';
import type { BoardCard, BoardColumn, MoveRequest, MoveResult } from '../src/types';

const columns: BoardColumn[] = [
  { id: 'backlog', title: 'Backlog', color: '#64748b', states: ['backlog'] },
  { id: 'ready', title: 'Ready', color: '#3b82f6', states: ['ready'] },
  { id: 'done', title: 'Done', color: '#22c55e', states: ['done'] },
];

function cards(): BoardCard[] {
  return [
    { id: 'a', title: 'Card A', type: 'task', priority: 'high', state: 'backlog' },
    { id: 'b', title: 'Card B', type: 'task', priority: 'low', state: 'backlog' },
    { id: 'e', title: 'Epic', type: 'epic', priority: 'low', state: 'backlog' },
    { id: 'r', title: 'Card R', type: 'task', priority: 'low', state: 'ready' },
  ];
}

let root: HTMLElement;
let controller: BoardController;

function mount(onMoveRequest: (r: MoveRequest) => Promise<MoveResult>, canMove?: (c: BoardCard, col: BoardColumn) => boolean) {
  root = document.createElement('div');
  document.body.appendChild(root);
  controller = new BoardController({
    root,
    columns,
    cards: cards(),
    messages: en,
    reducedMotion: () => true,
    onMoveRequest,
    ...(canMove ? { canMove } : {}),
  });
}

afterEach(() => {
  controller.destroy();
  root.remove();
});

const cardEl = (id: string) => root.querySelector<HTMLElement>(`.kanban-card[data-task-id="${id}"]`)!;
const columnOf = (id: string) => cardEl(id).closest('.kanban-cards')?.getAttribute('data-column-id');
const order = (columnId: string) => Array.from(root.querySelectorAll(`.kanban-cards[data-column-id="${columnId}"] > .kanban-card`)).map((el) => (el as HTMLElement).dataset.taskId);
const press = (el: HTMLElement, key: string) => el.dispatchEvent(new KeyboardEvent('keydown', { key, altKey: true, bubbles: true }));
const settle = () => new Promise((r) => setTimeout(r, 60));

function deferred() {
  let resolve!: (r: MoveResult) => void;
  const promise = new Promise<MoveResult>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('human moves', () => {
  it('Alt+ArrowRight shows the move at once, asks the host and keeps it when confirmed', async () => {
    const answer = deferred();
    const onMove = vi.fn((_r: MoveRequest) => answer.promise);
    mount(onMove);
    press(cardEl('a'), 'ArrowRight');

    expect(columnOf('a')).toBe('ready');
    expect(cardEl('a').classList.contains('is-pending')).toBe(true);
    expect(onMove).toHaveBeenCalledWith({
      cardId: 'a', fromColumnId: 'backlog', toColumnId: 'ready', toIndex: 0, fromState: 'backlog', targetState: 'ready',
    });

    answer.resolve({ ok: true });
    await settle();
    expect(columnOf('a')).toBe('ready');
    expect(cardEl('a').classList.contains('is-pending')).toBe(false);
    expect(controller.getCard('a')?.state).toBe('ready');
    expect(root.querySelector('[aria-live="polite"]')?.textContent).toBe('“Card A” moved to Ready, position 1 of 2');
  });

  it('slides the card back to its exact position when the host refuses', async () => {
    mount(async () => ({ ok: false, reason: 'tests are failing' }));
    press(cardEl('b'), 'ArrowRight');
    await settle();
    expect(order('backlog')).toEqual(['a', 'b', 'e']);
    expect(controller.getCard('b')?.state).toBe('backlog');
    expect(cardEl('b').classList.contains('is-rejected')).toBe(true);
    expect(root.querySelector('[aria-live="polite"]')?.textContent).toBe('“Card B” could not be moved: tests are failing');
  });

  it('treats a thrown error from the host as a refusal', async () => {
    mount(async () => {
      throw new Error('orchestrator offline');
    });
    press(cardEl('a'), 'ArrowRight');
    await settle();
    expect(columnOf('a')).toBe('backlog');
  });

  it('respects canMove without asking the host', async () => {
    const onMove = vi.fn(async (): Promise<MoveResult> => ({ ok: true }));
    mount(onMove, (card, column) => card.type !== 'epic' || column.id === 'backlog');
    press(cardEl('e'), 'ArrowRight');
    await settle();
    expect(onMove).not.toHaveBeenCalled();
    expect(columnOf('e')).toBe('backlog');
    expect(root.querySelector('[aria-live="polite"]')?.textContent).toBe('“Epic” cannot be moved to Ready');
  });

  it('Alt+ArrowDown reorders inside a column without changing state', async () => {
    const onMove = vi.fn(async (_r: MoveRequest): Promise<MoveResult> => ({ ok: true }));
    mount(onMove);
    press(cardEl('a'), 'ArrowDown');
    await settle();
    expect(order('backlog')).toEqual(['b', 'a', 'e']);
    expect(onMove.mock.calls[0]?.[0]).toMatchObject({ toColumnId: 'backlog', toIndex: 1, targetState: 'backlog' });
  });

  it('does not move past the first or last column', async () => {
    const onMove = vi.fn(async (): Promise<MoveResult> => ({ ok: true }));
    mount(onMove);
    press(cardEl('a'), 'ArrowLeft');
    press(cardEl('a'), 'ArrowUp');
    await settle();
    expect(onMove).not.toHaveBeenCalled();
  });

  it('holds orchestrator events for a card until its pending move is answered', async () => {
    const answer = deferred();
    mount(() => answer.promise);
    press(cardEl('a'), 'ArrowRight');
    const applied = controller.apply({ sequence: 1, type: 'status.changed', cardId: 'a', state: 'done' });
    await settle();
    expect(columnOf('a')).toBe('ready');

    answer.resolve({ ok: true });
    await applied;
    expect(columnOf('a')).toBe('done');
    expect(controller.getCard('a')?.state).toBe('done');
  });

  it('reverts a drag-and-drop move (already placed by SortableJS) to its origin', async () => {
    mount(async () => ({ ok: false }));
    const ready = root.querySelector<HTMLElement>('.kanban-cards[data-column-id="ready"]')!;
    const origin = { list: cardEl('b').parentElement as HTMLElement, index: 1 };
    ready.appendChild(cardEl('b'));
    await controller.requestMove('b', 'ready', 1, { alreadyMoved: true, origin });
    expect(order('backlog')).toEqual(['a', 'b', 'e']);
    expect(order('ready')).toEqual(['r']);
  });

  it('marks cards with the keyboard hint when moves are enabled', () => {
    mount(async () => ({ ok: true }));
    const hintId = cardEl('a').getAttribute('aria-describedby');
    expect(hintId && document.getElementById(hintId)?.textContent).toContain('Alt + arrow keys');
    expect(cardEl('a').getAttribute('aria-keyshortcuts')).toContain('Alt+ArrowRight');
  });
});
