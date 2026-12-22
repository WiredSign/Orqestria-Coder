import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProviderId } from '@orqestria/providers';
import type { Agent } from '../src/agents.ts';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import { createHttpServer } from '../src/http.ts';
import type { AgentRunScope, McpService } from '../src/mcp.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { roadmapTaskFingerprint } from '../src/roadmap/agentMcp.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let rt: Runtime, server: Server, projectId: string, repo: string, base: string, agent: Agent, dir: string;
const name = 'orqestria_work';
const readTools = ['list_work_status', 'get_work_item_status', 'read_execution_log', 'list_tasks', 'read_work_item', 'get_task', 'read_project_settings'];
const actionTools = ['start_work_item', 'pause_work_item', 'resume_work_item', 'continue_task', 'set_project_setting'];
const releases: Array<() => void> = [];
let scriptOverride: ScriptFn | undefined;

beforeEach(async () => {
  dir = scratchDir();
  scriptOverride = undefined;
  // Every agent run waits until it is stopped, so a started run stays active until it is paused.
  const backend = new ScriptedBackend({ script: (request) => scriptOverride ? scriptOverride(request) : new Promise((resolve) => {
    if (request.signal.aborted) resolve({ ok: false, cancelled: true });
    else request.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true });
  }) });
  rt = makeRuntime(dir, {}, { backend }); repo = await makeRepo(dir);
  projectId = (await rt.projects.register({ repoPath: repo }, 'human')).id;
  agent = rt.agents.create({ name: 'Orion', role: 'Project lead developer', provider: 'codex' }, 'human');
  server = createHttpServer(rt, { token: 'owner-secret' });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  server?.closeAllConnections();
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  rt.chat.stop(); rt.orchestrator.stop();
  await rt.chat.idle(); await rt.orchestrator.waitForIdle();
  rt.close();
  cleanup(dir);
});

/** A reply in the Hub; `direct` answers the person's latest message, otherwise it is a guest's view. */
function chatScope(provider: ProviderId, { direct = true, cortex = false } = {}) {
  const conversationId = randomUUID(), messageId = randomUUID(), userMessageId = randomUUID(), stamp = new Date().toISOString();
  const agentId = cortex ? null : agent.id;
  rt.db.prepare('INSERT INTO chat_conversations (id,project_id,agent_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run(conversationId, projectId, agentId, 'Why is it stuck?', 'human', stamp, stamp);
  rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,content,status,created_at) VALUES (?,?,'user','human',?,'done',?)")
    .run(userMessageId, conversationId, 'Why did the two runs stop? Continue them.', stamp);
  rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,agent_id,provider,status,created_at) VALUES (?,?,'assistant',?,?,?,'running',?)")
    .run(messageId, conversationId, cortex ? 'Cortex' : agent.name, agentId, provider, stamp);
  rt.events.append({ projectId, type: 'chat.message_posted', actor: 'human', payload: { conversationId, messageId, userMessageId, agentId } });
  const signal = new AbortController().signal;
  const scope: AgentRunScope = { mode: 'read_only', owner: { type: 'chat_reply', conversationId, messageId }, catalogChat: { primary: direct, autonomy: 'approval', signal },
    publish: { kind: 'chat', conversationId, messageId, ...(direct ? { userMessageId } : {}), signal } };
  return { scope, conversationId, messageId };
}

function taskScope(parentId?: string): AgentRunScope {
  const item = rt.workItems.create({ projectId, title: 'Some other work', type: 'task', parentId }, 'human');
  const runId = randomUUID(), attemptId = randomUUID(), stamp = new Date().toISOString();
  rt.db.prepare(`INSERT INTO runs (id,project_id,work_item_id,template,phases,state,lead_agent_id,created_at,updated_at)
    VALUES (?,?,?,'task','["implementation"]','active',?,?,?)`).run(runId, projectId, item.id, agent.id, stamp, stamp);
  rt.db.prepare(`INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,reviewer_agent_ids,created_at,updated_at)
    VALUES (?,?,'implementation',1,'executing',?,'[]',?,?)`).run(attemptId, runId, agent.id, stamp, stamp);
  rt.db.prepare(`INSERT INTO executions (id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,started_at)
    VALUES (?,?,?,?,?,'lead','codex','workspace_write',?,'running',?)`).run(randomUUID(), projectId, runId, attemptId, agent.id, `${attemptId}:lead`, stamp);
  const binding = { runId, attemptId, role: 'lead' as const, taskFingerprint: roadmapTaskFingerprint(item), signal: new AbortController().signal };
  return { mode: 'workspace_write', owner: { type: 'work_item', workItemId: item.id }, roadmap: binding, publish: { kind: 'task', ...binding } };
}

/** A blocked item as the board has it after a run stopped: its reason, an attempt and the run's log. */
function blockedItem(project = projectId) {
  const item = rt.workItems.create({ projectId: project, title: 'Follow the list and detail requests', description: 'Close the hand-off', acceptance: ['The hand-off is closed'], type: 'task' }, 'human');
  const runId = randomUUID(), attemptId = randomUUID(), executionId = randomUUID(), stamp = new Date().toISOString();
  const reason = 'Tests were not run because php artisan test may reset or delete database data.';
  rt.db.prepare(`INSERT INTO runs (id,project_id,work_item_id,template,phases,state,lead_agent_id,budget,execution_count,blocked_reason,created_at,updated_at)
    VALUES (?,?,?,'task','["implementation","tests"]','blocked',?,'{"maxExecutions":40}',3,?,?,?)`).run(runId, project, item.id, agent.id, reason, stamp, stamp);
  rt.db.prepare(`INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,reviewer_agent_ids,outcome,created_at,updated_at)
    VALUES (?,?,'implementation',1,'failed',?,'[]','The suite resets the database',?,?)`).run(attemptId, runId, agent.id, stamp, stamp);
  rt.db.prepare(`INSERT INTO executions (id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,error_class,answer,log,started_at,finished_at)
    VALUES (?,?,?,?,?,'lead','codex','workspace_write',?,'failed','unknown','I stopped before the suite.',?,?,?)`)
    .run(executionId, project, runId, attemptId, agent.id, `${attemptId}:lead`, `${'early line\n'.repeat(2000)}$ php artisan test\nusing ghp_${'a'.repeat(36)}\nthe last line`, stamp, stamp);
  rt.db.prepare("UPDATE work_items SET state = 'blocked' WHERE id = ?").run(item.id);
  return { item, runId, executionId, reason };
}

type RunServers = Awaited<ReturnType<McpService['forRun']>>;
function connection(found: RunServers, provider: ProviderId) {
  if (found.release) releases.push(found.release);
  let url: string, token: string;
  if (provider === 'codex') {
    const definition = found.run!.define![name]!;
    url = definition.url!; token = found.run!.env![definition.bearerTokenEnvVar!]!;
  } else {
    const definition = (provider === 'claude-code' ? found.run!.claude!.definitions[name] : found.run!.antigravity!.servers![name]!.definition) as { url?: string; serverUrl?: string; headers: { Authorization: string } };
    url = (definition.url ?? definition.serverUrl)!; token = definition.headers.Authorization.slice(7);
  }
  expect(url).toBe(`${base}/api/mcp/work`);
  expect(JSON.stringify(found.servers)).not.toContain(token);
  const rpc = async (method: string, params?: object, bearer = token) => {
    const response = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }) });
    return { status: response.status, body: await response.json() as { result?: { isError?: boolean; structuredContent: any; content: Array<{ text: string }>; tools?: Array<{ name: string; annotations: { readOnlyHint: boolean } }> } } };
  };
  const call = (tool: string, args: object = {}) => rpc('tools/call', { name: tool, arguments: args });
  const data = async (tool: string, args: object = {}) => {
    const result = await call(tool, args);
    expect(result.status).toBe(200);
    expect(result.body.result?.isError, result.body.result?.content?.[0]?.text).toBeUndefined();
    return result.body.result!.structuredContent;
  };
  return { rpc, call, data, token };
}

describe('the work status tool in Hub replies', () => {
  it.each(['codex', 'claude-code', 'antigravity'] as const)('shows a %s reply why work stopped: the block reason, its attempts, the log tail and the tasks', async provider => {
    const { item, executionId, reason } = blockedItem();
    const { scope, conversationId } = chatScope(provider);
    rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId, speakerAgentId: agent.id, originMessageId: null, title: 'Close the hand-off',
      summary: 'Follow the requests', consult: [], path: 'board', autonomy: 'auto', status: 'cancelled', settings: HUB_TASK_DEFAULTS }, 'human');
    rt.chat.tasks.update(rt.chat.tasks.list(conversationId)[0]!.id, { workItemIds: [item.id] }, 'human');
    const found = await rt.mcp.forRun(projectId, { ...agent, provider }, repo, scope);
    const server = found.servers.find(entry => entry.name === name);
    expect(server?.tools).toEqual(expect.arrayContaining([...readTools, ...actionTools]));
    const access = connection(found, provider);

    const listed = await access.data('list_work_status');
    expect(listed.workItems).toEqual([expect.objectContaining({ id: item.id, state: 'blocked', run: expect.objectContaining({ state: 'blocked', blockedReason: reason, executions: 3, maxExecutions: 40 }) })]);
    const detail = await access.data('get_work_item_status', { workItemId: item.id });
    expect(detail).toMatchObject({ workItem: { id: item.id, description: 'Close the hand-off', acceptance: ['The hand-off is closed'] }, run: { state: 'blocked', blockedReason: reason } });
    expect(detail.attempts).toEqual([expect.objectContaining({ phase: 'implementation', state: 'failed', outcome: 'The suite resets the database', lead: 'Orion' })]);
    expect(detail.executions).toEqual([expect.objectContaining({ id: executionId, role: 'lead', agent: 'Orion', state: 'failed', errorClass: 'unknown' })]);
    const log = await access.data('read_execution_log', { workItemId: item.id });
    expect(log).toMatchObject({ executionId, answer: 'I stopped before the suite.' });
    expect(log.log).toMatch(/the last line$/);
    expect(log.log).not.toContain('ghp_');
    expect(log.log.length).toBeLessThanOrEqual(6000);
    expect(log.truncated).toBe(true);
    expect(await access.data('list_tasks')).toMatchObject({ tasks: [expect.objectContaining({ title: 'Close the hand-off', status: 'cancelled', workItems: [{ id: item.id, title: item.title, state: 'blocked' }] })] });
  });

  it('keeps every other project out of reach', async () => {
    const other = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 'human')).id;
    const { item, executionId } = blockedItem(other);
    const access = connection(await rt.mcp.forRun(projectId, agent, repo, chatScope('codex').scope), 'codex');
    expect((await access.data('list_work_status')).workItems).toEqual([]);
    for (const [tool, args] of [['get_work_item_status', { workItemId: item.id }], ['read_execution_log', { workItemId: item.id, executionId }], ['pause_work_item', { workItemId: item.id }]] as const) {
      const result = await access.call(tool, args);
      expect(result.body.result?.isError).toBe(true);
      expect(result.body.result?.content[0]!.text).toBe('Work item not found');
    }
  });

  it("lets the reply to the person's own message start, pause and resume work and continue a stopped task", async () => {
    const { scope, conversationId } = chatScope('codex');
    const item = rt.workItems.create({ projectId, title: 'Implement the agreed change', description: 'A real task brief', acceptance: ['The change works'], type: 'task' }, 'human');
    const access = connection(await rt.mcp.forRun(projectId, agent, repo, scope), 'codex');
    expect(found(await access.rpc('tools/list')).filter(tool => actionTools.includes(tool.name)).every(tool => !tool.annotations.readOnlyHint)).toBe(true);
    await access.data('start_work_item', { workItemId: item.id });
    expect(rt.orchestrator.latestRun(item.id)?.state).toBe('active');
    expect(await access.data('pause_work_item', { workItemId: item.id })).toMatchObject({ run: { state: 'paused' } });
    await rt.orchestrator.waitForIdle();
    expect(await access.data('resume_work_item', { workItemId: item.id, note: 'The person asked to go on.' })).toMatchObject({ run: { state: 'active' } });
    await access.data('pause_work_item', { workItemId: item.id });
    await rt.orchestrator.waitForIdle();
    const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId, speakerAgentId: agent.id, originMessageId: null, title: 'Implement it',
      summary: 'The agreed change', consult: [], path: 'board', autonomy: 'auto', status: 'cancelled', settings: HUB_TASK_DEFAULTS }, 'human');
    rt.chat.tasks.update(task.id, { workItemIds: [item.id] }, 'human');
    expect(await access.data('continue_task', { taskId: task.id })).toMatchObject({ task: { id: task.id, status: 'running' } });
    expect(rt.orchestrator.latestRun(item.id)?.state).toBe('active');
    const actors = rt.events.readAfter({ projectId, limit: 1000 }).filter(event => ['run.paused', 'run.resumed'].includes(event.type)).map(event => event.actor);
    expect(actors.length).toBeGreaterThan(0);
    expect(new Set(actors)).toEqual(new Set([`agent:${agent.id}`]));
  });

  it("tells what each project setting allows, and switches one when the person's own message asks for it", async () => {
    // The person asked the Hub for what the board's settings page offers: an agent explains it and changes it for them.
    const access = connection(await rt.mcp.forRun(projectId, agent, repo, chatScope('codex').scope), 'codex');
    const listed = await access.data('read_project_settings');
    expect(listed.settings).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'desktopApps', value: false, default: false, label: expect.any(String), allows: expect.stringContaining('Electron') })]));
    expect(listed.settings.map((s: { key: string }) => s.key)).toEqual(expect.arrayContaining(['autoPullBacklog', 'reviewColumn', 'deployColumn', 'desktopApps']));
    expect(await access.data('set_project_setting', { key: 'desktopApps', value: true })).toMatchObject({ setting: { key: 'desktopApps', value: true } });
    expect(rt.boardSettings.get(projectId)).toMatchObject({ options: { desktopApps: true } });
    expect(rt.events.readAfter({ projectId, limit: 1000 }).filter(e => e.type === 'project.board_settings_changed').map(e => e.actor)).toEqual([`agent:${agent.id}`]);
    expect((await access.call('set_project_setting', { key: 'noSuchSetting', value: true })).body.result?.isError).toBe(true);
  });

  it("never lets a guest's view or a task's lead change a project setting", async () => {
    const guest = connection(await rt.mcp.forRun(projectId, agent, repo, chatScope('codex', { direct: false }).scope), 'codex');
    expect((await guest.data('read_project_settings')).settings.length).toBeGreaterThan(0);
    expect((await guest.call('set_project_setting', { key: 'desktopApps', value: true })).body.result?.isError).toBe(true);
    expect(rt.boardSettings.get(projectId)).toMatchObject({ options: { desktopApps: false } });
  });

  it("leaves the person's question and an unchecked interruption to the person", async () => {
    const asks = blockedItem(), interrupted = blockedItem();
    rt.db.prepare('UPDATE runs SET blocked_detail = ? WHERE id = ?')
      .run(JSON.stringify({ code: 'lead_question', phase: 'implementation', class: 'owner', agent: 'person', question: 'Approve the purchase?' }), asks.runId);
    rt.db.prepare('UPDATE phase_attempts SET selection = ? WHERE run_id = ?').run(JSON.stringify({ recoveryRequired: true, interruptedExecutionIds: [interrupted.executionId] }), interrupted.runId);
    const { scope, conversationId } = chatScope('codex');
    const access = connection(await rt.mcp.forRun(projectId, agent, repo, scope), 'codex');
    const decisions = () => rt.db.prepare("SELECT count(*) AS n FROM events WHERE type LIKE '%decision%'").get();
    const before = decisions();
    const answer = await access.call('resume_work_item', { workItemId: asks.item.id, note: 'Yes, approved.' });
    expect(answer.body.result?.isError).toBe(true);
    expect(answer.body.result?.content[0]!.text).toBe('This work waits for your answer to its question. Answer it on its card.');
    const unchecked = await access.call('resume_work_item', { workItemId: interrupted.item.id });
    expect(unchecked.body.result?.content[0]!.text).toBe('An interrupted run of this work may have had an effect outside this machine. Check its results, then resume it yourself on its card.');
    rt.db.prepare("UPDATE runs SET state = 'paused' WHERE id = ?").run(interrupted.runId);
    rt.db.prepare("UPDATE work_items SET state = 'paused' WHERE id = ?").run(interrupted.item.id);
    const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId, speakerAgentId: agent.id, originMessageId: null, title: 'Interrupted',
      summary: 'It stopped', consult: [], path: 'board', autonomy: 'auto', status: 'cancelled', settings: HUB_TASK_DEFAULTS }, 'human');
    rt.chat.tasks.update(task.id, { workItemIds: [interrupted.item.id] }, 'human');
    expect((await access.call('continue_task', { taskId: task.id })).body.result?.isError).toBe(true);
    expect(rt.chat.tasks.get(task.id).status).toBe('cancelled');
    expect(rt.orchestrator.latestRun(asks.item.id)?.state).toBe('blocked');
    expect(rt.orchestrator.latestRun(interrupted.item.id)?.state).toBe('paused');
    expect(rt.orchestrator.attempts(interrupted.runId)[0]!.selection.recoveryAccepted).toBeUndefined();
    expect(decisions()).toEqual(before);
  });

  it("lets a guest's view only read, and refuses a change it sends anyway", async () => {
    const { item } = blockedItem();
    const grant = await rt.mcp.forRun(projectId, agent, repo, chatScope('codex', { direct: false }).scope);
    expect(grant.servers.find(server => server.name === name)?.readOnlyTools).toEqual(readTools);
    expect(grant.run?.readOnlyTools?.[name]).toEqual(readTools);
    const access = connection(grant, 'codex');
    const tools = found(await access.rpc('tools/list'));
    expect(tools.map(tool => tool.name).sort()).toEqual([...readTools].sort());
    expect(tools.every(tool => tool.annotations.readOnlyHint)).toBe(true);
    const refused = await access.call('resume_work_item', { workItemId: item.id });
    expect(refused.body.result?.isError).toBe(true);
    expect(rt.orchestrator.latestRun(item.id)?.state).toBe('blocked');
  });

  it('also goes into a Cortex reply, and ends with the reply', async () => {
    blockedItem();
    const { scope, messageId } = chatScope('codex', { cortex: true });
    const cortex = { ...agent, id: 'cortex', name: 'Cortex', system: 'cortex' as const };
    const access = connection(await rt.mcp.forCortex(projectId, 'codex', repo, { agent: cortex, scope }), 'codex');
    expect((await access.data('list_work_status')).workItems).toHaveLength(1);
    rt.db.prepare("UPDATE chat_messages SET status='done' WHERE id=?").run(messageId);
    expect((await access.call('list_work_status')).status).toBe(401);
    expect((await fetch(`${base}/api/projects`, { headers: { Authorization: `Bearer ${access.token}` } })).status).toBe(401);
  });

  it('retains primary actions through actual Hub provider fallback preparation', async () => {
    blockedItem();
    const owner = rt.agents.create({ name: 'Kira', role: 'Database engineer', provider: 'claude-code',
      fallbackEngines: [{ provider: 'codex', model: null, effort: null }] }, 'human');
    const observations: Array<{ provider: string; actions: boolean; advertised: boolean }> = [];
    scriptOverride = request => {
      const definition = request.mcp?.claude?.definitions[name] as { headers?: { Authorization?: string } } | undefined;
      const token = request.agent.provider === 'claude-code' ? definition?.headers?.Authorization?.slice(7) : request.mcp?.env?.ORQESTRIA_WORK_RUN_TOKEN;
      const tools = request.agent.provider === 'claude-code' ? request.mcp?.allow : request.mcp?.define?.[name]?.approveTools;
      observations.push({ provider: request.agent.provider,
        actions: token ? rt.workStatusAgent.contextFor(token)?.externalOperations === true : false,
        advertised: tools?.some(tool => tool.endsWith('pause_work_item')) ?? false });
      return request.agent.provider === 'claude-code'
        ? { ok: false, errorClass: 'model_unsupported', processStarted: false }
        : { answer: 'Checked the existing work.' };
    };
    await rt.chat.send(projectId, { agentId: owner.id, message: 'Read the migration status' }, 'human');
    await rt.chat.idle();
    expect(observations).toEqual([
      { provider: 'claude-code', actions: true, advertised: true },
      { provider: 'codex', actions: true, advertised: true },
    ]);
  });

  it('keeps a directly mentioned guest read-only even when the latest human source is verified', async () => {
    const { item } = blockedItem();
    const { scope, messageId } = chatScope('codex');
    rt.db.prepare("UPDATE chat_messages SET invited_by = 'person' WHERE id = ?").run(messageId);
    const access = connection(await rt.mcp.forRun(projectId, agent, repo, scope), 'codex');
    expect(found(await access.rpc('tools/list')).map(tool => tool.name)).toEqual(readTools);
    expect((await access.call('resume_work_item', { workItemId: item.id })).body.result?.isError).toBe(true);
  });

  it('admits task leads for current related reads and denies board actions by name', async () => {
    const parent = rt.workItems.create({ projectId, title: 'Parent', type: 'epic' }, 'human');
    const sibling = rt.workItems.create({ projectId, title: 'Sibling', type: 'task', parentId: parent.id }, 'human');
    const scope = taskScope(parent.id);
    if (scope.owner.type !== 'work_item') throw new Error('expected work item');
    const own = scope.owner.workItemId;
    const child = rt.workItems.create({ projectId, title: 'Child', type: 'task', parentId: own }, 'human');
    const dependency = rt.workItems.create({ projectId, title: 'Prerequisite', type: 'task' }, 'human');
    const incoming = rt.workItems.create({ projectId, title: 'Dependent', type: 'task' }, 'human');
    const transitive = rt.workItems.create({ projectId, title: 'Prerequisite of prerequisite', type: 'task' }, 'human');
    rt.workItems.addDependency(own, dependency.id);
    rt.workItems.addDependency(dependency.id, transitive.id);
    rt.workItems.addDependency(incoming.id, own);
    const found = await rt.mcp.forRun(projectId, agent, repo, scope);
    expect(found.servers.find(server => server.name === name)?.tools).toEqual(readTools);
    const access = connection(found, 'codex');
    expect((await access.data('list_work_status')).workItems.map((item: { id: string }) => item.id).sort()).toEqual([own, parent.id, child.id, dependency.id].sort());
    for (const workItemId of [incoming.id, sibling.id, transitive.id]) {
      expect((await access.call('get_work_item_status', { workItemId })).body.result?.isError).toBe(true);
    }
    expect((await access.call('pause_work_item', { workItemId: own })).body.result?.isError).toBe(true);
    rt.db.prepare('UPDATE work_items SET parent_id = ? WHERE id = ?').run(sibling.id, child.id);
    expect((await access.call('read_work_item', { workItemId: child.id })).body.result?.isError).toBe(true);
    rt.db.prepare('UPDATE work_items SET archived_at = ? WHERE id = ?').run(new Date().toISOString(), dependency.id);
    expect((await access.call('read_work_item', { workItemId: dependency.id, section: 'detail' })).body.result?.isError).toBe(true);
  });

  it('pages past legacy project limits and reconstructs execution text', async () => {
    const access = connection(await rt.mcp.forRun(projectId, agent, repo, chatScope('codex').scope), 'codex');
    const { item, executionId } = blockedItem();
    for (let i = 0; i < 205; i++) rt.workItems.create({ projectId, title: 'Board item ' + i, type: 'task' }, 'human');
    const first = await access.data('list_work_status', { limit: 200 });
    expect(first).toMatchObject({ total: 206, nextOffset: 200, snapshotHash: expect.any(String) });
    const second = await access.data('list_work_status', { offset: first.nextOffset, snapshotHash: first.snapshotHash });
    expect(new Set([...first.workItems, ...second.workItems].map(row => row.id)).size).toBe(206);
    const answer = 'stored answer 🤝 '.repeat(4000);
    rt.db.prepare('UPDATE executions SET answer = ? WHERE id = ?').run(answer, executionId);
    const params = { workItemId: item.id, executionId, field: 'answer', limit: 7777 };
    let page = await access.data('read_execution_log', params), full = page.text;
    while (page.nextOffset !== null) {
      page = await access.data('read_execution_log', { ...params, offset: page.nextOffset, contentHash: page.contentHash });
      full += page.text;
    }
    expect(full).toBe(answer);
  });

  it('reads older runs and pages a full work item description', async () => {
    const { item, runId } = blockedItem();
    const description = 'Acceptance scope '.repeat(2100), old = randomUUID();
    rt.db.prepare('UPDATE work_items SET description = ? WHERE id = ?').run(description, item.id);
    rt.db.prepare(`INSERT INTO runs (id,project_id,work_item_id,template,phases,state,created_at,updated_at)
      VALUES (?,?,?,'task','["implementation"]','completed','2024-01-01','2024-01-01')`).run(old, projectId, item.id);
    const access = connection(await rt.mcp.forRun(projectId, agent, repo, chatScope('codex').scope), 'codex');
    const params = { workItemId: item.id };
    expect((await access.data('read_work_item', { ...params, section: 'runs' })).items.map((run: { id: string }) => run.id)).toEqual([runId, old]);
    const first = await access.data('read_work_item', { ...params, section: 'detail', field: 'description' });
    expect(first).toMatchObject({ totalChars: description.length, text: description.slice(0, first.nextOffset) });
    const foreign = blockedItem();
    expect((await access.call('read_work_item', { ...params, section: 'attempts', runId: foreign.runId })).body.result?.isError).toBe(true);
  });
});

function found(listed: Awaited<ReturnType<ReturnType<typeof connection>['rpc']>>) {
  return listed.body.result!.tools!;
}
