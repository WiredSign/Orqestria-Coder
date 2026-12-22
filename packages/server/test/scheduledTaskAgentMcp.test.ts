import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProviderId } from '@orqestria/providers';
import type { Agent } from '../src/agents.ts';
import { createHttpServer } from '../src/http.ts';
import { McpService, type AgentRunScope, type McpServiceDeps } from '../src/mcp.ts';
import { KeyedMutex } from '../src/locks.ts';
import { ScriptedBackend, type ExecutionRequest, type ExecutionResult } from '../src/execution/backend.ts';
import { roadmapTaskFingerprint } from '../src/roadmap/agentMcp.ts';
import type { Runtime } from '../src/runtime.ts';
import type { ScheduledTask } from '../src/scheduledTaskTypes.ts';
import { fakeMcpList, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let rt: Runtime, server: Server, projectId: string, repo: string, base: string, agent: Agent;
let handleRequest: ((request: ExecutionRequest) => Promise<Partial<ExecutionResult>>) | undefined;
const name = 'orqestria_scheduled_tasks';
const tool = 'manage_scheduled_tasks';
const releases: Array<() => void> = [];
const input = { title: 'Weekly check', workflow: 'task', recurrenceAmount: 1, recurrenceInterval: 'weeks', startsAt: '2030-01-01T09:00:00Z', deadlineAmount: 2, deadlineUnit: 'days', idempotencyKey: 'weekly-check' };

beforeEach(async () => {
  handleRequest = undefined;
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: request => handleRequest ? handleRequest(request) : { answer: 'Ready.' } });
  rt = makeRuntime(dir, {}, { backend }); repo = await makeRepo(dir);
  projectId = (await rt.projects.register({ repoPath: repo }, 'human')).id;
  agent = rt.agents.create({ name: 'Task manager', role: 'Developer', provider: 'codex' }, 'human');
  server = createHttpServer(rt, { token: 'owner-secret' });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  server?.closeAllConnections();
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  rt?.close(); // Preserve fixture databases.
});

function taskScope(provider: ProviderId = 'codex', role: 'lead' | 'reviewer' = 'lead'): AgentRunScope {
  const item = rt.workItems.create({ projectId, title: 'Manage weekly checks', type: 'task' }, 'human');
  const runId = randomUUID(), attemptId = randomUUID(), stamp = new Date().toISOString();
  rt.db.prepare(`INSERT INTO runs (id,project_id,work_item_id,template,phases,state,lead_agent_id,created_at,updated_at)
    VALUES (?,?,?,'task','["implementation"]','active',?,?,?)`).run(runId, projectId, item.id, agent.id, stamp, stamp);
  rt.db.prepare(`INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,reviewer_agent_ids,created_at,updated_at)
    VALUES (?,?,'implementation',1,'executing',?,?,?,?)`).run(attemptId, runId, agent.id, JSON.stringify([agent.id]), stamp, stamp);
  const mode = role === 'lead' ? 'workspace_write' : 'read_only';
  rt.db.prepare(`INSERT INTO executions (id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,started_at)
    VALUES (?,?,?,?,?,?,?,?,?,'running',?)`).run(randomUUID(), projectId, runId, attemptId, agent.id, role, provider, mode, `${attemptId}:${role}`, stamp);
  const binding = { runId, attemptId, role, taskFingerprint: roadmapTaskFingerprint(item), signal: new AbortController().signal };
  return { mode, owner: { type: 'work_item', workItemId: item.id }, roadmap: binding, publish: { kind: 'task', ...binding } };
}

function chatScope(provider: ProviderId, cortex = false): AgentRunScope {
  const conversationId = randomUUID(), messageId = randomUUID(), userMessageId = randomUUID(), stamp = new Date().toISOString();
  const agentId = cortex ? null : agent.id;
  rt.db.prepare('INSERT INTO chat_conversations (id,project_id,agent_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run(conversationId, projectId, agentId, 'Recurring tasks', 'human', stamp, stamp);
  rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,content,status,created_at) VALUES (?,?,'user','human',?,'done',?)")
    .run(userMessageId, conversationId, 'Create a recurring weekly check.', stamp);
  rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,agent_id,provider,status,created_at) VALUES (?,?,'assistant',?,?,?,'running',?)")
    .run(messageId, conversationId, cortex ? 'Cortex' : agent.name, agentId, provider, stamp);
  rt.events.append({ projectId, type: 'chat.message_posted', actor: 'human', payload: { conversationId, messageId, userMessageId, agentId } });
  const signal = new AbortController().signal;
  return { mode: 'read_only', owner: { type: 'chat_reply', conversationId, messageId }, catalogChat: { primary: true, autonomy: 'approval', signal },
    publish: { kind: 'chat', conversationId, messageId, userMessageId, signal } };
}

type RunServers = Awaited<ReturnType<McpService['forRun']>>;
function connection(found: RunServers, provider: ProviderId) {
  if (found.release) releases.push(found.release);
  expect(found.servers.find(server => server.name === name)?.tools ?? []).toContain(tool);
  let url: string, token: string;
  if (provider === 'codex') {
    const definition = found.run!.define![name]!;
    url = definition.url!; token = found.run!.env![definition.bearerTokenEnvVar!]!;
  } else {
    const definition = (provider === 'claude-code' ? found.run!.claude!.definitions[name] : found.run!.antigravity!.servers![name]!.definition) as { url?: string; serverUrl?: string; headers: { Authorization: string } };
    url = (definition.url ?? definition.serverUrl)!; token = definition.headers.Authorization.slice(7);
  }
  expect(url).toBe(`${base}/api/mcp/scheduled-tasks`);
  expect(JSON.stringify(found.servers)).not.toContain(token);
  const rpc = async (method: string, params?: object, bearer = token) => {
    const response = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }) });
    return { status: response.status, body: await response.json() as { result?: { isError?: boolean; structuredContent: any; tools?: Array<{ name: string; annotations: { readOnlyHint: boolean }; inputSchema: unknown }> }; error?: unknown } };
  };
  const call = (args: object) => rpc('tools/call', { name: tool, arguments: args });
  const data = async (args: object) => { const result = await call(args); expect(result.status).toBe(200); expect(result.body.result?.isError).toBeUndefined(); return result.body.result!.structuredContent; };
  return { rpc, call, data, token, release: found.release! };
}

describe('recurring tasks in real agent run configurations', () => {
  it.each(['codex', 'claude-code', 'antigravity'] as const)('gives a %s task lead working CRUD tools without owner credentials', async provider => {
    const scope = taskScope(provider);
    const found = await rt.mcp.forRun(projectId, { ...agent, provider }, repo, scope);
    const access = connection(found, provider);
    const options = await access.data({ action: 'options' });
    expect(options.agents).toEqual(expect.arrayContaining([expect.objectContaining({ id: agent.id })]));
    expect(options.workflows).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'task' })]));
    const created = await access.data({ action: 'create', input: { ...input, leadAgentId: agent.id } }) as ScheduledTask;
    expect(created).toMatchObject({ projectId, title: 'Weekly check', active: true });
    expect((await access.data({ action: 'create', input: { ...input, leadAgentId: agent.id } })).id).toBe(created.id);
    expect(await access.data({ action: 'list' })).toMatchObject({ schedules: [{ id: created.id }] });
    const paused = await access.data({ action: 'update', id: created.id, input: { expectedVersion: created.version, title: 'Updated check', active: false } });
    expect(paused).toMatchObject({ title: 'Updated check', active: false });
    const resumed = await access.data({ action: 'update', id: created.id, input: { expectedVersion: paused.version, active: true } });
    expect(resumed.active).toBe(true);
    const generated = await access.data({ action: 'run_now', id: created.id, input: { idempotencyKey: 'once' } });
    expect((await access.data({ action: 'run_now', id: created.id, input: { idempotencyKey: 'once' } })).id).toBe(generated.id);
    expect(await access.data({ action: 'history', id: created.id })).toMatchObject({ history: [{ workItemId: generated.id }] });
    const latest = await access.data({ action: 'get', id: created.id });
    await access.data({ action: 'archive', id: created.id, input: { expectedVersion: latest.version } });
    expect(await access.data({ action: 'list' })).toEqual({ schedules: [] });
    expect((await access.data({ action: 'list', includeArchived: true })).schedules).toHaveLength(1);
    expect(rt.workItems.get(generated.id).title).toBe('Updated check');
    expect(rt.events.readAfter({ projectId, limit: 1000 }).find(event => event.type === 'scheduled_task.created')?.actor).toBe(`agent:${agent.id}`);
    expect((await access.rpc('tools/list', undefined, 'owner-secret')).status).toBe(401);
    expect((await fetch(`${base}/api/projects`, { headers: { Authorization: `Bearer ${access.token}` } })).status).toBe(401);
    access.release(); expect((await access.call({ action: 'list' })).status).toBe(401);
  });

  it.each(['codex', 'claude-code', 'antigravity'] as const)('lets a direct %s Hub reply create schedules while repository access stays read-only', async provider => {
    const scope = chatScope(provider);
    const found = await rt.mcp.forRun(projectId, { ...agent, provider }, repo, scope);
    const access = connection(found, provider);
    expect(scope.mode).toBe('read_only'); expect(found.run?.scopedExternalOperations).toBe(true);
    const created = await access.data({ action: 'create', input });
    expect(rt.scheduledTasks.get(projectId, created.id).title).toBe(input.title);
    rt.db.prepare("UPDATE chat_messages SET status='done' WHERE id=?").run(scope.owner.type === 'chat_reply' ? scope.owner.messageId : '');
    expect((await access.call({ action: 'list' })).status).toBe(401);
  });

  it('also injects the scoped tool into a Cortex reply', async () => {
    const scope = chatScope('codex', true);
    const cortex = { ...agent, id: 'cortex', name: 'Cortex', system: 'cortex' as const };
    expect(rt.mcp.builtinsOn('codex', projectId)).toBe(true);
    const access = connection(await rt.mcp.forCortex(projectId, 'codex', repo, { agent: cortex, scope }), 'codex');
    expect(await access.data({ action: 'list' })).toEqual({ schedules: [] });
  });

  it('keeps reviewers read-only even when they manually submit a mutation', async () => {
    const created = rt.scheduledTasks.create(projectId, input, 'human');
    const scope = taskScope('codex', 'reviewer');
    const access = connection(await rt.mcp.forRun(projectId, agent, repo, scope), 'codex');
    const listed = await access.rpc('tools/list');
    const definition = listed.body.result!.tools!.find(entry => entry.name === tool)!;
    expect(definition.annotations.readOnlyHint).toBe(true);
    expect(JSON.stringify(definition.inputSchema)).not.toContain('expectedVersion');
    expect(await access.data({ action: 'list' })).toMatchObject({ schedules: [{ id: created.id }] });
    for (const args of [ { action: 'create', input }, { action: 'update', id: created.id, input: { active: false, expectedVersion: 1 } }, { action: 'archive', id: created.id, input: { expectedVersion: 1 } }, { action: 'run_now', id: created.id, input: { idempotencyKey: 'reviewer' } } ]) {
      expect((await access.call(args)).body.result?.isError).toBe(true);
    }
    expect(rt.scheduledTasks.get(projectId, created.id)).toMatchObject({ active: true, archivedAt: null, generatedCount: 0 });
  });

  it('rejects caller-supplied projects, foreign schedule IDs and stale versions', async () => {
    const other = (await rt.projects.register({ repoPath: await makeRepo(scratchDir()) }, 'human')).id;
    const foreign = rt.scheduledTasks.create(other, input, 'human');
    const access = connection(await rt.mcp.forRun(projectId, agent, repo, taskScope()), 'codex');
    for (const args of [{ action: 'list', projectId: other }, { action: 'get', id: foreign.id }, { action: 'archive', id: foreign.id, input: { expectedVersion: 1 } }, { action: 'create', input: { ...input, projectId: other } }]) {
      expect((await access.call(args)).body.result?.isError).toBe(true);
    }
    const created = await access.data({ action: 'create', input });
    await access.data({ action: 'update', id: created.id, input: { active: false, expectedVersion: 1 } });
    expect((await access.call({ action: 'update', id: created.id, input: { active: true, expectedVersion: 1 } })).body.result?.isError).toBe(true);
    expect(rt.scheduledTasks.get(projectId, created.id).active).toBe(false);
    expect(rt.scheduledTasks.get(other, foreign.id).archivedAt).toBeNull();
  });

  it('revokes stopped executions and replaced provider attempts', async () => {
    const scope = taskScope();
    const old = connection(await rt.mcp.forRun(projectId, agent, repo, scope), 'codex');
    await old.data({ action: 'list' });
    rt.db.prepare("UPDATE executions SET state='succeeded' WHERE run_id=?").run(scope.roadmap!.runId);
    expect((await old.call({ action: 'create', input })).status).toBe(401);
    expect(rt.scheduledTasks.list(projectId)).toEqual([]);
    rt.db.prepare("UPDATE executions SET state='running' WHERE run_id=?").run(scope.roadmap!.runId);
    const replaced = connection(await rt.mcp.forRun(projectId, agent, repo, scope), 'codex');
    const current = connection(await rt.mcp.forRun(projectId, agent, repo, scope), 'codex');
    expect((await replaced.call({ action: 'list' })).status).toBe(401);
    expect(await current.data({ action: 'list' })).toEqual({ schedules: [] });
  });

  it('requires the original human reply source for chat writes and rejects consultations', async () => {
    const scope = chatScope('codex');
    const access = connection(await rt.mcp.forRun(projectId, agent, repo, scope), 'codex');
    const binding = scope.publish!; if (binding.kind !== 'chat') throw new Error('Expected chat');
    rt.db.prepare('UPDATE chat_messages SET content=? WHERE id=?').run('Only read the current schedules.', binding.userMessageId!);
    expect((await access.call({ action: 'create', input })).status).toBe(401);
    rt.db.prepare("UPDATE chat_messages SET invited_by='another-agent' WHERE id=?").run(binding.messageId);
    const guest = await rt.mcp.forRun(projectId, agent, repo, scope); if (guest.release) releases.push(guest.release);
    expect(guest.servers.find(server => server.name === name)).toBeUndefined();
  });

  it('revokes powered-off replies and refuses writes from an otherwise valid capability', async () => {
    const previous = connection(await rt.mcp.forRun(projectId, agent, repo, chatScope('codex')), 'codex');
    await rt.power.set(false);
    expect((await previous.call({ action: 'create', input })).status).toBe(401);
    const access = connection(await rt.mcp.forRun(projectId, agent, repo, chatScope('codex')), 'codex');
    expect((await access.call({ action: 'create', input })).body.result?.isError).toBe(true);
    expect(await access.data({ action: 'list' })).toEqual({ schedules: [] });
  });

  it('carries a real Hub request through the execution backend to a stored schedule', async () => {
    let token: string | undefined, url: string | undefined;
    handleRequest = async request => {
      const definition = request.mcp?.define?.[name];
      if (!definition) return { answer: 'Ready.' }; // Preliminary routing has no task tools.
      token = request.mcp!.env![definition.bearerTokenEnvVar!]!; url = definition.url!;
      expect(request.mode).toBe('read_only');
      expect(request.prompt).toContain('manage_scheduled_tasks');
      const response = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: { action: 'create', input } } }) });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ result: { structuredContent: { title: input.title, projectId } } });
      return { answer: 'Created the recurring weekly check.' };
    };
    await rt.chat.send(projectId, { agentId: agent.id, message: 'Create a recurring weekly check starting 2030-01-01 at 09:00 UTC, using the task workflow and a two-day deadline.' }, 'human');
    await rt.chat.idle();
    expect(rt.scheduledTasks.list(projectId)).toMatchObject([{ title: input.title, recurrenceInterval: 'weeks' }]);
    expect(rt.workItems.list(projectId)).toEqual([]);
    expect(token).toBeDefined();
    expect((await fetch(url!, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).status).toBe(401);
  });

  it('does not let a reply without a human source mutate a schedule', async () => {
    const scope = chatScope('codex');
    if (scope.publish?.kind !== 'chat') throw new Error('Expected chat');
    delete scope.publish.userMessageId;
    const access = connection(await rt.mcp.forRun(projectId, agent, repo, scope), 'codex');
    expect((await access.call({ action: 'create', input })).body.result?.isError).toBe(true);
    expect(await access.data({ action: 'options' })).toHaveProperty('workflows');
    expect(rt.scheduledTasks.list(projectId)).toEqual([]);
  });

  it('revokes aborted and deactivated-agent capabilities', async () => {
    const controller = new AbortController(), scope = taskScope();
    scope.publish!.signal = controller.signal;
    const aborted = connection(await rt.mcp.forRun(projectId, agent, repo, scope), 'codex');
    controller.abort(); expect((await aborted.call({ action: 'list' })).status).toBe(401);
    const access = connection(await rt.mcp.forRun(projectId, agent, repo, taskScope()), 'codex');
    rt.agents.deactivateInProject(projectId, agent.id, 'human');
    expect((await access.call({ action: 'list' })).status).toBe(401);
  });
});

function isolatedMcp(home: string, list: McpServiceDeps['list'] = fakeMcpList) {
  return new McpService({ db: rt.db, events: rt.events, projects: rt.projects, agents: rt.agents, providers: rt.providers,
    locks: new KeyedMutex(), home, list, policies: rt.mcpTools, scheduledTasks: rt.scheduledTaskAgent });
}

describe('recurring task native permission boundaries', () => {
  it('keeps assigned Claude tools read-only beside the recurring-task capability', async () => {
    const home = scratchDir();
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { external: { command: 'fixture' } } }));
    rt.db.prepare('INSERT INTO mcp_snapshots(project_id,provider,servers,checked_at) VALUES (?,?,?,?)').run(projectId, 'claude-code', JSON.stringify([{ name: 'external', kind: 'own', transport: 'stdio', host: null, status: 'connected', inProject: 'all', scope: 'user' }]), new Date().toISOString());
    rt.db.prepare('INSERT INTO mcp_assignments(id,project_id,provider,server_name,agent_id,instruction,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run('assignment', projectId, 'claude-code', 'external', agent.id, 'Read reports', 'human', 'now', 'now');
    rt.mcpTools.saveListing('claude-code', 'external', null, [{ name: 'read_report', description: 'Read', readOnly: true }, { name: 'delete_report', description: 'Delete', readOnly: false }]);
    const found = await isolatedMcp(home).forRun(projectId, { ...agent, provider: 'claude-code' }, repo, chatScope('claude-code'));
    const access = connection(found, 'claude-code');
    expect(found.run?.allow).toEqual(['external/read_report', 'orqestria_scheduled_tasks/manage_scheduled_tasks']);
    expect(found.run?.scopedExternalOperations).toBe(true);
    expect(await access.data({ action: 'list' })).toEqual({ schedules: [] });
  });

  it('honors Antigravity deny rules for the recurring task tool', async () => {
    const home = scratchDir(); mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ permissions: { deny: ['mcp(orqestria_scheduled_tasks/manage_scheduled_tasks)'] } }));
    const found = await isolatedMcp(home).forRun(projectId, { ...agent, provider: 'antigravity' }, repo, chatScope('antigravity'));
    if (found.release) releases.push(found.release);
    expect(found.servers).toEqual([]);
    expect(found.run?.scopedExternalOperations).toBeUndefined();
  });

  it('refuses scoped Codex writes if native MCP isolation cannot be verified', async () => {
    const mcp = isolatedMcp(scratchDir(), async () => { throw new Error('Native listing unavailable'); });
    await expect(mcp.forRun(projectId, agent, repo, chatScope('codex'))).rejects.toMatchObject({ code: 'conflict' });
  });
});
