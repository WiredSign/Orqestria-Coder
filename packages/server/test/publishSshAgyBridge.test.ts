import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import type { Agent } from '../src/agents.ts';
import { SshAgentBroker, sshAgentTools, type SshAgentBrokerDeps } from '../src/publish/ssh/agent.ts';

const BRIDGE = fileURLToPath(new URL('../src/publish/ssh/agyBridge.ts', import.meta.url));
const TOKEN = 'ssh-run-capability-sentinel';
const children: ChildProcessWithoutNullStreams[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});
function bridge(env: Record<string, string> = {}) {
  const base = { ...process.env }; delete base.ORQESTRIA_SSH_URL; delete base.ORQESTRIA_SSH_RUN_TOKEN;
  const child = spawn(process.execPath, [BRIDGE], { env: { ...base, ...env }, stdio: ['pipe', 'pipe', 'pipe'] }); children.push(child);
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (data: Buffer) => { stdout += data.toString(); }); child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
  const answers = () => stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { child, answers, stdout: () => stdout, stderr: () => stderr,
    send: (message: unknown) => child.stdin.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`),
    until: (count: number) => vi.waitFor(() => expect(answers().length).toBeGreaterThanOrEqual(count), { timeout: 5000 }),
    exit: new Promise((resolve) => child.on('exit', resolve)) };
}
async function endpoint(answer: (message: { id: unknown }, res: ServerResponse, authorization?: string) => void) {
  const received: { authorization?: string; body: string; path?: string }[] = [];
  const server = createServer((req, res) => { let body = ''; req.on('data', (data: Buffer) => { body += data; }); req.on('end', () => { received.push({ authorization: req.headers.authorization, body, path: req.url }); answer(JSON.parse(body), res, req.headers.authorization); }); });
  servers.push(server); await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { received, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mcp/ssh` };
}
const call = (id: number, name = 'list_server_targets') => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } });
it('lists stable tool definitions but refuses calls outside an Orqestria run', async () => {
  const b = bridge(); b.send({ jsonrpc: '2.0', id: 1, method: 'initialize' }); b.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' }); b.send(call(3)); await b.until(3);
  expect(b.answers()[0].result.serverInfo.name).toBe('orqestria_ssh');
  expect(b.answers()[1].result.tools).toEqual(sshAgentTools('workspace_write'));
  expect(b.answers()[2].result.isError).toBe(true); expect(b.stderr()).toBe('');
});
it('forwards only tools/call to the exact broker using a bearer, with no secret in output', async () => {
  const e = await endpoint((message, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'targets' }] } })));
  const b = bridge({ ORQESTRIA_SSH_URL: e.url, ORQESTRIA_SSH_RUN_TOKEN: TOKEN }); b.send(call(1)); await b.until(1);
  expect(e.received).toEqual([{ authorization: `Bearer ${TOKEN}`, body: JSON.stringify(call(1)), path: '/api/mcp/ssh' }]);
  expect(b.answers()[0].result.content[0].text).toBe('targets'); expect(b.stdout() + b.stderr()).not.toContain(TOKEN);
  b.send(call(2, 'approve_plan')); await b.until(2); expect(b.answers()[1].result.isError).toBe(true); expect(e.received).toHaveLength(1);
});
it('rejects remote, credentialed, redirected and wrong-path destinations without sending the capability', async () => {
  const e = await endpoint((_message, res) => res.writeHead(302, { Location: 'http://example.com/' }).end());
  for (const url of [e.url.replace('/api/mcp/ssh', '/api/projects'), e.url + '?other=true', e.url.replace('127.0.0.1', 'localhost'), e.url.replace('http://', 'http://user:pass@'), 'https://example.com/api/mcp/ssh']) {
    const b = bridge({ ORQESTRIA_SSH_URL: url, ORQESTRIA_SSH_RUN_TOKEN: TOKEN }); b.send(call(1)); await b.until(1); expect(b.answers()[0].result.isError).toBe(true);
  }
  expect(e.received).toHaveLength(0);
  const b = bridge({ ORQESTRIA_SSH_URL: e.url, ORQESTRIA_SSH_RUN_TOKEN: TOKEN }); b.send(call(1)); await b.until(1); expect(b.answers()[0].result.isError).toBe(true); expect(e.received).toHaveLength(1);
});
it('bounds input and response bodies and never repeats an uncertain request', async () => {
  const e = await endpoint((_message, res) => res.writeHead(200).end('x'.repeat(2_000_000)));
  const b = bridge({ ORQESTRIA_SSH_URL: e.url, ORQESTRIA_SSH_RUN_TOKEN: TOKEN });
  b.send({ ...call(1), params: { name: 'plan_server_operation', arguments: { payload: 'x'.repeat(140_000) } } }); await b.until(1); expect(e.received).toHaveLength(0);
  b.send(call(2)); await b.until(2); expect(b.answers()[1].result.isError).toBe(true); expect(e.received).toHaveLength(1);
  expect(b.stdout().length).toBeLessThan(5000);
});
it('rejects a mismatched RPC id and stops pending HTTP requests when stdin closes', async () => {
  const e = await endpoint((message, res) => { if (message.id === 1) res.end(JSON.stringify({ jsonrpc: '2.0', id: 999, result: {} })); });
  const b = bridge({ ORQESTRIA_SSH_URL: e.url, ORQESTRIA_SSH_RUN_TOKEN: TOKEN }); b.send(call(1)); await b.until(1); expect(b.answers()[0]).toMatchObject({ id: 1, result: { isError: true } });
  b.send(call(2)); await vi.waitFor(() => expect(e.received).toHaveLength(2)); b.child.stdin.end(); expect(await b.exit).toBe(0);
});

it('preserves session, target, plan hash, read-only and owner-approval boundaries through stdio and HTTP', async () => {
  const target = { id: 'target', projectId: 'project', provider: 'ssh_docker', state: 'ready', environment: 'test' };
  const plan = { id: 'plan', targetId: 'target', planHash: 'a'.repeat(64), state: 'awaiting_approval', kind: 'settings', coveredByRule: null as string | null, blockers: [], warnings: [], steps: [] };
  const startRun = vi.fn(() => ({ id: 'run', planId: 'plan', targetId: 'target', state: 'running' }));
  const broker = new SshAgentBroker({ publish: { store: { target: (id: string) => id === 'target' ? target : null, targetsOf: () => [target], runForPlan: () => null },
    sshOperationPlan: async () => plan, createPlan: async () => plan, plan: () => plan, startRun } as unknown as SshAgentBrokerDeps['publish'] });
  const e = await endpoint((message, res, authorization) => {
    const ctx = broker.contextFor((authorization ?? '').replace(/^Bearer /, ''));
    if (!ctx) { res.writeHead(401).end(); return; }
    void broker.handle(ctx, message).then((answer) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer)));
  });
  broker.listening(Number(new URL(e.url).port));
  const agent = { id: 'agent', provider: 'antigravity' } as Agent;
  const scope = { mode: 'workspace_write' as const, owner: { type: 'chat_reply' as const, conversationId: 'chat', messageId: 'message' } };
  const access = broker.runAccess(agent, 'project', '/tmp', scope)!;
  const second = broker.runAccess(agent, 'project', '/tmp', { ...scope, mode: 'read_only' })!;
  const b = bridge(access.antigravity.env); const read = bridge(second.antigravity.env);
  const send = async (client: ReturnType<typeof bridge>, id: number, name: string, args: object) => { client.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }); await client.until(id); return client.answers().at(-1).result; };
  expect((await send(b, 1, 'plan_server_operation', { targetId: 'other', operation: 'app.restart' })).isError).toBe(true);
  expect((await send(b, 2, 'plan_server_operation', { targetId: 'target', operation: 'app.restart' })).structuredContent.approvalRequired).toBe(true);
  expect((await send(b, 3, 'start_server_plan', { planId: 'plan', planHash: plan.planHash })).structuredContent.approvalRequired).toBe(true); expect(startRun).not.toHaveBeenCalled();
  expect((await send(read, 1, 'start_server_plan', { planId: 'plan', planHash: plan.planHash })).isError).toBe(true);
  expect((await send(read, 2, 'plan_server_operation', { targetId: 'target', operation: 'app.restart' })).isError).toBe(true);
  plan.coveredByRule = 'policy';
  expect((await send(b, 4, 'start_server_plan', { planId: 'plan', planHash: 'b'.repeat(64) })).isError).toBe(true);
  expect((await send(b, 5, 'start_server_plan', { planId: 'plan', planHash: plan.planHash })).structuredContent.runId).toBe('run'); expect(startRun).toHaveBeenCalledOnce();
  access.release(); expect((await send(b, 6, 'list_server_targets', {})).isError).toBe(true); second.release();
});
