import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateToken, rotateOwnerToken } from '../src/auth.ts';
import type { Agent } from '../src/agents.ts';
import { EventStore } from '../src/events.ts';
import { createHttpServer } from '../src/http.ts';
import { gitText } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { detectProduction } from '../src/publish/analysis/detect.ts';
import type { Json } from '../src/publish/types.ts';
import { defaultSshPolicy } from '../src/publish/ssh/permissions.ts';
import { SshAgentBroker, SSH_RUN_TOKEN_ENV } from '../src/publish/ssh/agent.ts';
import { parseSshAddress, sshSettings, type SshSetupView } from '../src/publish/ssh/setup.ts';
import { SSH_RUNNER_VERSION, type SshConnection, type SshInspection, type SshRunnerRequest, type SshRunnerResult } from '../src/publish/ssh/connection.ts';
import { SshTransportError, type SshTransport } from '../src/publish/ssh/transport.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

class FixtureSsh implements SshTransport {
  fingerprint = `SHA256:${'a'.repeat(43)}`;
  installed = false;
  ready = false;
  calls: SshRunnerRequest[] = [];
  acceptedPassword = '';
  provisioned: Array<{ username: string; credentials: Record<string, string> }> = [];
  async provision(connection: SshConnection, credentials: { privateKey?: string; password?: string; passphrase?: string }) {
    if (connection.fingerprint !== this.fingerprint) throw new SshTransportError('host_changed');
    if (credentials.privateKey === 'not a key') throw new Error('Cannot parse privateKey: Unsupported key format');
    if (!credentials.privateKey && credentials.password !== this.acceptedPassword) throw new SshTransportError('authentication');
    this.provisioned.push({ username: connection.username, credentials: { ...credentials } as Record<string, string> });
    this.installed = true;
  }
  async probeFingerprint() { return this.fingerprint; }
  async inspect(connection: SshConnection): Promise<SshInspection> {
    if (connection.fingerprint !== this.fingerprint) throw new SshTransportError('host_changed');
    if (!this.installed) throw new SshTransportError('authentication');
    return { authenticated: true, runnerVersion: SSH_RUNNER_VERSION, targetId: connection.targetId, os: { id: 'ubuntu', version: '24.04', supported: true },
      docker: this.ready, compose: this.ready, freeBytes: 10 * 1024 ** 3, ports: { http: true, https: true },
      activeRelease: null, previousRelease: null, ready: this.ready, database: null };
  }
  async execute(connection: SshConnection, _key: string, request: SshRunnerRequest) {
    this.calls.push(request);
    if (request.operation === 'server.bootstrap') this.ready = true;
    return { ok: true, operationId: request.operationId, state: 'succeeded' as const,
      result: request.operation === 'server.inspect' ? JSON.parse(JSON.stringify(await this.inspect(connection))) as Record<string, Json> : {} };
  }
  async upload(): Promise<SshRunnerResult> { throw new Error('Unexpected source upload in a setup test'); }
}

let dir: string;
let rt: Runtime;
let server: Server;
let base: string;
let token: string;
let targetId: string;
let transport: FixtureSsh;
let enable: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
beforeEach(async () => {
  dir = scratchDir(); transport = new FixtureSsh();
  enable = vi.fn(async () => {
    writeFileSync(join(rt.config.home, '.managed-ssh-isolation'), '1\n');
    rotateOwnerToken(rt.config.tokenPath);
    return true;
  });
  rt = makeRuntime(dir, {}, { publishSshTransport: transport, enableManagedSsh: enable });
  const repo = await makeRepo(dir);
  const projectId = (await rt.projects.register({ repoPath: repo }, 'owner')).id;
  const sha = await gitText(repo, ['rev-parse', 'HEAD']);
  const analysis = detectProduction(repo, { sha, treeHash: await gitText(repo, ['rev-parse', 'HEAD^{tree}']), subject: 'init', date: new Date().toISOString() });
  const saved = rt.publish.store.saveAnalysis({ projectId, commitSha: sha, state: 'done', result: analysis as unknown as Json });
  targetId = rt.publish.store.createTarget({ projectId, environment: 'test', provider: 'ssh_docker', analysisId: saved.id }).id;
  token = loadOrCreateToken(rt.config.tokenPath);
  const ui = join(dir, 'ui'); mkdirSync(join(ui, 'app'), { recursive: true });
  writeFileSync(join(ui, 'app', 'index.html'), '<meta name="token" content="%ORQESTRIA_TOKEN%">');
  server = createHttpServer(rt, { token, uiDir: ui });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  await rt.publish.idle(); rt.close(); cleanup(dir);
});
const headers = () => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });
const action = (body: unknown) => fetch(`${base}/api/publish/targets/${targetId}/ssh/actions`, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
async function connected() {
  expect((await action({ action: 'configure', host: 'ssh root@server.example', port: 22, username: 'root' })).status).toBe(200);
  const made = await action({ action: 'generate_key' });
  expect(made.status).toBe(200); token = readFileSync(rt.config.tokenPath, 'utf8').trim();
  await action({ action: 'trust', fingerprint: transport.fingerprint });
  transport.installed = true;
  return (await action({ action: 'check' })).json() as Promise<SshSetupView>;
}

describe('owner SSH setup and authority', () => {
  it('persists only its exact conversation binding across a finished agent turn and a later owner-approved run', async () => {
    transport.ready = true;
    const connectedView = await connected();
    const policy = connectedView.policy!; policy.operations['server.inspect'] = 'ask';
    expect((await action({ action: 'save_policy', policy })).status).toBe(200);
    const target = rt.publish.store.target(targetId)!;
    const helper = { id: 'fixture-agent', name: 'Fixture', provider: 'antigravity' } as Agent;
    const owner = { type: 'chat_reply', conversationId: 'fixture-conversation', messageId: 'first-reply' } as const;
    const port = (server.address() as AddressInfo).port;
    rt.publish.agent.listening(port);
    const first = rt.publish.agent.runAccess(helper, target.projectId, dir, { mode: 'read_only', owner })!;
    const firstToken = first.antigravity.env[SSH_RUN_TOKEN_ENV]!;
    const firstContext = rt.publish.agent.contextFor(firstToken)!;
    const planned = await rt.publish.agent.call(firstContext, 'plan_server_operation', { targetId, operation: 'server.inspect' }) as { planId: string; planHash: string; approvalUrl: string };
    expect(planned).toMatchObject({ approvalRequired: true, blocked: false });
    first.release();
    expect(rt.publish.agent.contextFor(firstToken)).toBeNull();

    // A fresh broker and event store have no previous session map to inherit.
    const restarted = new SshAgentBroker({ publish: rt.publish, events: new EventStore(rt.db) }); restarted.listening(port);
    const next = restarted.runAccess(helper, target.projectId, dir, { mode: 'read_only', owner: { ...owner, messageId: 'next-reply' } })!;
    const nextContext = restarted.contextFor(next.antigravity.env[SSH_RUN_TOKEN_ENV]!)!;
    expect(await restarted.call(nextContext, 'start_server_plan', { planId: planned.planId, planHash: planned.planHash }))
      .toMatchObject({ approvalUrl: planned.approvalUrl, approvalRequired: true, ownerActionRequired: true });
    expect(rt.publish.store.runForPlan(planned.planId)).toBeNull();
    rt.publish.approve(planned.planId, planned.planHash, 'owner');
    const run = rt.publish.startRun(planned.planId, planned.planHash, 'owner');
    await vi.waitFor(() => expect(rt.publish.run(run.id).state).toBe('succeeded'), { timeout: 5000 });
    const callCount = transport.calls.length;
    expect(await restarted.call(nextContext, 'start_server_plan', { planId: planned.planId, planHash: planned.planHash })).toMatchObject({ runId: run.id, state: 'succeeded' });
    const result = await restarted.call(nextContext, 'read_server_run', { runId: run.id });
    expect(JSON.stringify(result)).toContain('ubuntu');
    expect(transport.calls).toHaveLength(callCount);
    const binding = rt.events.matching(target.projectId, 'publish.agent_plan_bound', 'planId', planned.planId);
    expect(binding).toHaveLength(1);
    expect(binding[0]).toMatchObject({ actor: 'agent:fixture-agent', payload: { ownerType: 'conversation', ownerId: owner.conversationId, planHash: planned.planHash } });
    expect(JSON.stringify(binding)).not.toContain(firstToken);
    next.release();
    await expect(restarted.call(nextContext, 'read_server_run', { runId: run.id })).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('saves an application port independently of SSH, preserves readiness and invalidates the approved plan', async () => {
    transport.ready = true;
    const initial = await connected();
    await action({ action: 'save_policy', policy: initial.policy });
    const planned = await (await action({ action: 'bootstrap_plan' })).json() as SshSetupView;
    const plan = rt.publish.plan(planned.bootstrapPlanId!); rt.publish.approve(plan.id, plan.planHash, 'owner');
    const before = rt.publish.store.target(targetId)!;
    const response = await action({ action: 'save_app_port', port: 8080 }); expect(response.status).toBe(200);
    const view = await response.json() as SshSetupView;
    expect(view.applicationPort).toEqual({ value: 8080, override: 8080, detected: null });
    expect(view.connection!.port).toBe(22); expect(view.stage).toBe('ready');
    expect(sshSettings(rt.publish.store.target(targetId)!).connection).toEqual(sshSettings(before).connection);
    expect(rt.publish.store.target(targetId)!.wizard.version).toBeGreaterThan(before.wizard.version);
    expect(rt.publish.plan(plan.id).state).toBe('superseded');
    const cached = rt.publish.store.target(targetId)!;
    rt.publish.store.updateTarget(targetId, { configuration: { ...(cached.configuration as Record<string, Json>), ssh: { ...sshSettings(cached), port: 8080 } as unknown as Json } });
    const reset = await (await action({ action: 'save_app_port', port: null })).json() as SshSetupView;
    expect(reset.applicationPort).toEqual({ value: null, override: null, detected: null });
    expect(sshSettings(rt.publish.store.target(targetId)!).port).toBeUndefined();
  });
  it.each([0, 65536, 3.5, '8080'])('refuses invalid application port %s without changing the target', async (port) => {
    const before = rt.publish.store.target(targetId)!;
    expect((await action({ action: 'save_app_port', port })).status).toBe(400);
    expect(rt.publish.store.target(targetId)).toEqual(before);
  });

  it('creates one isolated key, pins the host, persists progress, and prepares the server through a reviewed durable run', async () => {
    const view = await connected();
    expect(view.stage).toBe('permissions');
    expect(view.key!.publicKey).toMatch(/^ssh-ed25519 /);
    expect(view.key).not.toHaveProperty('privateKey');
    const stored = rt.publish.store.target(targetId)!;
    const privateKey = rt.secrets.get(sshSettings(stored).connection!.keyRef)!;
    expect(privateKey).toContain('OPENSSH PRIVATE KEY');
    expect(stored.secretRefs).toEqual({});
    expect(JSON.stringify(view)).not.toContain(privateKey);
    expect(JSON.stringify(rt.events.readAfter({ after: 0, limit: 1000 }))).not.toContain(privateKey);
    await action({ action: 'generate_key' });
    expect(enable).toHaveBeenCalledTimes(1);
    expect(sshSettings(rt.publish.store.target(targetId)!).publicKey).toBe(view.key!.publicKey);
    await action({ action: 'check' });
    expect((await action({ action: 'save_policy', policy: view.policy })).status).toBe(200);
    const planned = await (await action({ action: 'bootstrap_plan' })).json() as SshSetupView;
    const plan = rt.publish.plan(planned.bootstrapPlanId!);
    expect(plan.kind).toBe('bootstrap'); expect(plan.blockers).toEqual([]);
    expect(() => rt.publish.startRun(plan.id, plan.planHash, 'owner')).toThrow();
    rt.publish.approve(plan.id, plan.planHash, 'owner');
    const run = rt.publish.startRun(plan.id, plan.planHash, 'owner');
    await vi.waitFor(() => expect(rt.publish.run(run.id).state).toBe('succeeded'), { timeout: 5000 });
    expect(transport.calls.some(call => call.operation === 'server.bootstrap')).toBe(true);
    const ready = await (await action({ action: 'check' })).json() as SshSetupView;
    expect(ready.stage).toBe('ready');
    expect(rt.publish.sshSetup(targetId).stage).toBe('ready');
  });

  it.each([['network','unreachable'],['authentication','authentication_failed'],['invalid_response','runner_unavailable']] as const)('explains %s without mislabeling it as a rejected key', async(reason,state) => {
    await connected();vi.spyOn(transport,'inspect').mockRejectedValue(new SshTransportError(reason));
    const view=await (await action({action:'check'})).json() as SshSetupView;
    expect(view.check.state).toBe(state);expect(view.stage).toBe('access');expect(view.guide?.steps.some(step=>step.id==='access')).toBe(true);expect(view.check.message).toBeTruthy();
  });
  it('rotates owner authority, pairs only this browser origin, and refuses cookie-based HTML token retrieval', async () => {
    expect(await (await fetch(`${base}/app/`)).text()).toContain(token);
    await action({ action: 'configure', host: 'server.example', port: 22, username: 'root' });
    const old = token;
    const generated = await action({ action: 'generate_key' });
    expect(generated.headers.get('set-cookie')).toBeNull();
    const value = await generated.json() as SshSetupView; expect(value.reloadRequired).toBe(true);
    token = readFileSync(rt.config.tokenPath, 'utf8').trim(); expect(token).not.toBe(old);
    expect(await (await fetch(`${base}/app/`)).text()).not.toContain(token);
    expect(await (await fetch(`${base}/app/`, { headers: { Cookie: `orqestria_owner=${token}` } })).text()).not.toContain(token);
    expect((await fetch(`${base}/api/projects`, { headers: { Authorization: `Bearer ${old}` } })).status).toBe(401);
    expect((await fetch(`${base}/api/projects`, { headers: { Cookie: `orqestria_owner=${token}` } })).status).toBe(401);
    const pairing = await fetch(`${base}${value.ownerSessionPath!}`);
    const page = await pairing.text();
    expect(page).toContain("sessionStorage.setItem('orqestria.owner-token'");
    expect(page).toContain(token);
    expect(pairing.headers.get('set-cookie')).toBeNull();
    expect(pairing.headers.get('cache-control')).toBe('no-store');
    expect(pairing.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const ticket = await (await fetch(`${base}/api/owner-session`, { method: 'POST', headers: headers(), body: '{}' })).json() as { path: string };
    const opened = await fetch(`${base}${ticket.path}`, { redirect: 'manual' });
    expect(opened.status).toBe(200); expect(opened.headers.get('set-cookie')).toBeNull();
    expect((await fetch(`${base}${ticket.path}`, { redirect: 'manual' })).status).toBe(401);
  });

  it('does not trust a key that changed between the displayed fingerprint and confirmation', async () => {
    await connected();
    const old = transport.fingerprint; transport.fingerprint = `SHA256:${'b'.repeat(43)}`;
    expect((await action({ action: 'trust', fingerprint: old })).status).toBe(409);
    expect(rt.publish.sshSetup(targetId).hostKey?.changed).toBe(true);
    expect(rt.publish.sshSetup(targetId).stage).toBe('access');
  });

  it('keeps the rotating setup request paired even when health polling synchronizes the new token first', async () => {
    await action({ action: 'configure', host: 'server.example', port: 22, username: 'root' });
    let resume!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { resume = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(transport, 'probeFingerprint').mockImplementation(async () => { entered(); await waiting; return transport.fingerprint; });
    const pending = action({ action: 'generate_key' });
    await started;
    const health = await fetch(`${base}/api/health`);
    expect(health.headers.get('set-cookie')).toBeNull();
    resume();
    const generated = await pending;
    const value = await generated.json() as SshSetupView;
    expect(value.ownerSessionPath).toMatch(/^\/owner-session\?ticket=[a-f0-9]{64}$/);
    token = readFileSync(rt.config.tokenPath, 'utf8').trim();
    expect(await (await fetch(`${base}${value.ownerSessionPath!}`)).text()).toContain(token);
  });

  it('does not mint replacement owner authority for an old-token request held across rotation', async () => {
    await action({ action: 'configure', host: 'server.example', port: 22, username: 'root' });
    let seen!: () => void;
    const received = new Promise<void>(resolve => { seen = resolve; });
    server.once('request', seen);
    let held!: ReturnType<typeof httpRequest>;
    const pending = new Promise<{ status: number; cookie?: string[] }>((resolve, reject) => {
      held = httpRequest(`${base}/api/owner-session`, { method: 'POST', headers: { ...headers(), 'Content-Length': '2' } },
        res => { res.resume(); res.on('end', () => resolve({ status: res.statusCode!, cookie: res.headers['set-cookie'] })); });
      held.on('error', reject);
      held.write('{');
    });
    await received;
    expect((await action({ action: 'generate_key' })).status).toBe(200);
    held.end('}');
    expect(await pending).toEqual({ status: 401, cookie: undefined });
  });

  it('rejects unknown policy operations and stale policy versions without changing current authority', async () => {
    await connected(); const policy = defaultSshPolicy();
    expect((await action({ action: 'save_policy', policy: { ...policy, operations: { ...policy.operations, shell: 'allow' } } })).status).toBe(400);
    expect((await action({ action: 'save_policy', policy })).status).toBe(200);
    expect((await action({ action: 'save_policy', policy })).status).toBe(409);
    expect(rt.publish.sshSetup(targetId).policy?.version).toBe(2);
  });
});

describe('one-time access install with the owner\'s own login', () => {
  const homeFiles = (root: string): string[] => readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
  it('installs access with a typed password only on the pinned host and keeps no trace of it', async () => {
    expect((await action({ action: 'configure', host: 'ssh admin@server.example', port: 22, username: 'root' })).status).toBe(200);
    await action({ action: 'generate_key' }); token = readFileSync(rt.config.tokenPath, 'utf8').trim();
    // No login leaves this machine before the owner has confirmed the server's identity.
    expect((await action({ action: 'provision', password: 'Hunter2-secret' })).status).toBe(400);
    expect(transport.provisioned).toEqual([]);
    await action({ action: 'trust', fingerprint: transport.fingerprint });
    transport.acceptedPassword = 'Hunter2-secret';
    const wrong = await action({ action: 'provision', password: 'Wrong-pass' });
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as { error: { details: { reason: string } } }).error.details.reason).toBe('ssh_provision_authentication');
    expect((await action({ action: 'provision' })).status).toBe(400);
    expect((await action({ action: 'provision', password: 'x', privateKey: 'y' })).status).toBe(400);
    const done = await action({ action: 'provision', password: 'Hunter2-secret' });
    expect(done.status).toBe(200);
    const view = await done.json() as SshSetupView;
    expect(view.check.state).toBe('needs_setup');
    expect(view.stage).toBe('permissions');
    expect(transport.provisioned).toEqual([{ username: 'admin', credentials: { password: 'Hunter2-secret' } }]);
    await rt.publish.idle();
    for (const file of homeFiles(rt.config.home)) expect(readFileSync(file).includes('Hunter2-secret'), file).toBe(false);
  });
  it('accepts the owner\'s existing private key and refuses one it cannot read', async () => {
    await action({ action: 'configure', host: 'server.example', port: 22, username: 'root' });
    await action({ action: 'generate_key' }); token = readFileSync(rt.config.tokenPath, 'utf8').trim();
    await action({ action: 'trust', fingerprint: transport.fingerprint });
    const unreadable = await action({ action: 'provision', privateKey: 'not a key' });
    expect(unreadable.status).toBe(400);
    expect(((await unreadable.json()) as { error: { details: { reason: string } } }).error.details.reason).toBe('ssh_provision_key_invalid');
    expect((await action({ action: 'provision', privateKey: 'OWNER-KEY', passphrase: 'phrase' })).status).toBe(200);
    expect(transport.provisioned).toEqual([{ username: 'root', credentials: { privateKey: 'OWNER-KEY', passphrase: 'phrase' } }]);
  });
});

describe('pasted SSH address', () => {
  it('accepts address data and rejects options, remote commands and substitutions', () => {
    expect(parseSshAddress({ host: 'ssh -p 2222 deploy@[2001:db8::1]', port: 22, username: 'root' })).toEqual({ host: '2001:db8::1', port: 2222, username: 'deploy' });
    for (const host of ['ssh -o ProxyCommand=evil user@host', 'ssh user@host rm -rf /', 'host; id', '$(id)', '-host', 'ssh user@host\nsh']) {
      expect(() => parseSshAddress({ host, port: 22, username: 'root' })).toThrow();
    }
  });
});
