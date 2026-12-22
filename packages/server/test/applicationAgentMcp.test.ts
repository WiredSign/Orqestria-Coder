import { z } from 'zod';
import { m } from '@orqestria/i18n';
import { ApplicationAgentBroker, applicationOperation } from '../src/application/agentMcp.ts';
import { assertReadableWorkItem, visibleWorkItemIds } from '../src/application/ownership.ts';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProviderId } from '@orqestria/providers';
import type { Agent } from '../src/agents.ts';
import { createHttpServer } from '../src/http.ts';
import type { AgentRunScope, McpService } from '../src/mcp.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { roadmapTaskFingerprint } from '../src/roadmap/agentMcp.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let rt: Runtime, server: Server, projectId: string, repo: string, base: string, agent: Agent, dir: string;
const name = 'orqestria_application';
const validOwnerArguments = { propose_project_agent: { operation: 'create', agent: { name: 'Never created', role: 'Data auditing', roleKinds: ['reviewer'], provider: 'codex', preferredModel: null, preferredEffort: null, persona: {} }, skills: [], mcp: [] }, propose_error_ticket_status: { ticketId: 'ticket-id', status: 'ignored', reason: 'Duplicate' } };

const releases: Array<() => void> = [];

beforeEach(async () => {
  dir = scratchDir();
  // Every agent run waits until it is stopped, so a started run stays active until it is paused.
  const backend = new ScriptedBackend({ script: (request) => new Promise((resolve) => {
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
  const scope: AgentRunScope = { mode: 'read_only', owner: { type: 'chat_reply', conversationId, messageId }, roadmapChat: { isCurrent: () => true, signal }, catalogChat: { primary: direct, autonomy: 'approval', signal },
    publish: { kind: 'chat', conversationId, messageId, ...(direct ? { userMessageId } : {}), signal } };
  return { scope, conversationId, messageId };
}

function taskScope(): AgentRunScope {
  const item = rt.workItems.create({ projectId, title: 'Some other work', type: 'task' }, 'human');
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
  expect(url).toBe(`${base}/api/mcp/application`);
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

describe('scoped application access', () => {
  it.each(['codex', 'claude-code', 'antigravity'] as const)('wires live read tools into normal %s replies', async provider => {
    const scoped = chatScope(provider);
    const found = await rt.mcp.forRun(projectId, { ...agent, provider }, repo, scoped.scope);
    expect(found.servers.find(entry => entry.name === name)?.tools).toEqual(expect.arrayContaining(['list_application_capabilities', 'list_project_agents', 'get_project_agent', 'read_system_status', 'read_provider_status']));
    const access = connection(found, provider);
    const discovery = await access.data('list_application_capabilities');
    expect(discovery.handoffs).toEqual(expect.arrayContaining([
      expect.objectContaining({ server: 'orqestria_scheduled_tasks', tools: expect.arrayContaining(['manage_scheduled_tasks']) }),
      expect.objectContaining({ server: 'orqestria_work', tools: expect.arrayContaining(['read_work_item', 'get_task']) }),
      expect.objectContaining({ server: 'orqestria_roadmap', tools: expect.arrayContaining(['read_roadmap', 'read_knowledge']) }),
    ]));
    expect(discovery.ownerOnly).toEqual(expect.arrayContaining(['security_source_configuration', 'security_sync', 'security_finding_actions', 'integration_credentials', 'git_commit_merge_push', 'proposal_apply']));
    const listed = await access.data('list_project_agents');
    expect(listed.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: agent.id, activeInProject: true })]));
    const providers = await access.data('read_provider_status');
    expect(providers.providers).toHaveLength(3);
    const proposed = await access.data('propose_project_agent', { operation: 'create', agent: { name: 'Data Steward', role: 'Database reliability', roleKinds: ['reviewer'], provider: 'codex', preferredModel: null, preferredEffort: null, persona: { expertise: 'Data integrity' } }, skills: [], mcp: [] });
    expect(proposed.outcome).toBe('proposed');
    expect(rt.chat.message(scoped.messageId).agentProposal).toMatchObject({ agentId: null, name: 'Data Steward' });
    const ownerApply = (body: object) => fetch(`${base}/api/chat-messages/${scoped.messageId}/agent/apply`, { method: 'POST', headers: { Authorization: 'Bearer owner-secret', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    expect((await ownerApply({ agentId: agent.id, patch: { active: true } })).status).toBe(400);
    expect((await ownerApply({})).status).toBe(400);
    expect((await ownerApply({ approvalHash: proposed.proposal.approvalHash })).status).toBe(200);
    expect(rt.chat.message(scoped.messageId).agentProposal!.agentId).not.toBeNull();
    rt.errorTracking.configure(projectId, { mode: 'monitor' }, 'human');
    await rt.errorTracking.reportLine(projectId, `orqestria-error ${JSON.stringify({ v: 1, kind: 'server', level: 'error', type: 'DataError', message: 'Integrity violation', frames: [], environment: 'local', at: new Date().toISOString() })}`);
    const ticket = rt.errorTracking.ticketsWithStatus(projectId)[0]!;
    await access.data('propose_error_ticket_status', { ticketId: ticket.id, status: 'ignored', reason: 'Duplicate' });
    const part = rt.chat.message(scoped.messageId).settingsProposal!.errorTicket!;
    const settingsApply = (body: object) => fetch(`${base}/api/chat-messages/${scoped.messageId}/settings`, { method: 'POST', headers: { Authorization: 'Bearer owner-secret', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    expect((await settingsApply({})).status).toBe(409);
    expect(rt.errorTracking.ticket(projectId, ticket.id)?.status).toBe('open');
    expect((await settingsApply({ errorTicket: { ticketId: part.ticketId, status: part.after, expectedFingerprint: part.expectedFingerprint } })).status).toBe(200);
    expect(rt.errorTracking.ticket(projectId, ticket.id)?.status).toBe('ignored');
    const task = taskScope();
    if (task.publish?.kind !== 'task') throw new Error('test task binding');
    rt.db.prepare('UPDATE executions SET provider=? WHERE attempt_id=?').run(provider, task.publish.attemptId);
    const taskAccess = connection(await rt.mcp.forRun(projectId, { ...agent, provider }, repo, task), provider);
    for (const [tool, args] of Object.entries(validOwnerArguments)) {
      const denied = await taskAccess.call(tool, args);
      expect(denied.body.result?.isError).toBe(true);
      expect(denied.body.result?.content[0]?.text).toBe(m.srv_work_status_read_only());
    }
    for (const tool of ['proposal_apply', 'security_source_configuration', 'security_sync', 'security_finding_actions', 'integration_credentials', 'git_commit_merge_push']) expect((await taskAccess.call(tool, {})).body.result?.isError).toBe(true);
    expect((await taskAccess.data('list_application_capabilities')).capabilities).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'read_provider_status', availability: 'available' })]));
  });
});

describe('application authority and boundaries', () => {
  it('requires explicit host read-effect metadata even when an operation is available to read-only callers', () => {
    const broker = new ApplicationAgentBroker({ db: rt.db, agents: () => rt.agents, workItems: () => rt.workItems,
      operations: [applicationOperation({ name: 'preview_audit', description: 'Inspect using an isolated audit job', schema: z.object({}).strict(), readOnly: true, execute: () => ({}) })] });
    broker.listening(4317);
    const scope = taskScope();
    const grant = broker.runAccess(agent, projectId, repo, scope)!;
    releases.push(grant.release);
    expect(grant.server.tools).toContain('preview_audit');
    expect(grant.server.readOnlyTools).not.toContain('preview_audit');
  });
  it.each(['codex', 'claude-code', 'antigravity'] as const)('keeps guest and task reviewer %s tools read only and narrow decisions isolated', async provider => {
    const guest = connection(await rt.mcp.forRun(projectId, { ...agent, provider }, repo, chatScope(provider, { direct: false }).scope), provider);
    expect((await guest.rpc('tools/list')).body.result!.tools!.every(tool => tool.annotations.readOnlyHint)).toBe(true);
    for (const [tool, args] of Object.entries(validOwnerArguments)) {
      const denied = await guest.call(tool, args);
      expect(denied.body.result?.isError).toBe(true);
      expect(denied.body.result?.content[0]?.text).toBe(m.srv_work_status_read_only());
    }
    for (const tool of ['proposal_apply', 'security_source_configuration', 'security_sync', 'security_finding_actions', 'integration_credentials', 'git_commit_merge_push']) expect((await guest.call(tool, {})).body.result?.isError).toBe(true);
    const scope = taskScope();
    scope.mode = 'read_only';
    if (scope.publish?.kind !== 'task') throw new Error('test task binding');
    scope.publish.role = 'reviewer';
    rt.db.prepare("UPDATE phase_attempts SET reviewer_agent_ids=? WHERE id=?").run(JSON.stringify([agent.id]), scope.publish.attemptId);
    rt.db.prepare("UPDATE executions SET provider=?,role='reviewer',mode='read_only' WHERE attempt_id=?").run(provider, scope.publish.attemptId);
    const reviewer = connection(await rt.mcp.forRun(projectId, { ...agent, provider }, repo, scope), provider);
    expect((await reviewer.rpc('tools/list')).body.result!.tools!.every(tool => tool.annotations.readOnlyHint)).toBe(true);
    for (const [tool, args] of Object.entries(validOwnerArguments)) {
      const denied = await reviewer.call(tool, args);
      expect(denied.body.result?.isError).toBe(true);
      expect(denied.body.result?.content[0]?.text).toBe(m.srv_work_status_read_only());
    }
    for (const tool of ['proposal_apply', 'security_source_configuration', 'security_sync', 'security_finding_actions', 'integration_credentials', 'git_commit_merge_push']) expect((await reviewer.call(tool, {})).body.result?.isError).toBe(true);
    expect(JSON.stringify(await rt.mcp.forDecision(provider, repo))).not.toContain(name);
    const expert = await rt.mcp.forExpert({ ...agent, provider }, projectId, repo, { ...scope, catalogExpert: { workItemId: scope.owner.type === 'work_item' ? scope.owner.workItemId : '', runId: scope.publish.runId, attemptId: scope.publish.attemptId, consultId: 'isolated', expertAgentId: agent.id, leadExecutionId: 'isolated-parent', contextHash: 'isolated-context', taskFingerprint: scope.publish.taskFingerprint, isCurrent: () => false } }); releases.push(() => expert.release?.());
    expect(expert.servers.some(server => server.name === name)).toBe(false);
    for (const purpose of ['planning', 'recovery'] as const) {
      const planningScope = { ...chatScope(provider).scope, purpose, roadmapChat: { isCurrent: () => true }, catalogChat: { primary: true, autonomy: 'approval' as const, leadTask: { taskId: randomUUID(), revision: 1 } } };
      const planning = await rt.mcp.forLeadPlanning({ ...agent, provider }, projectId, repo, planningScope); releases.push(() => planning.release?.());
      expect(planning.servers.some(server => server.name === name)).toBe(false);
      expect(planning.servers.some(server => server.tools?.includes('read_roadmap'))).toBe(false);
    }
  });
  it.each(['abort', 'project', 'agent', 'provider', 'source'] as const)('revokes a chat grant after %s changes', async change => {
    const { scope, messageId } = chatScope('codex');
    const controller = new AbortController(); scope.publish!.signal = controller.signal;
    const access = connection(await rt.mcp.forRun(projectId, agent, repo, scope), 'codex');
    await access.data('list_project_agents');
    if (change === 'abort') controller.abort();
    if (change === 'project') rt.db.prepare("UPDATE projects SET status='archived' WHERE id=?").run(projectId);
    if (change === 'agent') rt.db.prepare('UPDATE agents SET active=0 WHERE id=?').run(agent.id);
    if (change === 'provider') rt.db.prepare("UPDATE agents SET provider='claude-code' WHERE id=?").run(agent.id);
    if (change === 'source') rt.db.prepare("UPDATE chat_messages SET content='edited' WHERE id=?").run(scope.publish!.kind === 'chat' ? scope.publish!.userMessageId! : '');
    expect((await access.rpc('tools/list')).status).toBe(401);
    expect(rt.applicationAgent.contextFor(access.token)).toBeNull();
  });
  it('rechecks authority after awaited output and masks unexpected failure details', async () => {
    let complete!: (value: object) => void;
    const broker = new ApplicationAgentBroker({ db: rt.db, agents: () => rt.agents, workItems: () => rt.workItems, operations: [
      applicationOperation({ name: 'deferred_read', description: 'fixture read', readOnly: true, schema: z.object({}).strict(), execute: () => new Promise<object>(resolve => { complete = resolve; }) }),
      applicationOperation({ name: 'failed_read', description: 'fixture failure', readOnly: true, schema: z.object({}).strict(), execute: () => { throw new Error('/Users/private secret'); } }),
    ] }); broker.listening(12345);
    const { scope, messageId } = chatScope('codex');
    const access = broker.runAccess(agent, projectId, repo, scope)!; releases.push(() => { access.release(); broker.close(); });
    const token = access.codex.env!.ORQESTRIA_APPLICATION_RUN_TOKEN!;
    const failed = await broker.handle(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'failed_read' } });
    expect(JSON.stringify(failed)).not.toContain('/Users/private');
    const pending = broker.handle(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'deferred_read' } });
    rt.db.prepare("UPDATE chat_messages SET status='done' WHERE id=?").run(messageId);
    complete({ privateOutput: 'must not escape' });
    await expect(pending).rejects.toMatchObject({ code: 'unauthorized' });
  });
  it('restricts task reads to live same-project direct relationships and filters agent work', async () => {
    const ownScope = taskScope(), unrelatedScope = taskScope();
    const access = connection(await rt.mcp.forRun(projectId, agent, repo, ownScope), 'codex');
    const context = rt.applicationAgent.contextFor(access.token)!;
    const ownId = ownScope.owner.type === 'work_item' ? ownScope.owner.workItemId : '';
    const otherId = unrelatedScope.owner.type === 'work_item' ? unrelatedScope.owner.workItemId : '';
    const dependency = rt.workItems.create({ projectId, title: 'Audit legal retention', type: 'task' }, 'human');
    rt.workItems.addDependency(ownId, dependency.id);
    expect(visibleWorkItemIds(rt.workItems, context)).toEqual(new Set([ownId, dependency.id]));
    expect(assertReadableWorkItem(rt.workItems, context, dependency.id).id).toBe(dependency.id);
    expect(() => assertReadableWorkItem(rt.workItems, context, otherId)).toThrow('not found');
    const detail = await access.data('get_project_agent', { agentId: agent.id });
    expect(detail.details.items.filter((row: { kind: string }) => row.kind === 'execution').map((row: { workItemId: string }) => row.workItemId)).toEqual([ownId]);
    expect((await access.call('list_project_agents', { projectId: 'foreign' })).body.result?.isError).toBe(true);
    // Replacing an execution revokes the pinned live lease, even if the task itself still runs.
    rt.db.prepare("UPDATE executions SET state='succeeded' WHERE attempt_id=?").run(ownScope.publish!.kind === 'task' ? ownScope.publish!.attemptId : '');
    expect((await access.rpc('tools/list')).status).toBe(401);
  });
  it('retains disabled teammate metadata without granting activation, and rejects forged project arguments', async () => {
    const disabled = rt.agents.create({ name: 'Legal reviewer', role: 'Legal compliance', provider: 'claude-code' }, 'human');
    rt.db.prepare('UPDATE projects SET settings=? WHERE id=?').run(JSON.stringify({ inactiveAgentIds: [disabled.id] }), projectId);
    const access = connection(await rt.mcp.forRun(projectId, agent, repo, chatScope('codex').scope), 'codex');
    const listed = await access.data('list_project_agents');
    expect(listed.items).toContainEqual(expect.objectContaining({ id: disabled.id, activeInProject: false }));
    expect((await access.call('get_project_agent', { agentId: disabled.id, projectId: 'other' })).body.result?.isError).toBe(true);
    const details = await access.data('get_project_agent', { agentId: disabled.id });
    expect(details.details.items.filter((row: { kind: string }) => row.kind === 'skill')).toEqual([]);
    const discovery = await access.data('list_application_capabilities');
    expect(discovery.capabilities).toContainEqual({ name: 'list_project_agents', readOnly: true, availability: 'available' });
    expect(discovery.ownerOnly).toContain('agent_activation');
  });
});

it('enforces the host read-only ceiling even when a domain write policy returns true', async () => {
  const broker = new ApplicationAgentBroker({ db: rt.db, agents: () => rt.agents, workItems: () => rt.workItems, assertEnabled: () => rt.power.assertEnabled(), operations: [applicationOperation({ name: 'propose_fixture', description: 'fixture proposal', schema: z.object({}).strict(), readOnly: false, available: () => true, execute: () => ({ proposed: true }) })] });
  broker.listening(12345); releases.push(() => broker.close());
  const scope = chatScope('codex', { direct: false }).scope;
  const granted = broker.runAccess(agent, projectId, repo, scope)!; releases.push(granted.release);
  expect(granted.server.tools).not.toContain('propose_fixture');
  const token = granted.codex.env!.ORQESTRIA_APPLICATION_RUN_TOKEN!;
  const result = await broker.handle(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'propose_fixture' } });
  expect(result).toMatchObject({ result: { isError: true } });
  const discovery = await broker.handle(token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_application_capabilities' } });
  expect(discovery).toMatchObject({ result: { structuredContent: { capabilities: expect.arrayContaining([{ name: 'read_system_status', readOnly: true, availability: 'unavailable' }, { name: 'propose_fixture', readOnly: false, availability: 'forbidden' }]) } } });
  const invited = chatScope('codex');
  rt.db.prepare("UPDATE chat_messages SET invited_by = 'person' WHERE id = ?").run(invited.messageId);
  const invitedAccess = broker.runAccess(agent, projectId, repo, invited.scope)!; releases.push(invitedAccess.release);
  expect(invitedAccess.server.tools).not.toContain('propose_fixture');
  expect(invitedAccess.scopedExternalOperations).toBe(false);
  expect(await broker.handle(invitedAccess.codex.env!.ORQESTRIA_APPLICATION_RUN_TOKEN!, {
    jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'propose_fixture' },
  })).toMatchObject({ result: { isError: true } });
  const primarySource = chatScope('codex');
  const primary = broker.runAccess(agent, projectId, repo, primarySource.scope)!; releases.push(primary.release);
  expect(primary.server.tools).toContain('propose_fixture');
  expect(primary.scopedExternalOperations).toBe(true);
  rt.db.prepare("UPDATE chat_messages SET invited_by = 'person' WHERE id = ?").run(primarySource.messageId);
  expect(await broker.handle(primary.codex.env!.ORQESTRIA_APPLICATION_RUN_TOKEN!, {
    jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'propose_fixture' },
  })).toMatchObject({ result: { isError: true } });
  expect(() => broker.register(applicationOperation({ name: 'late', description: 'fixture', schema: z.object({}).strict(), readOnly: true, execute: () => ({}) }))).toThrow('before listening');
});

it('hides foreign project work and tokens cannot call owner routes', async () => {
  const otherProject = (await rt.projects.register({ repoPath: await makeRepo(dir, 'foreign-repository') }, 'human')).id;
  const foreign = rt.workItems.create({ projectId: otherProject, title: 'Foreign secret project work', type: 'task' }, 'human');
  const scope = taskScope();
  const access = connection(await rt.mcp.forRun(projectId, agent, repo, scope), 'codex');
  const context = rt.applicationAgent.contextFor(access.token)!;
  expect(() => assertReadableWorkItem(rt.workItems, context, foreign.id)).toThrow('not found');
  const runId = randomUUID(), attemptId = randomUUID(), stamp = new Date().toISOString();
  rt.db.prepare("INSERT INTO runs(id,project_id,work_item_id,template,phases,state,lead_agent_id,created_at,updated_at) VALUES(?,?,?,'task','[]','active',?,?,?)").run(runId, otherProject, foreign.id, agent.id, stamp, stamp);
  rt.db.prepare("INSERT INTO phase_attempts(id,run_id,phase,attempt,state,lead_agent_id,reviewer_agent_ids,created_at,updated_at) VALUES(?,?,'implementation',1,'executing',?,'[]',?,?)").run(attemptId, runId, agent.id, stamp, stamp);
  rt.db.prepare("INSERT INTO executions(id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,started_at) VALUES(?,?,?,?,?,'lead','codex','workspace_write',?,'running',?)").run(randomUUID(), otherProject, runId, attemptId, agent.id, `${attemptId}:lead`, stamp);
  const result = await access.data('get_project_agent', { agentId: agent.id });
  expect(JSON.stringify(result)).not.toContain(foreign.id);
  expect(JSON.stringify(result)).not.toContain(otherProject);
  expect((await fetch(`${base}/api/projects`, { headers: { Authorization: `Bearer ${access.token}` } })).status).toBe(401);
});

it('denies replacement executions before the issued token is first used', async () => {
  const scope = taskScope();
  const found = await rt.mcp.forRun(projectId, agent, repo, scope);
  const access = connection(found, 'codex');
  if (scope.publish?.kind !== 'task') throw new Error('test task binding');
  rt.db.prepare('UPDATE executions SET id=? WHERE attempt_id=?').run(randomUUID(), scope.publish.attemptId);
  // Do not touch contextFor/tools before the replacement: first use must already be pinned.
  expect((await access.rpc('tools/list')).status).toBe(401);
});

it.each(['codex', 'claude-code', 'antigravity'] as const)('admits each %s dispatch after preparation and preserves the final config/release chain', async provider => {
  const scope = taskScope(); if (scope.publish?.kind !== 'task') throw new Error('test task binding');
  const { runId, attemptId } = scope.publish;
  rt.db.prepare("UPDATE executions SET state='succeeded' WHERE attempt_id=?").run(attemptId);
  const found = await rt.mcp.forRun(projectId, { ...agent, provider }, repo, scope);
  const prepared = connection(found, provider);
  expect((await prepared.rpc('tools/list')).status).toBe(401);
  expect(found.run?.bindExecution).toBeTypeOf('function');
  const executionId = randomUUID();
  rt.db.prepare("INSERT INTO executions(id,project_id,run_id,attempt_id,agent_id,role,provider,mode,step_key,state,started_at) VALUES(?,?,?,?,?,'lead',?,'workspace_write',?,'running',?)")
    .run(executionId, projectId, runId, attemptId, agent.id, provider, `${attemptId}:next`, new Date().toISOString());
  const declaredReads = found.servers.find(server => server.name === name)!.readOnlyTools!;
  expect(declaredReads).toContain('read_provider_status');
  // The runtime's own reads of its database, caches and offline Git count as local (2026-12-09: a diagnosis that read
  // its error ticket was held for a person instead of retrying after a denied shell command).
  const tools = found.servers.find(server => server.name === name)!.tools!;
  for (const read of ['read_project_errors', 'read_project_git', 'read_project_security', 'read_project_workflows', 'list_project_knowledge', 'read_knowledge_diff']) {
    if (tools.includes(read)) expect(declaredReads).toContain(read);
  }
  expect(tools).toContain('read_project_errors');
  expect(declaredReads).not.toContain('propose_project_agent');
  expect(found.run?.readOnlyTools?.[name]).toEqual(declaredReads);
  const finalConfiguration = { ...found.run!, readOnlyTools: { ...found.run!.readOnlyTools, later_host: ['inspect_schema'], [name]: ['propose_project_agent'] }, readDirs: ['later-composed-directory'], disable: ['native-denied'], env: { ...found.run!.env, KEEP_THIS: 'other-broker-value' } };
  const bound = found.run!.bindExecution!(executionId, finalConfiguration);
  expect(bound).toMatchObject({ readDirs: ['later-composed-directory'], disable: ['native-denied'], env: { KEEP_THIS: 'other-broker-value' } });
  expect(bound.readOnlyTools?.[name]).toEqual(declaredReads);
  expect(bound.readOnlyTools?.later_host).toEqual(['inspect_schema']);
  const first = connection({ ...found, run: bound }, provider);
  expect(first.token).not.toBe(prepared.token);
  // Replace A before its first use. The retained token cannot attach to B.
  const replacementId = randomUUID(); rt.db.prepare('UPDATE executions SET id=? WHERE id=?').run(replacementId, executionId);
  expect((await first.rpc('tools/list')).status).toBe(401);
  const replacement = connection({ ...found, run: found.run!.bindExecution!(replacementId, finalConfiguration) }, provider);
  expect(rt.applicationAgent.contextFor(replacement.token)?.binding).toMatchObject({ executionId: replacementId });
  expect((await replacement.rpc('tools/list')).status).toBe(200);
  found.release!();
  expect(rt.applicationAgent.contextFor(replacement.token)).toBeNull();
  expect(() => found.run!.bindExecution!(replacementId, finalConfiguration)).toThrow('Missing or invalid token');
});

it('cannot refresh a revoked provider choice through the host dispatch hook', async () => {
  const scope = taskScope(); if (scope.publish?.kind !== 'task') throw new Error('test task binding');
  const found = await rt.mcp.forRun(projectId, agent, repo, scope); if (found.release) releases.push(found.release);
  const row = rt.db.prepare('SELECT id FROM executions WHERE attempt_id=?').get(scope.publish.attemptId) as { id: string };
  rt.db.prepare("UPDATE agents SET provider='claude-code' WHERE id=?").run(agent.id);
  expect(() => found.run!.bindExecution!(row.id, found.run!)).toThrow('Missing or invalid token');
});

describe('project knowledge lifecycle tools', () => {
  const create = { operation: 'create', canonicalKey: 'agent-note:inventory-audit', expectedVersion: 0, docType: 'note', title: 'Inventory audit', content: 'Reconcile signed receipts.' };
  const update = (documentId: string, content: string, expectedVersion = 1) => ({ operation: 'update', documentId, content, expectedVersion });
  const hub = async () => connection(await rt.mcp.forRun(projectId, agent, repo, chatScope('codex').scope), 'codex');

  it('writes and updates agent notes with host provenance, optimistic versions and unverified evidence', async () => {
    const access = await hub();
    const created = await access.data('write_project_knowledge', create);
    expect(created).toMatchObject({ outcome: 'written', version: 1, canonicalKey: create.canonicalKey });
    expect(rt.knowledge.revision(created.documentId, 1)).toMatchObject({ id: created.revisionId, provenance: { source: 'application_agent', agentId: agent.id, workItemId: null } });
    expect((await access.call('write_project_knowledge', create)).body.result?.isError).toBe(true);
    const metadata = { purpose: 'observation', sources: [{ kind: 'external', url: 'https://example.org/inventory' }] };
    const second = await access.data('write_project_knowledge', { ...update(created.documentId, 'File receipts by quarter.'), metadata });
    expect(second).toMatchObject({ outcome: 'written', version: 2, documentId: created.documentId });
    expect(rt.knowledge.metadata(created.documentId, 2)).toMatchObject({ ...metadata, freshness: 'unknown', verifiedBy: null, verifiedAt: null });
    const metadataOnly = await access.data('write_project_knowledge', { ...update(created.documentId, 'File receipts by quarter.', 2), metadata: { ...metadata, summary: 'Quarterly review' } });
    expect(metadataOnly).toMatchObject({ outcome: 'written', version: 3 });
    expect(await access.data('write_project_knowledge', update(created.documentId, 'File receipts by quarter.', 3))).toMatchObject({ outcome: 'unchanged', version: 3, revisionId: metadataOnly.revisionId });
    expect((await access.call('write_project_knowledge', update(created.documentId, 'Stale content'))).body.result?.isError).toBe(true);
    expect((await access.call('write_project_knowledge', { ...update(created.documentId, 'Old title retained', 3), title: 'New title' })).body.result?.isError).toBe(true);
  });

  it('pages complete revision, proposal and diff information and leaves the actual protected revision intact', async () => {
    const access = await hub();
    const item = rt.workItems.create({ projectId, title: 'Review grant conditions', type: 'task' }, 'human');
    const doc = rt.knowledge.createDocument({ projectId, docType: 'spec', workItemId: item.id, title: 'Grant conditions', content: 'Initial rule' }, 'human').document;
    rt.knowledge.humanEdit(doc.id, { expectedVersion: 1, content: 'Current rule' }, 'human');
    rt.knowledge.flagOutdated({ documentId: doc.id, reason: 'Check the new statute', workItemId: item.id, runId: null, step: null, actor: 'human' });
    const content = 'Revised legal wording '.repeat(650);
    const changed = await access.data('write_project_knowledge', {
      ...update(doc.id, content, 2), metadata: { purpose: 'reference', sources: [{ kind: 'external', url: 'https://example.org/eligibility' }] },
    });
    expect(changed).toMatchObject({ outcome: 'proposed', documentId: doc.id, version: 2 });
    expect(rt.knowledge.getDocument(doc.id).currentVersion).toBe(2);
    expect(rt.knowledge.proposals(doc.id)).toContainEqual(expect.objectContaining({ id: changed.proposalId, content, state: 'pending' }));
    expect(await access.data('read_project_knowledge_metadata', { documentId: doc.id, version: 2 })).toMatchObject({ version: 2, metadata: { freshness: 'needs_review' } });
    const list = await access.data('list_project_knowledge', { docType: 'spec' });
    expect(list.items).toContainEqual(expect.objectContaining({ id: doc.id, currentVersion: 2, humanProtected: true }));
    const revisions = await access.data('list_knowledge_revisions', { documentId: doc.id, limit: 1 });
    expect(revisions).toMatchObject({ items: [{ version: 2 }], total: 2, nextOffset: 1 });
    expect(await access.data('list_knowledge_revisions', { documentId: doc.id, limit: 1, offset: 1, snapshotHash: revisions.snapshotHash })).toMatchObject({ items: [{ version: 1 }], nextOffset: null });
    const args = { documentId: doc.id, proposalId: changed.proposalId };
    expect(await access.data('list_knowledge_proposals', { documentId: doc.id })).toMatchObject({ total: 1, items: [{ id: changed.proposalId }] });
    const first = await access.data('read_knowledge_proposal', args);
    const second = await access.data('read_knowledge_proposal', { ...args, offset: first.nextOffset, contentHash: first.contentHash });
    expect(first.text + second.text).toBe(content);
    expect(second.nextOffset).toBeNull();
    const diffArgs = { documentId: doc.id, fromVersion: 2, to: { proposalId: changed.proposalId } };
    const diff = await access.data('read_knowledge_diff', diffArgs);
    const tail = await access.data('read_knowledge_diff', { ...diffArgs, offset: diff.nextOffset, contentHash: diff.contentHash });
    expect(JSON.parse(diff.text + tail.text)).toEqual(rt.knowledge.diff(doc.id, 2, { proposalId: changed.proposalId }).hunks);
    expect(await access.data('list_knowledge_relationships', { documentId: doc.id })).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ kind: 'outdated', workItemId: item.id, reason: 'Check the new statute' })]),
    });
    rt.knowledge.decideProposal(changed.proposalId, 'accept', 'human');
    expect(rt.knowledge.metadata(doc.id, 3)).toMatchObject({ purpose: 'reference', verifiedAt: null, verifiedBy: null });
    expect((await access.call('list_knowledge_revisions', { documentId: doc.id, offset: 1, snapshotHash: revisions.snapshotHash })).body.result?.isError).toBe(true);
  });

  it('rejects forged metadata, reserved keys, and unrelated project IDs and validates protected proposal evidence', async () => {
    const access = await hub();
    for (const canonicalKey of ['project:operations', 'project:design', 'repository:fixture', 'lessons:fixture', 'experience:fixture']) {
      expect((await access.call('write_project_knowledge', { ...create, canonicalKey })).body.result?.isError).toBe(true);
      const doc = rt.knowledge.createDocument({ projectId, docType: 'note', canonicalKey, title: 'Reserved', content: 'Original' }, 'human').document;
      expect((await access.call('write_project_knowledge', update(doc.id, 'Replacement'))).body.result?.isError).toBe(true);
      expect(rt.knowledge.proposals(doc.id)).toHaveLength(0);
    }
    const other = (await rt.projects.register({ repoPath: await makeRepo(dir, 'knowledge-foreign') }, 'human')).id;
    const foreign = rt.knowledge.createDocument({ projectId: other, docType: 'note', title: 'Private', content: 'Another project' }, 'human').document;
    expect((await access.call('read_project_knowledge_metadata', { documentId: foreign.id })).body.result?.isError).toBe(true);
    expect((await access.call('write_project_knowledge', update(foreign.id, 'Replacement'))).body.result?.isError).toBe(true);
    for (const key of ['owner', 'sourceVerified', 'verifiedAt', 'verifiedBy', 'freshness', 'scope']) {
      expect((await access.call('write_project_knowledge', { ...create, metadata: { purpose: 'reference', sources: [], [key]: 'forged' } })).body.result?.isError).toBe(true);
    }
    for (const key of ['projectId', 'actor', 'provenance', 'workItemId']) {
      expect((await access.call('write_project_knowledge', { ...create, [key]: 'forged' })).body.result?.isError).toBe(true);
    }
    const protectedDoc = rt.knowledge.createDocument({ projectId, docType: 'spec', title: 'Contract', content: 'Initial' }, 'human').document;
    expect((await access.call('write_project_knowledge', { ...update(protectedDoc.id, 'New text'), metadata: { purpose: 'reference', sources: [{ kind: 'document', documentId: foreign.id, version: 1 }] } })).body.result?.isError).toBe(true);
    expect(rt.knowledge.proposals(protectedDoc.id)).toHaveLength(0);
  });

  it('allows a workspace-write task lead, denies guest and reviewer writes, and enforces runtime power', async () => {
    const task = taskScope();
    const taskAccess = connection(await rt.mcp.forRun(projectId, agent, repo, task), 'codex');
    const created = await taskAccess.data('write_project_knowledge', create);
    expect(rt.knowledge.getDocument(created.documentId).workItemId).toBe(task.owner.type === 'work_item' ? task.owner.workItemId : '');
    const reviewer = taskScope();
    if (reviewer.publish?.kind !== 'task') throw new Error('test task binding');
    const { attemptId } = reviewer.publish;
    reviewer.mode = 'read_only'; reviewer.publish.role = 'reviewer'; reviewer.roadmap!.role = 'reviewer';
    rt.db.prepare('UPDATE phase_attempts SET reviewer_agent_ids=? WHERE id=?').run(JSON.stringify([agent.id]), attemptId);
    rt.db.prepare("UPDATE executions SET role='reviewer', mode='read_only' WHERE attempt_id=?").run(attemptId);
    const reviewerAccess = connection(await rt.mcp.forRun(projectId, agent, repo, reviewer), 'codex');
    const guest = chatScope('codex');
    rt.db.prepare("UPDATE chat_messages SET invited_by='human' WHERE id=?").run(guest.messageId);
    const guestAccess = connection(await rt.mcp.forRun(projectId, agent, repo, guest.scope), 'codex');
    for (const readOnly of [reviewerAccess, guestAccess]) {
      expect((await readOnly.rpc('tools/list')).body.result?.tools?.map(tool => tool.name)).not.toContain('write_project_knowledge');
      expect((await readOnly.call('write_project_knowledge', update(created.documentId, 'Forbidden'))).body.result?.isError).toBe(true);
      expect(await readOnly.data('read_project_knowledge_metadata', { documentId: created.documentId })).toMatchObject({ version: 1 });
    }
    const previous = await hub();
    await rt.power.set(false);
    expect((await previous.call('write_project_knowledge', update(created.documentId, 'Disabled'))).status).toBe(401);
    const access = await hub();
    expect((await access.call('write_project_knowledge', update(created.documentId, 'Disabled'))).body.result).toMatchObject({
      isError: true, content: [{ text: expect.stringContaining('switched off') }],
    });
    expect((await access.data('list_application_capabilities')).capabilities).toContainEqual({ name: 'write_project_knowledge', readOnly: false, availability: 'unavailable' });
    expect(await access.data('read_project_knowledge_metadata', { documentId: created.documentId })).toMatchObject({ version: 1 });
  });
});

it.each(['create', 'update'] as const)('binds HTTP owner approval to the displayed %s card across live replacement', async operation => {
  const post = (messageId: string, suffix: string, body: object) => fetch(`${base}/api/chat-messages/${messageId}/agent${suffix}`, { method: 'POST', headers: { Authorization: 'Bearer owner-secret', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let targetId: string | undefined;
  if (operation === 'update') {
    const initial = chatScope('codex');
    const access = connection(await rt.mcp.forRun(projectId, agent, repo, initial.scope), 'codex');
    const { proposal } = await access.data('propose_project_agent', validOwnerArguments.propose_project_agent);
    const accepted = await post(initial.messageId, '/apply', { approvalHash: proposal.approvalHash });
    expect(accepted.status).toBe(200);
    targetId = (await accepted.json() as { agent: Agent }).agent.id;
  }
  const scoped = chatScope('codex'), access = connection(await rt.mcp.forRun(projectId, agent, repo, scoped.scope), 'codex');
  const input = (name: string) => targetId ? { operation, agentId: targetId, patch: { name } } : { ...validOwnerArguments.propose_project_agent, agent: { ...validOwnerArguments.propose_project_agent.agent, name } };
  const { proposal: a } = await access.data('propose_project_agent', input('Displayed A'));
  const { proposal: b } = await access.data('propose_project_agent', input('Replacement B'));
  expect(b.approvalHash).not.toBe(a.approvalHash);
  const agents = rt.agents.list(), skills = rt.skills.assignments(), mcp = rt.mcp.assignments(projectId);
  expect((await post(scoped.messageId, '/apply', {})).status).toBe(400);
  expect((await post(scoped.messageId, '/apply', { approvalHash: a.approvalHash })).status).toBe(409);
  expect((await post(scoped.messageId, '', { agent: validOwnerArguments.propose_project_agent.agent, skills: [] })).status).toBe(409);
  expect((await post(scoped.messageId, '/activate', {})).status).toBe(409);
  expect(rt.agents.list()).toEqual(agents);
  expect(rt.skills.assignments()).toEqual(skills);
  expect(rt.mcp.assignments(projectId)).toEqual(mcp);
  const accepted = await post(scoped.messageId, '/apply', { approvalHash: b.approvalHash });
  expect(accepted.status).toBe(200);
  const result = await accepted.json() as { agent: Agent };
  expect(result.agent.name).toBe('Replacement B');
  const replay = await post(scoped.messageId, '/apply', { approvalHash: b.approvalHash });
  expect(replay.status).toBe(200);
  expect((await replay.json() as { agent: Agent }).agent.id).toBe(result.agent.id);
  expect((await post(scoped.messageId, '/apply', { approvalHash: a.approvalHash })).status).toBe(409);
  expect((await post(scoped.messageId, '', { agent: validOwnerArguments.propose_project_agent.agent, skills: [] })).status).toBe(409);
});
