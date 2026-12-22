import { describe, expect, it } from 'vitest';
import type { ServerCard, ServerEvent } from '../src/client/api';
import { displayState, EventMapper, toBoardCard } from '../src/client/mapping';

const card = (over: Partial<ServerCard> = {}): ServerCard => ({
  id: 'w1', title: 'Login', type: 'task', priority: 'medium', state: 'running', phase: 'Implementation', parent: null, lead: null,
  reviewers: [], commentCount: 0, subtasks: [], workingAgent: null, reviewVerdict: null, dependsOn: [], runState: 'active',
  blockedReason: null, pendingApprovalId: null, progress: null, ...over,
});
const event = (type: string, payload: Record<string, unknown>): ServerEvent => ({ projectId: 'p1', type, payload: { workItemId: 'w1', ...payload }, actor: 'orchestrator', createdAt: '' });
const both = { review: true, deploy: true };

describe('Optional Review and Deploy columns (Board settings)', () => {
  it('shows finished work waiting for a person in Review and merged work in Deploy, only when the column is on', () => {
    const waiting = card({ state: 'waiting_approval', reviewPending: true });
    expect(displayState(waiting, both)).toBe('review');
    expect(displayState(waiting)).toBe('waiting_approval');
    // An approval in the middle of the run waits for the person there too.
    expect(displayState(card({ state: 'waiting_approval', reviewPending: false }), both)).toBe('review');
    expect(displayState(card({ state: 'waiting_approval', reviewPending: false }))).toBe('waiting_approval');
    expect(displayState(card({ state: 'paused' }), both)).toBe('paused');
    const merged = card({ state: 'done', integrated: true });
    expect(displayState(merged, both)).toBe('deployed');
    expect(displayState(merged, { review: true, deploy: false })).toBe('done');
    expect(toBoardCard(merged, both).state).toBe('deployed');
    expect(toBoardCard(merged).state).toBe('done');
  });

  it('moves a card into Review when the final review is requested, and out when a person decides', () => {
    const mapper = new EventMapper([card({ progress: { done: 2, total: 3 } })], [], both);
    // The agents' last activity line gives way to what the card waits for.
    expect(mapper.map(event('approval.requested', { approvalId: 'a1', state: 'waiting_approval', finalReview: true }))[1])
      .toEqual({ type: 'agent.progress', cardId: 'w1', progress: 67, status: 'running', message: 'Waiting for your review' });
    expect(mapper.map(event('work_item.state_changed', { from: 'validating', to: 'waiting_approval' }))).toMatchObject([{ type: 'status.changed', cardId: 'w1', state: 'review', agent: { id: 'cortex', name: 'Cortex', avatarUrl: '/brand/orqestria-mark.png' } }]);
    expect(mapper.cards.get('w1')!.pendingApprovalId).toBe('a1');
    mapper.map(event('approval.decided', { approvalId: 'a1', decision: 'approve' }));
    expect(mapper.cards.get('w1')!.reviewPending).toBe(false);
    expect(mapper.map(event('work_item.state_changed', { from: 'waiting_approval', to: 'done' }))[0]).toMatchObject({ type: 'status.changed', state: 'done' });
  });

  it('moves an approval in the middle of the run into Review, and back once the run goes on', () => {
    const mapper = new EventMapper([card()], [], both);
    expect(mapper.map(event('approval.requested', { approvalId: 'a1', state: 'waiting_approval' }))[1]).toMatchObject({ message: 'Waiting for your approval' });
    expect(mapper.map(event('work_item.state_changed', { from: 'running', to: 'waiting_approval' }))[0]).toMatchObject({ state: 'review' });
    mapper.map(event('approval.decided', { approvalId: 'a1', decision: 'approve' }));
    expect(mapper.map(event('work_item.state_changed', { from: 'waiting_approval', to: 'running' }))[0]).toMatchObject({ state: 'running' });
  });

  it('keeps an approval in Running without the Review column', () => {
    const mapper = new EventMapper([card()], []);
    mapper.map(event('approval.requested', { approvalId: 'a1', state: 'waiting_approval' }));
    expect(mapper.map(event('work_item.state_changed', { from: 'running', to: 'waiting_approval' }))[0]).toMatchObject({ state: 'waiting_approval' });
  });

  it('moves done work to Deploy when it is merged, and leaves it in Done without the column', () => {
    const withDeploy = new EventMapper([card({ state: 'done', runState: 'completed' })], [], both);
    const out = withDeploy.map(event('integration.completed', { integrationId: 'i1', targetBranch: 'main' }));
    expect(out.map((e) => e.type)).toEqual(['status.changed', 'task.updated']);
    expect(out[0]).toMatchObject({ type: 'status.changed', cardId: 'w1', state: 'deployed', agent: { id: 'cortex', name: 'Cortex', avatarUrl: '/brand/orqestria-mark.png' } });

    const without = new EventMapper([card({ state: 'done', runState: 'completed' })], []);
    expect(without.map(event('integration.completed', { integrationId: 'i1' })).map((e) => e.type)).toEqual(['task.updated']);
    expect(without.cards.get('w1')!.integrated).toBe(true);
  });
});

describe('the Live column with automatic go-live', () => {
  const live = { review: false, deploy: true, live: true };

  it('with go-live on, a merged card stays in Done until it is live', () => {
    expect(displayState(card({ state: 'done', integrated: true }), live)).toBe('done');
    expect(displayState(card({ state: 'done', integrated: true, live: true }), live)).toBe('deployed');
    const mapper = new EventMapper([card({ state: 'done', runState: 'completed' })], [], live);
    expect(mapper.map(event('integration.completed', { integrationId: 'i1', targetBranch: 'main' })).map((e) => e.type)).toEqual(['task.updated']);
    const out = mapper.map({ projectId: 'p1', type: 'golive.published', payload: { workItemIds: ['w1', 'gone'], runId: 'r1' }, actor: 'orqestria:golive', createdAt: '' });
    expect(out[0]).toMatchObject({ type: 'status.changed', cardId: 'w1', state: 'deployed', agent: { id: 'cortex', name: 'Cortex', avatarUrl: '/brand/orqestria-mark.png' } });
    expect(mapper.cards.get('w1')!.live).toBe(true);
  });

  it('without go-live a published card changes nothing', () => {
    const mapper = new EventMapper([card({ state: 'done' })], [], { review: false, deploy: true });
    expect(mapper.map({ projectId: 'p1', type: 'golive.published', payload: { workItemIds: ['w1'] }, actor: 'x', createdAt: '' }).filter((e) => e.type === 'status.changed')).toEqual([]);
  });
});
