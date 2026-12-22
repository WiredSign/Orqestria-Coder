import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoardController } from '../src/board/controller';
import { en } from '../src/i18n';
import type { BoardCard, BoardColumn } from '../src/types';

const columns: BoardColumn[] = [
  { id: 'backlog', title: 'Backlog', color: '#64748b', states: ['backlog'] },
  { id: 'running', title: 'Running', color: '#f97316', states: ['running', 'paused'] },
  { id: 'validating', title: 'Validating', color: '#8b5cf6', states: ['validating'] },
];
const leo = { id: 'leo', name: 'Leo' };

function cards(): BoardCard[] {
  return [
    { id: 'a', title: 'Card A', type: 'task', priority: 'high', state: 'running', lead: leo },
    { id: 'b', title: 'Card B', type: 'task', priority: 'low', state: 'backlog' },
    { id: 'p', title: 'Parent', type: 'epic', priority: 'medium', state: 'backlog', subtasks: [{ id: 's', title: 'Child', state: 'backlog' }] },
    { id: 's', title: 'Child', type: 'subtask', priority: 'medium', state: 'backlog', parent: { id: 'p', title: 'Parent' } },
  ];
}

let root: HTMLElement;
let controller: BoardController;

const columnOf = (id: string) => root.querySelector(`.kanban-card[data-task-id="${id}"]`)?.closest('.kanban-cards')?.getAttribute('data-column-id');
const count = (columnId: string) => root.querySelector(`[data-count-for="${columnId}"]`)?.textContent;

beforeEach(() => {
  root = document.createElement('div');
  document.body.appendChild(root);
  controller = new BoardController({ root, columns, cards: cards(), messages: en, reducedMotion: () => true });
});

afterEach(() => {
  controller.destroy();
  root.remove();
});

describe('BoardController', () => {
  it.each([
    ['[data-subtask-id="s"] .status-pill', 's'],
    ['[data-parent-id="p"] span', 'p'],
  ])('opens the linked task details from %s without navigating', (selector, id) => {
    controller.destroy();
    const onOpenCard = vi.fn();
    controller = new BoardController({ root, columns, cards: cards(), messages: en, reducedMotion: () => true, onOpenCard });
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    root.querySelector(selector)!.dispatchEvent(event);
    expect(onOpenCard).toHaveBeenCalledExactlyOnceWith(id);
    expect(event.defaultPrevented).toBe(true);
  });

  it('renders each card into the column of its state, with counts', () => {
    expect(columnOf('a')).toBe('running');
    expect(columnOf('b')).toBe('backlog');
    expect(count('backlog')).toBe('3');
    expect(count('running')).toBe('1');
  });

  it('renders nested subtasks and child bugs as independent cards with links to their immediate parent', async () => {
    for (const [id, type, state] of [['nested', 'subtask', 'backlog'], ['child-bug', 'bug', 'running']] as const) {
      await controller.apply({ sequence: id === 'nested' ? 1 : 2, type: 'task.created', parentId: 's',
        card: { id, title: id, type, state, priority: 'medium', parent: { id: 's', title: 'Child' } } });
      expect(columnOf(id)).toBe(state);
      expect(root.querySelector(`.kanban-card[data-task-id="${id}"] [data-parent-id="s"]`)).not.toBeNull();
      expect(root.querySelector(`.kanban-card[data-task-id="s"] [data-subtask-id="${id}"]`)).not.toBeNull();
    }
  });

  it('moves a card on status.changed and updates counts and the parent subtask pill', async () => {
    await controller.apply({ sequence: 1, type: 'status.changed', cardId: 's', state: 'validating', agent: leo });
    expect(columnOf('s')).toBe('validating');
    expect(count('backlog')).toBe('2');
    expect(count('validating')).toBe('1');
    const pill = root.querySelector('.kanban-card[data-task-id="p"] .status-pill');
    expect(pill?.textContent).toBe('Validating');
  });

  it('ignores replayed or duplicate events by sequence number', async () => {
    await controller.apply({ sequence: 5, type: 'comment.posted', cardId: 'a', commentId: 'c1', isAgent: false });
    await controller.apply({ sequence: 5, type: 'comment.posted', cardId: 'a', commentId: 'c2', isAgent: false });
    await controller.apply({ sequence: 3, type: 'status.changed', cardId: 'a', state: 'backlog' });
    expect(root.querySelector('.kanban-card[data-task-id="a"] .card-comment-num')?.textContent).toBe('1');
    expect(columnOf('a')).toBe('running');
    expect(controller.lastAppliedSequence).toBe(5);
  });

  it('counts a comment once even if it arrives under two sequence numbers', async () => {
    await controller.apply({ sequence: 1, type: 'comment.posted', cardId: 'a', commentId: 'same', isAgent: false });
    await controller.apply({ sequence: 2, type: 'comment.posted', cardId: 'a', commentId: 'same', isAgent: false });
    expect(controller.getCard('a')?.commentCount).toBe(1);
  });

  it('shows and clears the working badge on work.state', async () => {
    await controller.apply({ sequence: 1, type: 'work.state', cardId: 'a', working: true, agent: leo });
    expect(root.querySelector('.kanban-card[data-task-id="a"] .agent-working-badge')).not.toBeNull();
    await controller.apply({ sequence: 2, type: 'work.state', cardId: 'a', working: false, agent: leo });
    expect(root.querySelector('.kanban-card[data-task-id="a"] .agent-working-badge')).toBeNull();
  });

  it('opens the knowledge section from one source badge without navigating', async () => {
    controller.destroy();
    const onOpenCard = vi.fn();
    const card: BoardCard = { ...cards()[0]!, links: { chatConversationId: null, roadmap: [], documents: [
      { id: 'spec', title: 'Specification' }, { id: 'design', title: 'Design' },
    ], errors: [], security: [], git: false } };
    controller = new BoardController({ root, columns, cards: [card], messages: en, reducedMotion: () => true, onOpenCard });
    const badge = root.querySelector<HTMLElement>('.chip--knowledge')!;
    badge.click();
    expect(onOpenCard).toHaveBeenCalledExactlyOnceWith('a', 'knowledge');
    expect(root.querySelectorAll('.chip--knowledge')).toHaveLength(1);
  });

  it('adds created subtasks to the parent strip and removes cards', async () => {
    await controller.apply({
      sequence: 1,
      type: 'task.created',
      parentId: 'p',
      agent: leo,
      card: { id: 'n', title: 'New child', type: 'subtask', priority: 'low', state: 'backlog', parent: { id: 'p', title: 'Parent' } },
    });
    expect(columnOf('n')).toBe('backlog');
    expect(root.querySelectorAll('.kanban-card[data-task-id="p"] .subtask-link')).toHaveLength(2);

    await controller.apply({ sequence: 2, type: 'task.removed', cardId: 'b', agent: leo });
    expect(root.querySelector('.kanban-card[data-task-id="b"]')).toBeNull();
    expect(controller.getCard('b')).toBeUndefined();
  });

  it('keeps per-card event order', async () => {
    const first = controller.apply({ sequence: 1, type: 'status.changed', cardId: 'b', state: 'running' });
    const second = controller.apply({ sequence: 2, type: 'status.changed', cardId: 'b', state: 'validating' });
    await Promise.all([first, second]);
    expect(columnOf('b')).toBe('validating');
  });

  it('carries a ready card after a human drop even when startup updates are queued', async () => {
    vi.useFakeTimers();
    controller.destroy();
    let accept!: (result: { ok: boolean }) => void;
    controller = new BoardController({
      root, columns: [...columns, { id: 'ready', title: 'Ready', color: '#3b82f6', states: ['ready'] }],
      cards: cards(), messages: en, reducedMotion: () => false,
      onMoveRequest: () => new Promise((resolve) => { accept = resolve; }),
    });
    try {
      const move = controller.requestMove('b', 'ready', 0);
      const events = [
        controller.apply({ sequence: 1, type: 'status.changed', cardId: 'b', state: 'ready' }),
        controller.apply({ sequence: 2, type: 'status.changed', cardId: 'b', state: 'running', agent: leo }),
        controller.apply({ sequence: 3, type: 'task.updated', card: { ...cards()[1]!, state: 'running', lead: leo } }),
        controller.apply({ sequence: 4, type: 'work.state', cardId: 'b', working: true, agent: leo }),
      ];
      accept({ ok: true });
      await move;
      await vi.advanceTimersByTimeAsync(1600);
      expect(document.querySelector('.ai-cursor.is-dragging .kanban-cursor-clone.is-visible')).not.toBeNull();
      expect(root.querySelector('[data-task-id="b"].kanban-ghost')).not.toBeNull();
      await vi.advanceTimersByTimeAsync(5000);
      await Promise.all(events);
      expect(columnOf('b')).toBe('running');
      expect(document.querySelector('.kanban-cursor-clone')).toBeNull();
      expect(controller.getCard('b')?.workingAgent?.id).toBe(leo.id);
    } finally {
      controller.destroy();
      vi.useRealTimers();
    }
  });

  it('skips superseded moves while animating the latest status in a burst', async () => {
    vi.useFakeTimers();
    controller.destroy();
    controller = new BoardController({ root, columns, cards: cards(), messages: en, reducedMotion: () => false });
    const drag = vi.spyOn(controller.presence, 'dragCardTo');
    try {
      const events = [
        controller.apply({ sequence: 1, type: 'status.changed', cardId: 'b', state: 'running', agent: leo }),
        controller.apply({ sequence: 2, type: 'status.changed', cardId: 'b', state: 'validating', agent: leo }),
        controller.apply({ sequence: 3, type: 'agent.progress', cardId: 'b', progress: 25, status: 'running' }),
      ];
      await vi.advanceTimersByTimeAsync(5000);
      await Promise.all(events);
      expect(drag).toHaveBeenCalledTimes(1);
      expect(drag.mock.calls[0]?.[2].dataset.columnId).toBe('validating');
      expect(columnOf('b')).toBe('validating');
    } finally {
      controller.destroy();
      vi.useRealTimers();
    }
  });

  it('announces agent actions through a polite live region', async () => {
    await controller.apply({ sequence: 1, type: 'status.changed', cardId: 'b', state: 'running', agent: leo });
    await new Promise((r) => setTimeout(r, 50));
    const live = root.querySelector('[aria-live="polite"]');
    expect(live?.textContent).toBe('Leo moved “Card B” to Running');
  });

  it('drops stale running progress when refreshing an idle card and releases locks if refresh replaces a chosen card', async () => {
    controller.destroy();
    controller = new BoardController({
      root, columns: [...columns, { id: 'done', title: 'Done', color: '#22c55e', states: ['done'] }],
      cards: cards(), messages: en, reducedMotion: () => true, onMoveRequest: async () => ({ ok: true }),
    });
    await controller.apply({ sequence: 1, type: 'work.state', cardId: 'a', working: true, agent: leo });
    await controller.apply({ sequence: 2, type: 'agent.progress', cardId: 'a', progress: 0, status: 'running', message: 'Running a command', agent: leo });
    expect(root.querySelector('.kanban-card[data-task-id="a"] .agent-progress')).not.toBeNull();
    // Simulate a card chosen by pointerdown right before a card refresh replaces its DOM node.
    (controller as unknown as { lock(id: string): void }).lock('a');
    (controller as unknown as { refreshCard(id: string): void }).refreshCard('a');
    await controller.apply({ sequence: 3, type: 'task.updated', card: { ...cards()[0]!, state: 'validating', workingAgent: null, phase: 'Preview' } });
    expect(root.querySelector('.kanban-card[data-task-id="a"] .agent-progress')).toBeNull();
    await controller.apply({ sequence: 4, type: 'status.changed', cardId: 'a', state: 'done', agent: leo });
    expect(columnOf('a')).toBe('done');
  });
});
