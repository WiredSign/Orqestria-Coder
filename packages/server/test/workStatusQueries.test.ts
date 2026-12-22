import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { describe, it, beforeEach, afterEach, expect } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import type { PublishRunScope } from '../src/publish/agentAuthority.ts';
import { roadmapTaskFingerprint, type RoadmapRunAccess } from '../src/roadmap/agentMcp.ts';
import type { Runtime } from '../src/runtime.ts';
import { WORK_STATUS_RUN_TOKEN_ENV } from '../src/workStatusAgentMcp.ts';
import type { WorkItem } from '../src/workItems.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string, repo: string, rt: Runtime, projectId: string, lead: Agent, reviewer: Agent, peer: Agent;
const created = '2025-01-01T00:00:00.000Z';
const currentTime = '2025-01-02T00:00:00.000Z';
const later = '2025-01-03T00:00:00.000Z';
const peerMarker = 'private peer view on the current frozen result';
const priorMarker = 'stored review of a different historical artifact';

beforeEach(async () => {
  dir = scratchDir(); rt = makeRuntime(dir); repo = await makeRepo(dir);
  projectId = (await rt.projects.register({ repoPath: repo }, 'human')).id;
  lead = rt.agents.create({ name: 'Quinn', role: 'Data migration lead', provider: 'codex' }, 'human');
  reviewer = rt.agents.create({ name: 'Tara', role: 'Database reviewer', provider: 'codex' }, 'human');
  peer = rt.agents.create({ name: 'Nina', role: 'Security reviewer', provider: 'codex' }, 'human');
  rt.workStatusAgent.listening(1);
});
afterEach(() => { rt.close(); cleanup(dir); });

function item(title: string, parentId?: string) {
  return rt.workItems.create({ projectId, title, type: 'task', parentId }, 'human');
}

function run(work: WorkItem, state = 'completed', at = created, reason: string | null = null, blockedDetail: object | null = null) {
  const id = randomUUID();
  rt.db.prepare(`INSERT INTO runs (id,project_id,work_item_id,template,phases,state,lead_agent_id,blocked_reason,blocked_detail,created_at,updated_at)
    VALUES (?,?,?,'task','["implementation"]',?,?,?,?,?,?)`).run(id, work.projectId, work.id, state, lead.id, reason, blockedDetail ? JSON.stringify(blockedDetail) : null, at, at);
  return id;
}

function artifact(runId: string, hash: string, content: string, at = created) {
  const id = randomUUID();
  rt.db.prepare(`INSERT INTO artifacts (id,project_id,run_id,phase,kind,content,content_hash,created_at)
    VALUES (?,?,?,'implementation','document',?,?,?)`).run(id, projectId, runId, content, hash, at);
  return id;
}

function attempt(runId: string, number: number, options: { at?: string; state?: string; artifactId?: string; outcome?: string; reviewerIds?: string[] } = {}) {
  const id = randomUUID();
  const { at = created, state = 'complete', artifactId = null, outcome = null, reviewerIds = [] } = options;
  rt.db.prepare(`INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,reviewer_agent_ids,artifact_id,outcome,selection,created_at,updated_at)
    VALUES (?,?,'implementation',?,?,?,?,?,?,?,?,?)`).run(id, runId, number, state, lead.id, JSON.stringify(reviewerIds), artifactId, outcome,
      JSON.stringify({ reviewSummary: outcome }), at, at);
  return id;
}

function execution(runId: string, attemptId: string, agent = peer, { role = 'reviewer', state = 'succeeded', body = '', at = created } = {}) {
  const id = randomUUID();
  rt.db.prepare(`INSERT INTO executions (id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,answer,log,started_at,finished_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, projectId, runId, attemptId, agent.id, role, agent.provider,
      role === 'lead' ? 'workspace_write' : 'read_only', id, state, body, body, at, state === 'running' ? null : at);
  return id;
}

function review(attemptId: string, executionId: string, hash: string, body: string, at = created) {
  const id = randomUUID();
  rt.db.prepare(`INSERT INTO reviews (id,attempt_id,execution_id,reviewer_agent_id,provider,verdict,summary,artifact_hash,created_at)
    VALUES (?,?,?,?,?,'changes_requested',?,?,?)`).run(id, attemptId, executionId, peer.id, peer.provider, body, hash, at);
  return id;
}

function hubScope() {
  const conversationId = randomUUID(), messageId = randomUUID();
  rt.db.prepare('INSERT INTO chat_conversations (id,project_id,agent_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run(conversationId, projectId, lead.id, 'Data work', 'human', created, created);
  rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,agent_id,provider,status,created_at) VALUES (?,?,'assistant',?,?,?,'running',?)")
    .run(messageId, conversationId, lead.name, lead.id, lead.provider, created);
  const scope: PublishRunScope = { mode: 'read_only', owner: { type: 'chat_reply', conversationId, messageId },
    publish: { kind: 'chat', conversationId, messageId, signal: new AbortController().signal } };
  return { scope, conversationId };
}

function hubTask(conversationId: string, items: WorkItem[]) {
  const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId, speakerAgentId: lead.id, originMessageId: null,
    title: 'Data import', summary: 'Validate the migration', consult: [], path: 'board', autonomy: 'approval', status: 'running', settings: HUB_TASK_DEFAULTS }, 'human');
  return rt.chat.tasks.update(task.id, { workItemIds: items.map(work => work.id) }, 'human');
}

function taskScope(work: WorkItem, runId: string, attemptId: string, role: 'lead' | 'reviewer' = 'lead'): PublishRunScope {
  return { mode: role === 'lead' ? 'workspace_write' : 'read_only', owner: { type: 'work_item', workItemId: work.id },
    publish: { kind: 'task', role, runId, attemptId, taskFingerprint: roadmapTaskFingerprint(work), signal: new AbortController().signal } };
}

function grant(agent: Agent, scope: PublishRunScope) {
  const access = rt.workStatusAgent.runAccess(agent, projectId, repo, scope);
  if (!access) throw new Error('The host did not issue the work grant');
  return access;
}

function calls(token: string) {
  const result = async (name: string, args: object = {}) => (await rt.workStatusAgent.handle(token, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  }))?.result as { isError?: boolean; structuredContent: any; content: Array<{ text: string }> };
  const ok = async (name: string, args?: object) => {
    const found = await result(name, args);
    expect(found.isError, found.content[0]?.text).toBeUndefined();
    return found.structuredContent;
  };
  return { result, ok };
}

type Calls = ReturnType<typeof calls>;
const tokenOf = (access: RoadmapRunAccess) => access.codex.env![WORK_STATUS_RUN_TOKEN_ENV]!;
async function allPages(access: Calls, tool: string, args: object, key = 'items', limit = 4) {
  const all = [];
  let offset: number | null = 0, snapshotHash: string | undefined;
  while (offset !== null) {
    const page = await access.ok(tool, { ...args, limit, offset, snapshotHash });
    if (snapshotHash) expect(page.snapshotHash).toBe(snapshotHash);
    all.push(...page[key]);
    ({ nextOffset: offset, snapshotHash } = page);
  }
  return all;
}

async function allText(access: Calls, tool: string, args: object) {
  const first = await access.ok(tool, { ...args, limit: 1503 });
  let full = first.text;
  let offset = first.nextOffset;
  while (offset !== null) {
    const page = await access.ok(tool, { ...args, limit: 1503, offset, contentHash: first.contentHash });
    expect(page.contentHash).toBe(first.contentHash);
    full += page.text;
    offset = page.nextOffset;
  }
  expect(full.length).toBe(first.totalChars);
  return full as string;
}

describe('bounded task and work queries', () => {
  it('reconstructs records across runs and validates source-bound record and field lookups', async () => {
    const work = item('Rebuild the index'), other = item('Audit exports');
    const body = 'large stored evidence ↪ '.repeat(1000);
    const older = run(work), latest = run(work, 'blocked', currentTime, body, { code: 'review_rounds', findings: [body] });
    const otherRun = run(other), otherArtifact = artifact(otherRun, 'foreign', 'private');
    const otherAttempt = attempt(otherRun, 1), otherExecution = execution(otherRun, otherAttempt);
    const ids = { attempts: [] as string[], reviews: [] as string[], executions: [] as string[], artifacts: [] as string[], events: [] as number[] };
    for (const runId of [latest, older]) {
      for (let i = 1; i <= 7; i++) {
        const hash = `${runId}.${i}`, a = artifact(runId, hash, body);
        const p = attempt(runId, i, { artifactId: a, outcome: body });
        const e = execution(runId, p, peer, { body });
        const v = review(p, e, hash, body);
        const event = rt.events.append({ projectId, type: 'review.submitted', actor: peer.name, payload: { attemptId: p } });
        ids.attempts.push(p); ids.reviews.push(v); ids.executions.push(e); ids.artifacts.push(a); ids.events.push(event.id);
      }
    }
    const artifactEvent = rt.events.append({ projectId, type: 'artifact.frozen', actor: lead.name, payload: { artifactId: ids.artifacts[0] } });
    const executionEvent = rt.events.append({ projectId, type: 'execution.finished', actor: lead.name, payload: { executionId: ids.executions[0] } });
    const reviewEvent = rt.events.append({ projectId, type: 'review.submitted', actor: peer.name, payload: { reviewId: ids.reviews[0] } });
    ids.events.push(artifactEvent.id, executionEvent.id, reviewEvent.id);
    const comment = rt.conversation.post(work.id, { kind: 'comment', body: 'Index verification recorded.' }, 'human').comment;
    const fileText = 'attachment evidence line\n'.repeat(18000);
    const file = await rt.attachments.upload(projectId, { name: 'evidence.txt', mime: 'text/plain', bytes: Buffer.from(fileText), workItemId: work.id }, 'human');
    const previewFile = await rt.attachments.upload(projectId, { name: 'preview.txt', mime: 'text/plain', bytes: Buffer.from('retained preview evidence') }, 'human');
    rt.attachments.link([previewFile.id], 'preview', ids.artifacts[0]!);
    const foreignFile = await rt.attachments.upload(projectId, { name: 'other.txt', mime: 'text/plain', bytes: Buffer.from('private'), workItemId: other.id }, 'human');
    const access = calls(tokenOf(grant(lead, hubScope().scope))), args = { workItemId: work.id };
    for (const section of ['attempts', 'reviews', 'executions', 'artifacts', 'events'] as const) {
      const records = await allPages(access, 'read_work_item', { ...args, section });
      expect(records.map(row => row.id)).toEqual(expect.arrayContaining<string | number>(ids[section]));
      expect(new Set(records.map(row => row.id)).size).toBe(records.length);
    }
    expect(await allPages(access, 'read_work_item', { ...args, section: 'conversations' })).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: comment.id, body: comment.body }), expect.objectContaining({ reviewId: ids.reviews[0] }),
    ]));
    for (const [section, recordId, field, expected] of [
      ['attempts', ids.attempts[0], 'outcome', body], ['reviews', ids.reviews[0], 'summary', body],
      ['runs', latest, 'blockedReason', body], ['runs', latest, 'blockedDetail', JSON.stringify({ code: 'review_rounds', findings: [body] })],
      ['artifacts', ids.artifacts[0], 'content', body], ['attachments', file.id, 'text', fileText.slice(0, 400000)],
    ]) expect(await allText(access, 'read_work_item', { ...args, section, recordId, field })).toBe(expected);
    const files = await access.ok('read_work_item', { ...args, section: 'attachments' });
    expect(files.items[0]).toMatchObject({ id: file.id, textSource: { available: true, mayBeSourceLimited: true, maxSourceChars: 400000 } });
    expect(files.items.map((row: { id: string }) => row.id)).toContain(previewFile.id);
    expect(await allText(access, 'read_work_item', { ...args, section: 'attachments', recordId: previewFile.id, runId: latest, field: 'text' })).toBe('retained preview evidence');
    expect((await access.result('read_work_item', { ...args, section: 'attachments', recordId: previewFile.id, runId: older })).isError).toBe(true);
    expect(JSON.stringify(files)).not.toContain(rt.attachments.root);
    for (const [section, recordId] of [['attempts', otherAttempt], ['executions', otherExecution], ['attachments', foreignFile.id], ['artifacts', otherArtifact]]) {
      expect((await access.result('read_work_item', { ...args, section, recordId })).isError).toBe(true);
    }
    expect((await access.ok('read_work_item', { ...args, section: 'events', runId: latest, recordId: String(artifactEvent.id) })).total).toBe(1);
    const executionId = ids.executions[0]!;
    const secret = 'ghp_' + 'a'.repeat(36);
    const privateUrl = 'https://account:password@example.test/work?token=small-secret#hidden';
    const privatePath = homedir() + '/.private/runtime';
    rt.db.prepare('UPDATE executions SET log = ? WHERE id = ?').run(body + secret + '\n' + privateUrl + '\n' + privatePath + '\n' + body.repeat(2), executionId);
    expect(await access.ok('read_execution_log', { ...args, executionId, field: 'log', limit: 1 })).toMatchObject({ sourceMayBeLimited: true });
    const rebuiltLog = await allText(access, 'read_execution_log', { ...args, executionId, field: 'log' });
    expect(rebuiltLog).toContain('<github-token>');
    expect(rebuiltLog).toContain('https://example.test/work');
    expect(rebuiltLog.includes('small-secret') || rebuiltLog.includes('account:password') || rebuiltLog.includes(privatePath)).toBe(false);
    const legacy = await access.ok('get_work_item_status', args);
    expect(legacy.summary).toMatchObject({ latestRunId: latest, totals: { runs: 2 }, continuationTool: 'read_work_item' });
    expect(legacy.run).toMatchObject({ blockedReasonTruncated: true, blockedDetailTruncated: true });
    expect((await access.result('read_work_item', { ...args, section: 'attempts', runId: otherRun })).isError).toBe(true);
    expect((await access.result('read_work_item', { ...args, section: 'detail', field: 'unknown' })).isError).toBe(true);
    expect((await access.result('read_execution_log', { ...args, executionId: otherExecution, field: 'answer' })).isError).toBe(true);
  });

  it('reconstructs Hub project tasks past thirty and confines linked task reads', async () => {
    const own = item('Import'), sibling = item('Unrelated work');
    const runId = run(own, 'active'), attemptId = attempt(runId, 1, { state: 'executing' });
    execution(runId, attemptId, lead, { role: 'lead', state: 'running' });
    const hub = hubScope(), linked = hubTask(hub.conversationId, [own]), mixed = hubTask(hubScope().conversationId, [own, sibling]);
    for (let i = 0; i < 33; i++) hubTask(hubScope().conversationId, [sibling]);
    const msgId = randomUUID(), unrelatedId = randomUUID();
    const msgText = 'Detailed proof. '.repeat(2000);
    rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,content,status,task_id,created_at) VALUES (?,?,'assistant',?,?, 'done',?,?)")
      .run(msgId, linked.conversationId, lead.name, msgText, linked.id, created);
    rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,content,status,created_at) VALUES (?,?,'user','human',?,'done',?)")
      .run(unrelatedId, linked.conversationId, 'Unrelated customer conversation', created);
    const access = calls(tokenOf(grant(lead, hub.scope)));
    const first = await access.ok('list_tasks', { scope: 'project' });
    expect(first).toMatchObject({ total: 35, nextOffset: 30 });
    expect(await allPages(access, 'list_tasks', { scope: 'project', status: 'running' }, 'tasks')).toHaveLength(35);
    expect(await allText(access, 'get_task', { taskId: linked.id, section: 'messages', recordId: msgId, field: 'content' })).toBe(msgText);
    expect((await access.result('get_task', { taskId: linked.id, section: 'messages', recordId: unrelatedId })).isError).toBe(true);
    expect((await access.ok('get_task', { taskId: linked.id, section: 'history' })).total).toBeGreaterThan(0);
    const agentAccess = calls(tokenOf(grant(lead, taskScope(own, runId, attemptId))));
    expect((await agentAccess.ok('list_tasks', { scope: 'project' })).tasks.map((row: { id: string }) => row.id)).toEqual([linked.id]);
    expect((await agentAccess.result('get_task', { taskId: mixed.id })).isError).toBe(true);
    expect(await agentAccess.ok('get_task', { taskId: linked.id, section: 'messages' })).toMatchObject({ items: [], scopeExcluded: true });
    expect((await agentAccess.result('get_task', { taskId: linked.id, section: 'messages', recordId: msgId, field: 'content' })).isError).toBe(true);
    const dismissed = hubTask(hub.conversationId, [sibling]);
    expect((await access.ok('list_tasks', { scope: 'project', dismissed: true })).tasks).toEqual([expect.objectContaining({ id: linked.id })]);
    expect((await access.ok('list_tasks', { scope: 'project' })).tasks.map((row: { id: string }) => row.id)).not.toContain(linked.id);
    expect((await access.ok('list_tasks', { scope: 'conversation' })).tasks.map((row: { id: string }) => row.id)).toEqual(expect.arrayContaining([linked.id, dismissed.id]));
  });

  it('keeps peer review evidence private across summary, direct IDs, repeated artifacts and derived routes', async () => {
    const work = item('Verify the warehouse change');
    const prior = run(work), current = run(work, 'active', currentTime, peerMarker, { code: 'review_rounds', findings: [peerMarker] });
    const priorArtifact = artifact(prior, 'prior', 'old frozen content');
    const sameOlderArtifact = artifact(prior, 'current', 'same frozen content');
    const currentArtifact = artifact(current, 'current', 'same frozen content', currentTime);
    const oldAttempt = attempt(prior, 1, { artifactId: priorArtifact, outcome: priorMarker });
    const sameAttempt = attempt(prior, 2, { artifactId: sameOlderArtifact, outcome: peerMarker });
    const reviewing = attempt(current, 1, { at: currentTime, state: 'reviewing', artifactId: currentArtifact,
      outcome: peerMarker, reviewerIds: [reviewer.id, peer.id] });
    const oldExecution = execution(prior, oldAttempt, peer, { body: priorMarker });
    const repeatedExecution = execution(prior, sameAttempt, peer, { body: peerMarker });
    const hiddenExecution = execution(current, reviewing, peer, { body: peerMarker, at: currentTime });
    execution(current, reviewing, reviewer, { state: 'running', at: later });
    const oldReview = review(oldAttempt, oldExecution, 'prior', priorMarker);
    const repeatedReview = review(sameAttempt, repeatedExecution, 'current', peerMarker);
    const hiddenReview = review(reviewing, hiddenExecution, 'current', peerMarker, currentTime);
    const event = rt.events.append({ projectId, type: 'review.submitted', actor: peerMarker,
      payload: { workItemId: work.id, executionId: hiddenExecution, attemptId: reviewing, detail: peerMarker } });
    rt.conversation.post(work.id, { kind: 'comment', body: peerMarker, generated: true }, peer.name);
    const hub = hubScope(), linked = hubTask(hub.conversationId, [work]);
    rt.db.prepare('UPDATE chat_tasks SET error = ? WHERE id = ?').run(peerMarker, linked.id);
    const access = calls(tokenOf(grant(reviewer, taskScope(work, current, reviewing, 'reviewer'))));
    const params = { workItemId: work.id };
    for (const section of ['detail', 'runs', 'attempts', 'reviews', 'executions', 'events', 'conversations', 'artifacts', 'attachments']) {
      const page = await access.ok('read_work_item', { ...params, section });
      expect(JSON.stringify(page)).not.toContain(peerMarker);
      expect(JSON.stringify(page)).not.toContain(hiddenExecution);
      expect(JSON.stringify(page)).not.toContain(hiddenReview);
    }
    for (const name of ['list_work_status', 'get_work_item_status', 'list_tasks']) {
      expect(JSON.stringify(await access.ok(name, name === 'get_work_item_status' ? params : {}))).not.toContain(peerMarker);
    }
    for (const [section, recordId, field] of [
      ['reviews', hiddenReview, 'summary'], ['reviews', repeatedReview, 'summary'], ['executions', hiddenExecution, 'state'],
      ['conversations', hiddenReview, 'kind'], ['events', String(event.id), 'actor'], ['attempts', reviewing, 'selection'],
      ['attempts', reviewing, 'outcome'], ['runs', current, 'blockedDetail'],
    ]) expect((await access.result('read_work_item', { ...params, section, recordId, field })).isError).toBe(true);
    for (const executionId of [hiddenExecution, repeatedExecution]) {
      for (const field of ['log', 'answer']) expect((await access.result('read_execution_log', { ...params, executionId, field })).isError).toBe(true);
      expect((await access.result('read_execution_log', { ...params, executionId })).isError).toBe(true);
    }
    expect((await access.result('get_task', { taskId: linked.id })).isError).toBe(true);
    expect((await access.result('resume_work_item', params)).isError).toBe(true);
    expect(await allText(access, 'read_work_item', { ...params, section: 'reviews', recordId: oldReview, field: 'summary' })).toBe(priorMarker);
    expect(await allText(access, 'read_execution_log', { ...params, executionId: oldExecution, field: 'answer' })).toBe(priorMarker);
    const hubAccess = calls(tokenOf(grant(lead, hub.scope)));
    expect(await allText(hubAccess, 'read_work_item', { ...params, section: 'reviews', recordId: hiddenReview, field: 'summary' })).toBe(peerMarker);
  });

  it('keeps same-artifact revision lead output outside reviewer access', async () => {
    const work = item('Review the index migration');
    const runId = run(work, 'active');
    const oldArtifact = artifact(runId, 'different-hash', 'The original index migration');
    const rejectedArtifact = artifact(runId, 'unchanged-hash', 'Frozen implementation', currentTime);
    const revisedArtifact = artifact(runId, 'unchanged-hash', 'Frozen implementation', later);
    const oldAttempt = attempt(runId, 1, { artifactId: oldArtifact });
    const rejectedAttempt = attempt(runId, 2, { at: currentTime, artifactId: rejectedArtifact });
    const revision = attempt(runId, 3, { at: later, artifactId: revisedArtifact });
    const reviewing = attempt(runId, 4, { at: later, state: 'reviewing', artifactId: revisedArtifact, reviewerIds: [reviewer.id] });
    const oldLead = execution(runId, oldAttempt, lead, { role: 'lead', body: priorMarker });
    const peerExecution = execution(runId, rejectedAttempt, peer, { at: currentTime, body: peerMarker });
    review(rejectedAttempt, peerExecution, 'unchanged-hash', peerMarker, currentTime);
    // This agent was a lead for the revision and later seated as a reviewer. Its lead output
    // can quote another reviewer's findings even though the work's frozen content did not change.
    rt.db.prepare('UPDATE phase_attempts SET lead_agent_id = ? WHERE id = ?').run(reviewer.id, revision);
    const revisionOutput = `Rechecked the review finding: ${peerMarker}`;
    const revisionLead = execution(runId, revision, reviewer, { role: 'lead', body: revisionOutput, at: later });
    const currentLead = execution(runId, reviewing, lead, { role: 'lead', body: revisionOutput, at: later });
    const ownReview = execution(runId, reviewing, reviewer, { state: 'running', at: later });
    const access = calls(tokenOf(grant(reviewer, taskScope(work, runId, reviewing, 'reviewer'))));
    const args = { workItemId: work.id };
    const results = await Promise.all([
      access.ok('read_work_item', { ...args, section: 'executions' }),
      access.ok('read_work_item', { ...args, section: 'conversations' }),
      access.ok('get_work_item_status', args),
    ]);
    for (const hiddenId of [revisionLead, currentLead]) {
      for (const result of results) expect.soft(JSON.stringify(result)).not.toContain(hiddenId);
      for (const section of ['executions', 'conversations']) {
        expect.soft((await access.result('read_work_item', { ...args, section, recordId: hiddenId })).isError).toBe(true);
      }
      for (const paging of [{}, { field: 'log', offset: 0, limit: 17 }, { field: 'answer', offset: 0, limit: 17 }]) {
        expect.soft((await access.result('read_execution_log', { ...args, executionId: hiddenId, ...paging })).isError).toBe(true);
      }
    }
    expect((await access.ok('read_execution_log', args)).executionId).toBe(ownReview);
    expect(await allText(access, 'read_execution_log', { ...args, executionId: oldLead, field: 'answer' })).toBe(priorMarker);
    expect((await access.ok('read_work_item', { ...args, section: 'conversations', recordId: oldLead })).total).toBe(1);
    expect((await access.ok('read_work_item', { ...args, section: 'artifacts', recordId: revisedArtifact })).total).toBe(1);
    const hub = calls(tokenOf(grant(lead, hubScope().scope)));
    expect(await allText(hub, 'read_execution_log', { ...args, executionId: revisionLead, field: 'answer' })).toBe(revisionOutput);
    execution(runId, reviewing, lead, { role: 'lead', state: 'running', at: later });
    const activeLead = calls(tokenOf(grant(lead, taskScope(work, runId, reviewing))));
    expect((await activeLead.ok('read_execution_log', { ...args, executionId: revisionLead })).log).toBe(revisionOutput);
  });

  it('lists and reads archived Hub history and denies archives to task grants', async () => {
    const parent = item('Archived parent'), work = item('Verify schema', parent.id), foreign = item('Other');
    const archivedRun = run(parent), archivedAttempt = attempt(archivedRun, 1);
    const archivedExecution = execution(archivedRun, archivedAttempt, lead, { role: 'lead', body: 'historical proof' });
    const current = run(work, 'active'), currentAttempt = attempt(current, 1, { state: 'executing' });
    execution(current, currentAttempt, lead, { role: 'lead', state: 'running' });
    rt.db.prepare('UPDATE work_items SET archived_at = ? WHERE id IN (?, ?)').run(currentTime, parent.id, foreign.id);
    rt.db.prepare('UPDATE work_items SET deleted_at = ? WHERE id = ?').run(currentTime, foreign.id);
    const hub = calls(tokenOf(grant(lead, hubScope().scope))), task = calls(tokenOf(grant(lead, taskScope(work, current, currentAttempt))));
    expect((await hub.ok('list_work_status', { archived: true })).workItems).toEqual([expect.objectContaining({ id: parent.id })]);
    expect((await hub.ok('list_work_status')).workItems).toEqual([expect.objectContaining({ id: work.id })]);
    expect((await hub.ok('get_work_item_status', { workItemId: parent.id })).run.id).toBe(archivedRun);
    expect(await allText(hub, 'read_execution_log', { workItemId: parent.id, executionId: archivedExecution, field: 'answer' })).toBe('historical proof');
    expect((await hub.result('read_work_item', { workItemId: foreign.id })).isError).toBe(true);
    expect((await task.result('read_work_item', { workItemId: parent.id })).isError).toBe(true);
    expect((await task.ok('list_work_status', { archived: true })).workItems).toEqual([]);
  });

  it('binds before dispatch, revokes unused old tokens and retains the configured provider on renewal', async () => {
    const work = item('Verify audit retention'), runId = run(work, 'active'), attemptId = attempt(runId, 1, { state: 'executing' });
    const scope = taskScope(work, runId, attemptId), prepared = grant(lead, scope);
    const a = execution(runId, attemptId, lead, { role: 'lead', state: 'running' });
    // Admission after preparation cannot make a first-use token attach itself to A.
    expect(rt.workStatusAgent.contextFor(tokenOf(prepared))).toBeNull();
    const aGrant = prepared.bindExecution!(a);
    rt.db.prepare("UPDATE executions SET state = 'failed' WHERE id = ?").run(a);
    const b = execution(runId, attemptId, lead, { role: 'lead', state: 'running', at: later });
    expect(rt.workStatusAgent.contextFor(tokenOf(aGrant))).toBeNull();
    const bGrant = aGrant.bindExecution!(b);
    expect(rt.workStatusAgent.contextFor(tokenOf(bGrant))?.agentId).toBe(lead.id);
    rt.db.prepare("UPDATE agents SET provider = 'claude-code' WHERE id = ?").run(lead.id);
    expect(() => bGrant.bindExecution!(b)).toThrow();
    expect(rt.workStatusAgent.contextFor(tokenOf(bGrant))).toBeNull();
  });
});
