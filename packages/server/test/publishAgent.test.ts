import { describe, expect, it, vi } from 'vitest';
import type { Agent } from '../src/agents.ts';
import type { StoredEvent } from '../src/events.ts';
import { PublishAgentBroker, PUBLISH_RUN_TOKEN_ENV, type PublishAgentBrokerDeps } from '../src/publish/agent.ts';
import { publishAgentTools } from '../src/publish/agentTools.ts';
import type { PublishRunScope } from '../src/publish/agentAuthority.ts';
import type { PlanView, RunView } from '../src/publish/service.ts';
import type { PublishSetupRequestView } from '../src/publish/setupRequests.ts';
import type { DeploymentTarget } from '../src/publish/types.ts';
import { defaultSshPolicy } from '../src/publish/ssh/permissions.ts';
import { defaultDoPolicy } from '../src/publish/digitalOcean/permissions.ts';

const hash = 'a'.repeat(64);
const planArgs = (p: { planId: string; planHash: string }) => ({ planId: p.planId, planHash: p.planHash });
const runArgs = (r: { runId: string }) => ({ runId: r.runId });
const agent = { id: 'agent', provider: 'codex', system: null } as unknown as Agent;
const scope = { mode: 'read_only', owner: { type: 'chat_reply', conversationId: 'conversation', messageId: 'message' } } as PublishRunScope;
function target(provider: DeploymentTarget['provider'], id = provider): DeploymentTarget {
  const sshPolicy = defaultSshPolicy(); sshPolicy.operations['app.publish'] = 'allow';
  return { id, projectId: 'project', provider, state: 'ready', environment: 'test', component: 'app', accountRef: { name: 'Account' }, remoteResourceId: null,
    secretRefs: { APP_KEY: 'secret-reference' }, configuration: {
      ssh: { ready: true, policyConfirmed: true, policy: sshPolicy, publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest', connection: { host: 'example.com', port: 22, username: 'restricted', keyRef: 'DO-NOT-RETURN', fingerprint: 'fingerprint' } },
      files: { ready: true, policyConfirmed: true, policy: { version: 1, publish: 'allow', overwrite: 'ask', rollback: 'deny' }, connection: { credentialRef: 'DO-NOT-RETURN', host: 'files.example.com' } },
      digitalOcean: { ready: true, policyConfirmed: true, policy: { ...defaultDoPolicy(), publish: 'allow' }, auth: { ref: 'DO-NOT-RETURN', grantId: 'hidden' }, account: { id: 'hidden-id', name: 'Team' } },
    } } as unknown as DeploymentTarget;
}
function fixture() {
  let active = true, clock = 100, external = true;
  const rows = ['vercel', 'ssh_docker', 'sftp', 'do_app'].map(p => target(p as DeploymentTarget['provider']));
  const plans = new Map<string, PlanView>(); const runs = new Map<string, RunView>(); const records: StoredEvent[] = [];
  const events = { append: vi.fn((input: Record<string, unknown>) => { records.push(input as unknown as StoredEvent); return input; }),
    matching: (_project: string, type: string, key: string, value: string) => records.filter(r => r.type === type && r.payload[key] === value) };
  const authority = { bind: vi.fn((a: Agent, projectId: string, s: PublishRunScope) => ({ context: { projectId, agentId: a.id, provider: a.provider, mode: s.mode, owner: s.owner, externalOperations: external }, valid: () => active, release: vi.fn() })) };
  const publish = {
    store: { targetsOf: (project: string) => rows.filter(t => t.projectId === project), target: (id: string) => rows.find(t => t.id === id) ?? null,
      runForPlan: (id: string) => [...runs.values()].find(r => r.planId === id) ?? null, approvalsFor: () => [{ planHash: hash, scope: 'plan', actor: 'user' }] },
    createPlan: vi.fn(async (targetId: string, kind: string) => { const p = { id: `plan-${plans.size}`, targetId, planHash: hash, kind, state: 'awaiting_approval', coveredByRule: 'automatic', blockers: [], warnings: [],
      steps: [{ key: 'release', kind: 'release', effect: 'remote', input: { token: 'DO-NOT-RETURN' } }] } as unknown as PlanView; plans.set(p.id, p); return p; }),
    plan: (id: string) => { const p = plans.get(id); if (!p) throw Error('DO-NOT-RETURN'); return p; },
    startRun: vi.fn((id: string) => { const p = plans.get(id)!; p.state = 'used'; const r = { id: `run-${runs.size}`, planId: id, targetId: p.targetId, state: 'succeeded', currentStep: null,
      startedAt: null, finishedAt: null, steps: [{ key: 'release', kind: 'release', state: 'succeeded', checkpoint: { password: 'DO-NOT-RETURN' }, error: { reason: 'network', logTail: 'DO-NOT-RETURN' } }] } as unknown as RunView; runs.set(r.id, r); return r; }),
    run: (id: string) => runs.get(id)!,
  };
  const request: PublishSetupRequestView = { id: 'request', projectId: 'project', agentId: 'agent', owner: { type: 'conversation', id: 'conversation' },
    input: { provider: 'vercel', environment: 'test', component: 'app' }, requestHash: hash, status: 'pending', createdAt: '', expiresAt: '', reviewUrl: '#/publish/requests/request', continueUrl: null, targetId: null };
  const requests = { propose: vi.fn(async () => request), get: vi.fn(() => request) };
  const integrationRequest = { id: 'mcp-request', projectId: 'project', agentId: 'agent', owner: { type: 'conversation' as const, id: 'conversation' }, provider: 'codex' as const,
    spec: { name: 'example', url: 'https://mcp.example.com/mcp' }, status: 'pending' as const, createdAt: '', expiresAt: '', reviewUrl: '#/publish/mcp-requests/mcp-request' };
  const integrations = { propose: vi.fn(async (_project: string, _agent: string, _owner: unknown, provider: Agent['provider']) => ({ ...integrationRequest, provider })), get: vi.fn(() => integrationRequest) };
  const monitoring={reference:vi.fn(async()=>({status:'source_required',template:'actual module',verified:false})),prepare:vi.fn(async()=>({status:'prepared',verified:false}))};
  const broker = new PublishAgentBroker({ publish, monitoring, authority, requests, integrations, events, now: () => clock, tokenTtlMs: 1000, platform: 'darwin' } as unknown as PublishAgentBrokerDeps);
  broker.listening(4317);
  const open = (a = agent, s = scope) => { const access = broker.runAccess(a, 'project', '/tmp', s)!; const ctx = broker.contextFor(access.codex.env![PUBLISH_RUN_TOKEN_ENV]!)!; return { access, ctx }; };
  return { broker, monitoring, publish, requests, integrations, authority, rows, plans, runs, events, open, ...open(), expire: () => { clock = 1100; }, revoke: () => { active = false; }, readOnly: () => { external = false; } };
}

describe('project-scoped publishing broker', () => {
  it('offers source guidance without credentials and restricts monitoring preparation to current publish authority',async()=>{
    const f=fixture();
    expect(await f.broker.call(f.ctx,'get_application_monitoring',{targetId:'ssh_docker'})).toMatchObject({status:'source_required',verified:false});
    expect(await f.broker.call(f.ctx,'prepare_application_monitoring',{targetId:'ssh_docker'})).toMatchObject({status:'prepared',verified:false});
    expect(f.monitoring.prepare).toHaveBeenCalledOnce();
    await expect(f.broker.call(f.ctx,'prepare_application_monitoring',{targetId:'ssh_docker',token:'secret'})).rejects.toMatchObject({code:'validation_error'});
    f.readOnly();const read=f.open();
    await expect(f.broker.call(read.ctx,'prepare_application_monitoring',{targetId:'ssh_docker'})).rejects.toMatchObject({code:'forbidden'});
    expect(await f.broker.call(read.ctx,'get_application_monitoring',{targetId:'ssh_docker'})).toMatchObject({status:'source_required'});
    f.rows.find(t=>t.id==='ssh_docker')!.projectId='elsewhere';
    await expect(f.broker.call(read.ctx,'get_application_monitoring',{targetId:'ssh_docker'})).rejects.toMatchObject({code:'forbidden'});
  });
  it.each(['linux', 'win32'] as const)('does not force ordinary %s chats into unavailable OS isolation', platform => {
    const f = fixture();
    const broker = new PublishAgentBroker({publish:f.publish,authority:f.authority,requests:f.requests,integrations:f.integrations,platform} as unknown as PublishAgentBrokerDeps);
    broker.listening(4317);
    expect(broker.availableFor('codex')).toBe(false);
    expect(broker.runAccess(agent,'project','/tmp',scope)).toBeNull();
    expect(broker.inventory('project').tools).toEqual([]);
    expect(broker.inventory('project').providers.every(provider=>!provider.supported)).toBe(true);
  });
  it('advertises all providers before the first target and exposes no credentials in inventory or setup', async () => {
    const f = fixture(); const result = await f.broker.call(f.ctx, 'list_publish_tools', {});
    expect((result as { providers: unknown[] }).providers).toHaveLength(4);
    for (const t of f.rows) expect(JSON.stringify(await f.broker.call(f.ctx, 'get_publish_setup', { targetId: t.id }))).not.toMatch(/DO-NOT-RETURN|secret-reference|grantId|credentialRef/);
    f.rows[0]!.component = 'worker'; expect(f.broker.inventory('project').targets[0]!.setupUrl).toBe('#/publish/setup/test/worker');
    f.rows.splice(0); const next = f.open(); expect(next.ctx).toBeTruthy(); expect(f.broker.inventory('project').targets).toEqual([]);
  });
  it.each(['vercel', 'ssh_docker', 'sftp', 'do_app'])('plans and starts %s through existing engine authority', async provider => {
    const f = fixture(); const p = await f.broker.call(f.ctx, 'plan_publish_operation', { targetId: provider, operation: 'publish' }) as { planId: string; planHash: string };
    expect(f.publish.createPlan).toHaveBeenCalledWith(provider, 'publish', 'agent:agent');
    const r = await f.broker.call(f.ctx, 'start_publish_plan', planArgs(p)) as { runId: string };
    expect(f.publish.startRun).toHaveBeenCalledOnce(); expect(JSON.stringify(await f.broker.call(f.ctx, 'read_publish_run', runArgs(r)))).not.toContain('DO-NOT-RETURN');
    await f.broker.call(f.ctx, 'start_publish_plan', planArgs(p)); expect(f.publish.startRun).toHaveBeenCalledOnce();
  });
  it('does not start approval-required plans or accept actor, credentials, revision or arbitrary actions', async () => {
    const f = fixture(); const p = await f.broker.call(f.ctx, 'plan_publish_operation', { targetId: 'vercel', operation: 'publish' }) as { planId: string; planHash: string };
    f.plans.get(p.planId)!.coveredByRule = null;
    expect(await f.broker.call(f.ctx, 'start_publish_plan', planArgs(p))).toMatchObject({ approvalRequired: true }); expect(f.publish.startRun).not.toHaveBeenCalled();
    for (const extra of [{ actor: 'user' }, { revision: 'main' }, { payload: { token: 'secret' } }]) await expect(f.broker.call(f.ctx, 'plan_publish_operation', { targetId: 'vercel', operation: 'publish', ...extra })).rejects.toMatchObject({ code: 'validation_error' });
    await expect(f.broker.call(f.ctx, 'propose_publish_setup', { provider: 'do_app', environment: 'test', token: 'secret' })).rejects.toMatchObject({ code: 'validation_error' });
    for (const extra of [{ password: 'secret' }, { policy: { publish: 'allow' } }, { fingerprint: 'trusted' }, { keyRef: 'secret' }]) {
      await expect(f.broker.call(f.ctx, 'propose_publish_setup', { provider: 'ssh_docker', environment: 'test', settings: { host: 'example.com', username: 'user', ...extra } })).rejects.toMatchObject({ code: 'validation_error' });
    }
    expect(f.requests.propose).not.toHaveBeenCalled();
  });
  it('proposes first-target setup and follows only the same agent and owner request', async () => {
    const f = fixture(); f.rows.splice(0);
    expect(await f.broker.call(f.ctx, 'propose_publish_setup', { provider: 'vercel', environment: 'test' })).toMatchObject({ id: 'request', status: 'pending' });
    expect(f.requests.propose).toHaveBeenCalledWith('project', 'agent', { type: 'conversation', id: 'conversation' }, { provider: 'vercel', environment: 'test', component: 'app' });
    const next = f.open(); expect(await f.broker.call(next.ctx, 'get_publish_request', { requestId: 'request' })).toMatchObject({ status: 'pending' });
    const other = f.open({ ...agent, id: 'other' }); await expect(f.broker.call(other.ctx, 'get_publish_request', { requestId: 'request' })).rejects.toMatchObject({ code: 'forbidden' });
    const elsewhere = f.open(agent, { ...scope, owner: { type: 'chat_reply', conversationId: 'other', messageId: 'next' } });
    await expect(f.broker.call(elsewhere.ctx, 'get_publish_request', { requestId: 'request' })).rejects.toMatchObject({ code: 'forbidden' });
    f.requests.get.mockReturnValue({ ...f.requests.get(), projectId: 'elsewhere' });
    await expect(f.broker.call(next.ctx, 'get_publish_request', { requestId: 'request' })).rejects.toMatchObject({ code: 'forbidden' });
  });
  it('uses native scoped MCP connections for all three agent providers', () => {
    const f = fixture();
    for (const provider of ['codex', 'claude-code', 'antigravity'] as const) {
      const { access } = f.open({ ...agent, provider });
      expect(access.server.name).toBe('orqestria_publish'); expect(access.scopedExternalOperations).toBe(true);
      expect(access.antigravity.servers.orqestria_publish!.definition).toMatchObject({ serverUrl: 'http://127.0.0.1:4317/api/mcp/publish' });
      expect(access.codex.define?.orqestria_publish).toMatchObject({ bearerTokenEnvVar: PUBLISH_RUN_TOKEN_ENV });
      expect(access.server.tools).toContain('get_publish_request');
    }
    expect(publishAgentTools(true).filter(t => !t.annotations.readOnlyHint).map(t => t.name)).toEqual(['prepare_application_monitoring', 'propose_publish_setup', 'propose_mcp_connection', 'plan_publish_operation', 'start_publish_plan']);
  });
  it('keeps read-only scopes read-only, including direct invocation of hidden tools', async () => {
    const f = fixture(); f.readOnly(); const next = f.open();
    expect(next.access.scopedExternalOperations).toBeUndefined();
    expect(publishAgentTools(false).map(t => t.name)).not.toContain('propose_publish_setup');
    await expect(f.broker.call(next.ctx, 'plan_publish_operation', { targetId: 'vercel', operation: 'publish' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(f.broker.call(next.ctx, 'propose_publish_setup', { provider: 'vercel', environment: 'test' })).rejects.toMatchObject({ code: 'forbidden' });
  });
  it('rechecks the lease after awaited planning and revokes expired/released sessions', async () => {
    const f = fixture(); let resolve!: (p: PlanView) => void;
    f.publish.createPlan.mockImplementation(() => new Promise(r => { resolve = r; }));
    const waiting = f.broker.call(f.ctx, 'plan_publish_operation', { targetId: 'vercel', operation: 'publish' });
    f.revoke(); resolve({ id: 'late', targetId: 'vercel', planHash: hash } as PlanView);
    await expect(waiting).rejects.toMatchObject({ code: 'unauthorized' }); expect(f.events.append).not.toHaveBeenCalled();
    const expired = fixture(); expired.expire(); await expect(expired.broker.call(expired.ctx, 'list_publish_tools', {})).rejects.toMatchObject({ code: 'unauthorized' });
    const released = fixture(); released.access.release(); expect(released.broker.contextFor(released.access.codex.env![PUBLISH_RUN_TOKEN_ENV]!)).toBeNull();
  });
  it('does not return a proposal after its active execution authority has been revoked', async () => {
    const f = fixture(); let resolve!: (r: PublishSetupRequestView) => void;
    f.requests.propose.mockImplementation(() => new Promise(r => { resolve = r; }));
    const waiting = f.broker.call(f.ctx, 'propose_publish_setup', { provider: 'vercel', environment: 'test' });
    f.revoke(); resolve(f.requests.get()); await expect(waiting).rejects.toMatchObject({ code: 'unauthorized' });
  });
  it('follows exact plans across turns but never gains new execution authority or crosses owner/agent/project', async () => {
    const f = fixture(); const p = await f.broker.call(f.ctx, 'plan_publish_operation', { targetId: 'vercel', operation: 'publish' }) as { planId: string; planHash: string };
    const next = f.open(); expect(await f.broker.call(next.ctx, 'start_publish_plan', planArgs(p))).toMatchObject({ ownerActionRequired: true }); expect(f.publish.startRun).not.toHaveBeenCalled();
    const run = f.publish.startRun(p.planId); expect(await f.broker.call(next.ctx, 'start_publish_plan', planArgs(p))).toMatchObject({ runId: run.id });
    const other = f.open({ ...agent, id: 'other' }); await expect(f.broker.call(other.ctx, 'start_publish_plan', planArgs(p))).rejects.toMatchObject({ code: 'forbidden' });
    const elsewhere = f.open(agent, { ...scope, owner: { type: 'chat_reply', conversationId: 'other', messageId: 'next' } }); await expect(f.broker.call(elsewhere.ctx, 'read_publish_run', { runId: run.id })).rejects.toMatchObject({ code: 'forbidden' });
    f.rows[0]!.projectId = 'elsewhere'; await expect(f.broker.call(next.ctx, 'read_publish_run', { runId: run.id })).rejects.toMatchObject({ code: 'forbidden' });
  });
  it('rechecks denied provider policy before reading a previously available run', async () => {
    const f = fixture(); const p = await f.broker.call(f.ctx, 'plan_publish_operation', { targetId: 'ssh_docker', operation: 'publish' }) as { planId: string; planHash: string };
    const r = await f.broker.call(f.ctx, 'start_publish_plan', planArgs(p)) as { runId: string };
    const policy = defaultSshPolicy(); policy.operations['app.publish'] = 'deny'; f.rows[1]!.configuration = { ssh: { policyConfirmed: true, policy } } as unknown as DeploymentTarget['configuration'];
    await expect(f.broker.call(f.ctx, 'read_publish_run', runArgs(r))).rejects.toMatchObject({ code: 'forbidden' });
  });
  it('follows its own automatic run but cannot follow another agent’s rule approval', async () => {
    const f = fixture(); const p = await f.broker.call(f.ctx, 'plan_publish_operation', { targetId: 'vercel', operation: 'publish' }) as { planId: string; planHash: string };
    const r = await f.broker.call(f.ctx, 'start_publish_plan', planArgs(p)) as { runId: string }; const next = f.open();
    const approvals = vi.spyOn(f.publish.store, 'approvalsFor').mockReturnValue([{ planHash: hash, scope: 'rule', actor: 'agent:agent' }]);
    expect(await f.broker.call(next.ctx, 'read_publish_run', runArgs(r))).toMatchObject({ runId: r.runId });
    approvals.mockReturnValue([{ planHash: hash, scope: 'rule', actor: 'agent:other' }]);
    await expect(f.broker.call(next.ctx, 'read_publish_run', runArgs(r))).rejects.toMatchObject({ code: 'forbidden' });
  });
  it('checks every plan operation when a resource or database permission is revoked', async () => {
    const f = fixture(); const p = await f.broker.call(f.ctx, 'plan_publish_operation', { targetId: 'do_app', operation: 'publish' }) as { planId: string; planHash: string };
    f.plans.get(p.planId)!.steps[0]!.input = { operations: ['do.publish', 'do.database_changes'] };
    f.rows[3]!.configuration = { digitalOcean: { policyConfirmed: true, policy: { ...defaultDoPolicy(), publish: 'allow', databaseChanges: 'deny' } } };
    await expect(f.broker.call(f.ctx, 'start_publish_plan', planArgs(p))).rejects.toMatchObject({ code: 'forbidden' }); expect(f.publish.startRun).not.toHaveBeenCalled();
  });
  it('does not expose raw internal errors or checkpoints through MCP', async () => {
    const f = fixture(); f.publish.createPlan.mockRejectedValue(new Error('DO-NOT-RETURN'));
    const result = await f.broker.handle(f.ctx, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'plan_publish_operation', arguments: { targetId: 'vercel', operation: 'publish' } } });
    expect(JSON.stringify(result)).not.toContain('DO-NOT-RETURN'); expect(result).toMatchObject({ result: { isError: true } });
  });
  it.each(['codex', 'claude-code', 'antigravity'] as const)('proposes MCP connection for its authority-bound %s provider only', async provider => {
    const f = fixture(); const { ctx } = f.open({ ...agent, provider });
    const input = { name: 'example', url: 'https://mcp.example.com/mcp' };
    expect(await f.broker.call(ctx, 'propose_mcp_connection', input)).toMatchObject({ status: 'pending', provider, spec: input, reviewUrl: '#/publish/mcp-requests/mcp-request' });
    expect(f.integrations.propose).toHaveBeenCalledWith('project', 'agent', { type: 'conversation', id: 'conversation' }, provider, input);
    expect(f.requests.propose).not.toHaveBeenCalled(); expect(f.publish.createPlan).not.toHaveBeenCalled(); expect(f.publish.startRun).not.toHaveBeenCalled();
  });
  it('rejects MCP credentials, provider overrides, local endpoints and nonpublic URL parts before persisting a request', async () => {
    const f = fixture(); const input = { name: 'example', url: 'https://mcp.example.com/mcp' };
    for (const extra of [{ provider: 'antigravity' }, { token: 'secret' }, { headers: { Authorization: 'secret' } }, { tools: ['*'] }, { grant: true }, { command: 'sh' }]) {
      await expect(f.broker.call(f.ctx, 'propose_mcp_connection', { ...input, ...extra })).rejects.toMatchObject({ code: 'validation_error' });
    }
    for (const url of ['http://mcp.example.com/mcp', 'https://user:password@mcp.example.com/mcp', 'https://mcp.example.com/mcp?token=secret', 'https://mcp.example.com/mcp#secret', 'https://localhost/mcp', 'https://127.0.0.1/mcp', 'https://10.0.0.1/mcp', 'https://[::1]/mcp']) {
      await expect(f.broker.call(f.ctx, 'propose_mcp_connection', { ...input, url })).rejects.toMatchObject({ code: 'validation_error' });
    }
    expect(f.integrations.propose).not.toHaveBeenCalled();
  });
  it('keeps MCP proposals unavailable to read-only authority and rechecks revocation after creating a proposal', async () => {
    const f = fixture(); f.readOnly(); const next = f.open();
    expect(publishAgentTools(false).map(t => t.name)).not.toContain('propose_mcp_connection');
    await expect(f.broker.call(next.ctx, 'propose_mcp_connection', { name: 'example', url: 'https://mcp.example.com/mcp' })).rejects.toMatchObject({ code: 'forbidden' });
    const active = fixture(); const waiting = active.broker.call(active.ctx, 'propose_mcp_connection', { name: 'example', url: 'https://mcp.example.com/mcp' }); active.revoke();
    await expect(waiting).rejects.toMatchObject({ code: 'unauthorized' });
  });
  it('follows MCP requests only within the same project, agent, owner and provider', async () => {
    const f = fixture(); const next = f.open();
    expect(await f.broker.call(next.ctx, 'get_mcp_connection_request', { requestId: 'mcp-request' })).toMatchObject({ status: 'pending', provider: 'codex' });
    for (const other of [f.open({ ...agent, id: 'other' }), f.open({ ...agent, provider: 'antigravity' }), f.open(agent, { ...scope, owner: { type: 'chat_reply', conversationId: 'other', messageId: 'next' } })]) {
      await expect(f.broker.call(other.ctx, 'get_mcp_connection_request', { requestId: 'mcp-request' })).rejects.toMatchObject({ code: 'forbidden' });
    }
    f.integrations.get.mockReturnValue({ ...f.integrations.get(), projectId: 'elsewhere' });
    await expect(f.broker.call(next.ctx, 'get_mcp_connection_request', { requestId: 'mcp-request' })).rejects.toMatchObject({ code: 'forbidden' });
  });
  it('returns only public MCP request fields and rejects credentials in persisted input', async () => {
    const f = fixture(); const request = f.integrations.get();
    f.integrations.get.mockReturnValue({ ...request, token: 'DO-NOT-RETURN', reviewUrl: 'https://secret.example.com/?token=DO-NOT-RETURN' } as typeof request);
    const publicRequest = await f.broker.call(f.ctx, 'get_mcp_connection_request', { requestId: 'mcp-request' });
    expect(JSON.stringify(publicRequest)).not.toContain('DO-NOT-RETURN'); expect(publicRequest).toMatchObject({ reviewUrl: '#/publish/mcp-requests/mcp-request' });
    f.integrations.get.mockReturnValue({ ...request, spec: { ...request.spec, token: 'DO-NOT-RETURN' } } as typeof request);
    await expect(f.broker.call(f.ctx, 'get_mcp_connection_request', { requestId: 'mcp-request' })).rejects.toMatchObject({ code: 'validation_error' });
  });
});
