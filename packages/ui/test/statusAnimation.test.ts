import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoardController } from '../src/board/controller';
import { EventMapper, toBoardCard } from '../src/client/mapping';
import type { ServerCard, ServerEvent } from '../src/client/api';
import { en } from '../src/i18n';
import type { WorkItemState } from '../src/types';

const leo = { id: 'leo', name: 'Leo', provider: 'codex', avatarUrl: null };
const card = (state: WorkItemState, assigned = true): ServerCard => ({
  id: 'w1', title: 'Task', type: 'task', priority: 'medium', state, phase: null, parent: null,
  lead: assigned ? leo : null, reviewers: [], commentCount: 0, subtasks: [], workingAgent: null,
  reviewVerdict: null, dependsOn: [], runState: 'active', blockedReason: null,
  pendingApprovalId: null, progress: null,
});
const event = (type: string, payload: Record<string, unknown>, actor = 'orchestrator'): ServerEvent => ({
  type, payload: { workItemId: 'w1', ...payload }, actor, projectId: 'p1', createdAt: '',
});
let controller: BoardController | undefined;
afterEach(() => {
  controller?.destroy();
  controller = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('runtime status events carry cards before metadata updates', () => {
  it.each([
    { title: 'automatic start before lead selection', from: 'ready', to: 'running', assigned: false, live: false,
      change: event('work_item.state_changed', { to: 'running' }), agent: 'cortex' },
    { title: 'work waiting for a person', from: 'running', to: 'review', assigned: true, live: false,
      change: event('work_item.state_changed', { to: 'waiting_approval' }), agent: 'leo' },
    { title: 'integration completed', from: 'done', to: 'deployed', assigned: true, live: false,
      change: event('integration.completed', {}), agent: 'leo' },
    { title: 'publication completed', from: 'done', to: 'deployed', assigned: true, live: true,
      change: event('golive.published', { workItemIds: ['w1'] }, 'orqestria:golive'), agent: 'leo' },
  ] as const)('$title', async ({ from, to, assigned, live, change, agent }) => {
    vi.useFakeTimers();
    const initial = card(from, assigned);
    const options = { review: true, deploy: true, live };
    const mapper = new EventMapper([initial], [leo], options);
    const root = document.body.appendChild(document.createElement('div'));
    controller = new BoardController({ root, messages: en, reducedMotion: () => false,
      cards: [toBoardCard(initial, options)],
      columns: [from, to].map(id => ({ id, title: id, color: '#64748b', states: [id] })),
    });
    const move = vi.spyOn(controller.presence, 'moveToCard');
    const drag = vi.spyOn(controller.presence, 'dragCardTo');
    const changes = mapper.map(change);
    const pending = changes.map((change, index) => controller!.apply({ ...change, sequence: index + 1 }));
    await vi.advanceTimersByTimeAsync(1600);
    expect(move).toHaveBeenCalledWith(expect.objectContaining({ id: agent }), expect.any(HTMLElement));
    expect(document.querySelector('.ai-cursor.is-dragging .kanban-cursor-clone.is-visible')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(5000);
    await Promise.all(pending);
    expect(drag).toHaveBeenCalledTimes(1);
    expect(root.querySelector('[data-task-id="w1"]')?.parentElement?.dataset.columnId).toBe(to);
    expect(controller.getCard('w1')?.lead?.id).toBe(assigned ? 'leo' : undefined);
  });

  it('does not turn a human status move into an agent action', () => {
    const mapper = new EventMapper([card('backlog', false)], [leo]);
    expect(mapper.map(event('work_item.state_changed', { to: 'ready' }, 'user'))[0]).not.toHaveProperty('agent');
  });
});
