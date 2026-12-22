import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n';
import { bumpCommentCount, renderCard, setCardProgress, setCardWorking } from '../src/render/card';
import type { BoardCard } from '../src/types';
import { toBoardCard } from '../src/client/mapping';
import type { ServerCard } from '../src/client/api';
import { BoardController } from '../src/board/controller';

const ctx = { messages: en, stateColor: () => '#3b82f6' };
const leo = { id: 'leo', name: 'Leo', avatarUrl: '/agents/leo.webp' };

const base: BoardCard = {
  id: 'c1',
  title: 'Fix login',
  type: 'bug',
  priority: 'urgent',
  state: 'running',
  lead: leo,
  reviewers: [{ id: 'maya', name: 'Maya' }],
  phase: 'Implementation',
};

describe('renderCard', () => {
  it('shows the tokens its runs took as a small figure, with the full count on hover, and nothing before any were reported', () => {
    const el = renderCard({ ...base, tokens: 1_234_567 }, ctx);
    const figure = el.querySelector<HTMLElement>('.kanban-card__meta .card-tokens');
    expect(figure?.textContent).toBe('1.2M');
    expect(figure?.title).toContain('1,234,567');
    expect(renderCard({ ...base, tokens: null }, ctx).querySelector('.card-tokens')).toBeNull();
  });

  it('shows an unmeasured recovery activity without inventing a percentage', () => {
    const el = renderCard(base, ctx);
    setCardProgress(el, { progress: null, status: 'running', message: 'Checking the missing data source' }, en);
    expect(el.textContent).toContain('Checking the missing data source');
    expect(el.querySelector('.agent-progress__pct')).toBeNull();
    expect(el.querySelector('[aria-valuenow]')).toBeNull();
    expect(el.querySelector('[role="status"]')).not.toBeNull();
  });

  it('opens each related record without opening the task card', () => {
    const card = toBoardCard({ ...base, reviewers: [], subtasks: [], links: {
      chatConversationId: 'chat/1', roadmap: [{ id: 'part/1', title: 'Accounts' }, { id: 'part2', title: 'Invoices' }], git: true,
      documents: [{ id: 'doc/1', title: 'Specification' }, { id: 'doc2', title: 'Decision' }],
      errors: [{ id: 'err/1', number: 12 }], security: [{ id: 'finding/1', title: 'Vulnerability' }],
    } } as unknown as ServerCard);
    const el = renderCard(card, ctx);
    expect(el.querySelector('.kanban-card__chips .chip--link')).toBeNull();
    expect([...el.querySelectorAll('.kanban-card__links a[href]')].map(a => a.getAttribute('href'))).toEqual([
      '#/hub/chat/chat%2F1', '#/roadmap/item/part%2F1', '#/roadmap/item/part2', '#/git/item/c1', '#/errors/ticket/err%2F1', '#/project-security/finding/finding%2F1',
    ]);
    const onOpenCard = vi.fn();
    const root = document.body.appendChild(document.createElement('div'));
    const board = new BoardController({ root, columns: [{ id: 'running', title: 'Running', color: '#000', states: ['running'] }], cards: [card], messages: en, onOpenCard });
    expect(root.querySelectorAll('.chip--knowledge')).toHaveLength(1);
    expect(root.querySelectorAll('.chip--roadmap')).toHaveLength(1);
    const documents = root.querySelector('details')!;
    expect(documents).not.toBeNull();
    expect([...documents.querySelectorAll('a')].map(a => a.textContent)).toEqual(['Accounts', 'Invoices']);
    documents.querySelector('summary')!.click();
    root.querySelectorAll<HTMLAnchorElement>('.kanban-card__links a[href]').forEach(a => a.click());
    expect(onOpenCard).not.toHaveBeenCalled();
    board.destroy();
    root.remove();
  });

  it('renders type and priority chips, title, avatars and phase', () => {
    const el = renderCard(base, ctx);
    expect(el.dataset.taskId).toBe('c1');
    expect(el.getAttribute('tabindex')).toBe('0');
    expect(el.querySelector('.chip--bug')?.textContent).toBe('Bug');
    expect(el.querySelector('.chip--urgent')?.textContent).toBe('Urgent');
    expect(el.querySelector('.kanban-card__title')?.textContent).toBe('Fix login');
    expect(el.getAttribute('aria-labelledby')).toBe(el.querySelector('.kanban-card__title')?.id);
    expect(el.querySelectorAll('.avatar')).toHaveLength(2);
    expect(el.querySelector('.card-phase')?.textContent).toBe('Implementation');
  });

  it('never interprets titles, names or parent titles as HTML', () => {
    const payload = '<img src=x onerror="window.__xss=1">';
    const el = renderCard({
      ...base,
      title: payload,
      parent: { id: 'p', title: payload },
      lead: { id: 'x', name: payload },
      subtasks: [{ id: 's', title: payload, state: 'ready' }],
    }, ctx);
    expect(el.querySelector('img[src="x"]')).toBeNull();
    expect(el.querySelector('.kanban-card__title')?.textContent).toBe(payload);
    expect(el.querySelector('.kanban-card__parent span')?.textContent).toBe(payload);
  });

  it('shows a state chip only for branch states', () => {
    expect(renderCard(base, ctx).querySelector('[data-state-chip]')).toBeNull();
    expect(renderCard({ ...base, state: 'paused' }, ctx).querySelector('[data-state-chip]')?.textContent).toBe('Paused');
  });

  it('names the task a waiting card depends on and links to it', () => {
    expect(renderCard(base, ctx).querySelector('.kanban-card__waiting')).toBeNull();
    const el = renderCard({ ...base, state: 'ready', waitingOn: { id: 'd1', title: 'Write the contract', state: 'blocked', more: 1 } }, ctx);
    const row = el.querySelector('.kanban-card__waiting')!;
    expect(row.textContent).toBe('Waits for Write the contract+1Blocked');
    expect(row.querySelector('a')?.dataset.dependencyId).toBe('d1');
  });

  it('shows where the run stands as step dots instead of the phase chip', () => {
    const el = renderCard({ ...base, phase: 'Legal check', steps: ['done', 'done', 'active', 'pending', 'pending'] }, ctx);
    const row = el.querySelector('.card-steps')!;
    expect(row.getAttribute('role')).toBe('img');
    expect(row.getAttribute('aria-label')).toBe('Step 3 of 5: Legal check');
    expect([...row.querySelectorAll('.card-steps__dot')].map((d) => d.getAttribute('data-step'))).toEqual(['done', 'done', 'active', 'pending', 'pending']);
    expect(row.querySelector('.card-steps__label')?.textContent).toBe('Legal check');
    expect(row.querySelector('.card-steps__count')?.textContent).toBe('3/5');
    expect(el.querySelector('.card-phase')).toBeNull();
  });

  it('says all steps are done once the run completed', () => {
    const row = renderCard({ ...base, phase: 'Done', steps: ['done', 'done', 'done'] }, ctx).querySelector('.card-steps')!;
    expect(row.getAttribute('aria-label')).toBe('All 3 steps done');
    expect(row.querySelector('.card-steps__count')?.textContent).toBe('3/3');
  });

  it('keeps the phase chip for a run of a single step', () => {
    const el = renderCard({ ...base, steps: ['active'] }, ctx);
    expect(el.querySelector('.card-steps')).toBeNull();
    expect(el.querySelector('.card-phase')?.textContent).toBe('Implementation');
  });

  it('renders the subtask strip with status pills', () => {
    const el = renderCard({ ...base, subtasks: [{ id: 's1', title: 'Write test', state: 'ready' }] }, ctx);
    expect(el.querySelector('.subtask-link .status-pill')?.textContent).toBe('Ready');
  });
});

describe('card live updates', () => {
  it('toggles the working badge and the lead avatar ring', () => {
    const el = renderCard(base, ctx);
    setCardWorking(el, leo, en);
    expect(el.querySelector('.agent-working-badge')?.textContent).toBe('● Leo is working');
    expect(el.querySelector('.assigned-agent-avatar')?.classList.contains('agent-avatar-working')).toBe(true);
    setCardWorking(el, null, en);
    expect(el.querySelector('.agent-working-badge')).toBeNull();
    expect(el.querySelector('.agent-avatar-working')).toBeNull();
  });

  it('creates the comment badge on first comment and increments it afterwards', () => {
    const el = renderCard(base, ctx);
    expect(bumpCommentCount(el, en)).toBe(1);
    expect(bumpCommentCount(el, en)).toBe(2);
    expect(el.querySelector('.card-comment-num')?.textContent).toBe('2');
  });

  it('exposes progress through role=progressbar and aria-valuenow', () => {
    const el = renderCard(base, ctx);
    setCardProgress(el, { progress: 42.4, status: 'running', message: 'Running tests', agentName: 'Leo' }, en);
    const bar = el.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute('aria-valuenow')).toBe('42');
    expect(el.querySelector('.agent-progress__label')?.textContent).toBe('Leo: Running tests');
    setCardProgress(el, { progress: 10, status: 'failed', message: 'Build broke' }, en);
    expect(el.querySelector('.agent-progress--failed')).not.toBeNull();
    expect(el.querySelectorAll('.agent-progress')).toHaveLength(1);
  });

  it('clears a previous agent’s progress line when another agent starts working on the card or when work finishes', () => {
    const el = renderCard(base, ctx);
    setCardProgress(el, { progress: 25, status: 'running', message: 'Reviewing changes', agentName: 'Aria' }, en);
    expect(el.querySelector('.agent-progress__label')?.textContent).toBe('Aria: Reviewing changes');
    setCardWorking(el, leo, en);
    expect(el.querySelector('.agent-progress')).toBeNull();
    setCardProgress(el, { progress: 0, status: 'running', message: 'Running a command', agentName: 'Leo' }, en);
    expect(el.querySelector('.agent-progress')).not.toBeNull();
    setCardWorking(el, null, en);
    expect(el.querySelector('.agent-progress')).toBeNull();
  });
});

describe('a stopped task’s card', () => {
  it('offers Start, without a Stopped mark, on ready work that never ran', () => {
    const el = renderCard({ ...base, state: 'ready', stoppedTask: { id: 'task-1', started: false } }, ctx);
    expect(el.querySelector('.chip--stopped')).toBeNull();
    expect(el.querySelector('[data-continue-task="task-1"]')!.textContent).toContain(en.startTask);
  });

  it('shows Stopped and a Continue button that continues its task without opening the card', async () => {
    const el = renderCard({ ...base, state: 'paused', stoppedTask: { id: 'task-1', started: true } }, ctx);
    expect(el.querySelector('.chip--stopped')?.textContent).toContain(en.stoppedChip);
    const button = el.querySelector<HTMLButtonElement>('[data-continue-task="task-1"]')!;
    expect(button.textContent).toContain(en.continueTask);
    const root = document.createElement('div');
    document.body.appendChild(root);
    const onContinueTask = vi.fn(async () => {});
    const onOpenCard = vi.fn();
    new BoardController({ root, columns: [{ id: 'ready', title: 'Ready', color: '#3b82f6', states: ['ready'] }] as never, cards: [{ ...base, state: 'ready', stoppedTask: { id: 'task-1', started: true } }], messages: en, onContinueTask, onOpenCard });
    root.querySelector<HTMLButtonElement>('[data-continue-task]')!.click();
    expect(onContinueTask).toHaveBeenCalledWith('task-1');
    expect(onOpenCard).not.toHaveBeenCalled();
    root.remove();
  });

  it('shows neither on an ordinary card', () => {
    const el = renderCard(base, ctx);
    expect(el.querySelector('.chip--stopped, [data-continue-task]')).toBeNull();
  });
});
