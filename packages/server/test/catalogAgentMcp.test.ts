import { runRecord } from '../src/learning/runRecord.ts';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../src/agents.ts';
import type { Runtime } from '../src/runtime.ts';
import { CatalogAgentBroker, CATALOG_RUN_TOKEN_ENV, type CatalogRunScope } from '../src/catalog/agentMcp.ts';
import { RepositoryDirectory } from '../src/catalog/repositoryDirectory.ts';
import { createHttpServer } from '../src/http.ts';
import { roadmapTaskFingerprint } from '../src/roadmap/agentMcp.ts';
import type { CatalogService, Preview, Receipt } from '../src/catalog/service.ts';
import { makeRepo, makeRoadmapRuntime, scratchDir } from './helpers.ts';

let dir: string; let rt: Runtime; let projectId: string; let agent: Agent;
let broker: CatalogAgentBroker; let scope: CatalogRunScope; let clock: number;
let preview: Preview; let receipt: Receipt;
let previewFn: ReturnType<typeof vi.fn<CatalogService['preview']>>; let installFn: ReturnType<typeof vi.fn<CatalogService['install']>>;
beforeEach(async () => {
  dir = scratchDir(); rt = makeRoadmapRuntime(dir, { dbPath: ':memory:' }); clock = 100;
  projectId = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test')).id;
  agent = rt.agents.create({ name: 'Catalog reader', role: 'Lead developer', provider: 'codex' }, 'test');
  const item = rt.workItems.create({ projectId, title: 'Add notes', type: 'task' }, 'test');
  const runId = randomUUID(), attemptId = randomUUID(), stamp = new Date().toISOString();
  rt.db.prepare(`INSERT INTO runs (id, project_id, work_item_id, template, phases, state, lead_agent_id, created_at, updated_at)
    VALUES (?, ?, ?, 'task', '["implementation"]', 'active', ?, ?, ?)`).run(runId, projectId, item.id, agent.id, stamp, stamp);
  rt.db.prepare(`INSERT INTO phase_attempts (id, run_id, phase, attempt, state, lead_agent_id, created_at, updated_at)
    VALUES (?, ?, 'implementation', 1, 'executing', ?, ?, ?)`).run(attemptId, runId, agent.id, stamp, stamp);
  rt.db.prepare(`INSERT INTO executions (id, project_id, run_id, attempt_id, agent_id, role, provider, mode, step_key, state, started_at)
    VALUES (?, ?, ?, ?, ?, 'lead', 'codex', 'workspace_write', ?, 'running', ?)`).run(randomUUID(), projectId, runId, attemptId, agent.id, `${attemptId}:lead:${agent.id}`, stamp);
  scope = { mode: 'workspace_write', owner: { type: 'work_item', workItemId: item.id }, roadmap: { runId, attemptId, role: 'lead', taskFingerprint: roadmapTaskFingerprint(item) } };
  preview = { source: 'local', previewId: randomUUID(), package: { id: 'useful-skill', version: '1.0.0', kind: 'skill', root: 'skill-1', name: 'Useful skill', description: 'A specific capability', readme: 'NOT FULL README', requirements: [] },
    counts: { skills: 1, agents: 0, teams: 0, workflows: 0, projects: 0, files: 1, bytes: 12 }, files: [{ entityId: 'skill-1', path: 'SKILL.md', bytes: 12, executable: false }], warnings: ['Review trust'], installed: false,
    assets: [{ entityId: 'agent-1', mediaType: 'image/png', base64: 'NEVER RETURN IMAGE DATA' }] };
  receipt = { id: 'receipt-1', origin: 'useful-skill', version: '1.0.0', kind: 'skill', root: 'skill-1', mappedIds: { skills: {}, agents: {}, teams: {}, workflows: {}, projects: {} }, installedAt: stamp };
  previewFn = vi.fn(async () => structuredClone(preview));
  installFn = vi.fn(async (_input, _actor, guard) => { guard?.(); return receipt; });
  broker = new CatalogAgentBroker({ db: rt.db, catalog: { preview: previewFn, install: installFn }, agents: rt.agents, skills: rt.skills, projects: rt.projects, events: rt.events, projectLead: rt.projectLead, now: () => clock, tokenTtlMs: 1000 });
  broker.listening(4317);
});
afterEach(() => { broker.close(); rt.close(); vi.unstubAllGlobals(); /* Retain fixtures: no database or task-copy deletion. */ });
const access = () => {
  const grant = broker.runAccess(agent, projectId, '/repo', scope)!;
  expect(grant).not.toBeNull();
  const token = grant.codex.env![CATALOG_RUN_TOKEN_ENV]!;
  return { grant, token, ctx: broker.contextFor(token)! };
};
const chatScope = (autonomy: 'approval' | 'auto' | 'autonomous' = 'autonomous', primary = true) => {
  const conversationId = randomUUID(), messageId = randomUUID();
  rt.db.prepare(`INSERT INTO chat_conversations(id,project_id,agent_id,title,created_by,created_at,updated_at) VALUES (?,?,?,'Catalog','test','now','now')`).run(conversationId, projectId, agent.id);
  rt.db.prepare(`INSERT INTO chat_messages(id,conversation_id,role,author,agent_id,status,provider,created_at) VALUES (?,?,'assistant',?,?,'running','codex','now')`).run(messageId, conversationId, agent.name, agent.id);
  scope = { mode: 'read_only', owner: { type: 'chat_reply', conversationId, messageId }, catalogChat: { autonomy, primary } };
  return { conversationId, messageId };
};

describe('Catalog run capabilities', () => {
  it('searches on demand with compact metadata and rejects arbitrary authority or URLs', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ packages: [{ id: 'useful-skill', slug: 'useful-skill', kind: 'skill', name: 'Useful skill', description: 'A specific capability', version: '1.0.0' }] })));
    vi.stubGlobal('fetch', fetcher);
    const { ctx, grant, token } = access();
    expect(fetcher).not.toHaveBeenCalled(); expect(JSON.stringify(grant.server)).not.toContain(token);
    expect(broker.contextFor('owner-token')).toBeNull();
    expect(await broker.call(ctx, 'search_catalog', { query: 'specific', limit: 1 })).toMatchObject({ packages: [{ id: 'useful-skill' }], total: 1 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(broker.call(ctx, 'search_catalog', { url: 'http://localhost/private' })).rejects.toMatchObject({ code: 'validation_error' });
    await expect(broker.call(ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0', projectId: 'foreign' })).rejects.toMatchObject({ code: 'validation_error' });
  });
  it('keeps preview IDs session-owned and never returns image data or a full readme', async () => {
    const a = access(), b = access();
    const result = await broker.call(a.ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' });
    expect(result).toMatchObject({ previewId: preview.previewId, package: { id: 'useful-skill', version: '1.0.0' }, confirmationUrl: '#/catalog?package=useful-skill&version=1.0.0' });
    expect(JSON.stringify(result)).not.toContain('NEVER RETURN'); expect(JSON.stringify(result)).not.toContain('NOT FULL README');
    await expect(broker.call(b.ctx, 'install_catalog_package', { previewId: preview.previewId, reason: 'Missing specific skill' })).rejects.toMatchObject({ code: 'validation_error' });
    expect(installFn).not.toHaveBeenCalled();
  });
  it('installs additively and reports skill trust honestly, without running or trusting it', async () => {
    const installed = rt.skills.importSkill({ content: '---\nname: useful-skill\n---\nUse evidence.' }, 'test');
    const specialist = rt.agents.create({ name: 'New expert', role: 'Analyst', provider: 'codex' }, 'test');
    // Left off by the system (a setup guess), so a lead may staff it.
    rt.agents.deactivateInProject(projectId, specialist.id, 'system', { bySystem: true });
    receipt.mappedIds.skills['skill-1'] = installed.id; receipt.mappedIds.agents['agent-1'] = specialist.id; receipt.root = installed.id;
    const { ctx } = access();
    await broker.call(ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' });
    const result = await broker.call(ctx, 'install_catalog_package', { previewId: preview.previewId, reason: 'This task needs evidence analysis' });
    expect(result).toMatchObject({ activated: true, skills: [{ id: installed.id, trust: 'untrusted', usable: false, active: true }], agents: [{ id: specialist.id, name: 'New expert', active: true }] });
    expect(rt.agents.listForProject(projectId).map(a => a.id)).toContain(agent.id);
    expect(rt.skills.get(installed.id).trust).toBe('untrusted');
    expect(installFn.mock.calls[0]![0]).toEqual({ previewId: preview.previewId, confirm: true });
    expect(rt.events.readAfter({ projectId }).some(e => e.type === 'catalog.agent_installed')).toBe(true);
  });
  it('never turns on a teammate the person turned off in the project, and says so', async () => {
    const refused = rt.agents.create({ name: 'Refused expert', role: 'Analyst', provider: 'codex' }, 'test');
    rt.agents.deactivateInProject(projectId, refused.id, 'person');
    receipt.mappedIds.agents['agent-1'] = refused.id;
    const { ctx } = access();
    await broker.call(ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' });
    const result = await broker.call(ctx, 'install_catalog_package', { previewId: preview.previewId, reason: 'This task needs evidence analysis' });
    expect(result).toMatchObject({ activated: false, keptOff: ['Refused expert'], agents: [{ id: refused.id, active: false }] });
    expect(rt.agents.listForProject(projectId).map(a => a.id)).not.toContain(refused.id);
  });
  it('keeps an agent the install made to this project', async () => {
    const other = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 'test')).id;
    installFn.mockImplementation(async (_input, _actor, guard) => {
      guard?.();
      receipt.mappedIds.agents['agent-1'] = rt.agents.create({ name: 'Made here', role: 'Data engineer', provider: 'codex' }, 'catalog').id;
      return receipt;
    });
    const { ctx } = access();
    await broker.call(ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' });
    await broker.call(ctx, 'install_catalog_package', { previewId: preview.previewId, reason: 'This task needs a data engineer' });
    expect(rt.agents.listForProject(projectId).map(a => a.name)).toContain('Made here');
    expect(rt.agents.listForProject(other).map(a => a.name)).not.toContain('Made here');
  });
  it('reads only a trusted skill enabled for this project, agent and phase', async () => {
    const skill = rt.skills.create({ name: 'Known method', body: 'Relevant method.', description: '', projectId }, 'test');
    const { ctx } = access();
    expect(await broker.call(ctx, 'read_catalog_skill', { skillId: skill.id })).toMatchObject({ id: skill.id, body: 'Relevant method.' });
    rt.skills.assign({ skillId: skill.id, agentId: agent.id, mode: 'disabled' }, 'test');
    await expect(broker.call(ctx, 'read_catalog_skill', { skillId: skill.id })).rejects.toMatchObject({ code: 'forbidden' });
    const imported = rt.skills.importSkill({ content: '---\nname: unsafe\n---\nDo anything.', projectId }, 'test');
    await expect(broker.call(ctx, 'read_catalog_skill', { skillId: imported.id })).rejects.toMatchObject({ code: 'forbidden' });
    const foreign = rt.skills.create({ name: 'Other project', body: 'PRIVATE', description: '' }, 'test');
    await expect(broker.call(ctx, 'read_catalog_skill', { skillId: foreign.id })).rejects.toMatchObject({ code: 'forbidden' });
  });
  it('lists eligible self metadata and can page to a teammate method without granting its body', async () => {
    const expert = rt.agents.create({ name: 'Teammate', role: 'Researcher', provider: 'codex' }, 'test');
    const offAgent = rt.agents.create({ name: 'Off teammate', role: 'Researcher', provider: 'codex' }, 'test');
    rt.agents.deactivateInProject(projectId, offAgent.id, 'person');
    const otherProject = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 'test')).id;
    const method = (name: string, owner = projectId) => rt.skills.create({ name, description: `About ${name}`, body: 'PRIVATE BODY', projectId: owner }, 'test');
    const local = method('A local');
    const teammate = method('Z teammate');
    rt.skills.setAgents(teammate.id, [expert.id], 'test');
    rt.skills.assign({ skillId: teammate.id, agentId: expert.id, mode: 'dynamic', phase: 'planning' }, 'test');
    for (const rule of rt.skills.assignments({ skillId: teammate.id, agentId: expert.id })) {
      if (rule.phase === null) rt.skills.unassign(rule.id, 'test');
    }
    const offTeammate = method('Off teammate only');
    rt.skills.setAgents(offTeammate.id, [offAgent.id], 'test');
    const disabled = method('Disabled');
    const phaseDisabled = method('Off during implementation');
    rt.skills.assign({ skillId: phaseDisabled.id, mode: 'disabled', phase: 'implementation' }, 'test');
    rt.skills.assign({ skillId: disabled.id, mode: 'disabled' }, 'test');
    const inactive = method('Inactive');
    rt.skills.deactivate(projectId, inactive.id, 'test');
    const untrusted = method('Untrusted');
    rt.skills.setTrust(untrusted.id, 'untrusted', 'test');
    const foreign = method('Foreign', otherProject);
    rt.db.prepare('UPDATE skills SET project_id=? WHERE id=?').run(otherProject, foreign.id);
    rt.skills.activate(projectId, [foreign.id], 'test');
    const { ctx } = access();
    const self = await broker.call(ctx, 'list_available_skills', {}) as { skills: Array<{ id: string }> };
    expect(self.skills).toContainEqual({ id: local.id, name: local.name, description: local.description, contentHash: local.contentHash });
    expect(self.skills.map(skill => skill.id)).not.toContain(teammate.id);
    for (const skill of [disabled, phaseDisabled, inactive, untrusted, foreign, offTeammate]) expect(self.skills.map(entry => entry.id)).not.toContain(skill.id);
    let offset: number | null = 0;
    const pages: Array<{ id: string }> = [];
    while (offset !== null && pages.length <= 50) {
      const page = await broker.call(ctx, 'list_available_skills', { scope: 'team', offset, limit: 1 }) as { skills: Array<{ id: string }>; nextOffset: number | null };
      pages.push(...page.skills);
      offset = page.nextOffset;
    }
    expect(offset).toBeNull();
    expect(pages[0]?.id).not.toBe(teammate.id);
    expect(pages).toContainEqual(expect.objectContaining({ id: teammate.id, agentIds: [expert.id], phasesByAgent: { [expert.id]: { include: ['planning'], exclude: [] } } }));
    for (const skill of [disabled, inactive, untrusted, foreign, offTeammate]) expect(pages.map(entry => entry.id)).not.toContain(skill.id);
    expect(pages).toContainEqual(expect.objectContaining({ id: phaseDisabled.id, phasesByAgent: expect.objectContaining({ [agent.id]: { include: null, exclude: ['implementation'] } }) }));
    expect(JSON.stringify(pages)).not.toContain('PRIVATE BODY');
    await expect(broker.call(ctx, 'read_catalog_skill', { skillId: teammate.id })).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('returns the exact input contract for a malformed read, without reflecting supplied values', async () => {
    const { ctx } = access();
    for (const [name, args, field, maximum] of [
      ['list_available_skills', { scope: 'self', limit: 100 }, 'limit', 50],
      ['read_catalog_skill', { skillId: 'private-input-never-echo', limit: 9000 }, 'limit', 8000],
    ] as const) {
      const reply = await broker.handle(ctx, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(reply.result.isError).toBe(true);
      const error = JSON.parse(reply.result.content[0]!.text);
      expect(error.inputSchema.properties[field].maximum).toBe(maximum);
      expect(error.fields).toContain(field);
      expect(reply.result.content[0]!.text).not.toContain('private-input-never-echo');
      expect(error.message).not.toContain('package version');
    }
    await expect(broker.call(ctx, 'list_available_skills', { scope: 'self', limit: 50 })).resolves.toHaveProperty('skills');
  });

  it('counts complete source coverage once per exact execution and reconciles its pending request', async () => {
    const skill = rt.skills.create({ name: 'Database safety', description: '', body: 'x'.repeat(17000), projectId }, 'test');
    const { ctx } = access();
    if (ctx.kind !== 'task') throw new Error('task fixture');
    const execution = rt.db.prepare('SELECT id FROM executions WHERE attempt_id=?').get(ctx.attemptId) as { id: string };
    const remediation = { sourceAttemptId: 'source', targetAttemptId: ctx.attemptId, leadAgentId: agent.id, executionId: execution.id,
      requests: [{verdict:'changes_requested',requestedSkillIds:[skill.id],sources:[{skillId:skill.id,contentHash:skill.contentHash}]}], requestedSkillIds: [skill.id], delivered: [], unavailable: [], pending: [{ skillId: skill.id, contentHash: skill.contentHash, reason: 'body_deferred' }] };
    rt.db.prepare('UPDATE phase_attempts SET selection=? WHERE id=?').run(JSON.stringify({ capabilityRemediation: remediation }), ctx.attemptId);
    const read = (offset: number) => broker.call(ctx, 'read_catalog_skill', { skillId: skill.id, contentHash: skill.contentHash, offset });
    await broker.call(ctx, 'list_available_skills', {});
    await read(0); await read(0); await read(7000);
    expect(runRecord(rt.db, projectId).harness).toMatchObject({ listRequests: 1, pageReads: 3, completeVersions: 0 });
    await read(15000); await read(15000);
    expect(runRecord(rt.db, projectId).harness).toMatchObject({ pageReads: 5, completeVersions: 1, remediation: { requested: 1, delivered: 1, unavailable: 0 } });
    const stored = JSON.parse((rt.db.prepare('SELECT selection FROM phase_attempts WHERE id=?').get(ctx.attemptId) as { selection: string }).selection).capabilityRemediation;
    expect(stored.pending).toEqual([]);
    expect(stored.delivered).toEqual([{ skillId: skill.id, contentHash: skill.contentHash }]);
    rt.skills.assign({ skillId: skill.id, agentId: agent.id, mode: 'disabled' }, 'test');
    await expect(read(0)).rejects.toMatchObject({ code: 'forbidden' });
    expect(runRecord(rt.db, projectId).harness).toMatchObject({ pageReads: 5, deniedReads: 1, completeVersions: 1 });
    expect(JSON.stringify(runRecord(rt.db, projectId).harness)).not.toContain(skill.id);
  });

  it('never combines page ranges from different chat dispatches or source hashes', async () => {
    const skill = rt.skills.create({ name: 'Security review', description: '', body: 'x'.repeat(17000), projectId }, 'test');
    chatScope();
    scope.harnessDispatchId = 'dispatch-a';
    const a = access();
    await broker.call(a.ctx, 'read_catalog_skill', { skillId: skill.id, offset: 0 });
    scope.harnessDispatchId = 'dispatch-b';
    const b = access();
    await broker.call(b.ctx, 'read_catalog_skill', { skillId: skill.id, offset: 8000 });
    await broker.call(b.ctx, 'read_catalog_skill', { skillId: skill.id, offset: 16000 });
    expect(runRecord(rt.db, projectId).harness.completeVersions).toBe(0);
    await expect(broker.call(a.ctx, 'read_catalog_skill', { skillId: skill.id, offset: 8000 })).rejects.toMatchObject({code:'unauthorized'});
    rt.skills.update(skill.id, { body: 'y'.repeat(17000) }, 'test');
    await broker.call(b.ctx, 'read_catalog_skill', { skillId: skill.id, offset: 0 });
    const receipts=rt.events.readAfter({projectId,limit:5000}).filter(e=>e.type==='harness.receipt');
    expect(receipts.map(e=>(e.payload.owner as {dispatchId:string}).dispatchId)).toEqual(['dispatch-a','dispatch-b','dispatch-b','dispatch-b']);
    expect(runRecord(rt.db,projectId).harness.pageReads).toBe(0);
    expect(runRecord(rt.db, projectId).harness.completeVersions).toBe(0);
  });

  it('isolates run-bound chat coverage by dispatch and version with a positive completion control', async () => {
    const harnessRun = { runId: scope.roadmap!.runId, attemptId: scope.roadmap!.attemptId };
    const skill = rt.skills.create({ name: 'Privacy review', description: '', body: 'x'.repeat(17000), projectId }, 'test');
    chatScope(); scope.harnessRun = harnessRun; scope.harnessDispatchId = 'run-chat-a';
    const a = access();
    await broker.call(a.ctx, 'read_catalog_skill', { skillId: skill.id, offset: 0 });
    scope.harnessDispatchId = 'run-chat-b'; const b = access();
    await broker.call(b.ctx, 'read_catalog_skill', { skillId: skill.id, offset: 8000 });
    await broker.call(b.ctx, 'read_catalog_skill', { skillId: skill.id, offset: 16000 });
    expect(runRecord(rt.db, projectId).harness).toMatchObject({ pageReads: 3, completeVersions: 0 });
    rt.skills.update(skill.id, { body: 'y'.repeat(17000) }, 'test');
    await broker.call(b.ctx, 'read_catalog_skill', { skillId: skill.id, offset: 0 });
    expect(runRecord(rt.db, projectId).harness).toMatchObject({ pageReads: 4, completeVersions: 0 });
    await broker.call(b.ctx, 'read_catalog_skill', { skillId: skill.id, offset: 8000 });
    await broker.call(b.ctx, 'read_catalog_skill', { skillId: skill.id, offset: 16000 });
    await broker.call(b.ctx, 'read_catalog_skill', { skillId: skill.id, offset: 16000 });
    expect(runRecord(rt.db, projectId).harness).toMatchObject({ pageReads: 7, completeVersions: 1 });
  });

  it('does not combine retry execution coverage or fulfill a mismatched immutable request', async () => {
    const skill=rt.skills.create({name:'Database audit',description:'',body:'x'.repeat(17000),projectId},'test');
    const first=access();
    await broker.call(first.ctx,'read_catalog_skill',{skillId:skill.id,offset:0});
    await broker.call(first.ctx,'read_catalog_skill',{skillId:skill.id,offset:8000});
    const e=rt.db.prepare('SELECT * FROM executions LIMIT 1').get() as Record<string,string>;
    rt.db.prepare("UPDATE executions SET state='failed' WHERE id=?").run(e.id!);
    const columns=Object.keys(e);
    rt.db.prepare(`INSERT INTO executions (${columns.join(',')}) VALUES (${columns.map(()=>'?').join(',')})`).run(...columns.map(k=>k==='id' ? 'retry-execution' : k==='state' ? 'running' : e[k]!));
    const second=access();
    if(second.ctx.kind!=='task') throw new Error('task fixture');
    const remediation={sourceAttemptId:'source',targetAttemptId:second.ctx.attemptId,leadAgentId:agent.id,executionId:'retry-execution',
      requestedSkillIds:[skill.id],requests:[{verdict:'changes_requested',requestedSkillIds:[skill.id],sources:[{skillId:skill.id,contentHash:'different-request-version'}]}],
      delivered:[],unavailable:[],pending:[{skillId:skill.id,contentHash:skill.contentHash,reason:'body_deferred'}]};
    rt.db.prepare('UPDATE phase_attempts SET selection=? WHERE id=?').run(JSON.stringify({capabilityRemediation:remediation}),second.ctx.attemptId);
    await broker.call(second.ctx,'read_catalog_skill',{skillId:skill.id,offset:16000});
    expect(runRecord(rt.db,projectId).harness.completeVersions).toBe(0);
    await broker.call(second.ctx,'read_catalog_skill',{skillId:skill.id,offset:0});
    await broker.call(second.ctx,'read_catalog_skill',{skillId:skill.id,offset:8000});
    expect(runRecord(rt.db,projectId).harness.completeVersions).toBe(1);
    expect(runRecord(rt.db,projectId).harness.remediation.delivered).toBe(0);
  });

  it('counts host remediation requests and unavailable reasons without counting undispatched delivery', () => {
    const {ctx}=access(); if(ctx.kind!=='task') throw new Error('task fixture');
    const execution=rt.db.prepare('SELECT id FROM executions LIMIT 1').get() as {id:string};
    const request={reviewId:'private-review',verdict:'changes_requested',requestedSkillIds:['delivered','inactive','changed'],missingSkills:['private missing expertise'],sources:[]};
    const remediation={sourceAttemptId:'source',targetAttemptId:ctx.attemptId,leadAgentId:agent.id,executionId:execution.id,requests:[request],
      requestedSkillIds:request.requestedSkillIds,delivered:[{skillId:'delivered',contentHash:'private-hash'}],pending:[],
      unavailable:[{skillId:'inactive',reason:'inactive'},{skillId:'changed',reason:'source_changed'}]};
    const save=()=>rt.db.prepare('UPDATE phase_attempts SET selection=? WHERE id=?').run(JSON.stringify({reviewCapabilities:[request,{...request,reviewId:'approved-review',verdict:'approved'}],capabilityRemediation:remediation}),ctx.attemptId);
    save();
    expect(runRecord(rt.db,projectId).harness.remediation).toEqual({reviewRequests:1,requested:3,delivered:1,unavailable:2,permissionDenied:1,pending:0});
    remediation.executionId=''; save();
    expect(runRecord(rt.db,projectId).harness.remediation.delivered).toBe(0);
  });

  it('reports old executions as missing instrumentation, never measured zero usage', () => {
    expect(runRecord(rt.db, projectId).harness).toMatchObject({ coverage: { executions: 1, instrumentedExecutions: 0, missingExecutions: 1 } });
  });

  it('pages the entire trusted source and checks hash, access and page bounds every time', async () => {
    const body = '0123456789'.repeat(1_700) + '🚀 tail';
    const skill = rt.skills.create({ name: 'Long method', description: '', body, projectId }, 'test');
    const { ctx } = access();
    const read = (args: object = {}) => broker.call(ctx, 'read_catalog_skill', { skillId: skill.id, ...args }) as Promise<{ offset: number; nextOffset: number | null; totalChars: number; body: string; contentHash: string }>;
    const first = await read();
    expect(first).toMatchObject({ id: skill.id, offset: 0, nextOffset: 8_000, totalChars: body.length, body: body.slice(0, 8_000) });
    const second = await read({ offset: first.nextOffset, contentHash: first.contentHash });
    const third = await read({ offset: second.nextOffset, contentHash: first.contentHash });
    expect(third.nextOffset).toBeNull();
    expect(first.body + second.body + third.body).toBe(body);
    rt.skills.update(skill.id, { body: body + ' revised' }, 'person');
    await expect(read({ offset: 8_000, contentHash: first.contentHash })).rejects.toMatchObject({ code: 'conflict' });
    for (const args of [{ limit: 8_001 }, { limit: 0 }, { offset: -1 }, { offset: body.length + ' revised'.length }]) {
      await expect(read(args)).rejects.toMatchObject({ code: 'validation_error' });
    }
    rt.skills.assign({ skillId: skill.id, agentId: agent.id, phase: 'implementation', mode: 'disabled' }, 'test');
    await expect(read({ offset: 8_000, contentHash: first.contentHash })).rejects.toMatchObject({ code: 'forbidden' });
  });

  it.each(['read_only', 'reviewer', 'approval'] as const)('does not expose or execute install for %s authority', async mode => {
    if (mode === 'read_only') { scope.mode = 'read_only'; rt.db.prepare("UPDATE executions SET mode = 'read_only'").run(); }
    if (mode === 'reviewer') { scope.mode = 'read_only'; scope.roadmap!.role = 'reviewer'; rt.db.prepare("UPDATE phase_attempts SET state='reviewing', reviewer_agent_ids=?").run(JSON.stringify([agent.id])); rt.db.prepare("UPDATE executions SET role='reviewer', mode='read_only'").run(); }
    if (mode === 'approval') rt.projectLead.update(projectId, { agentId: agent.id, autonomy: 'approval', instructions: '', expectedRevision: 0 }, 'test');
    const { ctx } = access();
    const reply = await broker.handle(ctx, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect((reply!.result as { tools: Array<{name: string}> }).tools.map(t => t.name)).not.toContain('install_catalog_package');
    await expect(broker.call(ctx, 'install_catalog_package', { previewId: preview.previewId, reason: 'Missing skill' })).rejects.toMatchObject({ code: 'forbidden' });
    expect(installFn).not.toHaveBeenCalled();
  });
  it('revokes expired, aborted, released, cancelled and changed-task sessions', async () => {
    const first = access(); first.grant.release(); expect(broker.contextFor(first.token)).toBeNull();
    const second = access(); clock = 1101; expect(broker.contextFor(second.token)).toBeNull(); clock = 100;
    const controller = new AbortController(); scope.roadmap!.signal = controller.signal; const third = access(); controller.abort(); expect(broker.contextFor(third.token)).toBeNull(); delete scope.roadmap!.signal;
    const fourth = access(); rt.db.prepare("UPDATE work_items SET description='New requirement' WHERE id=?").run(scope.owner.type === 'work_item' ? scope.owner.workItemId : '');
    expect(broker.contextFor(fourth.token)).toBeNull();
    await expect(broker.call(fourth.ctx, 'search_catalog', {})).rejects.toMatchObject({ code: 'unauthorized' });
    expect(broker.runAccess(agent, projectId, '/repo', scope)).toBeNull();
  });
  it('rechecks session liveness after remote preview and inside the install lock', async () => {
    const { ctx } = access();
    previewFn.mockImplementationOnce(async () => { rt.db.prepare("UPDATE runs SET state='cancelled'").run(); return preview; });
    await expect(broker.call(ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' })).rejects.toMatchObject({ code: 'unauthorized' });
    rt.db.prepare("UPDATE runs SET state='active'").run();
    const next = access(); await broker.call(next.ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' });
    installFn.mockImplementationOnce(async (_input, _actor, guard) => { rt.db.prepare("UPDATE runs SET state='cancelled'").run(); guard?.(); return receipt; });
    await expect(broker.call(next.ctx, 'install_catalog_package', { previewId: preview.previewId, reason: 'Concrete gap' })).rejects.toMatchObject({ code: 'unauthorized' });
  });
  it('allows the current autonomous lead specification to install and deduplicates activation after broker restart', async () => {
    const { conversationId, messageId } = chatScope();
    rt.projectLead.update(projectId, { agentId: agent.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test');
    const taskId = randomUUID();
    rt.db.prepare("INSERT INTO chat_tasks (id,conversation_id,project_id,speaker_agent_id,title,autonomy,status,settings,created_at,updated_at) VALUES (?,?,?,?,'Plan','autonomous','specifying',?,'now','now')").run(taskId, conversationId, projectId, agent.id, JSON.stringify({ projectLead: { agentId: agent.id, revision: 1 } }));
    rt.db.prepare('UPDATE chat_messages SET task_id = ? WHERE id = ?').run(taskId, messageId);
    scope.catalogChat = { ...scope.catalogChat!, leadTask: { taskId, revision: 1 } };
    const specialist = rt.agents.create({ name: 'Restored specialist', role: 'Analyst', provider: 'codex' }, 'test');
    const skill = rt.skills.importSkill({ content: '---\nname: inspected-method\n---\nInspect the evidence.' }, 'test');
    receipt.mappedIds.agents['agent-1'] = specialist.id; receipt.mappedIds.skills['skill-1'] = skill.id;
    rt.agents.deactivateInProject(projectId, specialist.id, 'system', { bySystem: true });
    const { ctx } = access();
    await broker.call(ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' });
    expect(await broker.installForReply(projectId, conversationId, messageId, preview.previewId, 'Missing specific expertise')).toMatchObject({ activated: true });
    broker.close();
    broker = new CatalogAgentBroker({ db: rt.db, catalog: { preview: previewFn, install: installFn }, agents: rt.agents, skills: rt.skills, projects: rt.projects, events: rt.events, projectLead: rt.projectLead, now: () => clock }); broker.listening(4317);
    const next = access(); await broker.call(next.ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' });
    expect(await broker.installForReply(projectId, conversationId, messageId, preview.previewId, 'Same specific expertise')).toMatchObject({ activated: true, agents: [{ id: specialist.id, active: true }], skills: [{ id: skill.id, trust: 'untrusted', usable: false, active: true }] });
    rt.agents.deactivateInProject(projectId, specialist.id, 'person');
    broker.close();
    broker = new CatalogAgentBroker({ db: rt.db, catalog: { preview: previewFn, install: installFn }, agents: rt.agents, skills: rt.skills, projects: rt.projects, events: rt.events, projectLead: rt.projectLead, now: () => clock }); broker.listening(4317);
    const changed = access(); await broker.call(changed.ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' });
    expect(await broker.installForReply(projectId, conversationId, messageId, preview.previewId, 'Inspect prior receipt')).toMatchObject({ activated: false, agents: [{ id: specialist.id, active: false }], skills: [{ trust: 'untrusted', usable: false }] });
    expect(rt.events.readAfter({ projectId, limit: 1000 }).filter(event => event.type === 'catalog.agent_installed')).toHaveLength(1);
    rt.projectLead.update(projectId, { agentId: agent.id, autonomy: 'autonomous', instructions: 'Changed mandate', expectedRevision: 1 }, 'test');
    expect(broker.contextFor(changed.token)).toBeNull();
  });

  it.each(['autonomous', 'auto'] as const)('allows one deferred install for an %s primary chat but never a direct chat mutation', async (autonomy) => {
    const { conversationId, messageId } = chatScope(autonomy); const { ctx } = access();
    const reply = await broker.handle(ctx, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect((reply!.result as {tools: Array<{name:string;annotations:{readOnlyHint:boolean}}>}).tools.every(t => t.annotations.readOnlyHint)).toBe(true);
    const result = await broker.call(ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' });
    expect(JSON.stringify(result)).toContain('orqestria-catalog-install');
    await expect(broker.call(ctx, 'install_catalog_package', { previewId: preview.previewId, reason: 'Concrete gap' })).rejects.toMatchObject({ code: 'forbidden' });
    expect(await broker.installForReply(projectId, conversationId, messageId, preview.previewId, 'Concrete gap')).toMatchObject({ receipt: { id: receipt.id } });
    expect(await broker.installForReply(projectId, conversationId, messageId, preview.previewId, 'Concrete gap')).toMatchObject({ receipt: { id: receipt.id } });
    expect(installFn).toHaveBeenCalledTimes(1);
  });
  it.each([['approval', true], ['auto', false], ['autonomous', false]] as const)('requires human confirmation for %s, primary=%s chats', async (autonomy, primary) => {
    const { conversationId, messageId } = chatScope(autonomy, primary); const { ctx } = access();
    const result = await broker.call(ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' });
    expect(JSON.stringify(result)).not.toContain('orqestria-catalog-install');
    await expect(broker.installForReply(projectId, conversationId, messageId, preview.previewId, 'Concrete gap')).rejects.toMatchObject({ code: 'forbidden' });
    expect(installFn).not.toHaveBeenCalled();
  });
  it('rejects foreign, completed and wrong-provider chats and cancelled deferred replies', async () => {
    const { conversationId, messageId } = chatScope(); const { ctx, token } = access();
    await broker.call(ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' });
    await expect(broker.installForReply('foreign', conversationId, messageId, preview.previewId, 'Concrete gap')).rejects.toMatchObject({ code: 'unauthorized' });
    rt.db.prepare("UPDATE chat_messages SET status='cancelled' WHERE id=?").run(messageId);
    expect(broker.contextFor(token)).toBeNull();
    await expect(broker.installForReply(projectId, conversationId, messageId, preview.previewId, 'Concrete gap')).rejects.toMatchObject({ code: 'unauthorized' });
    expect(installFn).not.toHaveBeenCalled();
  });
  it('honors the owning chat task autonomy instead of the project default', async () => {
    const chat = chatScope('autonomous');
    const taskScope: CatalogRunScope = { mode: 'workspace_write', owner: { type: 'work_item', workItemId: rt.workItems.list(projectId)[0]!.id }, roadmap: undefined };
    const run = rt.db.prepare('SELECT id,work_item_id FROM runs LIMIT 1').get() as {id:string;work_item_id:string};
    const attempt = rt.db.prepare('SELECT id FROM phase_attempts LIMIT 1').get() as {id:string};
    taskScope.roadmap = { runId: run.id, attemptId: attempt.id, role: 'lead', taskFingerprint: roadmapTaskFingerprint(rt.workItems.get(run.work_item_id)) }; scope = taskScope;
    rt.db.prepare(`INSERT INTO chat_tasks(id,conversation_id,project_id,title,autonomy,status,work_item_ids,created_at,updated_at) VALUES ('owner',?,?, 'Requested task','approval','running',?,'now','now')`)
      .run(chat.conversationId, projectId, JSON.stringify([run.work_item_id]));
    const { ctx } = access();
    await expect(broker.call(ctx, 'install_catalog_package', { previewId: preview.previewId, reason: 'Concrete gap' })).rejects.toMatchObject({ code: 'forbidden' });
    rt.db.prepare("UPDATE chat_tasks SET autonomy='autonomous' WHERE id='owner'").run();
    await broker.call(ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' });
    // Auto lets the lead staff too; back at Approval it is the person's again.
    rt.db.prepare("UPDATE chat_tasks SET autonomy='auto' WHERE id='owner'").run();
    await broker.call(ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' });
    rt.db.prepare("UPDATE chat_tasks SET autonomy='approval' WHERE id='owner'").run();
    await expect(broker.call(ctx, 'install_catalog_package', { previewId: preview.previewId, reason: 'Concrete gap' })).rejects.toMatchObject({ code: 'forbidden' });
    expect(installFn).not.toHaveBeenCalled();
  });
  it('never carries authority to a replacement execution, another provider or a disabled agent', async () => {
    const first = access(); rt.db.prepare('UPDATE executions SET id=?').run(randomUUID());
    expect(broker.contextFor(first.token)).toBeNull();
    const second = access(); rt.agents.deactivateInProject(projectId, agent.id, 'test'); expect(broker.contextFor(second.token)).toBeNull();
    rt.agents.activateInProject(projectId, [agent.id], 'test');
    const { messageId } = chatScope(); const third = access(); rt.db.prepare("UPDATE chat_messages SET provider='claude-code' WHERE id=?").run(messageId);
    expect(broker.contextFor(third.token)).toBeNull();
  });
  it('caps owned previews and reports a completed install even if activation authorization ends', async () => {
    const { ctx } = access(); let old = '';
    for (let i = 0; i < 21; i++) { preview.previewId = randomUUID(); if (i === 0) old = preview.previewId; await broker.call(ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' }); }
    await expect(broker.call(ctx, 'install_catalog_package', { previewId: old, reason: 'Concrete gap' })).rejects.toMatchObject({ code: 'validation_error' });
    installFn.mockImplementationOnce(async (_input, _actor, guard) => { guard?.(); rt.db.prepare("UPDATE runs SET state='cancelled'").run(); return receipt; });
    expect(await broker.call(ctx, 'install_catalog_package', { previewId: preview.previewId, reason: 'Concrete gap' })).toMatchObject({ receipt: { id: receipt.id }, activated: false, activationError: expect.any(String) });
    expect(installFn).toHaveBeenCalledTimes(1);
  });
  it('revokes previews and tokens when a chat retries on the same provider', async () => {
    const { conversationId, messageId } = chatScope(); const first = access();
    await broker.call(first.ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' });
    const second = access();
    expect(broker.contextFor(first.token)).toBeNull(); expect(broker.contextFor(second.token)).toBe(second.ctx);
    await expect(broker.installForReply(projectId, conversationId, messageId, preview.previewId, 'Concrete gap')).rejects.toMatchObject({ code: 'unauthorized' });
    expect(installFn).not.toHaveBeenCalled();
  });
  it('does not widen a skill limited to assigned agents when reading its body', async () => {
    const skill = rt.skills.create({ name: 'Assigned method', body: 'Restricted method.', description: '', projectId }, 'test');
    const other = rt.agents.create({ name: 'Assigned expert', role: 'Analyst', provider: 'codex' }, 'test');
    rt.skills.setAgents(skill.id, [other.id], 'test');
    const { ctx } = access();
    await expect(broker.call(ctx, 'read_catalog_skill', { skillId: skill.id })).rejects.toMatchObject({ code: 'forbidden' });
    rt.skills.setAgents(skill.id, [agent.id], 'test');
    expect(await broker.call(ctx, 'read_catalog_skill', { skillId: skill.id })).toMatchObject({ body: 'Restricted method.' });
  });
  it('bounds external preview names and individual requirements before returning model context', async () => {
    preview.package.name = 'n'.repeat(10_000); preview.package.requirements = Array(25).fill('r'.repeat(10_000));
    const { ctx } = access();
    const result = await broker.call(ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' }) as { package: { name: string; requirements: string[] } };
    expect(result.package.name).toHaveLength(240); expect(result.package.requirements).toHaveLength(20);
    expect(result.package.requirements.every(requirement => requirement.length === 500)).toBe(true);
  });
  it('installs project packages only as reusable library templates', async () => {
    preview.package.kind = 'project'; receipt.kind = 'project';
    const { ctx } = access(); await broker.call(ctx, 'preview_catalog_package', { slug: 'useful-skill', version: '1.0.0' });
    const result = await broker.call(ctx, 'install_catalog_package', { previewId: preview.previewId, reason: 'Reusable starter needed' });
    expect(installFn.mock.calls[0]![0]).toEqual({ previewId: preview.previewId, confirm: true, templateOnly: true });
    expect(result).toMatchObject({ templateOnly: true }); expect(rt.projects.list()).toHaveLength(1);
  });
});

describe('Repository foundations in the catalog run', () => {
  const directory = { search: vi.fn(), get: vi.fn() };
  const withDirectory = (dir: ConstructorParameters<typeof CatalogAgentBroker>[0]['directory']) => {
    broker.close();
    broker = new CatalogAgentBroker({ db: rt.db, catalog: { preview: previewFn, install: installFn }, agents: rt.agents, skills: rt.skills, projects: rt.projects, events: rt.events, projectLead: rt.projectLead, now: () => clock, directory: dir });
    broker.listening(4317);
  };
  beforeEach(() => {
    directory.search.mockReset().mockResolvedValue({ source: 'online', stale: false, repositories: [{ slug: 'krayin', name: 'Krayin CRM' }] });
    directory.get.mockReset().mockResolvedValue({ source: 'bundled', stale: true, repository: { slug: 'krayin', url: 'https://orqestria.com/en/catalog/repositories/krayin' } });
    withDirectory(directory);
  });

  it('declares every tool that changes nothing as a read, so a denied call later in the run can be asked again', () => {
    const { grant } = access();
    expect(grant.server.tools).toContain('install_catalog_package');
    expect(grant.server.readOnlyTools).toEqual(grant.server.tools!.filter(name => name !== 'install_catalog_package'));
  });

  it('adds read-only search/get beside the package tools and keeps source and freshness', async () => {
    const { ctx, grant } = access();
    expect(grant.server.tools).toEqual(expect.arrayContaining(['search_catalog', 'catalog_repository_search', 'catalog_repository_get']));
    const listed = await broker.handle(ctx, { jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> } };
    expect(listed.result.tools.filter(tool => tool.name.startsWith('catalog_repository_')).map(tool => tool.annotations.readOnlyHint)).toEqual([true, true]);
    const args = { query: 'CRM', category: 'crm', kind: 'application', page: 1, locale: 'hu' };
    expect(await broker.call(ctx, 'catalog_repository_search', args)).toMatchObject({ source: 'online', stale: false });
    expect(directory.search).toHaveBeenCalledWith(args);
    expect(await broker.handle(ctx, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'catalog_repository_get', arguments: { slug: 'krayin', locale: 'hu' } } })).toMatchObject({ result: { structuredContent: { source: 'bundled', stale: true } } });
    expect(directory.get).toHaveBeenCalledWith('krayin', { locale: 'hu' });
    expect(rt.projects.list()).toHaveLength(1);
  });

  it('rejects caller authority, paths and source URLs before reaching the directory', async () => {
    const { ctx } = access();
    for (const input of [{ url: 'https://evil.test' }, { parentPath: '/tmp' }, { query: 'crm', projectId: 'elsewhere' }, { kind: 'execute' }, { page: 0 }, { query: 'x'.repeat(201) }]) {
      await expect(broker.call(ctx, 'catalog_repository_search', input)).rejects.toMatchObject({ code: 'validation_error' });
    }
    for (const input of [{ slug: '../etc' }, { slug: 'krayin', team: ['admin'] }, { slug: 'krayin', token: 'owner' }, { slug: 'krayin', locale: 'fr' }]) {
      await expect(broker.call(ctx, 'catalog_repository_get', input)).rejects.toMatchObject({ code: 'validation_error' });
    }
    expect(directory.search).not.toHaveBeenCalled(); expect(directory.get).not.toHaveBeenCalled();
  });

  it('does not return a late directory result after its execution ends', async () => {
    let finish!: (value: object) => void;
    directory.search.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const { ctx } = access(); const call = broker.call(ctx, 'catalog_repository_search', {});
    rt.db.prepare("UPDATE executions SET state = 'succeeded'").run(); finish({ repositories: [] });
    await expect(call).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('offers no repository tools without a directory', async () => {
    withDirectory(undefined);
    const { ctx, grant } = access();
    expect(grant.server.tools?.some(tool => tool.startsWith('catalog_repository_'))).toBe(false);
    await expect(broker.call(ctx, 'catalog_repository_search', {})).rejects.toMatchObject({ code: 'not_found' });
  });

  it('serves validated online entries and dated bundled fallback through the real reader and MCP HTTP route', async () => {
    const checkedAt = '2026-10-25', snapshotPath = join(dir, 'repositories.json');
    const repository = { slug: 'krayin', name: 'Krayin CRM', kind: 'application', repoUrl: 'https://github.com/krayin/laravel-crm',
      categoryIds: ['crm'], stack: ['PHP', 'Laravel', 'Vue'], licenseLabel: 'MIT', archived: false, defaultBranch: 'master', checkedAt,
      sourceUrls: ['https://github.com/krayin/laravel-crm'], summary: 'Customer relationship management', why: 'A Laravel foundation for sales workflows.',
      businessFit: ['Contact and sales management'], limitations: ['Adapt customer-specific workflows.'], gettingStarted: 'Read the upstream setup guide.',
      url: 'https://orqestria.com/hu/catalog/repositories/krayin', markdownUrl: 'https://orqestria.com/catalog/repositories/krayin.md?locale=hu',
      startProjectUrl: 'orqestria://catalog/project?repository=krayin' };
    writeFileSync(snapshotPath, JSON.stringify({ researchedAt: checkedAt, repositories: [{ id: repository.slug, name: repository.name,
      repoUrl: repository.repoUrl, categories: repository.categoryIds, stack: repository.stack, licenseLabel: repository.licenseLabel,
      summary: repository.summary, recommendation: repository.why, limitations: repository.limitations[0],
      catalogUrls: { en: repository.url.replace('/hu/', '/en/'), hu: repository.url, de: repository.url.replace('/hu/', '/de/') }, sources: repository.sourceUrls }] }));
    let catalogClock = 0;
    const fixedFetch = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ schemaVersion: 1, locale: 'hu', checkedAt,
      categories: [], repository: { ...repository, command: 'do not forward this remote field' } }));
    withDirectory(new RepositoryDirectory({ snapshotPath, fetch: fixedFetch, now: () => catalogClock }));
    rt.catalogAgent = broker;
    const server = createHttpServer(rt, { token: 'owner-secret' }); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      const { grant } = access(), token = grant.codex.env![CATALOG_RUN_TOKEN_ENV]!, base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const query = () => fetch(`${base}/api/mcp/catalog`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'catalog_repository_get', arguments: { slug: 'krayin', locale: 'hu' } } }) });
      const online = await query(); expect(online.status).toBe(200);
      expect(await online.json()).toMatchObject({ result: { structuredContent: { source: 'online', stale: false, repository } } });
      expect(String(fixedFetch.mock.calls[0]![0])).toBe('https://orqestria.com/api/catalog/repositories/krayin?locale=hu');
      catalogClock = 300001; fixedFetch.mockRejectedValue(new Error('offline'));
      const payload = await (await query()).json();
      expect(payload).toMatchObject({ result: { structuredContent: { source: 'bundled', stale: true, checkedAt, repository: { slug: 'krayin', url: repository.url } } } });
      expect(JSON.stringify(payload)).not.toContain('do not forward');
      expect((await fetch(`${base}/api/projects`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
    } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  });
});


describe('consultation-local catalog authority', () => {
  function expertScope() {
    const runId = scope.roadmap!.runId, attemptId = scope.roadmap!.attemptId;
    const workItemId = scope.owner.type === 'work_item' ? scope.owner.workItemId : '';
    const parent = rt.db.prepare('SELECT id FROM executions WHERE attempt_id=?').get(attemptId) as { id: string };
    const expert = rt.agents.create({ name: 'Security consultant', role: 'Security reviewer', provider: 'codex' }, 'test');
    const consult = { id: 'consult', expertAgentId: expert.id, leadExecutionId: parent.id, source: 'mcp', outcome: 'running', role: 'opinion', contextLevel: 'question', question: 'Check the boundary', questionFingerprint: 'question-hash', contextSnapshot: { contentHash: 'snapshot-hash' } };
    rt.db.prepare('UPDATE runs SET phases=? WHERE id=?').run('["dynamic"]', runId);
    rt.db.prepare('UPDATE phase_attempts SET phase=?,selection=? WHERE id=?').run('dynamic', JSON.stringify({ dynamicConsults: [consult] }), attemptId);
    const binding = { runId, attemptId, workItemId, consultId: consult.id, expertAgentId: expert.id, leadExecutionId: parent.id, contextHash: 'snapshot-hash', taskFingerprint: scope.roadmap!.taskFingerprint, isCurrent: () => true };
    scope = { mode: 'read_only', owner: { type: 'work_item', workItemId }, catalogExpert: binding };
    agent = expert;
    rt.db.prepare(`INSERT INTO executions(id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,started_at)
      VALUES('expert-execution',?,?,?,?,'reviewer','codex','read_only',?,'running','now')`).run(projectId, runId, attemptId, expert.id, `${attemptId}:consult:consult:${expert.id}`);
    return { binding, consult };
  }
  it('offers only self skills to a true consultant without ordinary reviewer membership or pins', async () => {
    const { binding } = expertScope();
    const method = rt.skills.create({ name: 'Security method', description: '', body: 'Method', projectId }, 'test');
    rt.skills.setAgents(method.id, [agent.id], 'test');
    const other = rt.agents.create({ name: 'Other', role: 'Data reviewer', provider: 'codex' }, 'test');
    const pin = rt.skills.create({ name: 'Private pin', description: '', body: 'PIN_SECRET', projectId }, 'test');
    rt.skills.setAgents(pin.id, [other.id], 'test');
    rt.db.prepare('UPDATE work_items SET pinned_skill_ids=? WHERE id=?').run(JSON.stringify([pin.id]), binding.workItemId);
    const { ctx, grant } = access();
    expect(ctx.kind).toBe('expert');
    expect(grant.server.tools).toEqual(['list_available_skills', 'read_catalog_skill']);
    expect(await broker.call(ctx, 'read_catalog_skill', { skillId: method.id })).toMatchObject({ body: 'Method' });
    for (const name of ['search_catalog', 'preview_catalog_package', 'install_catalog_package', 'catalog_repository_search']) await expect(broker.call(ctx, name, {})).rejects.toMatchObject({ code: 'forbidden' });
    await expect(broker.call(ctx, 'list_available_skills', { scope: 'team' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(broker.call(ctx, 'read_catalog_skill', { skillId: pin.id })).rejects.toMatchObject({ code: 'forbidden' });
    rt.skills.assign({ skillId: method.id, agentId: agent.id, mode: 'disabled' }, 'test');
    await expect(broker.call(ctx, 'read_catalog_skill', { skillId: method.id })).rejects.toMatchObject({ code: 'forbidden' });
  });
  it.each(['parent', 'consult', 'expiry', 'handoff', 'project', 'attempt'] as const)('revokes consultant access after %s changes', reason => {
    const { binding, consult } = expertScope();
    const { token } = access();
    expect(broker.contextFor(token)).not.toBeNull();
    if (reason === 'parent') rt.db.prepare("UPDATE executions SET state='succeeded' WHERE id=?").run(binding.leadExecutionId);
    if (reason === 'consult') rt.db.prepare('UPDATE phase_attempts SET selection=? WHERE id=?').run(JSON.stringify({ dynamicConsults: [{ ...consult, question: 'Different question' }] }), binding.attemptId);
    if (reason === 'expiry') clock += 1001;
    if (reason === 'handoff') broker.runAccess({ ...agent, provider: 'claude-code' }, projectId, '/repo', scope);
    if (reason === 'project') rt.agents.deactivateInProject(projectId, agent.id, 'person');
    if (reason === 'attempt') rt.db.prepare("UPDATE phase_attempts SET state='complete' WHERE id=?").run(binding.attemptId);
    expect(broker.contextFor(token)).toBeNull();
  });
});
