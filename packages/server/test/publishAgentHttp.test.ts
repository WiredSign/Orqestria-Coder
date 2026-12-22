import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runtime } from '../src/runtime.ts';
import { createHttpServer } from '../src/http.ts';
import type { PublishRunAccess } from '../src/publish/agent.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';
let dir: string, rt: Runtime, server: Server, base: string, projectId: string, agentId: string, messageId: string, access: PublishRunAccess;
const ownerToken = 'owner-token';
beforeEach(async () => {
  dir = scratchDir(); rt = makeRuntime(dir); projectId = (await rt.projects.register({repoPath: await makeRepo(dir)}, 'user')).id;
  const agent = rt.agents.create({name: 'Publisher', role: 'Operations', provider: 'antigravity'}, 'user'); agentId = agent.id;
  server = createHttpServer(rt, {token: ownerToken}); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const conversationId = randomUUID(), userMessageId = randomUUID(), timestamp = new Date().toISOString(); messageId = randomUUID();
  rt.db.prepare('INSERT INTO chat_conversations (id,project_id,agent_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(conversationId, projectId, agent.id, 'Publish', 'user', timestamp, timestamp);
  rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,content,status,created_at,completed_at) VALUES (?,?,'user','user','Configure hosting','done',?,?)").run(userMessageId, conversationId, timestamp, timestamp);
  rt.db.prepare("INSERT INTO chat_messages (id,conversation_id,role,author,agent_id,status,provider,created_at) VALUES (?,?,'assistant',?,?,'running','antigravity',?)").run(messageId, conversationId, agent.name, agent.id, timestamp);
  rt.events.append({projectId, type: 'chat.message_posted', payload: {conversationId, userMessageId, messageId, agentId}, actor: 'user'});
  access = rt.publish.hostingAgent.runAccess(agent, projectId, dir, {mode: 'read_only', owner: {type: 'chat_reply', conversationId, messageId}, publish: {kind: 'chat', conversationId, userMessageId, messageId, signal: new AbortController().signal}})!;
});
afterEach(async () => { access?.release(); server?.closeAllConnections(); if (server) await new Promise<void>(resolve => server.close(() => resolve())); if (rt) { await rt.publish.idle(); rt.close(); } if (dir) cleanup(dir); });
const runToken = () => Object.values(access.codex.env!)[0]!;
const post = (path: string, token: string, body: unknown, accept?: string) => fetch(`${base}${path}`, {method: 'POST', headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(accept ? {Accept: accept} : {})}, body: JSON.stringify(body)});
const rpc = (name: string, args: unknown = {}) => ({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}});
describe.runIf(process.platform === 'darwin')('hosting MCP HTTP boundary', () => {
  it('accepts only the live run token, never the owner token or a completed reply', async () => {
    expect((await post('/api/mcp/publish', ownerToken, rpc('list_publish_tools'))).status).toBe(401);
    const result = await post('/api/mcp/publish', runToken(), {jsonrpc: '2.0', id: 1, method: 'tools/list'});
    expect(result.status).toBe(200); const body = await result.json() as {result: {tools: {name: string}[]}};
    expect(body.result.tools.map(t => t.name)).toContain('propose_publish_setup');
    rt.db.prepare("UPDATE chat_messages SET status='done' WHERE id=?").run(messageId);
    expect((await post('/api/mcp/publish', runToken(), rpc('list_publish_tools'))).status).toBe(401);
  });
  it('creates a safe proposal over SSE, then requires owner HTTP approval', async () => {
    const result = await post('/api/mcp/publish', runToken(), rpc('propose_publish_setup', {provider: 'ssh_docker', environment: 'test', component: 'web'}), 'text/event-stream');
    expect(result.headers.get('content-type')).toBe('text/event-stream');
    const stream = await result.text(); expect(stream).toContain('event: message');
    const event = rt.events.matching(projectId, 'publish.setup_requested', 'agentId', agentId).at(-1)!;
    const request = rt.publish.setupRequests.get(projectId, String(event.payload.id));
    expect((await post(`/api/projects/${projectId}/publish/requests/${request.id}/apply`, runToken(), {requestHash: request.requestHash})).status).toBe(401);
    const approved = await post(`/api/projects/${projectId}/publish/requests/${request.id}/apply`, ownerToken, {requestHash: request.requestHash});
    expect(approved.status).toBe(200); expect(await approved.json()).toMatchObject({status: 'applied', continueUrl: '#/publish/setup/test/web'});
  });
  it('exposes a pure owner inventory and rejects extra approval fields', async () => {
    const response = await fetch(`${base}/api/projects/${projectId}/agent-tools?agentId=${agentId}&context=chat`, {headers: {Authorization: `Bearer ${ownerToken}`}});
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({projectId, agent: {id: agentId}, hosting: {targets: []}});
    const request = rt.publish.setupRequests.propose(projectId, agentId, {type: 'conversation', id: 'owner'}, {provider: 'vercel', environment: 'test'});
    expect((await post(`/api/projects/${projectId}/publish/requests/${request.id}/apply`, ownerToken, {requestHash: request.requestHash, policy: 'allow'})).status).toBe(400);
  });
});
