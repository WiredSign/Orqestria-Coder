import { getLocale, m } from '@orqestria/i18n';
import { BoardController } from '../src/board/controller';
import { locales } from '../src/i18n';
import type { BoardCard, BoardColumn, WorkItemState } from '../src/types';
import { orionPortrait, mayaPortrait } from './portraits';

/** The real task board, driven by sample orchestrator events. */
export async function createBoardDemo(host: HTMLElement, reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
  const messages = locales[getLocale()];
  const orion = { id: 'orion', name: 'Orion', avatarUrl: orionPortrait, color: '#6366f1' }; // i18n-ignore: agent name
  const maya = { id: 'maya', name: 'Maya', avatarUrl: mayaPortrait, color: '#ec4899' }; // i18n-ignore: agent name
  const columns: BoardColumn[] = [
    { id: 'backlog', title: messages.states.backlog, color: '#64748b', states: ['backlog'], quickAdd: true },
    { id: 'ready', title: messages.states.ready, color: '#3b82f6', states: ['ready'], quickAdd: true },
    { id: 'running', title: messages.states.running, color: '#f97316', states: ['running', 'waiting_approval', 'paused'] },
    { id: 'blocked', title: messages.states.blocked, color: '#ef4444', states: ['blocked', 'failed'] },
    { id: 'validating', title: messages.states.validating, color: '#8b5cf6', states: ['validating'] },
    { id: 'done', title: messages.states.done, color: '#22c55e', states: ['done'], archiveAll: true },
  ];
  const card: BoardCard = { id: 'demo-booking', title: m.demo_feature_booking(), type: 'task', priority: 'high',
    state: 'ready', lead: orion, reviewers: [maya], phase: m.demo_phase_planning(), fromChat: true };
  const controller = new BoardController({ root: host, columns, messages, reducedMotion,
    cards: [card,
      { id: 'demo-followup', title: m.demo_feature_reminder(), type: 'task', priority: 'medium', state: 'backlog', lead: maya },
      { id: 'demo-initial', title: m.demo_feature_created(), type: 'task', priority: 'medium', state: 'done', lead: orion }],
  });
  let sequence = 0;
  const states: WorkItemState[] = ['ready', 'running', 'validating', 'done'];
  const phases = [m.demo_phase_planning(), m.demo_phase_implementation(), m.demo_phase_testing(), m.demo_phase_done()];
  const show = async (phase: number) => {
    const state = states[phase]!;
    await controller.apply({ sequence: ++sequence, type: 'status.changed', cardId: card.id, state });
    await controller.apply({ sequence: ++sequence, type: 'task.updated', card: { ...card, state, phase: phases[phase],
      workingAgent: phase === 1 ? orion : phase === 2 ? maya : null,
      reviewVerdict: phase === 3 ? 'approved' : null } });
    const board = host.querySelector<HTMLElement>('.kanban-board');
    const column = host.querySelector<HTMLElement>(`.kanban-column[data-column-id="${state}"]`);
    if (board && column) board.scrollTo({ left: column.offsetLeft - board.offsetLeft - (board.clientWidth - column.clientWidth) / 2,
      behavior: reducedMotion() ? 'instant' : 'smooth' });
  };
  await show(0);
  return { show, destroy: () => controller.destroy() };
}
