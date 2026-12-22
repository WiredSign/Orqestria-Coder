import { createHttpServer } from '../src/http.ts';
import { once } from 'node:events';
import { request } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { RoadmapMaintenance } from '../src/roadmap/maintenance.ts';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { RoadmapAgentBroker, ROADMAP_RUN_TOKEN_ENV, roadmapTaskFingerprint, type RoadmapRunScope } from '../src/roadmap/agentMcp.ts';
import { RoadmapClassificationService } from '../src/roadmap/classification.ts';
import { McpService } from '../src/mcp.ts';
import { KeyedMutex } from '../src/locks.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import { fakeProbe, fakeListModels, fakeMcpList } from './helpers.ts';
import { join } from 'node:path';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';

let dir: string; let rt: Runtime; let projectId: string; let agent: Agent;
let broker: RoadmapAgentBroker; let scope: RoadmapRunScope; let clock: number;
beforeEach(async () => {
  dir = scratchDir(); rt = makeRuntime(dir); clock = 100;
  projectId = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test')).id;
  agent = rt.agents.create({ name: 'Roadmap writer', role: 'Lead developer', provider: 'codex' }, 'test');
  const item = rt.workItems.create({ projectId, title: 'Add notes', type: 'task' }, 'test');
  const runId = randomUUID(); const attemptId = randomUUID(); const stamp = new Date().toISOString();
  rt.db.prepare(`INSERT INTO runs (id, project_id, work_item_id, template, phases, state, lead_agent_id, created_at, updated_at)
    VALUES (?, ?, ?, 'task', '["implementation"]', 'active', ?, ?, ?)`).run(runId, projectId, item.id, agent.id, stamp, stamp);
  rt.db.prepare(`INSERT INTO phase_attempts (id, run_id, phase, attempt, state, lead_agent_id, created_at, updated_at)
    VALUES (?, ?, 'implementation', 1, 'executing', ?, ?, ?)`).run(attemptId, runId, agent.id, stamp, stamp);
  rt.db.prepare(`INSERT INTO executions (id, project_id, run_id, attempt_id, agent_id, role, provider, mode, step_key, state, started_at)
    VALUES (?, ?, ?, ?, ?, 'lead', 'codex', 'workspace_write', ?, 'running', ?)`).run(randomUUID(), projectId, runId, attemptId, agent.id, `${attemptId}:lead:${agent.id}`, stamp);
  scope = { mode: 'workspace_write', owner: { type: 'work_item', workItemId: item.id }, roadmap: { runId, attemptId, role: 'lead', taskFingerprint: roadmapTaskFingerprint(item) } };
  broker = new RoadmapAgentBroker({ db: rt.db, roadmap: rt.roadmap, classification: new RoadmapClassificationService(rt.db, rt.events, rt.roadmap), maintenance: new RoadmapMaintenance({ db: rt.db, events: rt.events, roadmap: rt.roadmap, projects: rt.projects }), scheduleFollowup: (ctx, input) => rt.orchestrator.scheduleFollowup(ctx, input), now: () => clock, tokenTtlMs: 1000 });
  broker.listening(4317);
});
afterEach(() => { rt.close(); /* Preserve fixture databases. */ });
const access = () => {
  const grant = broker.runAccess(agent, projectId, '/repo', scope)!;
  const token = grant.codex.env![ROADMAP_RUN_TOKEN_ENV]!;
  const ctx = broker.contextFor(token)!;
  if ('kind' in ctx) throw new Error('Expected a task scope');
  return { grant, token, ctx };
};

describe('Roadmap run capabilities', () => {
  it('exports host read effects separately from the mixed server grant', () => {
    broker = new RoadmapAgentBroker({ db: rt.db, roadmap: rt.roadmap, knowledge: rt.knowledge }); broker.listening(4317);
    const { grant } = access();
    expect(grant.server.tools).toContain('stage_roadmap_changes');
    expect(grant.server.readOnlyTools).toEqual(expect.arrayContaining(['read_roadmap', 'read_knowledge', 'read_knowledge_manifest', 'read_decision']));
    expect(grant.server.readOnlyTools).not.toContain('stage_roadmap_changes');
    expect(grant.server.readOnlyTools!.every(name => grant.server.tools!.includes(name))).toBe(true);
  });
  it('keeps preview launch uncertain even though it is allowed in a read-only reviewer grant', () => {
    broker = new RoadmapAgentBroker({ db: rt.db, roadmap: rt.roadmap, launchTry: { start: () => ({}), status: async () => ({}) } }); broker.listening(4317);
    scope.mode = 'read_only'; scope.roadmap!.role = 'reviewer';
    rt.db.prepare("UPDATE executions SET mode = 'read_only', role = 'reviewer'").run();
    rt.db.prepare("UPDATE phase_attempts SET state = 'reviewing', reviewer_agent_ids = ?").run(JSON.stringify([agent.id]));
    const { grant } = access();
    expect(grant.server.tools).toContain('try_launch');
    expect(grant.server.readOnlyTools).not.toContain('try_launch');
  });
  it('verifies only fully read exact source versions and pages all read receipts',async()=>{
    broker=new RoadmapAgentBroker({db:rt.db,roadmap:rt.roadmap,knowledge:rt.knowledge});broker.listening(4317);const {ctx}=access();
    const doc=rt.knowledge.createDocument({projectId,docType:'spec',title:'Editorial policy',content:'# Approval\nTwo editors.\n## Evidence\nRecord the review.'},'person').document;
    rt.knowledge.humanEdit(doc.id,{expectedVersion:1,content:'# Approval\nThree editors.\n## Evidence\nRecord the review.'},'person');
    const source=[{kind:'document' as const,documentId:doc.id,version:2}];
    const old=rt.knowledge.readDocument(projectId,doc.id,{version:1});
    for(const section of old.sections)await broker.call(ctx,'read_knowledge',{documentId:doc.id,version:1,sectionId:section.id});
    expect(rt.knowledge.sourcesRead(ctx.attemptId,agent.id,source)).toBe(false);
    const current=rt.knowledge.readDocument(projectId,doc.id,{version:2});
    await broker.call(ctx,'read_knowledge',{documentId:doc.id,version:2,sectionId:current.sections[0]!.id});
    expect(rt.knowledge.sourcesRead(ctx.attemptId,agent.id,source)).toBe(false);
    await broker.call(ctx,'read_knowledge',{documentId:doc.id,version:2,sectionId:current.sections[1]!.id});
    expect(rt.knowledge.sourcesRead(ctx.attemptId,agent.id,source)).toBe(true);
    const page=await broker.call(ctx,'read_knowledge_manifest',{offset:0,limit:1}) as {entries:unknown[];nextOffset:number};
    expect(page.entries).toHaveLength(1);expect(page.nextOffset).toBe(1);
    expect(await broker.call(ctx,'read_knowledge_manifest',{offset:page.nextOffset})).toMatchObject({nextOffset:null,total:4});
  });
  it('keeps a mandatory long section unread until every page was actually delivered to the agent', async () => {
    broker = new RoadmapAgentBroker({ db: rt.db, roadmap: rt.roadmap, knowledge: rt.knowledge }); broker.listening(4317);
    const { ctx } = access();
    const doc = rt.knowledge.createDocument({ projectId, workItemId: ctx.workItemId, docType: 'spec', title: 'Contract', content: '# Contract\n' + 'Atomic reservations.\n'.repeat(900) }, 'person').document;
    const refs = rt.knowledge.contextFor(projectId, rt.workItems.get(ctx.workItemId)).map(entry => entry.ref);
    rt.db.prepare('UPDATE phase_attempts SET context_refs=? WHERE id=?').run(JSON.stringify(refs), ctx.attemptId);
    expect(rt.knowledge.missingRequiredReads(ctx.attemptId, agent.id, 'lead')).toHaveLength(1);
    const section = rt.knowledge.readDocument(projectId, doc.id, { version: 1 }).sections[0]!;
    await broker.call(ctx, 'read_knowledge', { documentId: doc.id, version: 1, sectionId: section.id, limit: 16000 });
    expect(rt.knowledge.missingRequiredReads(ctx.attemptId, agent.id, 'lead')).toHaveLength(1);
    await broker.call(ctx, 'read_knowledge', { documentId: doc.id, version: 1, sectionId: section.id, offset: 16000 });
    expect(rt.knowledge.missingRequiredReads(ctx.attemptId, agent.id, 'lead')).toEqual([]);
    expect(rt.knowledge.missingRequiredReads(ctx.attemptId, 'another-reviewer', 'reviewer')).toHaveLength(1);
  });
  it('offers exact knowledge reads and records omissions under the bound attempt', async () => {
    broker = new RoadmapAgentBroker({ db: rt.db, roadmap: rt.roadmap, knowledge: rt.knowledge }); broker.listening(4317);
    const doc = rt.knowledge.createDocument({ projectId, docType: 'spec', title: 'Editorial policy', content: '# Approval\nTwo editors.\n## Evidence\nRecord the review.' }, 'person').document;
    const { ctx, grant } = access();
    expect(grant.server.tools).toContain('read_knowledge');
    const index = await broker.call(ctx, 'read_knowledge', { documentId: doc.id, version: 1 }) as { sections: Array<{ id: string }> };
    const read = await broker.call(ctx, 'read_knowledge', { documentId: doc.id, version: 1, sectionId: index.sections[0]!.id });
    expect(read).toMatchObject({ complete: true, content: '# Approval\nTwo editors.\n' });
    expect(rt.knowledge.readsFor(ctx.attemptId)).toHaveLength(2);
    await expect(broker.call(ctx, 'read_knowledge', { documentId: doc.id, version: 1, projectId: 'foreign' })).rejects.toMatchObject({ code: 'validation_error' });
  });
  it('binds a follow-up to the current lead and execution, validates time, and makes retries idempotent', async () => {
    const { ctx, grant } = access();
    expect(grant.server.tools).toContain('schedule_task_follow_up');
    const input = { until: new Date(Date.now() + 60_000).toISOString(), reason: 'Check the result', requestId: 'once' };
    for (const until of ['tomorrow', '2026-11-01T12:00:00', '2000-01-01T00:00:00Z', '2099-01-01T00:00:00Z']) {
      await expect(broker.call(ctx, 'schedule_task_follow_up', { ...input, until })).rejects.toMatchObject({ code: 'validation_error' });
    }
    await expect(broker.call(ctx, 'schedule_task_follow_up', { ...input, workItemId: 'someone-else' })).rejects.toMatchObject({ code: 'validation_error' });
    const first = await broker.call(ctx, 'schedule_task_follow_up', input);
    expect(await broker.call(ctx, 'schedule_task_follow_up', input)).toEqual(first);
    await expect(broker.call(ctx, 'schedule_task_follow_up', { ...input, reason: 'Different request' })).rejects.toMatchObject({ code: 'conflict' });
    expect(rt.orchestrator.getRun(ctx.runId).state).toBe('active');
    expect(rt.events.readAfter({ projectId, limit: 1000 }).filter(event => event.type === 'run.followup_requested')).toHaveLength(1);
    grant.release();
    await expect(broker.call(ctx, 'schedule_task_follow_up', input)).rejects.toMatchObject({ code: 'unauthorized' });
  });
  it('reads and searches only its project, including descriptions and criteria omitted from prompts', async () => {
    const part = rt.roadmap.createItem({ projectId, parentId: null, title: 'Notes', description: 'Save customer notes' }, 'test');
    const criterion = rt.roadmap.addCriterion(projectId, part.id, 'Notes survive a reload', 'test');
    const otherId = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 'test')).id;
    const foreign = rt.roadmap.createItem({ projectId: otherId, parentId: null, title: 'PRIVATE foreign plan' }, 'test');
    const { grant, token, ctx } = access();
    expect(token).toHaveLength(43); expect(JSON.stringify(grant.server)).not.toContain(token);
    expect(broker.contextFor('owner-api-token')).toBeNull();
    const result = await broker.call(ctx, 'read_roadmap', { query: 'customer' });
    expect(result).toMatchObject({ items: [{ id: part.id, description: 'Save customer notes', criteria: [{ id: criterion.id }] }], total: 1 });
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    await expect(broker.call(ctx, 'get_roadmap_item', { itemId: foreign.id })).rejects.toMatchObject({ code: 'not_found' });
    await expect(broker.call(ctx, 'read_roadmap', { projectId: otherId })).rejects.toMatchObject({ code: 'validation_error' });
  });
  it('refuses missing, foreign and unrelated run identities before minting a bearer', async () => {
    expect(broker.runAccess(agent, projectId, '/repo', { mode: 'workspace_write', owner: scope.owner })).toBeNull();
    expect(broker.runAccess(agent, projectId, '/repo', { ...scope, roadmap: { ...scope.roadmap!, runId: 'wrong' } })).toBeNull();
    expect(broker.runAccess({ ...agent, id: 'other' }, projectId, '/repo', scope)).toBeNull();
    expect(broker.runAccess(agent, 'other-project', '/repo', scope)).toBeNull();
  });
  it('revokes live authority on cancellation, expiry, release and abort even with a saved context', async () => {
    const first = access();
    rt.db.prepare("UPDATE runs SET state = 'cancelled' WHERE id = ?").run(scope.roadmap!.runId);
    expect(broker.contextFor(first.token)).toBeNull();
    await expect(broker.call(first.ctx, 'read_roadmap', {})).rejects.toMatchObject({ code: 'unauthorized' });
    rt.db.prepare("UPDATE runs SET state = 'active' WHERE id = ?").run(scope.roadmap!.runId);
    expect(broker.contextFor(first.token)).toBeNull();
    const second = access(); second.grant.release();
    await expect(broker.call(second.ctx, 'read_roadmap', {})).rejects.toMatchObject({ code: 'unauthorized' });
    const third = access(); clock = 1101;
    await expect(broker.call(third.ctx, 'read_roadmap', {})).rejects.toMatchObject({ code: 'unauthorized' });
    clock = 100; const controller = new AbortController(); scope.roadmap!.signal = controller.signal;
    const fourth = access(); controller.abort(); expect(broker.contextFor(fourth.token)).toBeNull();
  });
  it('revokes a live grant when the agent is disabled for its project', async () => {
    const { ctx, token } = access();
    rt.agents.deactivateInProject(projectId, agent.id, 'person');
    expect(broker.contextFor(token)).toBeNull();
    await expect(broker.call(ctx, 'read_roadmap', {})).rejects.toMatchObject({ code: 'unauthorized' });
    expect(broker.runAccess(agent, projectId, '/repo', scope)).toBeNull();
    rt.agents.activateInProject(projectId, [agent.id], 'person');
    expect(broker.contextFor(token)).toBeNull();
    expect(access().ctx).toBeTruthy();
  });
  it('revokes the old task scope before an edited task can be classified by an in-flight pass', async () => {
    const { ctx, token } = access();
    rt.db.prepare('UPDATE work_items SET description = ? WHERE id = ?').run('Changed request: build reports instead of notes', ctx.workItemId);
    await expect(broker.call(ctx, 'classify_roadmap_work_item', { kind: 'new', title: 'Notes', description: 'Old scope', parentId: null, acceptance: ['Notes save'] })).rejects.toMatchObject({ code: 'unauthorized' });
    expect(broker.contextFor(token)).toBeNull();
    expect(rt.roadmapClassification.decision(ctx.workItemId)).toBeNull();
    expect(rt.roadmap.items(projectId)).toHaveLength(0);
    expect(broker.runAccess(agent, projectId, '/repo', scope)).toBeNull();
    scope.roadmap!.taskFingerprint = roadmapTaskFingerprint(rt.workItems.get(ctx.workItemId));
    expect(broker.runAccess(agent, projectId, '/repo', scope)).toBeTruthy();
  });
  it('refuses to mint against a task edited after the prompt snapshot was captured', () => {
    const workItemId = scope.owner.type === 'work_item' ? scope.owner.workItemId : '';
    rt.db.prepare('UPDATE work_items SET title = ? WHERE id = ?').run('A different authorized feature', workItemId);
    expect(broker.runAccess(agent, projectId, '/repo', scope)).toBeNull();
  });
  it('rejects finished executions and forged context objects', async () => {
    const { ctx, token } = access();
    await expect(broker.call({ ...ctx }, 'read_roadmap', {})).rejects.toMatchObject({ code: 'unauthorized' });
    rt.db.prepare("UPDATE executions SET state = 'succeeded'").run();
    await expect(broker.call(ctx, 'read_roadmap', {})).rejects.toMatchObject({ code: 'unauthorized' });
    expect(broker.contextFor(token)).toBeNull();
  });
  it('classifies only its own work item and rejects foreign part IDs and forged authority fields', async () => {
    const { ctx } = access();
    const otherId = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 'test')).id;
    const foreign = rt.roadmap.createItem({ projectId: otherId, parentId: null, title: 'Private' }, 'test');
    await expect(broker.call(ctx, 'classify_roadmap_work_item', { kind: 'existing', itemIds: [foreign.id] })).rejects.toMatchObject({ code: 'not_found' });
    await expect(broker.call(ctx, 'classify_roadmap_work_item', { kind: 'not_product', reason: 'Documentation', workItemId: 'different-task' })).rejects.toMatchObject({ code: 'validation_error' });
    const payload = { kind: 'new', title: 'Notes', description: 'Keep notes', parentId: null, acceptance: ['Saved notes survive reload'] };
    const first = await broker.call(ctx, 'classify_roadmap_work_item', payload);
    const replay = await broker.call(ctx, 'classify_roadmap_work_item', payload);
    expect(replay).toEqual(first);
    expect(rt.roadmap.items(projectId)).toHaveLength(1);
    expect(rt.roadmap.links(projectId)).toMatchObject([{ workItemId: ctx.workItemId }]);
    expect(rt.roadmap.criteria(projectId).map(criterion => criterion.text)).toEqual(['Saved notes survive reload']);
  });
  it('does not let a saved capability follow a new execution or a newer phase attempt', async () => {
    const first = access();
    await broker.call(first.ctx, 'read_roadmap', {});
    rt.db.prepare("UPDATE executions SET id = ?").run(randomUUID());
    await expect(broker.call(first.ctx, 'read_roadmap', {})).rejects.toMatchObject({ code: 'unauthorized' });
    const next = access();
    rt.db.prepare(`INSERT INTO phase_attempts (id, run_id, phase, attempt, state, lead_agent_id, created_at, updated_at)
      VALUES (?, ?, 'implementation', 2, 'executing', ?, 'now', 'now')`).run(randomUUID(), scope.roadmap!.runId, agent.id);
    await expect(broker.call(next.ctx, 'read_roadmap', {})).rejects.toMatchObject({ code: 'unauthorized' });
  });
  it.each(['codex', 'claude-code', 'antigravity'] as const)('injects a private scoped %s connection and revokes it with the provider run', async (provider) => {
    const mcp = new McpService({ db: rt.db, events: rt.events, projects: rt.projects, agents: rt.agents,
      providers: new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!, listModelsFn: fakeListModels! }), locks: new KeyedMutex(), home: join(dir, 'mcp-home'), list: fakeMcpList, roadmap: broker });
    rt.db.prepare('UPDATE executions SET provider = ?').run(provider);
    const result = await mcp.forRun(projectId, { ...agent, provider }, dir, scope);
    expect(result.servers.map(server => server.name)).toEqual(['orqestria_roadmap']);
    const token = provider === 'codex' ? result.run!.env![ROADMAP_RUN_TOKEN_ENV]!
      : provider === 'claude-code' ? ((result.run!.claude!.definitions.orqestria_roadmap as { headers: { Authorization: string } }).headers.Authorization.slice(7))
      : ((result.run!.antigravity!.servers!.orqestria_roadmap!.definition as unknown as { headers: { Authorization: string } }).headers.Authorization.slice(7));
    expect(broker.contextFor(token)).toMatchObject({workItemId:scope.owner.type === 'work_item' ? scope.owner.workItemId : null});
    expect(JSON.stringify(result.servers)).not.toContain(token);
    result.release!(); expect(broker.contextFor(token)).toBeNull();
  });
  it('stages only bound work without prematurely changing the plan and rejects changed-content retries', async () => {
    const { ctx } = access();
    const classified = await broker.call(ctx, 'classify_roadmap_work_item', { kind: 'new', title: 'Notes', description: 'Keep notes', parentId: null, acceptance: ['Saved notes survive reload'] }) as { itemIds: string[] };
    const input = { requestId: 'stage-first', expectedVersion: rt.roadmap.plan(projectId).version,
      changes: [{ op: 'update', itemId: classified.itemIds[0], description: 'Keep searchable notes', sourcePaths: ['notes.ts'] }] };
    const staged = await broker.call(ctx, 'stage_roadmap_changes', input);
    expect(staged).toMatchObject({ state: 'pending', payload: input });
    expect(await broker.call(ctx, 'stage_roadmap_changes', input)).toEqual(staged);
    expect(await broker.call(ctx, 'roadmap_change_status', { changeId: (staged as { id: string }).id })).toMatchObject({ changes: staged });
    await expect(broker.call(ctx, 'roadmap_change_status', { changeId: 'unavailable-foreign-id' })).rejects.toMatchObject({ code: 'not_found' });
    expect(rt.roadmap.item(projectId, classified.itemIds[0]!).description).toBe('Keep notes');
    expect(await broker.call(ctx, 'roadmap_change_status', {})).toMatchObject({ changes: staged });
    await expect(broker.call(ctx, 'stage_roadmap_changes', { ...input, changes: [], reason: 'Different claim' })).rejects.toMatchObject({ code: 'idempotency_conflict' });
    await expect(broker.call(ctx, 'stage_roadmap_changes', { ...input, projectId: 'foreign' })).rejects.toMatchObject({ code: 'validation_error' });
  });
  it('keeps the scoped HTTP bearer separate from owner API authority and rechecks after a slow body', async () => {
    rt.roadmapAgent = broker;
    const server = createHttpServer(rt, { token: 'owner-secret' });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const { token } = access();
      const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_roadmap', arguments: {} } };
      const rpc = await fetch(`${base}/api/mcp/roadmap`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(call) });
      expect(rpc.status).toBe(200); expect(await rpc.json()).toMatchObject({ result: { structuredContent: { workItemId: scope.owner.type === 'work_item' ? scope.owner.workItemId : null } } });
      expect((await fetch(`${base}/api/projects`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
      expect((await fetch(`${base}/api/mcp/roadmap`, { method: 'POST', headers: { Authorization: 'Bearer owner-secret' }, body: JSON.stringify(call) })).status).toBe(401);
      const started = once(server, 'request');
      const reply = new Promise<number>((resolve, reject) => {
        const req = request(`${base}/api/mcp/roadmap`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => { res.resume(); resolve(res.statusCode!); });
        req.on('error', reject); req.write('{');
        void started.then(() => { rt.db.prepare("UPDATE runs SET state = 'cancelled' WHERE id = ?").run(scope.roadmap!.runId); req.end(JSON.stringify(call).slice(1)); });
      });
      expect(await reply).toBe(401);
    } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  });
  it('does not widen native Antigravity deny rules to inject the built-in Roadmap', async () => {
    const home = join(dir, 'mcp-policy'); mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ permissions: { deny: ['mcp(orqestria_roadmap/stage_roadmap_changes)'] } }));
    const mcp = new McpService({ db: rt.db, events: rt.events, projects: rt.projects, agents: rt.agents,
      providers: new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!, listModelsFn: fakeListModels! }), locks: new KeyedMutex(), home, list: fakeMcpList, roadmap: broker });
    rt.db.prepare("UPDATE executions SET provider = 'antigravity'").run();
    const result = await mcp.forRun(projectId, { ...agent, provider: 'antigravity' }, dir, scope);
    expect(result.servers).toEqual([]); expect(result.run?.antigravity?.servers?.orqestria_roadmap).toBeUndefined();
  });
  it('does not expose mutation tools or accept mutation calls for reviewer/read-only grants', async () => {
    scope.mode = 'read_only'; scope.roadmap!.role = 'reviewer';
    rt.db.prepare("UPDATE executions SET mode = 'read_only', role = 'reviewer'").run();
    rt.db.prepare("UPDATE phase_attempts SET state = 'reviewing', reviewer_agent_ids = ?").run(JSON.stringify([agent.id]));
    const { ctx } = access(); const reply = await broker.handle(ctx, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect((reply!.result as { tools: Array<{ name: string }> }).tools.map(tool => tool.name)).toEqual(['read_roadmap', 'get_roadmap_item', 'roadmap_change_status']);
    await expect(broker.call(ctx, 'classify_roadmap_work_item', {})).rejects.toMatchObject({ code: 'forbidden' });
    await expect(broker.call(ctx, 'stage_roadmap_changes', {})).rejects.toMatchObject({ code: 'forbidden' });
    await expect(broker.call(ctx, 'schedule_task_follow_up', {})).rejects.toMatchObject({ code: 'forbidden' });
  });
});

it('gives normal Hub replies real project roadmap pages and criteria without task authority', async () => {
  const first = rt.roadmap.createItem({ projectId, parentId: null, title: 'Policy approvals', description: 'Record sign-off' }, 'test');
  const second = rt.roadmap.createItem({ projectId, parentId: first.id, title: 'Clinical handover', description: 'Record clinical review' }, 'test');
  const criterion = rt.roadmap.addCriterion(projectId, second.id, 'Nurse confirms arrival', 'test');
  const task = access().ctx;
  rt.roadmap.link(projectId, second.id, task.workItemId, 'test');
  const staged = await broker.call(task, 'stage_roadmap_changes', {
    requestId: 'clinical-handover', expectedVersion: rt.roadmap.plan(projectId).version,
    changes: [{ op: 'update', itemId: second.id, description: 'Record the independent clinical review', sourcePaths: ['handover.ts'] }],
  }) as { id: string };
  const foreignProjectId = (await rt.projects.register({ repoPath: await makeRepo(dir, 'foreign') }, 'test')).id;
  const foreign = rt.roadmap.createItem({ projectId: foreignProjectId, parentId: null, title: 'Private roadmap' }, 'test');
  const conversationId = randomUUID(), messageId = randomUUID(), stamp = new Date().toISOString();
  rt.db.prepare('INSERT INTO chat_conversations (id,project_id,agent_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run(conversationId, projectId, agent.id, 'Roadmap question', 'human', stamp, stamp);
  rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,agent_id,provider,status,created_at) VALUES (?,?,'assistant',?,?,'codex','running',?)")
    .run(messageId, conversationId, agent.name, agent.id, stamp);
  const controller = new AbortController();
  const chat = { mode: 'read_only' as const, owner: { type: 'chat_reply' as const, conversationId, messageId }, roadmapChat: { isCurrent: () => true, signal: controller.signal } };
  const grant = broker.runAccess(agent, projectId, '/repo', chat);
  expect(grant?.server.tools).toEqual(['read_roadmap', 'get_roadmap_item', 'roadmap_change_status']);
  const ctx = broker.contextFor(grant!.codex.env![ROADMAP_RUN_TOKEN_ENV]!)!;
  const page = await broker.call(ctx, 'read_roadmap', { limit: 1 }) as { plan: { version: number }; nextOffset: number };
  expect(page.nextOffset).toBe(1);
  expect(await broker.call(ctx, 'read_roadmap', { offset: 1, limit: 1, expectedVersion: page.plan.version })).toMatchObject({ total: 2, nextOffset: null });
  expect(await broker.call(ctx, 'get_roadmap_item', { itemId: second.id })).toMatchObject({ item: { id: second.id }, criteria: [{ id: criterion.id }] });
  await expect(broker.call(ctx, 'get_roadmap_item', { itemId: foreign.id })).rejects.toMatchObject({ code: 'not_found' });
  expect(await broker.call(ctx, 'roadmap_change_status', { changeId: staged.id })).toMatchObject({ classification: null, changes: staged });
  await expect(broker.call(ctx, 'roadmap_change_status', { changeId: 'unrelated' })).rejects.toMatchObject({ code: 'not_found' });
  expect(await broker.call(ctx, 'roadmap_change_status', {})).toMatchObject({ classification: null, changes: null });
  rt.roadmap.addCriterion(projectId, second.id, 'Care plan linked', 'test');
  await expect(broker.call(ctx, 'read_roadmap', { offset: 1, expectedVersion: page.plan.version })).rejects.toMatchObject({ code: 'version_conflict' });
  for (const name of ['classify_roadmap_work_item', 'stage_roadmap_changes', 'read_design']) {
    await expect(broker.call(ctx, name, {})).rejects.toMatchObject({ code: 'forbidden' });
  }
  controller.abort();
  await expect(broker.call(ctx, 'read_roadmap', {})).rejects.toMatchObject({ code: 'unauthorized' });
});
