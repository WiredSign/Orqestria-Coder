import { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

vi.hoisted(() => {
  const { fileURLToPath } = process.getBuiltinModule('node:url');
  process.env.GIT_CEILING_DIRECTORIES = fileURLToPath(new URL('../../../.scratch', import.meta.url));
});

let rt: Runtime, server: Server, base: string, dir: string;
const owner = 'owner-test-token';
const headers = (token: string) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });
const request = (path: string, token = owner, method = 'GET', body?: unknown) => fetch(base + path, { method, headers: headers(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
// Protocol responses are asserted field by field.
const call = async (token: string, name: string, args: object = {}, rpcId = 1): Promise<any> => (await request('/api/external/mcp', token, 'POST', { jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: { name, arguments: args } })).json();
const issue = async (projectIds: string[], allowNewProjects = false) => {
  const res = await request('/api/external-access', owner, 'POST', { projectIds, allowNewProjects });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
};
beforeEach(async () => {
  dir = scratchDir(); rt = makeRuntime(dir);
  server = createHttpServer(rt, { token: owner });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); rt.close();
  // Retain test databases: repository policy prohibits deleting even task copies without approval.
});
it('provides owner-only connection settings and restricts a revocable credential to selected projects', async () => {
  const project = await rt.projects.registerExisting({ repoPath: await makeRepo(dir), name: 'Database audit' }, 'test');
  const hidden = await rt.projects.registerExisting({ repoPath: await makeRepo(dir, 'other'), name: 'Legal review' }, 'test');
  const token = await issue([project.id]);
  expect(token).toMatch(/^oq_ext_/);
  const settings = await (await request('/api/external-access')).json();
  expect(settings).toMatchObject({ enabled: true, projectIds: [project.id], allowNewProjects: false });
  expect(JSON.stringify(settings)).not.toContain(token);
  expect((await request('/api/projects', token)).status).toBe(401);
  expect((await request('/api/external-access', token)).status).toBe(401);
  expect((await call(token, 'list_projects')).result.structuredContent.projects.map((p: { id: string }) => p.id)).toEqual([project.id]);
  expect((await call(token, 'list_work_items', { projectId: hidden.id })).result.isError).toBe(true);
  expect((await request('/api/external/mcp', token, 'POST', { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
  expect((await request('/api/external/mcp', token)).status).toBe(405);
  const next = await issue([project.id]);
  expect((await request('/api/external/mcp', token, 'POST', {})).status).toBe(401);
  await request('/api/external-access', owner, 'DELETE');
  expect((await request('/api/external/mcp', next, 'POST', {})).status).toBe(401);
});
it('grants every project, including ones added later, when the owner chooses all projects', async () => {
  const first = await rt.projects.registerExisting({ repoPath: await makeRepo(dir), name: 'Inventory app' }, 'test');
  const res = await request('/api/external-access', owner, 'POST', { projectIds: [], allProjects: true, allowNewProjects: false });
  expect(res.status).toBe(200);
  const { token, ...settings } = await res.json() as { token: string; allProjects: boolean };
  expect(settings).toMatchObject({ enabled: true, allProjects: true });
  const later = await rt.projects.registerExisting({ repoPath: await makeRepo(dir, 'later'), name: 'Grant research' }, 'test');
  const ids = (await call(token, 'list_projects')).result.structuredContent.projects.map((p: { id: string }) => p.id);
  expect(ids.sort()).toEqual([first.id, later.id].sort());
  expect((await call(token, 'list_work_items', { projectId: later.id })).result.isError).not.toBe(true);
  expect((await call(token, 'register_project', { requestId: 'register-denied', repoPath: await makeRepo(dir, 'third') })).result.isError).toBe(true);
});
it('submits tasks once, reports real status, and posts messages without crossing project boundaries', async () => {
  const project = await rt.projects.registerExisting({ repoPath: await makeRepo(dir), name: 'Security review' }, 'test');
  const other = await rt.projects.registerExisting({ repoPath: await makeRepo(dir, 'other') }, 'test');
  const token = await issue([project.id]);
  const input = { projectId: project.id, requestId: 'security-task-1', title: 'Review access rules', type: 'task', acceptance: ['Report findings'] };
  const made = await call(token, 'create_work_item', input);
  expect(made.result.isError).not.toBe(true);
  const item = made.result.structuredContent;
  expect((await call(token, 'create_work_item', input, 99)).result.structuredContent.id).toBe(item.id);
  expect(rt.workItems.list(project.id)).toHaveLength(1);
  expect((await call(token, 'create_work_item', { ...input, title: 'Different' })).result.isError).toBe(true);
  expect((await call(token, 'get_work_item', { projectId: other.id, workItemId: item.id })).result.isError).toBe(true);
  expect((await call(token, 'get_work_item', { projectId: project.id, workItemId: item.id })).result.structuredContent).toMatchObject({ workItem: { id: item.id, state: 'backlog' }, run: null });
  const message = { projectId: project.id, workItemId: item.id, requestId: 'security-message-1', body: 'Waiting for the access matrix.' };
  expect((await call(token, 'send_message', message)).result.isError).not.toBe(true);
  await call(token, 'send_message', message, 2);
  expect(rt.conversation.comments(item.id)).toHaveLength(1);
  const events = (await call(token, 'read_events', { projectId: project.id, after: 0, limit: 1 })).result.structuredContent;
  expect(events.events).toHaveLength(1);
  expect(events.nextCursor).toBe(events.events[0].id);
  expect(events.hasMore).toBe(true);
  rt.power.set(false);
  expect((await call(token, 'get_work_item', { projectId: project.id, workItemId: item.id })).result.isError).not.toBe(true);
  expect((await call(token, 'create_work_item', { ...input, requestId: 'another-task' })).result.isError).toBe(true);
});
it('registers existing repositories only with explicit permission and scopes the new project', async () => {
  const repoPath = await makeRepo(dir);
  const denied = await issue([]);
  expect((await call(denied, 'register_project', { repoPath, requestId: 'import-1' })).result.isError).toBe(true);
  const token = await issue([], true);
  const made = await call(token, 'register_project', { repoPath, requestId: 'import-1', name: 'Test automation' });
  expect(made.result.isError).not.toBe(true);
  const id = made.result.structuredContent.id;
  expect((await call(token, 'register_project', { repoPath, requestId: 'import-1', name: 'Test automation' }, 2)).result.structuredContent.id).toBe(id);
  expect((await call(token, 'list_projects')).result.structuredContent.projects[0].id).toBe(id);
});
it('streams durable project events with replay, excludes other projects, and closes on revocation', async () => {
  const project = await rt.projects.registerExisting({ repoPath: await makeRepo(dir) }, 'test');
  const token = await issue([project.id]);
  const cursor = rt.events.lastId();
  const replay = rt.events.append({ projectId: project.id, type: 'work_item.blocked', payload: { reason: 'needs input' }, actor: 'test' });
  const res = await request(`/api/external/events?projectId=${project.id}&after=${cursor}`, token);
  expect(res.status).toBe(200);
  const reader = res.body!.getReader(), decoder = new TextDecoder();
  let received = decoder.decode((await reader.read()).value);
  expect(received).toContain(`id: ${replay.id}`);
  rt.events.append({ projectId: null, type: 'private.global', payload: {}, actor: 'test' });
  const live = rt.events.append({ projectId: project.id, type: 'comment.posted', payload: { body: 'unblock' }, actor: 'test' });
  received += decoder.decode((await reader.read()).value);
  expect(received).toContain(`id: ${live.id}`);
  expect(received).not.toContain('private.global');
  await request('/api/external-access', owner, 'DELETE');
  expect((await reader.read()).done).toBe(true);
});
it('validates HTTP and tool input and keeps the owner credential out of the external endpoint', async () => {
  const token = await issue([]);
  expect((await request('/api/external/mcp', owner, 'POST', {})).status).toBe(401);
  expect((await fetch(base + '/api/external/mcp', { method: 'POST', headers: { ...headers(token), Origin: 'https://untrusted.example' }, body: '{}' })).status).toBe(403);
  expect((await request('/api/external/mcp', token, 'POST', { jsonrpc: '2.0', method: 'tools/call', params: { name: 'register_project', arguments: {} } })).status).toBe(200);
  expect((await call(token, 'create_work_item', { projectId: 'missing', type: 'task', title: 'No request id' })).result.isError).toBe(true);
  expect((await call(token, 'update_board_settings', {})).result.isError).toBe(true);
});
it('deduplicates concurrent writes and retains credentials and results across HTTP server restart', async () => {
  const project = await rt.projects.registerExisting({ repoPath: await makeRepo(dir) }, 'test');
  const token = await issue([project.id]);
  const input = { projectId: project.id, requestId: 'parallel-1', title: 'Review database retention', type: 'spike' };
  const responses = await Promise.all([call(token, 'create_work_item', input), call(token, 'create_work_item', input, 2)]);
  expect(responses[0].result.structuredContent.id).toBe(responses[1].result.structuredContent.id);
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  server = createHttpServer(rt, { token: owner });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  expect((await call(token, 'create_work_item', input, 3)).result.structuredContent.id).toBe(responses[0].result.structuredContent.id);
  expect(rt.workItems.list(project.id)).toHaveLength(1);
});
it('runs the CLI and stdio MCP against the same HTTP runtime', async () => {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const token = await issue([]);
  const cli = async (args: string[], stdin = '') => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../../../bin/orqestria.mjs', import.meta.url)), 'agent', ...args], { env: { ...process.env, ORQESTRIA_AGENT_URL: base + '/api/external/mcp', ORQESTRIA_AGENT_TOKEN: token }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdin.end(stdin);
    const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    return { code, stdout, stderr };
  };
  const list = await cli(['tools']);
  expect(list.code, list.stderr).toBe(0);
  expect(JSON.parse(list.stdout).result.tools.map((tool: { name: string }) => tool.name)).toContain('create_work_item');
  const mcp = await cli(['mcp'], [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ].map(value => JSON.stringify(value)).join('\n') + '\n');
  expect(mcp.code, mcp.stderr).toBe(0);
  const replies = mcp.stdout.trim().split('\n').map(line => JSON.parse(line));
  expect(replies.map(reply => reply.id)).toEqual([1, 2]);
  const denied = await cli(['call', 'register_project', '--input', '-'], JSON.stringify({ requestId: 'cli-import-1', repoPath: '/not-authorized' }));
  expect(denied.code).toBe(1);
  expect(JSON.parse(denied.stdout).result.isError).toBe(true);
});
it('accepts a new project brief through the existing project setup path', async () => {
  const { join } = await import('node:path');
  const { mkdirSync, existsSync } = await import('node:fs');
  const location = join(dir, 'new-projects'); mkdirSync(location);
  const token = await issue([], true);
  const args = { requestId: 'new-project-1', name: 'Compliance evidence', description: 'Collect evidence and document the review process.', location };
  const made = await call(token, 'create_project', args);
  expect(made.result.isError).not.toBe(true);
  expect(made.result.structuredContent.project.name).toBe(args.name);
  expect(existsSync(join(made.result.structuredContent.project.repoPath, '.git'))).toBe(true);
  const repeat = await call(token, 'create_project', args, 2);
  expect(repeat.result.structuredContent.project.id).toBe(made.result.structuredContent.project.id);
  expect((await call(token, 'list_projects')).result.structuredContent.projects.map((p: { id: string }) => p.id)).toEqual([made.result.structuredContent.project.id]);
});
it('handles protocol-version headers and the advertised MCP batch format', async () => {
  const token = await issue([]);
  const rejected = await fetch(base + '/api/external/mcp', { method: 'POST', headers: { ...headers(token), 'MCP-Protocol-Version': 'invalid-version' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
  expect(rejected.status).toBe(400);
  const batch = await request('/api/external/mcp', token, 'POST', [{ jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 1, method: 'ping' }]);
  expect(await batch.json()).toEqual([{ jsonrpc: '2.0', id: 1, result: {} }]);
});
