import { afterEach, describe, expect, it } from 'vitest';
import type { ServerCard, ServerEvent } from '../src/client/api';
import { EventMapper, toBoardCard } from '../src/client/mapping';

const card = (over: Partial<ServerCard> = {}): ServerCard => ({
  id: 'w1', title: 'Review the supplier contract', type: 'task', priority: 'medium', state: 'running', phase: null, parent: null,
  lead: null, reviewers: [], commentCount: 0, subtasks: [], workingAgent: null, reviewVerdict: null, dependsOn: [],
  runState: null, blockedReason: null, pendingApprovalId: null, progress: null, ...over,
});
const event = (type: string, payload: Record<string, unknown>): ServerEvent => ({ type, payload, projectId: 'project', createdAt: '' });
const previous = localStorage.getItem('orqestria.locale');

afterEach(() => (previous === null ? localStorage.removeItem('orqestria.locale') : localStorage.setItem('orqestria.locale', previous)));

describe('board card steps', () => {
  it('shows each step of the run and names the current one in the page language', () => {
    localStorage.setItem('orqestria.locale', 'hu');
    const shown = toBoardCard(card({ runState: 'active', phase: 'Testing', phaseId: 'testing', progress: { done: 2, total: 4 } }));
    expect(shown.steps).toEqual(['done', 'done', 'active', 'pending']);
    expect(shown.phase).toBe('Tesztelés');
  });

  it('marks the current step with the run state and every step done once it completed', () => {
    expect(toBoardCard(card({ runState: 'blocked', progress: { done: 1, total: 3 } })).steps).toEqual(['done', 'blocked', 'pending']);
    expect(toBoardCard(card({ runState: 'waiting_approval', progress: { done: 0, total: 2 } })).steps).toEqual(['waiting', 'pending']);
    const done = toBoardCard(card({ state: 'done', runState: 'completed', phase: 'Done', progress: { done: 3, total: 3 } }));
    expect(done.steps).toEqual(['done', 'done', 'done']);
    expect(done.phase).toBe('Done');
  });

  it('leaves out the steps of an earlier run on work that waits to start again', () => {
    expect(toBoardCard(card({ state: 'ready', runState: 'failed', progress: { done: 1, total: 3 } })).steps).toBeNull();
    expect(toBoardCard(card({ state: 'backlog', runState: 'completed', progress: { done: 3, total: 3 } })).steps).toBeNull();
    expect(toBoardCard(card({ state: 'ready', runState: 'active', progress: { done: 0, total: 3 } })).steps).toEqual(['active', 'pending', 'pending']);
    expect(toBoardCard(card()).steps).toBeNull();
  });

  it('moves the dots when the runtime queues the next step and when the run stops', () => {
    const mapper = new EventMapper([card({ runState: 'active', phaseId: 'diagnosis', progress: { done: 0, total: 3 } })], []);
    const [queued] = mapper.map(event('phase_attempt.queued', { workItemId: 'w1', attemptId: 'a2', phase: 'fix', phaseTitle: 'Fix', phaseIndex: 1, phaseCount: 3 }));
    expect(queued).toMatchObject({ type: 'task.updated', card: { steps: ['done', 'active', 'pending'], phase: 'Fix' } });
    const [blocked] = mapper.map(event('run.blocked', { workItemId: 'w1', state: 'blocked', reason: 'Waiting' }));
    expect(blocked).toMatchObject({ card: { steps: ['done', 'blocked', 'pending'] } });
  });
});
