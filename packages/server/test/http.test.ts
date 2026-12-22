import { ALL_SPECIALISTS } from '../src/specialists/index.ts';
/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adapters } from '@orqestria/providers';
import { loadOrCreateToken } from '../src/auth.ts';
import { transaction } from '../src/db.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let server: Server;
let base: string;
let token: string;

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  token = loadOrCreateToken(rt.config.tokenPath);
  server = createHttpServer(rt, { token, allowedOrigins: ['http://localhost:5178'] });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rt.close();
  cleanup(dir);
});

const auth = (extra: Record<string, string> = {}) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extra });
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method: 'POST', headers: auth(headers), body: JSON.stringify(body) });

function rawRequest(headers: Record<string, string>): Promise<number> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/api/projects', headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('HTTP API security', () => {
  it('lets the local owner export project discussions while hosted access is off', async () => {
    for (const id of ['books', 'lab']) {
      rt.db.prepare("INSERT INTO projects(id,name,repo_path,default_branch,created_at,updated_at) VALUES (?,?,?,'main','2026','2026')").run(id, id, '/' + id);
    }
    const request = rt.events.append({ projectId: 'books', actor: 'member:one', type: 'workspace.entry',
      payload: { workspace: 'old', name: 'Dana', action: 'request', text: 'Correct the totals' } });
    rt.events.append({ projectId: 'books', actor: 'member:two', type: 'workspace.entry', causationId: request.id,
      payload: { workspace: 'old', name: 'Ari', action: 'approve' } });
    rt.events.append({ projectId: 'lab', actor: 'owner', type: 'workspace.entry',
      payload: { workspace: 'new', name: 'Sam', action: 'message', text: 'lab data' } });
    rt.events.append({ projectId: 'books', actor: 'remote', type: 'unrelated', payload: { text: 'other data' } });
    const path = '/api/phone/team-history/books';
    const view = await (await fetch(base + '/api/phone', { headers: auth() })).json() as any;
    expect(view.team).toBe(false);
    expect(view.historyProjects).toEqual([{ id: 'books', name: 'books' }, { id: 'lab', name: 'lab' }]);
    expect((await fetch(base + path)).status).toBe(401);
    const { allowRemoteRequest, allowDeviceRequest } = await import('../src/remote/scope.ts');
    expect(allowRemoteRequest('GET', path)).toBe(false);
    expect(allowDeviceRequest('GET', path)).toBe(false);
    const result = await (await fetch(base + path, { headers: auth() })).json() as any;
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]).toMatchObject({ actor: 'member:one', name: 'Dana', text: 'Correct the totals', workspace: 'old' });
    expect(result.entries[1]).toMatchObject({ actor: 'member:two', name: 'Ari', requestId: request.id, action: 'approve' });
    expect(JSON.stringify(result)).not.toContain('other data');
    expect(JSON.stringify(result)).not.toContain('lab data');
    expect((await post('/api/phone/workspace', { action: 'message', projectId: 'books', text: 'no' })).status).toBe(403);
  });

  it('serves a public health check but requires the token elsewhere', async () => {
    expect((await fetch(`${base}/api/health`)).status).toBe(200);
    expect((await fetch(`${base}/api/projects`)).status).toBe(401);
    expect((await fetch(`${base}/api/projects`, { headers: { Authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await fetch(`${base}/api/projects`, { headers: auth() })).status).toBe(200);
  });

  it('rejects foreign Host headers (DNS rebinding) and foreign Origins', async () => {
    expect(await rawRequest({ Host: 'evil.example:80', Authorization: `Bearer ${token}` })).toBe(403);
    expect(await rawRequest({ Host: `127.0.0.1:${(server.address() as AddressInfo).port}`, Origin: 'https://evil.example', Authorization: `Bearer ${token}` })).toBe(403);
    const ok = await fetch(`${base}/api/projects`, { headers: auth({ Origin: 'http://localhost:5178' }) });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('access-control-allow-origin')).toBe('http://localhost:5178');
  });

  it('stores a random token', () => {
    expect(token).toMatch(/^[a-f0-9]{64}$/);
  });

  // Windows has no owner-only mode bits: the data folder under the person's profile has a user-only ACL.
  it.skipIf(process.platform === 'win32')('stores the token with owner-only permissions (POSIX file modes)', async () => {
    const { statSync } = await import('node:fs');
    expect(statSync(rt.config.tokenPath).mode & 0o777).toBe(0o600);
  });

  it('only accepts JSON bodies and validates them', async () => {
    const form = await fetch(`${base}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'repoPath=/x' });
    expect(form.status).toBe(400);
    const bad = await post('/api/projects', { repoPath: 42 });
    expect(bad.status).toBe(400);
    expect((await bad.json() as any).error).toMatchObject({ code: 'validation_error' });
  });
});

describe('HTTP API flow', () => {
  it('projects the latest exact host check receipt without changing run state or trusting prose', async () => {
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Validate dataset totals' }, 't');
    const at = new Date().toISOString();
    rt.db.prepare(`INSERT INTO runs (id, project_id, work_item_id, template, phases, current_phase_index, state, budget, created_at, updated_at)
      VALUES ('check-run', ?, ?, 'small', '["data_validation"]', 0, 'completed', '{}', ?, ?)`).run(project.id, item.id, at, at);
    rt.db.prepare(`INSERT INTO phase_attempts (id,run_id,phase,attempt,state,outcome,created_at,updated_at)
      VALUES ('check-attempt','check-run','data_validation',1,'complete','passed',?,?)`).run(at, at);
    const read = async () => (await (await fetch(`${base}/api/work-items/${item.id}/run`, { headers: auth() })).json()) as any;
    const emit = (patch: Record<string, unknown> = {}, actor = 'orchestrator') => rt.events.append({projectId:project.id,type:'tests.finished',actor,
      payload:{workItemId:item.id,attemptId:'check-attempt',phase:'data_validation',result:'none',passed:true,skipped:true,...patch}});
    expect((await read()).attempts[0].checkResult).toBeUndefined();
    emit();
    emit({result:'passed'}, 'agent'); emit({result:'passed',phase:'other'}); emit({result:'passed',workItemId:'other'});
    const skipped = await read();
    expect(skipped.state).toBe('completed');
    expect(skipped.attempts[0].checkResult).toEqual({result:'none',retrying:false});
    emit({result:'timed_out',retrying:true});
    expect((await read()).attempts[0].checkResult).toEqual({result:'timed_out',retrying:true});
    emit({result:'passed',skipped:false});
    expect((await read()).attempts[0].checkResult).toEqual({result:'passed',retrying:false});
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
  });

  it('projects who acts next from this work item’s recovery state, without inventing a user decision', async () => {
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Reconcile external dataset' }, 't');
    const run = { id: 'run-recovery', projectId: project.id, workItemId: item.id, state: 'blocked', blockedDetail: null } as any;
    const task = { id: 'task-recovery', status: 'unblocking', speakerAgentId: null, unblock: { current: { workItemId: item.id, stage: 'diagnosis' } } } as any;
    vi.spyOn(rt.orchestrator, 'latestRun').mockImplementation(() => run);
    vi.spyOn(rt.orchestrator, 'attempts').mockReturnValue([]);
    vi.spyOn(rt.orchestrator, 'executions').mockReturnValue([]);
    vi.spyOn(rt.chat.tasks, 'forWorkItem').mockImplementation(() => task);
    vi.spyOn(rt.chat, 'quotaWait').mockReturnValue(null);
    const read = async () => (await (await fetch(`${base}/api/work-items/${item.id}/run`, { headers: auth() })).json()) as any;

    expect((await read()).recoveryActivity).toMatchObject({ state: 'diagnosing', agent: 'Cortex' });
    vi.mocked(rt.chat.tasks.forWorkItem).mockReturnValue(null);
    vi.spyOn(rt.chat.tasks, 'listProject').mockReturnValue([task]);
    expect((await read()).recoveryActivity.state).toBe('diagnosing');
    vi.mocked(rt.chat.tasks.forWorkItem).mockReturnValue(task);
    task.unblock.current.stage = 'views';
    expect((await read()).recoveryActivity.state).toBe('consulting');
    task.unblock.current.stage = 'decision';
    expect((await read()).recoveryActivity.state).toBe('planning');
    task.unblock.current.workItemId = 'another-work-item';
    expect(await read()).toMatchObject({ recoveryActivity: { state: 'stopped' } });
    expect((await read()).leadDeciding).toBeUndefined();

    task.status = 'awaiting_unblock';
    task.question = { kind: 'unblock', workItemId: item.id, text: 'The source still cannot be reached', choices: [], stopReason: 'recovery_exhausted' };
    expect((await read()).recoveryActivity.state).toBe('stopped');
    task.question = { ...task.question, stopReason: 'technical_stop', choices: [{ label: 'Try again', instruction: 'Retry' }] };
    expect((await read()).recoveryActivity.state).toBe('stopped');
    task.question = { ...task.question, text: 'May the paid data source be purchased?', stopReason: 'owner_decision', ownerField: 'money' };
    expect((await read()).recoveryActivity.state).toBe('needs_input');

    // A wait the runtime ends by itself is a wait, never a stop that asks the person for an instruction.
    task.status = 'running';
    run.blockedDetail = { code: 'waiting_providers', providers: [{ provider: 'codex', hold: 'limit', until: '2026-12-14T02:44:00Z' }, { provider: 'claude-code', hold: 'limit', until: '2026-12-13T09:00:00Z' }] };
    expect((await read()).recoveryActivity).toEqual({ state: 'waiting', condition: 'provider', until: '2026-12-13T09:00:00Z' });
    run.blockedDetail = { code: 'waiting_providers', providers: [{ provider: 'codex', hold: null, until: null, paused: true }] };
    expect((await read()).recoveryActivity).toEqual({ state: 'waiting', condition: 'provider', until: null });
    run.blockedDetail = { code: 'licence' };
    expect((await read()).recoveryActivity).toEqual({ state: 'waiting', condition: 'licence', until: null });
    run.blockedDetail = null;

    run.recoveryWait = { condition: { kind: 'dependency', workItemId: item.id }, nextCheckAt: '2026-12-01T10:00:00Z', deadline: '2026-12-01T12:00:00Z' };
    // The awaited task's id and state go along: the card says when nothing starts it.
    expect((await read()).recoveryActivity).toMatchObject({ state: 'waiting', condition: 'dependency', subject: item.title, subjectId: item.id, subjectState: item.state });
    // A check time already past is no next check: the card says nothing rather than an hour that went by (2026-12-15).
    expect((await read()).recoveryActivity.until).toBeNull();
    const ahead = new Date(Date.now() + 60_000).toISOString();
    run.recoveryWait = { ...run.recoveryWait, nextCheckAt: ahead };
    expect((await read()).recoveryActivity.until).toBe(ahead);
  });
  it('saves model modes and requires a signed-in live catalog for a new manual selection', async () => {
    vi.spyOn(rt.providers, 'models').mockResolvedValue({ provider: 'codex', models: ['gpt-6-astra'], options: [{ id: 'gpt-6-astra', label: 'GPT-6-Astra', efforts: ['medium'], defaultEffort: 'medium' }], source: 'live', checkedAt: new Date().toISOString() });
    vi.spyOn(rt.providers, 'get').mockResolvedValue([{ provider: 'codex', installed: true, auth: { state: 'logged_out', source: 'test' }, checkedAt: '', quota: 'unknown' }]);
    const body = { name: 'Adaptive', role: 'Developer', provider: 'codex', preferredModel: 'gpt-6-astra', modelSelection: 'manual' };
    expect((await post('/api/agents', body)).status).toBe(400);
    vi.mocked(rt.providers.get).mockResolvedValue([{ provider: 'codex', installed: true, auth: { state: 'logged_in', source: 'test' }, checkedAt: '', quota: 'unknown' }]);
    const created = await post('/api/agents', body);
    expect(created.status).toBe(201);
    const agent = await created.json() as any;
    expect(agent.modelSelection).toBe('manual');
    const changed = await fetch(`${base}/api/agents/${agent.id}`, { method: 'PATCH', headers: auth(), body: JSON.stringify({ modelSelection: 'light' }) });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ modelSelection: 'light', preferredModel: 'gpt-6-astra' });
    expect((await post('/api/agents', { ...body, name: 'Unknown', preferredModel: 'missing' })).status).toBe(400);
    expect((await post('/api/agents', { ...body, name: 'Invalid', modelSelection: 'invented' })).status).toBe(400);
  });
  it('edits an agent\'s role kinds and shows the shipped ones of a role that has none of its own', async () => {
    const created = await post('/api/agents', { name: 'Kinds', role: 'Backend developer, developer', provider: 'codex' });
    expect(await created.json()).toMatchObject({ roleKinds: null, effectiveRoleKinds: ['developer', 'generalist'] });
    const agent = rt.agents.list().find((a) => a.name === 'Kinds')!;
    const patch = (body: unknown) => fetch(`${base}/api/agents/${agent.id}`, { method: 'PATCH', headers: auth(), body: JSON.stringify(body) });
    const changed = await patch({ roleKinds: ['reviewer', 'tester'] });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ roleKinds: ['tester', 'reviewer'], effectiveRoleKinds: ['tester', 'reviewer'] });
    expect((await patch({ roleKinds: ['wizard'] })).status).toBe(400);
    const listed = await (await fetch(`${base}/api/agents`, { headers: auth() })).json() as Array<{ id: string; effectiveRoleKinds: string[] }>;
    expect(listed.find((a) => a.id === agent.id)?.effectiveRoleKinds).toEqual(['tester', 'reviewer']);
    expect((await patch({ roleKinds: null })).status).toBe(200);
    expect(rt.agents.get(agent.id).roleKinds).toBeNull();
  });
  it('accepts exactly one concurrent project lead update for the same revision', async () => {
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
    const orion = rt.agents.create({ name: 'Orion', role: 'Architect', provider: 'codex' }, 't');
    const other = rt.agents.create({ name: 'Maya', role: 'Reviewer', provider: 'codex' }, 't');
    const results = await Promise.all([orion.id, other.id].map((agentId) => fetch(`${base}/api/projects/${project.id}/lead`, {
      method: 'PATCH', headers: auth(), body: JSON.stringify({ agentId, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }),
    })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(rt.events.readAfter({ projectId: project.id }).filter((e) => e.type === 'project.lead_changed')).toHaveLength(1);
    expect(rt.projectLead.get(project.id).policy.revision).toBe(1);
  });

  it('passes the selected lead and explicit opt-out through the project creation API', async () => {
    const orion = rt.agents.create({ name: 'Orion', role: 'Architect', provider: 'codex' }, 't');
    const selected = await post('/api/setup/project', { mode: 'new', name: 'Managed', location: join(dir, 'created'), agentIds: [], projectLead: { agentId: orion.id, autonomy: 'autonomous', instructions: 'Own the roadmap.' } });
    expect(selected.status).toBe(201);
    const created = await selected.json() as { project: { id: string } };
    expect(rt.projectLead.get(created.project.id)).toMatchObject({ available: true, policy: { agentId: orion.id, instructions: 'Own the roadmap.' } });
    const existing = await makeRepo(dir, 'imported');
    const optedOut = await post('/api/setup/project', { mode: 'existing', path: existing, projectLead: { agentId: null, autonomy: 'approval', instructions: '' } });
    expect(optedOut.status).toBe(201);
    const imported = await optedOut.json() as { project: { id: string } };
    expect(rt.projectLead.get(imported.project.id)).toMatchObject({ configured: true, available: false, policy: { agentId: null } });
  });

  it('reads bounded project-scoped lead resources without writes or inference', async () => {
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'person');
    const other = await rt.projects.register({ repoPath: await makeRepo(dir + '-other') }, 'person');
    const { newLeadBudget, reserveLeadExecution } = await import('../src/projectLeadResources.ts');
    for (const [index, p] of [project, other].entries()) {
      const voice = rt.chat.recordVoice(p.id, { id: `voice-${index}`, role: 'user', text: 'Approved task' }, 'person');
      rt.chat.tasks.create({ id: `task-${index}`, projectId: p.id, conversationId: voice.conversation.id, speakerAgentId: null, originMessageId: null, title: index ? 'Private other project' : 'Plan profile', summary: '', consult: [], path: 'chat', autonomy: 'approval', status: 'awaiting_unblock', settings: { ...rt.chat.hubSettings(p.id), leadBudget: newLeadBudget(12) } }, 'person');
      reserveLeadExecution(rt.db, `task-${index}`, `pending-${index}`);
    }
    const before = rt.events.lastId(); const sql = vi.spyOn(rt.db, 'prepare'); const backend = vi.spyOn(rt.backend, 'run');
    for (let i = 0; i < 2; i++) {
      const response = await fetch(`${base}/api/projects/${project.id}/lead`, { headers: auth() });
      expect(response.status).toBe(200); const state = await response.json() as any;
      expect(state.operating.total).toBe(1); expect(state.operating.tasks).toHaveLength(1);
      expect(state.operating.tasks[0]).toMatchObject({ id: 'task-0', title: 'Plan profile', resources: { executionAllowance: { original: 12, spent: 1, remaining: 11 }, observedUsage: { inputTokens: null, billedCostUsd: null }, activeReservations: ['pending-0'] } });
      expect(JSON.stringify(state)).not.toContain('Private other project');
    }
    expect(rt.events.lastId()).toBe(before); expect(backend).not.toHaveBeenCalled();
    expect(sql.mock.calls.map(([query]) => query).filter(query => /^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(query))).toEqual([]);
  });

  it('reads and changes a project lead with version fencing and strict request validation', async () => {
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
    const orion = rt.agents.create({ name: 'Orion', role: 'Architect', persona: { primaryObjective: 'Orion' }, provider: 'codex' }, 't');
    const path = `/api/projects/${project.id}/lead`;
    expect((await fetch(`${base}${path}`)).status).toBe(401);
    expect(await (await fetch(`${base}${path}`, { headers: auth() })).json()).toMatchObject({ configured: false, defaultAgentId: orion.id });
    const patch = (body: unknown) => fetch(`${base}${path}`, { method: 'PATCH', headers: auth(), body: JSON.stringify(body) });
    const selection = { agentId: orion.id, autonomy: 'autonomous', instructions: 'Own this roadmap.' };
    expect((await patch(selection)).status).toBe(400);
    expect(await (await patch({ ...selection, expectedRevision: 0 })).json()).toMatchObject({ configured: true, available: true, policy: { revision: 1, agentId: orion.id } });
    expect((await patch({ ...selection, expectedRevision: 0 })).status).toBe(409);
    expect((await patch({ ...selection, expectedRevision: 1, instructions: 'x'.repeat(16_001) })).status).toBe(400);
    expect((await patch({ ...selection, expectedRevision: 1, agentIds: [orion.id] })).status).toBe(400);
    expect(await (await patch({ ...selection, expectedRevision: 1, agentId: null })).json()).toMatchObject({ available: false, policy: { revision: 2, agentId: null } });
  });

  it('registers a project, creates and moves a work item, and manages its worktree', async () => {
    const repo = await makeRepo(dir);
    const project = await (await post('/api/projects', { repoPath: repo }, { 'X-Orqestria-Actor': 'gabor' })).json() as any;
    expect(project.name).toBe('repo');

    const itemRes = await post(`/api/projects/${project.id}/work-items`, { type: 'task', title: 'Add health check' });
    expect(itemRes.status).toBe(201);
    const item = await itemRes.json() as any;

    const moved = await post(`/api/work-items/${item.id}/transition`, { to: 'ready', expectedVersion: 1 });
    expect((await moved.json() as any).state).toBe('ready');
    const invalid = await post(`/api/work-items/${item.id}/transition`, { to: 'done' });
    expect(invalid.status).toBe(409);
    expect((await invalid.json() as any).error.code).toBe('invalid_transition');

    const wtRes = await post(`/api/work-items/${item.id}/worktree`, {});
    expect(wtRes.status).toBe(201);
    const wt = await wtRes.json() as any;
    const status = await (await fetch(`${base}/api/worktrees/${wt.id}`, { headers: auth() })).json() as any;
    expect(status).toMatchObject({ exists: true, ahead: 0 });
    const removed = await post(`/api/worktrees/${wt.id}/remove`, {});
    expect((await removed.json() as any).status).toBe('removed');

    const events = await (await fetch(`${base}/api/events?projectId=${project.id}`, { headers: auth() })).json() as any;
    expect(events.map((e: { type: string }) => e.type)).toEqual([
      'project.registered', 'work_item.created', 'work_item.state_changed', 'worktree.created', 'worktree.removed',
    ]);
    expect(events[0].actor).toBe('gabor');
  });

  it('replays a request with the same Idempotency-Key and rejects a different body', async () => {
    const agent = { name: 'Leo', role: 'Lead developer', provider: 'claude-code', preferredModel: 'opus' };
    const first = await post('/api/agents', agent, { 'Idempotency-Key': 'create-leo-0001' });
    const again = await post('/api/agents', agent, { 'Idempotency-Key': 'create-leo-0001' });
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.headers.get('idempotent-replay')).toBe('true');
    expect((await again.json() as any).id).toBe((await first.json() as any).id);
    const conflict = await post('/api/agents', { ...agent, role: 'other' }, { 'Idempotency-Key': 'create-leo-0001' });
    expect(conflict.status).toBe(409);
    expect((await (await fetch(`${base}/api/agents`, { headers: auth() })).json() as any)).toHaveLength(1);
  });

  /** Each CLI's list as its adapter knows it, so a test does not depend on the CLIs installed here. */
  function adapterModels() {
    vi.spyOn(rt.providers, 'models').mockImplementation(async (provider) => {
      const adapter = adapters[provider as 'claude-code'];
      const models = [...adapter.knownModels];
      return { provider: provider as 'codex', models, options: adapter.modelOptions(models), source: 'fallback', reason: 'test', checkedAt: '' };
    });
  }

  it('stores an effort level the agent\'s CLI and model take, and refuses one they do not', async () => {
    adapterModels();
    const leo = await post('/api/agents', { name: 'Leo', role: 'Backend developer', provider: 'claude-code', preferredModel: 'claude-opus-5-5', preferredEffort: 'high' });
    expect(leo.status).toBe(201);
    expect(await leo.json()).toMatchObject({ preferredModel: 'claude-opus-5-5', preferredEffort: 'high' });
    const ultra = await post('/api/agents', { name: 'Uma', role: 'Developer', provider: 'claude-code', preferredModel: 'claude-opus-5-5', preferredEffort: 'ultra' });
    expect(ultra.status).toBe(400);
    expect((await ultra.json() as any).error).toMatchObject({ code: 'validation_error', message: 'Opus 5.5 takes no "ultra" effort (it takes low, medium, high, xhigh, max)' });
    // The CLI's default model: any level one of its models takes.
    expect((await post('/api/agents', { name: 'Orion', role: 'Architect', provider: 'claude-code', preferredEffort: 'max' })).status).toBe(201);
    // Antigravity takes the level in the model name: the agent keeps its own, from the levels the model lists.
    const agy = await post('/api/agents', { name: 'Nova', role: 'QA reviewer', provider: 'antigravity', preferredModel: 'gemini-4-argon', preferredEffort: 'high' });
    expect(agy.status).toBe(201);
    expect(await agy.json()).toMatchObject({ provider: 'antigravity', preferredModel: 'gemini-4-argon', preferredEffort: 'high' });
    const agyMax = await post('/api/agents', { name: 'Ivo', role: 'Developer', provider: 'antigravity', preferredModel: 'gemini-4-argon', preferredEffort: 'max' });
    expect(agyMax.status).toBe(400);
    expect((await agyMax.json() as any).error.message).toBe('Gemini 4 Argon takes no "max" effort (it takes low, medium, high)');
    // A level is one argv value: it must never read as a flag.
    expect((await post('/api/agents', { name: 'Ivy', role: 'Developer', provider: 'claude-code', preferredEffort: '--max' })).status).toBe(400);
    expect((await (await fetch(`${base}/api/agents`, { headers: auth() })).json() as any).map((a: any) => [a.name, a.preferredEffort])).toEqual([['Leo', 'high'], ['Nova', 'high'], ['Orion', 'max']]);
  });

  it('checks the level against the model a change leaves, and drops it with a change of CLI', async () => {
    // Codex's list without running the CLI: gpt-5.6-luna takes no high.
    vi.spyOn(rt.providers, 'models').mockImplementation(async (provider) => {
      const options = provider === 'codex'
        ? [{ id: 'gpt-6-sol', label: 'GPT-6-Sol', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }, { id: 'gpt-5.6-luna', label: 'GPT-5.6-Luna', efforts: ['low', 'medium'], defaultEffort: 'medium' }]
        : adapters[provider as 'claude-code'].modelOptions([...adapters[provider as 'claude-code'].knownModels]);
      return { provider: provider as 'codex', models: options.map((o) => o.id), options, source: 'fallback', reason: 'test', checkedAt: '' };
    });
    const maya = await (await post('/api/agents', { name: 'Maya', role: 'Code reviewer', provider: 'codex', preferredModel: 'gpt-6-sol', preferredEffort: 'high' })).json() as any;
    const patch = (body: unknown) => fetch(`${base}/api/agents/${maya.id}`, { method: 'PATCH', headers: auth(), body: JSON.stringify(body) });
    const luna = await patch({ preferredModel: 'gpt-5.6-luna' });
    expect(luna.status).toBe(400);
    expect((await luna.json() as any).error.message).toBe('GPT-5.6-Luna takes no "high" effort (it takes low, medium)');
    expect(await (await patch({ preferredModel: 'gpt-5.6-luna', preferredEffort: 'medium' })).json()).toMatchObject({ preferredModel: 'gpt-5.6-luna', preferredEffort: 'medium' });
    expect(await (await patch({ active: false })).json()).toMatchObject({ active: false, preferredEffort: 'medium' });
    expect(await (await patch({ provider: 'claude-code', preferredModel: 'sonnet' })).json()).toMatchObject({ provider: 'claude-code', preferredModel: 'sonnet', preferredEffort: null });
    expect(await (await patch({ preferredEffort: 'xhigh' })).json()).toMatchObject({ preferredEffort: 'xhigh' });
    expect(await (await patch({ preferredEffort: null })).json()).toMatchObject({ preferredEffort: null });
  });

  it('gives a new agent the other two CLIs as fallback engines unless the body names some', async () => {
    adapterModels();
    const maya = await post('/api/agents', { name: 'Maya', role: 'Code reviewer', provider: 'codex' });
    expect(maya.status).toBe(201);
    expect((await maya.json() as any).fallbackEngines).toEqual([{ provider: 'claude-code', model: 'opus', effort: 'high' }, { provider: 'antigravity', model: 'argon', effort: 'high' }]);
    const leo = await post('/api/agents', { name: 'Leo', role: 'Developer', provider: 'claude-code' });
    expect((await leo.json() as any).fallbackEngines).toEqual([{ provider: 'codex', model: 'astra', effort: 'high' }, { provider: 'antigravity', model: 'argon', effort: 'high' }]);
    const alone = await post('/api/agents', { name: 'Ida', role: 'Analyst', provider: 'codex', fallbackEngines: [] });
    expect((await alone.json() as any).fallbackEngines).toEqual([]);
    const own = [{ provider: 'antigravity', model: 'flash', effort: null }];
    const nova = await post('/api/agents', { name: 'Nova', role: 'Tester', provider: 'claude-code', fallbackEngines: own });
    expect((await nova.json() as any).fallbackEngines).toEqual(own);
    expect((await (await fetch(`${base}/api/agents`, { headers: auth() })).json() as any).map((a: any) => [a.name, a.fallbackEngines.length])).toEqual([['Ida', 0], ['Leo', 2], ['Maya', 2], ['Nova', 1]]);
  });

  it('refuses a fallback engine whose model does not take its effort, or that is not an engine at all', async () => {
    adapterModels();
    const agent = { name: 'Maya', role: 'Code reviewer', provider: 'claude-code' };
    const turbo = await post('/api/agents', { ...agent, fallbackEngines: [{ provider: 'codex', model: 'astra', effort: 'turbo' }] });
    expect(turbo.status).toBe(400);
    expect((await turbo.json() as any).error.message).toMatch(/^gpt-6-astra takes no "turbo" effort/);
    const xhigh = await post('/api/agents', { ...agent, fallbackEngines: [{ provider: 'codex', model: 'astra', effort: 'high' }, { provider: 'antigravity', model: 'argon', effort: 'xhigh' }] });
    expect(xhigh.status).toBe(400);
    expect((await xhigh.json() as any).error.message).toBe('Gemini 4 Argon takes no "xhigh" effort (it takes low, medium, high)');
    const engine = { provider: 'codex', model: 'astra', effort: 'high' };
    for (const bad of [
      [{ ...engine, extra: 1 }], [{ ...engine, provider: 'gpt' }], [{ ...engine, effort: '--max' }], [{ provider: 'codex', model: 'astra' }],
      [{ ...engine, model: 'x'.repeat(121) }], Array.from({ length: 5 }, () => engine), engine,
    ]) {
      expect((await post('/api/agents', { ...agent, fallbackEngines: bad })).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await (await fetch(`${base}/api/agents`, { headers: auth() })).json() as any)).toEqual([]);
  });

  it('replaces the fallback engines with a change, checks them against their CLI, and keeps them otherwise', async () => {
    adapterModels();
    const maya = await (await post('/api/agents', { name: 'Maya', role: 'Code reviewer', provider: 'codex' })).json() as any;
    const patch = (body: unknown) => fetch(`${base}/api/agents/${maya.id}`, { method: 'PATCH', headers: auth(), body: JSON.stringify(body) });
    const engines = [{ provider: 'antigravity', model: 'flash', effort: 'low' }];
    expect(await (await patch({ fallbackEngines: engines })).json()).toMatchObject({ fallbackEngines: engines });
    expect(await (await patch({ active: false })).json()).toMatchObject({ active: false, fallbackEngines: engines });
    const refused = await patch({ fallbackEngines: [{ provider: 'antigravity', model: 'flash', effort: 'max' }] });
    expect(refused.status).toBe(400);
    expect((await refused.json() as any).error.message).toBe('Gemini 3.8 Flash takes no "max" effort (it takes low, medium, high)');
    expect((await (await fetch(`${base}/api/agents`, { headers: auth() })).json() as any)[0].fallbackEngines).toEqual(engines);
    expect(await (await patch({ fallbackEngines: [] })).json()).toMatchObject({ fallbackEngines: [] });
  });

  it('previews the identity text an agent would get, without saving anything', async () => {
    const res = await post('/api/agents/identity-preview', { name: 'Cleo', role: 'Technical writer', persona: { primaryObjective: 'Keep the README true' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: 'You are Cleo, Technical writer.\nYou are Cleo: speak of yourself in the first person ("I will…"), never by your own name or with an @-mention of yourself.\nPrimary objective: Keep the README true' });
    expect((await (await fetch(`${base}/api/agents`, { headers: auth() })).json() as any)).toHaveLength(0);
    expect((await post('/api/agents/identity-preview', { name: 'Cleo', role: 'x', persona: { mood: 'bad field' } })).status).toBe(400);
  });

  it('streams events with replay from Last-Event-ID and then live', async () => {
    const repo = await makeRepo(dir);
    const project = await (await post('/api/projects', { repoPath: repo }, {})).json() as any;
    await post(`/api/projects/${project.id}/work-items`, { type: 'task', title: 'one' });
    const all = await (await fetch(`${base}/api/events`, { headers: auth() })).json() as any;
    const firstId = all[0].id as number;

    const offReaction = rt.events.subscribe(event => {
      if (event.type === 'document.checked') rt.events.append({ projectId: project.id, type: 'document.summary', payload: {}, actor: 'observer' });
    });

    const controller = new AbortController();
    const res = await fetch(`${base}/api/events/stream?projectId=${project.id}`, {
      headers: auth({ 'Last-Event-ID': String(firstId) }),
      signal: controller.signal,
    });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readUntil = async (needle: string) => {
      while (!text.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
    };
    await readUntil('event: work_item.created');
    expect(text).not.toContain('event: project.registered'); // already seen (id <= Last-Event-ID)

    await post(`/api/projects/${project.id}/work-items`, { type: 'bug', title: 'live one' });
    await readUntil('live one');
    transaction(rt.db, () => {
      rt.events.append({ projectId: project.id, type: 'document.checked', payload: {}, actor: 'test' });
      rt.events.append({ projectId: project.id, type: 'import.checked', payload: {}, actor: 'test' });
    });
    await readUntil('event: document.summary');
    expect(text).toContain('event: document.checked');
    expect(text).toContain('event: import.checked');
    const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids).size).toBe(ids.length);
    controller.abort();
    offReaction();
  });

  it('reports provider health without inventing quota', async () => {
    const health = await (await fetch(`${base}/api/providers/health`, { headers: auth() })).json() as any;
    expect(health.map((p: { provider: string }) => p.provider).sort()).toEqual(['antigravity', 'claude-code', 'codex']);
    expect(health.every((p: { quota: string }) => p.quota === 'unknown')).toBe(true);
  });

  it('seeds the default team, starts a run, serves the board and decides approvals', async () => {
    const team = await (await post('/api/agents/seed', {})).json() as any;
    expect(team.map((a: { name: string }) => a.name)).toEqual(['Leo', 'Orion', 'Aria', 'Lara', 'Vera', 'Ada', 'Finn', 'Mira', 'Echo', 'Pixel', 'Otto', 'Dex', 'Quinn', 'A11y', 'Blake', 'Prism', 'Sync', 'Patch', 'Pulse', 'Repro', 'Tenant', 'Permit', 'Axel', 'Proof', 'Craft', 'Graph', 'Flow', 'Meter', 'Focus', 'Radar', 'Clara', 'Lexa', 'Maya', 'Nova', 'Atlas', 'Cleo', 'Inno', 'Max', 'Jett', 'Lumi', 'Soren', 'Niko', 'Vega', 'Riff', 'Tessa', ...ALL_SPECIALISTS.map((s) => s.name)]);
    // The agent editor saves every default member unchanged: each fits the editor's limits.
    for (const a of team) {
      const res = await fetch(`${base}/api/agents/${a.id}`, { method: 'PATCH', headers: auth(), body: JSON.stringify({ name: a.name, role: a.role, persona: a.persona, avatarUrl: a.avatarUrl, provider: a.provider, preferredModel: a.preferredModel, fallbackModels: a.fallbackModels, preferredEffort: a.preferredEffort }) });
      expect(res.status, a.name).toBe(200);
    }
    const repo = await makeRepo(dir, 'flow');
    const project = await (await post('/api/projects', { repoPath: repo })).json() as any;
    const item = await (await post(`/api/projects/${project.id}/work-items`, {
      type: 'subtask', title: 'Gate me', acceptance: ['works'], approvalPhases: ['implementation'],
    })).json() as any;
    const started = await post(`/api/work-items/${item.id}/start`, {});
    expect(started.status).toBe(201);
    await rt.orchestrator.waitForIdle();

    const blockedMove = await post(`/api/work-items/${item.id}/transition`, { to: 'cancelled' });
    expect(blockedMove.status).toBe(409);

    const board = await (await fetch(`${base}/api/projects/${project.id}/board`, { headers: auth() })).json() as any;
    const card = board.cards.find((c: { id: string }) => c.id === item.id);
    expect(card).toMatchObject({ state: 'waiting_approval', phase: 'Implementation', runState: 'waiting_approval' });
    expect(card.pendingApprovalId).toBeTruthy();
    // A subtask's small workflow has one implementation reviewer and no separate documentation step.
    expect(card.reviewers).toHaveLength(1);
    expect(board.lastEventId).toBeGreaterThan(0);

    const decided = await post(`/api/approvals/${card.pendingApprovalId}/decision`, { decision: 'approve' });
    expect((await decided.json() as any).state).toBe('approved');
    await rt.orchestrator.waitForIdle();
    const run = await (await fetch(`${base}/api/work-items/${item.id}/run`, { headers: auth() })).json() as any;
    expect(run.state).toBe('completed');
    expect(run.attempts.map((a: { phase: string }) => a.phase)).toEqual(['implementation', 'testing']);
    expect(run.attempts[0].reviews).toHaveLength(1);
    const knowledge = await (await fetch(`${base}/api/projects/${project.id}/knowledge`, { headers: auth() })).json() as any;
    // The completed run records its experience; a documentation artifact is not invented.
    expect(knowledge).toEqual([expect.objectContaining({ canonicalKey: `experience:${run.id}`, docType: 'note', workItemId: item.id, status: 'approved' })]);
  });

  it('shows a document’s outdated flags, dismisses one, and lists a work item’s proposals', async () => {
    const repo = await makeRepo(dir);
    const project = await (await post('/api/projects', { repoPath: repo })).json() as any;
    const item = await (await post(`/api/projects/${project.id}/work-items`, { type: 'task', title: 'Move the API' })).json() as any;
    const doc = rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: 'architecture:api', docType: 'architecture', title: 'API design', content: 'Body.', provenance: {}, actor: 't' }).document;
    const flag = rt.knowledge.flagOutdated({ documentId: doc.id, reason: 'The endpoint moved', workItemId: item.id, runId: null, step: 'knowledge_review', actor: 'o' });
    const proposal = rt.knowledge.proposeRevision({ documentId: doc.id, content: 'New body.', provenance: { workItemId: item.id }, actor: 'o', reason: 'asked' });

    const detail = await (await fetch(`${base}/api/knowledge/${doc.id}`, { headers: auth() })).json() as any;
    expect(detail.outdated).toEqual([expect.objectContaining({ id: flag.id, reason: 'The endpoint moved', step: 'knowledge_review' })]);

    const dismissed = await post(`/api/knowledge/outdated/${flag.id}/dismiss`, {}, { 'X-Orqestria-Actor': 'gabor' });
    expect(dismissed.status).toBe(200);
    expect(await dismissed.json()).toMatchObject({ id: flag.id, state: 'closed', closedReason: 'dismissed', closedBy: 'gabor' });
    expect((await post(`/api/knowledge/outdated/${flag.id}/dismiss`, {})).status).toBe(409);
    expect((await post('/api/knowledge/outdated/nope/dismiss', {})).status).toBe(404);

    const proposals = await (await fetch(`${base}/api/work-items/${item.id}/proposals`, { headers: auth() })).json() as any;
    expect(proposals).toEqual([expect.objectContaining({ id: proposal.id, documentId: doc.id, documentTitle: 'API design' })]);
    expect((await fetch(`${base}/api/work-items/nope/proposals`, { headers: auth() })).status).toBe(404);
  });

  it('maps unknown ids to 404 and unknown routes to 404', async () => {
    const resource = await fetch(`${base}/api/projects/does-not-exist`, { headers: auth() });
    expect(resource.status).toBe(404);
    expect((await resource.json() as any).error.details?.reason).not.toBe('route_not_found');
    const missing = await fetch(`${base}/api/nope`, { headers: auth() });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: 'not_found', details: { reason: 'route_not_found' } } });
  });
});

describe('the manual move to done', () => {
  it('reopens an incorrectly completed item for real verification while preserving its run history', async () => {
    const project=await rt.projects.register({repoPath:await makeRepo(dir)},'test');
    const item=rt.workItems.create({projectId:project.id,type:'task',title:'Close documentation'},'test');
    for(const to of ['ready','running','validating','done'] as const)rt.workItems.transition(item.id,to,{actor:'test'});
    const reason='Cleo’s required documentation verification was omitted.';
    expect((await post(`/api/work-items/${item.id}/reopen`,{})).status).toBe(400);
    const reopened=await post(`/api/work-items/${item.id}/reopen`,{reason});
    expect(reopened.status).toBe(200);
    expect(await reopened.json()).toMatchObject({id:item.id,state:'backlog'});
    expect(rt.events.readAfter({projectId:project.id,limit:100}).some(e=>e.type==='work_item.state_changed'&&e.payload.reopened===true&&e.payload.reason===reason)).toBe(true);
    expect((await post(`/api/work-items/${item.id}/reopen`,{reason})).status).toBe(409);
  });
  const walk = async (id: string, states: string[]) => {
    for (const to of states) expect((await post(`/api/work-items/${id}/transition`, { to })).status).toBe(200);
  };
  const newItem = async (body: Record<string, unknown>) => {
    const repo = await makeRepo(dir);
    const project = await (await post('/api/projects', { repoPath: repo })).json() as any;
    const item = await (await post(`/api/projects/${project.id}/work-items`, { type: 'task', title: 'Add health check', ...body })).json() as any;
    return { project, item };
  };

  it('refuses done while criteria lack proof, and takes the person’s assertion with a reason', async () => {
    const { item } = await newItem({ acceptance: ['A', 'B'] });
    await walk(item.id, ['ready', 'running', 'validating']);
    const refused = await post(`/api/work-items/${item.id}/transition`, { to: 'done' });
    expect(refused.status).toBe(409);
    const refusal = await refused.json() as any;
    expect(refusal.error.code).toBe('conflict');
    expect(JSON.stringify(refusal)).toContain('A; B');
    expect((await post(`/api/work-items/${item.id}/transition`, { to: 'done', assert: true })).status).toBe(400);
    const moved = await post(`/api/work-items/${item.id}/transition`, { to: 'done', assert: true, reason: 'Seen it work on staging' });
    expect(moved.status).toBe(200);
    expect((await moved.json() as any).state).toBe('done');
    const detail = await (await fetch(`${base}/api/work-items/${item.id}`, { headers: auth() })).json() as any;
    expect(detail.evidence).toEqual([
      expect.objectContaining({ kind: 'person', criterion: 0, ref: 'Seen it work on staging' }),
      expect.objectContaining({ kind: 'person', criterion: 1, ref: 'Seen it work on staging' }),
    ]);
  });

  it('takes one criterion as checked by the person', async () => {
    const { item } = await newItem({ acceptance: ['A', 'B'] });
    const checked = await post(`/api/work-items/${item.id}/evidence`, { criterion: 1, reason: 'Log checked' });
    expect(checked.status).toBe(200);
    expect((await checked.json() as any).evidence).toEqual([expect.objectContaining({ kind: 'person', criterion: 1, ref: 'Log checked' })]);
    expect((await post(`/api/work-items/${item.id}/evidence`, { criterion: 5, reason: 'x' })).status).toBe(400);
  });

  it('releases the dependents of a work item moved to done by hand', async () => {
    const { project, item } = await newItem({ acceptance: ['A'] });
    expect((await post(`/api/work-items/${item.id}/evidence`, { criterion: 0, reason: 'ok' })).status).toBe(200);
    const dependent = await (await post(`/api/projects/${project.id}/work-items`, { type: 'task', title: 'Next', dependsOn: [item.id] })).json() as any;
    await walk(item.id, ['ready', 'running', 'validating', 'done']);
    const released = rt.events.readAfter({ projectId: project.id, limit: 5000 })
      .some((e) => e.type === 'work_item.state_changed' && e.payload.workItemId === dependent.id && e.payload.to === 'ready' && e.payload.reason === 'dependencies done');
    expect(released).toBe(true);
  });
  it('leaves no entries when the move itself is refused', async () => {
    const { item } = await newItem({ acceptance: ['A'] });
    const invalid = await post(`/api/work-items/${item.id}/transition`, { to: 'done', assert: true, reason: 'x' });
    expect(invalid.status).toBe(409);
    expect((await invalid.json() as any).error.code).toBe('invalid_transition');
    await walk(item.id, ['ready', 'running', 'validating']);
    const stale = await post(`/api/work-items/${item.id}/transition`, { to: 'done', assert: true, reason: 'x', expectedVersion: 1 });
    expect(stale.status).toBe(409);
    expect((await stale.json() as any).error.code).toBe('version_conflict');
    const detail = await (await fetch(`${base}/api/work-items/${item.id}`, { headers: auth() })).json() as any;
    expect(detail.evidence).toEqual([]);
    expect(detail.state).toBe('validating');
  });

  it('moves an epic to done without proof of its own', async () => {
    const { item } = await newItem({ type: 'epic', acceptance: ['A'] });
    await walk(item.id, ['ready', 'running', 'validating', 'done']);
    const detail = await (await fetch(`${base}/api/work-items/${item.id}`, { headers: auth() })).json() as any;
    expect(detail.state).toBe('done');
  });
});
