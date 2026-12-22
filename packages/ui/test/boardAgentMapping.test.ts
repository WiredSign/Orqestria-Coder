import { describe, expect, it } from 'vitest';
import type { ServerCard, ServerEvent } from '../src/client/api';
import { EventMapper } from '../src/client/mapping';

const leo = { id: 'leo', name: 'Leo', avatarUrl: '/agents/leo.webp', provider: 'claude-code' };
const maya = { id: 'maya', name: 'Maya', avatarUrl: '/agents/maya.webp', provider: 'codex' };
const nova = { id: 'nova', name: 'Nova', avatarUrl: '/agents/nova.webp', provider: 'codex' };
const agents = [leo, maya, nova];
const card = (over: Partial<ServerCard> = {}): ServerCard => ({
  id: 'w1', title: 'Settings page', type: 'task', priority: 'medium', state: 'backlog', phase: null, parent: null,
  lead: null, reviewers: [], commentCount: 0, subtasks: [], workingAgent: null, reviewVerdict: null, dependsOn: [],
  runState: null, blockedReason: null, pendingApprovalId: null, progress: null, ...over,
});
const item = (over: Record<string, unknown> = {}) => ({
  id: 'w1', title: 'Settings page', type: 'task', priority: 'medium', state: 'backlog', parentId: null,
  preferredLeadAgentId: leo.id, manualReviewerIds: [maya.id], ...over,
});
const event = (type: string, payload: Record<string, unknown>): ServerEvent => ({ type, payload, projectId: 'project', createdAt: '' });

describe('board agent assignments in runtime events', () => {
  it('refreshes and removes navigation links without changing task state or assignment', () => {
    const mapper = new EventMapper([card({ lead: leo, state: 'running' })], agents);
    const links = { chatConversationId: 'chat-1', roadmap: [{ id: 'part-1', title: 'Plan' }], git: true, documents: [], errors: [], security: [] };
    expect(mapper.replaceLinks({ w1: links })).toMatchObject([{ type: 'task.updated', card: { state: 'running', lead: { id: leo.id }, links } }]);
    expect(mapper.replaceLinks({ w1: links })).toEqual([]);
    const removed = { ...links, roadmap: [] };
    expect(mapper.replaceLinks({ w1: removed })).toMatchObject([{ type: 'task.updated', card: { roadmap: false, links: removed } }]);
    expect(mapper.replaceLinks({ missing: links })).toEqual([]);
    expect(mapper.cards.has('missing')).toBe(false);
  });

  it('shows the saved lead and reviewers as soon as a work item is created', () => {
    const mapper = new EventMapper([], agents);
    const events = mapper.map(event('work_item.created', { workItem: item() }));
    expect(events).toMatchObject([{ type: 'task.created', card: { lead: { id: leo.id, avatarUrl: leo.avatarUrl }, reviewers: [{ id: maya.id }] } }]);
    expect(mapper.cards.get('w1')).toMatchObject({ lead: leo, reviewers: [maya], runState: null });
  });

  it('reassigns and clears saved allocations before the first run, preserving them on unrelated edits', () => {
    const mapper = new EventMapper([card({ lead: leo, reviewers: [maya] })], agents);
    const edited = mapper.map(event('work_item.updated', { workItemId: 'w1', workItem: item({ preferredLeadAgentId: maya.id, manualReviewerIds: [nova.id, nova.id] }) }));
    expect(edited).toMatchObject([{ type: 'task.updated', card: { lead: { id: maya.id }, reviewers: [{ id: nova.id }] } }]);
    mapper.map(event('work_item.updated', { workItemId: 'w1', workItem: { title: 'New settings' } }));
    expect(mapper.cards.get('w1')).toMatchObject({ title: 'New settings', lead: maya, reviewers: [nova] });
    const cleared = mapper.map(event('work_item.updated', { workItemId: 'w1', workItem: item({ preferredLeadAgentId: null, manualReviewerIds: [] }) }));
    expect(cleared).toMatchObject([{ type: 'task.updated', card: { lead: null, reviewers: [] } }]);
  });

  it('restores saved assignments when an archived card returns', () => {
    const mapper = new EventMapper([card({ lead: leo, reviewers: [maya] })], agents);
    mapper.map(event('work_item.archived', { workItemIds: ['w1'] }));
    expect(mapper.cards.has('w1')).toBe(false);
    const restored = mapper.map(event('work_item.restored', { workItems: [item()] }));
    expect(restored).toMatchObject([{ type: 'task.created', card: { lead: { id: leo.id }, reviewers: [{ id: maya.id }] } }]);
  });

  it.each(['active', 'completed', 'cancelled'])('preserves the latest run assignments on allocation edits for a %s run', (runState) => {
    const mapper = new EventMapper([card({ lead: maya, reviewers: [nova], runState })], agents);
    mapper.map(event('work_item.updated', { workItemId: 'w1', workItem: item() }));
    expect(mapper.cards.get('w1')).toMatchObject({ lead: maya, reviewers: [nova] });
  });

  it('recognizes a newly started run even when its runtime event carries no state', () => {
    const mapper = new EventMapper([card({ lead: leo, reviewers: [maya] })], agents);
    mapper.map(event('run.started', { workItemId: 'w1', runId: 'run' }));
    mapper.map(event('execution.started', { workItemId: 'w1', agentId: nova.id, role: 'lead' }));
    mapper.map(event('work_item.updated', { workItemId: 'w1', workItem: item({ preferredLeadAgentId: null, manualReviewerIds: [] }) }));
    expect(mapper.cards.get('w1')).toMatchObject({ lead: nova, reviewers: [maya], runState: 'active' });
  });

  it('retains reviewers after execution finishes and never duplicates them', () => {
    const mapper = new EventMapper([card({ lead: leo, runState: 'active' })], agents);
    const started = mapper.map(event('execution.started', { workItemId: 'w1', agentId: maya.id, role: 'reviewer' }));
    expect(started.map((e) => e.type)).toEqual(['task.updated', 'work.state']);
    expect(started[0]).toMatchObject({ card: { lead: { id: leo.id }, reviewers: [{ id: maya.id }] } });
    mapper.map(event('execution.finished', { workItemId: 'w1', agentId: maya.id }));
    expect(mapper.cards.get('w1')).toMatchObject({ reviewers: [maya], workingAgent: null });
    expect(mapper.map(event('execution.started', { workItemId: 'w1', agentId: maya.id, role: 'reviewer' })).map((e) => e.type)).toEqual(['work.state']);
    expect(mapper.cards.get('w1')!.reviewers).toEqual([maya]);
  });

  it('stops showing an agent at work once its execution was interrupted', () => {
    const mapper = new EventMapper([card({ lead: leo, runState: 'active' })], agents);
    mapper.map(event('execution.started', { workItemId: 'w1', agentId: leo.id, role: 'lead' }));
    const out = mapper.map(event('execution.interrupted', { workItemId: 'w1', agentId: leo.id, executionId: 'e1' }));
    expect(out).toMatchObject([{ type: 'work.state', cardId: 'w1', working: false, agent: { id: leo.id } }]);
    expect(mapper.cards.get('w1')!.workingAgent).toBeNull();
  });

  it('shows the project lead working on a blocked task, and when it needs the person', () => {
    const mapper = new EventMapper([card({ lead: leo, runState: 'blocked' })], agents);
    const working = mapper.map(event('recovery.action_requested', { workItemId: 'w1', runId: 'r1', kind: 'unblock_diagnosis' }));
    expect(working).toMatchObject([{ type: 'agent.progress', cardId: 'w1', status: 'running', message: expect.any(String) }]);
    expect(working[0]).toMatchObject({ progress: null });
    const waiting = mapper.map(event('recovery.decision_applied', { workItemId: 'w1', runId: 'r1', outcome: 'awaiting_unblock', stopReason: 'owner_decision' }));
    expect(waiting).toMatchObject([{ type: 'agent.progress', cardId: 'w1', status: 'running', message: expect.any(String) }]);
    expect(waiting[0]).not.toEqual(working[0]);
    expect(mapper.map(event('recovery.decision_applied', { workItemId: 'w1', runId: 'r1', outcome: 'running' }))).toEqual([]);
  });

  it.each(['recovery_exhausted', undefined])('does not call a technical or unclassified recovery stop a decision for the person (%s)', (stopReason) => {
    const mapper = new EventMapper([card({ runState: 'blocked' })], agents);
    const out = mapper.map(event('recovery.decision_applied', { workItemId: 'w1', runId: 'r1', outcome: 'awaiting_unblock', stopReason }));
    expect(out).toMatchObject([{ type: 'agent.progress', progress: null, status: 'failed' }]);
  });

  it('shows the project lead at work on a blocked card while its recovery reply is written', () => {
    const mapper = new EventMapper([card({ runState: 'blocked', state: 'blocked' })], agents);
    mapper.map(event('recovery.action_requested', { workItemId: 'w1', runId: 'r1', messageId: 'm1', kind: 'unblock_diagnosis' }));
    expect(mapper.map(event('chat.message_posted', { messageId: 'other', agentId: maya.id }))).toEqual([]);
    expect(mapper.map(event('chat.message_posted', { messageId: 'm1', agentId: maya.id })))
      .toContainEqual(expect.objectContaining({ type: 'work.state', cardId: 'w1', working: true, agent: expect.objectContaining({ id: maya.id }) }));
    expect(mapper.cards.get('w1')!.workingAgent).toMatchObject({ id: maya.id });
    expect(mapper.map(event('chat.message_completed', { messageId: 'm1', status: 'done' })))
      .toContainEqual(expect.objectContaining({ type: 'work.state', cardId: 'w1', working: false, agent: expect.objectContaining({ id: maya.id }) }));
    expect(mapper.cards.get('w1')!.workingAgent).toBeNull();
  });

  it('stops showing the lead at work once the recovery decision is applied, even after a reload', () => {
    const mapper = new EventMapper([card({ runState: 'blocked', state: 'blocked', workingAgent: maya })], agents);
    const out = mapper.map(event('recovery.decision_applied', { workItemId: 'w1', runId: 'r1', outcome: 'unblocking' }));
    expect(out).toContainEqual(expect.objectContaining({ type: 'work.state', cardId: 'w1', working: false, agent: expect.objectContaining({ id: maya.id }) }));
    expect(mapper.cards.get('w1')!.workingAgent).toBeNull();
  });

  it.each(['run.blocked', 'run.paused', 'run.cancelled'])('shows no agent at work when the run stops with %s', (type) => {
    const mapper = new EventMapper([card({ lead: leo, runState: 'active' })], agents);
    mapper.map(event('execution.started', { workItemId: 'w1', agentId: nova.id, role: 'reviewer' }));
    const out = mapper.map(event(type, { workItemId: 'w1', state: type.slice(4), reason: 'x' }));
    expect(out).toContainEqual(expect.objectContaining({ type: 'work.state', cardId: 'w1', working: false, agent: expect.objectContaining({ id: nova.id }) }));
    expect(mapper.cards.get('w1')!.workingAgent).toBeNull();
  });

  it('replaces previous-attempt reviewers as the next attempt starts selecting its agents', () => {
    const mapper = new EventMapper([card({ lead: leo, reviewers: [maya], runState: 'active' })], agents);
    const first = { workItemId: 'w1', attemptId: 'first', phaseTitle: 'Implementation' };
    mapper.map(event('phase_attempt.queued', first));
    mapper.map(event('execution.started', { workItemId: 'w1', attemptId: 'first', agentId: maya.id, role: 'reviewer' }));
    expect(mapper.map(event('phase_attempt.queued', first))).toEqual([]);
    expect(mapper.cards.get('w1')!.reviewers).toEqual([maya]);
    const queued = mapper.map(event('phase_attempt.queued', { workItemId: 'w1', attemptId: 'next', phaseTitle: 'Testing' }));
    expect(queued[0]).toMatchObject({ type: 'task.updated', card: { reviewers: [] } });
    mapper.map(event('execution.started', { workItemId: 'w1', attemptId: 'next', agentId: nova.id, role: 'reviewer' }));
    expect(mapper.map(event('phase_attempt.queued', first))).toEqual([]);
    expect(mapper.cards.get('w1')!.reviewers).toEqual([nova]);
    expect(mapper.cards.get('w1')!.phase).toBe('Testing');
  });

  it('does not clear known reviewers for a queue event without an attempt identity', () => {
    const mapper = new EventMapper([card({ reviewers: [maya], runState: 'active' })], agents);
    mapper.map(event('phase_attempt.queued', { workItemId: 'w1', phaseTitle: 'Testing' }));
    expect(mapper.cards.get('w1')!.reviewers).toEqual([maya]);
  });

  it('ignores an old queued event after observing the execution of a snapshot attempt', () => {
    const mapper = new EventMapper([card({ reviewers: [maya], runState: 'active' })], agents);
    mapper.map(event('execution.started', { workItemId: 'w1', attemptId: 'snapshot-attempt', agentId: maya.id, role: 'reviewer' }));
    expect(mapper.map(event('phase_attempt.queued', { workItemId: 'w1', attemptId: 'snapshot-attempt', phaseTitle: 'Testing' }))).toEqual([]);
    expect(mapper.cards.get('w1')!.reviewers).toEqual([maya]);
  });

  it('publishes a newly discovered reviewer after the comment with the complete updated count', () => {
    const mapper = new EventMapper([card({ commentCount: 2, runState: 'active' })], [leo]);
    const submitted = { workItemId: 'w1', attemptId: 'attempt', reviewerAgentId: maya.id, reviewerName: maya.name, avatarUrl: maya.avatarUrl, verdict: 'approved' };
    const review = mapper.map(event('review.submitted', submitted));
    expect(review.map((e) => e.type)).toEqual(['comment.posted', 'task.updated']);
    expect(review[0]).toMatchObject({ commentId: 'attempt:maya', agent: { id: maya.id } });
    expect(review[1]).toMatchObject({ card: { reviewers: [{ id: maya.id, name: maya.name, avatarUrl: maya.avatarUrl }], commentCount: 3 } });
    const another = mapper.map(event('review.submitted', { ...submitted, attemptId: 'next-attempt' }));
    expect(another.map((e) => e.type)).toEqual(['comment.posted']);
    expect(mapper.cards.get('w1')!.reviewers).toHaveLength(1);
    expect(mapper.cards.get('w1')!.commentCount).toBe(4);
  });
});
