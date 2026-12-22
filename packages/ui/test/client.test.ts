import { describe, expect, it } from 'vitest';
import type { ServerCard, ServerEvent } from '../src/client/api';
import { EventMapper, toBoardCard } from '../src/client/mapping';
import { openEventStream, parseSse } from '../src/client/stream';

const card = (over: Partial<ServerCard> = {}): ServerCard => ({
  id: 'w1', title: 'Fix login', type: 'subtask', priority: 'high', state: 'ready', phase: null, parent: null, lead: null, reviewers: [],
  commentCount: 0, subtasks: [], workingAgent: null, reviewVerdict: null, dependsOn: [], runState: null, blockedReason: null,
  pendingApprovalId: null, progress: null, ...over,
});
const leo = { id: 'a1', name: 'Leo', avatarUrl: '/agents/leo.webp', provider: 'claude-code' };
const ev = (type: string, payload: Record<string, unknown>, actor = 'orchestrator'): ServerEvent => ({ type, payload, actor, projectId: 'p', createdAt: '' });

describe('parseSse', () => {
  it('parses complete messages and keeps the remainder', () => {
    const out: Array<{ id?: string; event?: string; data: string }> = [];
    const rest = parseSse(': hello\n\nid: 7\nevent: x\ndata: {"a":1}\n\nid: 8\ndata: {"b"', (m) => out.push(m));
    expect(out).toEqual([{ id: '7', event: 'x', data: '{"a":1}' }]);
    expect(rest).toBe('id: 8\ndata: {"b"');
  });
});

describe('openEventStream', () => {
  it('sends the token in a header, resumes from the last id, and ignores replayed ids', async () => {
    const calls: Array<Record<string, string>> = [];
    const controller = new AbortController();
    const seen: number[] = [];
    let round = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      calls.push(init.headers as Record<string, string>);
      round++;
      const body = round === 1
        ? 'id: 5\ndata: {"id":5,"type":"a","payload":{}}\n\nid: 6\ndata: {"id":6,"type":"b","payload":{}}\n\n'
        : 'id: 6\ndata: {"id":6,"type":"b","payload":{}}\n\nid: 7\ndata: {"id":7,"type":"c","payload":{}}\n\n';
      if (round > 2) controller.abort();
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as unknown as typeof fetch;
    await openEventStream({ url: '/s', token: 'tok', after: 4, fetchImpl, signal: controller.signal, onEvent: (e) => seen.push(e.id!) });
    expect(seen).toEqual([5, 6, 7]);
    // The page's language: the runtime writes the macOS notices in it.
    expect(calls[0]).toMatchObject({ Authorization: 'Bearer tok', 'Last-Event-ID': '4', 'Accept-Language': 'en' });
    expect(calls[1]).toMatchObject({ 'Last-Event-ID': '6' });
  });

  it('aborts a silent connection and reconnects from the last id', async () => {
    const calls: Array<{ headers: Record<string, string>; signal: AbortSignal }> = [];
    const controller = new AbortController();
    const seen: number[] = [];
    const statuses: string[] = [];
    // A body that stays open and never ends, like the stale proxy connection after a runtime restart.
    const silent = (first?: string) => new ReadableStream<Uint8Array>({
      start(stream) {
        if (first) stream.enqueue(new TextEncoder().encode(first));
      },
    });
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      calls.push({ headers: init.headers as Record<string, string>, signal: init.signal! });
      const body = calls.length === 1 ? silent('id: 5\ndata: {"id":5,"type":"a","payload":{}}\n\n')
        : calls.length === 2 ? silent()
        : 'id: 6\ndata: {"id":6,"type":"b","payload":{}}\n\n';
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as unknown as typeof fetch;
    await openEventStream({
      url: '/s', token: 'tok', after: 4, fetchImpl, signal: controller.signal, idleTimeoutMs: 50,
      onStatus: (status) => statuses.push(status),
      onEvent: (e) => {
        seen.push(e.id!);
        if (e.id === 6) controller.abort();
      },
    });
    expect(seen).toEqual([5, 6]);
    expect(calls.map((c) => c.headers['Last-Event-ID'])).toEqual(['4', '5', '5']);
    expect(calls.slice(0, 2).map((c) => c.signal.aborted)).toEqual([true, true]);
    expect(statuses).toEqual(['open', 'reconnecting', 'open', 'reconnecting', 'open', 'closed']);
  });

  it('keeps the one connection when handling an event throws', async () => {
    const signals: AbortSignal[] = [];
    const controller = new AbortController();
    const seen: number[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      signals.push(init.signal!);
      return new Response('id: 1\ndata: {"id":1,"type":"a","payload":{}}\n\nid: 2\ndata: {"id":2,"type":"b","payload":{}}\n\n', { status: 200 });
    }) as unknown as typeof fetch;
    await openEventStream({
      url: '/s', token: 'tok', after: 0, fetchImpl, signal: controller.signal,
      onEvent: (e) => {
        seen.push(e.id!);
        if (e.id === 1) throw new Error('bad event');
        controller.abort();
      },
    });
    expect(seen).toEqual([1, 2]);
    expect(signals).toHaveLength(1);
  });

  it('closes a connection it gives up on, so it cannot hold one of the browser\'s six', async () => {
    const signals: AbortSignal[] = [];
    const controller = new AbortController();
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      signals.push(init.signal!);
      if (signals.length === 2) controller.abort();
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    let opened = 0;
    await openEventStream({
      url: '/s', token: 'tok', after: 0, fetchImpl, signal: controller.signal,
      onStatus: (status) => { if (status === 'open' && !opened++) throw new Error('bad listener'); },
      onEvent: () => undefined,
    });
    expect(signals[0]!.aborted).toBe(true);
  });
});

describe('EventMapper', () => {
  it('tells a startable card which unfinished task it waits for, and clears it once that is done', () => {
    const cards = [card({ id: 'w1', title: 'Contract', state: 'blocked' }), card({ id: 'w2', title: 'Design', dependsOn: ['w1'] })];
    const lookup = new Map(cards.map((c) => [c.id, c]));
    expect(toBoardCard(cards[1]!, undefined, lookup).waitingOn).toEqual({ id: 'w1', title: 'Contract', state: 'blocked', more: 0 });
    expect(toBoardCard(cards[0]!, undefined, lookup).waitingOn).toBeNull();
    const mapper = new EventMapper(cards, []);
    const events = mapper.map(ev('work_item.state_changed', { workItemId: 'w1', to: 'done' }));
    expect(events.find((e) => e.type === 'task.updated' && e.card.id === 'w2')).toMatchObject({ card: { waitingOn: null } });
  });

  it('shows the lead carrying the card when the run moves it, and nobody when a person does', () => {
    const maya = { id: 'a2', name: 'Maya', avatarUrl: null, provider: 'codex' };
    const mapper = new EventMapper([card({ id: 'w1' }), card({ id: 'w2', lead: { ...maya } })], [leo, maya]);
    expect(mapper.map(ev('work_item.state_changed', { workItemId: 'w1', to: 'validating', agentId: 'a1' }))).toEqual([
      { type: 'status.changed', cardId: 'w1', state: 'validating', agent: { id: 'a1', name: 'Leo', avatarUrl: '/agents/leo.webp' } },
    ]);
    // An older event without agentId: the agent on the card made the move.
    expect(mapper.map(ev('work_item.state_changed', { workItemId: 'w2', to: 'blocked' }))[0]).toMatchObject({ agent: { id: 'a2', name: 'Maya' } });
    expect(mapper.map(ev('work_item.state_changed', { workItemId: 'w2', to: 'ready' }, 'user'))[0]).not.toHaveProperty('agent');
  });

  it('resolves a newly installed lead from execution identity instead of caching an anonymous agent', () => {
    const mapper = new EventMapper([], []);
    mapper.map(ev('work_item.created', { workItem: { id: 'new', title: 'Research', type: 'spike', priority: 'high', state: 'ready', preferredLeadAgentId: leo.id } }));
    const events = mapper.map(ev('execution.started', { workItemId: 'new', agentId: leo.id, agentName: leo.name, avatarUrl: leo.avatarUrl, provider: leo.provider, role: 'lead' }));
    expect(mapper.cards.get('new')?.lead).toMatchObject(leo);
    expect(events.find(event => event.type === 'work.state')).toMatchObject({ agent: { name: 'Leo', avatarUrl: leo.avatarUrl } });
    expect(mapper.agentName(leo.id)).toBe('Leo');
  });

  it('uses snapshot card identities even when the agent is absent from the active roster', () => {
    const mapper = new EventMapper([card({ lead: leo })], []);
    const events = mapper.map(ev('execution.activity', { workItemId: 'w1', agentId: leo.id, text: 'Researching' }));
    expect(events[0]).toMatchObject({ agent: { name: 'Leo', avatarUrl: leo.avatarUrl } });
  });

  it('counts new comments and successful lead replies once and preserves counts on later updates', () => {
    const mapper = new EventMapper([card({ commentCount: 1 })], [leo]);
    const comment = ev('comment.posted', { workItemId: 'w1', commentId: 'c2' }, 'user');
    expect(mapper.map(comment)).toMatchObject([{ type: 'comment.posted', commentId: 'c2' }]);
    expect(mapper.cards.get('w1')?.commentCount).toBe(2);
    expect(mapper.map(comment)).toEqual([]);
    const finished = ev('execution.finished', { workItemId: 'w1', executionId: 'e1', agentId: leo.id, role: 'lead', ok: true });
    expect(mapper.map(finished)).toContainEqual(expect.objectContaining({ type: 'comment.posted' }));
    mapper.map(finished);
    expect(mapper.cards.get('w1')?.commentCount).toBe(3);
    const updated = mapper.map(ev('phase_attempt.queued', { workItemId: 'w1', phaseTitle: 'Review' }));
    expect(updated[0]).toMatchObject({ card: { commentCount: 3 } });
    const images = ev('images.generated', { workItemId: 'w1', agentId: leo.id, attachmentIds: ['image1', 'image2'] });
    expect(mapper.map(images)).toHaveLength(2);
    expect(mapper.map(images)).toEqual([]);
    expect(mapper.cards.get('w1')?.commentCount).toBe(5);
  });

  it('maps work item, execution and review events to board events', () => {
    const mapper = new EventMapper([card()], [leo]);
    expect(mapper.map(ev('work_item.state_changed', { workItemId: 'w1', to: 'running' }, 'Leo'))).toEqual([
      { type: 'status.changed', cardId: 'w1', state: 'running', agent: { id: 'a1', name: 'Leo', avatarUrl: '/agents/leo.webp' } },
    ]);
    const started = mapper.map(ev('execution.started', { workItemId: 'w1', agentId: 'a1', agentName: 'Leo', role: 'lead' }));
    expect(started.map((e) => e.type)).toEqual(['task.updated', 'work.state']);
    expect(mapper.cards.get('w1')!.lead?.name).toBe('Leo');
    const queued = mapper.map(ev('phase_attempt.queued', { workItemId: 'w1', phaseTitle: 'Testing', phaseIndex: 1, phaseCount: 3 }));
    expect(queued[0]).toMatchObject({ type: 'task.updated', card: { phase: 'Testing' } });
    const activity = mapper.map(ev('execution.activity', { workItemId: 'w1', agentId: 'a1', text: 'running npm test' }));
    expect(activity[0]).toMatchObject({ type: 'agent.progress', progress: 33, message: 'running npm test' });
    const review = mapper.map(ev('review.submitted', { workItemId: 'w1', attemptId: 't1', reviewerAgentId: 'r9', reviewerName: 'Nova', verdict: 'approved' }));
    expect(review[0]).toEqual({ type: 'comment.posted', cardId: 'w1', commentId: 't1:r9', isAgent: true, agent: { id: 'r9', name: 'Nova', avatarUrl: null } });
    expect(review[1]).toMatchObject({ type: 'task.updated', card: { commentCount: 1, reviewers: [{ id: 'r9', name: 'Nova' }] } });
    expect(mapper.cards.get('w1')!.commentCount).toBe(1);
    expect(mapper.map(ev('run.completed', { workItemId: 'w1' })).map((e) => e.type)).toEqual(['task.updated', 'agent.progress']);
  });

  it('clears a previous attempt’s changes_requested verdict when a new attempt is queued so later approvals update the card', () => {
    const mapper = new EventMapper([card()], [leo]);
    mapper.map(ev('phase_attempt.queued', { workItemId: 'w1', attemptId: 'a1', phaseTitle: 'Dynamic', phaseIndex: 0, phaseCount: 3 }));
    mapper.map(ev('phase_attempt.revision_requested', { workItemId: 'w1', attemptId: 'a1' }));
    expect(mapper.cards.get('w1')?.reviewVerdict).toBe('changes_requested');
    const nextAttempt = mapper.map(ev('phase_attempt.queued', { workItemId: 'w1', attemptId: 'a2', phaseTitle: 'Dynamic', phaseIndex: 0, phaseCount: 3 }));
    expect(mapper.cards.get('w1')?.reviewVerdict).toBeNull();
    expect(nextAttempt[0]).toMatchObject({ type: 'task.updated', card: { reviewVerdict: null } });
    mapper.map(ev('execution.started', { workItemId: 'w1', attemptId: 'a2', agentId: 'r9', agentName: 'Nova', role: 'reviewer' }));
    const review = mapper.map(ev('review.submitted', { workItemId: 'w1', attemptId: 'a2', reviewerAgentId: 'r9', reviewerName: 'Nova', verdict: 'approved' }));
    expect(mapper.cards.get('w1')?.reviewVerdict).toBe('approved');
    expect(review).toContainEqual(expect.objectContaining({ type: 'task.updated', card: expect.objectContaining({ reviewVerdict: 'approved' }) }));
  });

  it('adds created work items under their parent', () => {
    const mapper = new EventMapper([card({ id: 'epic', type: 'epic', title: 'Epic' })], []);
    const out = mapper.map(ev('work_item.created', { workItem: { id: 'c1', title: 'Child', type: 'task', priority: 'medium', state: 'ready', parentId: 'epic' } }));
    expect(out[0]).toMatchObject({ type: 'task.created', parentId: 'epic', card: { id: 'c1', parent: { id: 'epic', title: 'Epic' } } });
    expect(mapper.cards.get('epic')!.subtasks).toEqual([{ id: 'c1', title: 'Child', state: 'ready' }]);
  });

  it('tracks approvals and blocked reasons for the detail panel', () => {
    const mapper = new EventMapper([card()], []);
    mapper.map(ev('approval.requested', { workItemId: 'w1', approvalId: 'ap1', state: 'waiting_approval' }));
    expect(mapper.cards.get('w1')!.pendingApprovalId).toBe('ap1');
    mapper.map(ev('approval.decided', { approvalId: 'ap1' }));
    expect(mapper.cards.get('w1')!.pendingApprovalId).toBeNull();
    mapper.map(ev('run.blocked', { workItemId: 'w1', reason: 'still failing', state: 'blocked' }));
    expect(mapper.cards.get('w1')!.blockedReason).toBe('still failing');
    expect(toBoardCard(mapper.cards.get('w1')!).state).toBe('ready');
  });
});

describe('Runtime not reachable', () => {
  it('turns a gateway error or a refused connection into one clear message', async () => {
    const { OrqestriaClient, RUNTIME_UNREACHABLE } = await import('../src/client/api');
    const client = new OrqestriaClient({ token: 't' });
    const original = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response('', { status: 502, statusText: 'Bad Gateway' })) as typeof fetch;
      await expect(client.projects()).rejects.toMatchObject({ code: 'runtime_unreachable', message: RUNTIME_UNREACHABLE });
      globalThis.fetch = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
      await expect(client.projects()).rejects.toMatchObject({ code: 'runtime_unreachable' });
      globalThis.fetch = (async () => new Response(JSON.stringify({ error: { code: 'conflict', message: 'Already registered' } }), { status: 409 })) as typeof fetch;
      await expect(client.projects()).rejects.toMatchObject({ code: 'conflict', message: 'Already registered' });
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('Knowledge steps in the client', () => {
  it('dismisses an outdated flag and reads a work item’s waiting proposals', async () => {
    const { OrqestriaClient } = await import('../src/client/api');
    const client = new OrqestriaClient({ token: 't' });
    const original = globalThis.fetch;
    const seen: Array<[string, string]> = [];
    try {
      globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
        seen.push([init?.method ?? 'GET', String(url)]);
        return new Response(JSON.stringify(String(url).includes('proposals') ? [{ id: 'p1', documentId: 'd1', documentTitle: 'API design', canonicalKey: 'architecture:a', createdAt: 't' }] : { id: 'f1', state: 'closed' }), { status: 200 });
      }) as typeof fetch;
      await expect(client.dismissOutdated('f/1')).resolves.toMatchObject({ id: 'f1', state: 'closed' });
      await expect(client.workItemProposals('w1')).resolves.toEqual([expect.objectContaining({ documentTitle: 'API design' })]);
      expect(seen.map(([method, url]) => [method, url.replace(/^https?:\/\/[^/]+/, '')])).toEqual([
        ['POST', '/api/knowledge/outdated/f%2F1/dismiss'],
        ['GET', '/api/work-items/w1/proposals'],
      ]);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('Agent Hub ideas in the client', () => {
  it('asks for a fill by default, and only reads with fill: false', async () => {
    const { OrqestriaClient } = await import('../src/client/api');
    const client = new OrqestriaClient({ token: 't' });
    const original = globalThis.fetch;
    const seen: string[] = [];
    try {
      globalThis.fetch = (async (url: string | URL) => {
        seen.push(String(url).replace(/^https?:\/\/[^/]+/, ''));
        return new Response(JSON.stringify({ ideas: [], preparing: false, emptyRepo: false, needsGoal: false }), { status: 200 });
      }) as typeof fetch;
      await client.hubSuggestions('p 1', 'a1');
      await client.hubSuggestions('p 1', 'a1', { fill: false });
      expect(seen).toEqual(['/api/projects/p%201/hub/suggestions?agentId=a1', '/api/projects/p%201/hub/suggestions?agentId=a1&fill=false']);
    } finally {
      globalThis.fetch = original;
    }
  });
});
