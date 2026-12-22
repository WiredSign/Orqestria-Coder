import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Agent } from '../src/agents.ts';
import type { AppendInput, StoredEvent } from '../src/events.ts';
import type { ImageRunScope } from '../src/images/service.ts';
import { McpService, type McpServiceDeps } from '../src/mcp.ts';
import type { PlanView, RunView } from '../src/publish/service.ts';
import { SshAgentBroker, SSH_NAME, SSH_RUN_TOKEN_ENV, sshAgentTools, type SshAgentBrokerDeps } from '../src/publish/ssh/agent.ts';
import { defaultSshPolicy } from '../src/publish/ssh/permissions.ts';
import type { DeploymentApproval, DeploymentRun, DeploymentTarget } from '../src/publish/types.ts';

const hash = 'a'.repeat(64);
const agent = { id: 'agent-one', name: 'Helper', provider: 'codex', system: false } as unknown as Agent;
const scope: ImageRunScope = { mode: 'workspace_write', owner: { type: 'chat_reply', conversationId: 'conversation', messageId: 'message' } };
function target(id = 'target-one', projectId = 'project-one'): DeploymentTarget {
  return { id, projectId, provider: 'ssh_docker', state: 'ready', environment: 'live', component: 'app', configuration: { ssh: { policy: JSON.parse(JSON.stringify(defaultSshPolicy())), privateKey: 'DO-NOT-RETURN', connection: { keyRef: 'hidden-ref' } } } } as unknown as DeploymentTarget;
}
function plan(over: Partial<PlanView> = {}): PlanView {
  return { id: 'plan-one', targetId: 'target-one', planHash: hash, kind: 'settings', state: 'awaiting_approval', coveredByRule: 'ssh-policy', blockers: [], warnings: [], steps: [{ key: 'ssh.operation', kind: 'settings', effect: 'none', retry: 'safe', abortable: true, input: { privateKey: 'DO-NOT-RETURN' } }], ...over } as PlanView;
}
function fixture(over: { ttl?: number; mode?: ImageRunScope['mode']; plan?: PlanView; events?: SshAgentBrokerDeps['events']; owner?: ImageRunScope['owner'] } = {}) {
  let clock = 100; const targets = [target(), target('other-project', 'project-two')];
  let currentPlan = over.plan ?? plan();
  const publish = {
    store: { targetsOf: (projectId: string) => targets.filter((t) => t.projectId === projectId), target: (id: string) => targets.find((t) => t.id === id) ?? null,
      runForPlan: vi.fn((_planId: string): DeploymentRun | null => null), approvalsFor: vi.fn((_planId: string): DeploymentApproval[] => []) },
    sshOperationPlan: vi.fn(async () => currentPlan), createPlan: vi.fn(async () => currentPlan), plan: vi.fn(() => currentPlan),
    startRun: vi.fn(() => ({ id: 'run-one', targetId: 'target-one', planId: 'plan-one', state: 'running' })),
    run: vi.fn(() => ({ id: 'run-one', targetId: 'target-one', planId: 'plan-one', state: 'succeeded', currentStep: null, startedAt: 'then', finishedAt: 'now', steps: [
      { key: 'ssh.operation', kind: 'settings', state: 'succeeded', error: null, input: { token: 'DO-NOT-RETURN' }, checkpoint: { operation: 'db.read', data: 'id\tname\n1\tApproved result', password: 'DO-NOT-RETURN' } },
    ] }) as unknown as RunView),
  };
  const broker = new SshAgentBroker({ publish: publish as unknown as SshAgentBrokerDeps['publish'], now: () => clock, tokenTtlMs: over.ttl ?? 1000, events: over.events });
  broker.listening(4317);
  const access = broker.runAccess(agent, 'project-one', '/tmp/project', { ...scope, mode: over.mode ?? scope.mode, owner: over.owner ?? scope.owner })!;
  const token = access.codex.env![SSH_RUN_TOKEN_ENV]!;
  const ctx = broker.contextFor(token)!;
  return { broker, publish, access, token, ctx, targets, setClock: (n: number) => { clock = n; }, setPlan: (p: PlanView) => { currentPlan = p; } };
}

function continuityFixture(owner: ImageRunScope['owner'] = scope.owner) {
  const bindings: StoredEvent[] = [];
  const events = {
    append: vi.fn((input: AppendInput) => { const event = { ...input, id: bindings.length + 1 } as StoredEvent; bindings.push(event); return event; }),
    matching: vi.fn((projectId: string, type: string, field: string, value: string) => bindings.filter(event => event.projectId === projectId && event.type === type && event.payload[field] === value)),
  };
  const f = fixture({ events, owner, plan: plan({ coveredByRule: null }) });
  const next = (over: { owner?: ImageRunScope['owner']; agentId?: string; projectId?: string; mode?: ImageRunScope['mode'] } = {}) => {
    const access = f.broker.runAccess({ ...agent, id: over.agentId ?? agent.id }, over.projectId ?? 'project-one', '/tmp/project',
      { mode: over.mode ?? 'read_only', owner: over.owner ?? owner })!;
    return { access, ctx: f.broker.contextFor(access.codex.env![SSH_RUN_TOKEN_ENV]!)! };
  };
  const started = (approval: Partial<DeploymentApproval> = {}) => {
    f.setPlan(plan({ coveredByRule: null, state: 'used' }));
    f.publish.store.runForPlan.mockReturnValue(f.publish.run());
    f.publish.store.approvalsFor.mockReturnValue([{ planId: 'plan-one', planHash: hash, actor: 'owner', scope: 'plan', ...approval } as DeploymentApproval]);
  };
  return { ...f, next, started, events, bindings };
}

describe('scoped SSH agent broker', () => {
  it('mints a per-run bearer and exposes only that project’s captured targets without credentials', async () => {
    const f = fixture();
    expect(f.access.codex.define?.[SSH_NAME]?.bearerTokenEnvVar).toBe(SSH_RUN_TOKEN_ENV);
    expect(f.token).toHaveLength(43);
    expect(f.broker.contextFor('owner-api-token')).toBeNull();
    const result = await f.broker.call(f.ctx, 'list_server_targets', {});
    expect(result).toEqual({ targets: [{ id: 'target-one', environment: 'live', component: 'app', state: 'ready' }] });
    expect(JSON.stringify(result)).not.toMatch(/DO-NOT-RETURN|keyRef|privateKey/);
    f.targets.push(target('added-later'));
    await expect(f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'added-later', operation: 'app.restart' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'other-project', operation: 'app.restart' })).rejects.toMatchObject({ code: 'forbidden' });
    expect(f.publish.sshOperationPlan).not.toHaveBeenCalled();
  });
  it('gives Antigravity only a scoped per-run bridge capability and revokes it with the run', () => {
    const f = fixture(); const agy = { ...agent, provider: 'antigravity' as const };
    const access = f.broker.runAccess(agy, 'project-one', '/tmp/project', scope)!;
    expect(access.antigravity.env.ORQESTRIA_SSH_URL).toBe('http://127.0.0.1:4317/api/mcp/ssh');
    const token = access.antigravity.env[SSH_RUN_TOKEN_ENV]!;
    expect(f.broker.contextFor(token)?.agentId).toBe(agent.id);
    expect(JSON.stringify(access.server)).not.toContain(token);
    access.release(); expect(f.broker.contextFor(token)).toBeNull();
    expect(f.broker.runAccess(agy, 'empty-project', '/tmp/project', scope)).toBeNull();
  });
  it('revokes on release and expiry, including direct use of an earlier context', async () => {
    const f = fixture({ ttl: 10 }); f.setClock(111);
    expect(f.broker.contextFor(f.token)).toBeNull();
    await expect(f.broker.call(f.ctx, 'list_server_targets', {})).rejects.toMatchObject({ code: 'unauthorized' });
    const other = fixture(); other.access.release();
    expect(other.broker.contextFor(other.token)).toBeNull();
    await expect(other.broker.call(other.ctx, 'list_server_targets', {})).rejects.toMatchObject({ code: 'unauthorized' });
  });
  it('does not accept extra target authority, raw commands, policy writes or owner approval tools', async () => {
    const f = fixture();
    await expect(f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'shell.exec', payload: {} })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'app.restart', actor: 'user' })).rejects.toMatchObject({ code: 'validation_error' });
    await expect(f.broker.call(f.ctx, 'approve_plan', {})).rejects.toMatchObject({ code: 'not_found' });
    await expect(f.broker.call(f.ctx, 'save_policy', {})).rejects.toMatchObject({ code: 'not_found' });
    expect(sshAgentTools('workspace_write').map((t) => t.name)).toEqual(['list_server_targets', 'plan_server_operation', 'start_server_plan', 'read_server_run']);
  });
  it('enforces read-only mode at execution rather than relying on tool descriptions', async () => {
    const f = fixture({ mode: 'read_only' });
    for (const operation of ['app.publish', 'app.restart', 'db.write', 'db.delete', 'db.drop', 'server.bootstrap']) {
      await expect(f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation })).rejects.toMatchObject({ code: 'forbidden' });
    }
    await f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'db.read', payload: { table: 'users', columns: ['id'] } });
    expect(f.publish.sshOperationPlan).toHaveBeenCalledWith('target-one', { operation: 'db.read', payload: { table: 'users', columns: ['id'] } }, 'agent:agent-one');
  });
  it('returns an exact approval link for ask policies and never grants owner approval', async () => {
    const f = fixture({ plan: plan({ coveredByRule: null }) });
    const result = await f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'db.read' });
    expect(result).toMatchObject({ planId: 'plan-one', planHash: hash, approvalRequired: true, approvalUrl: '#/publish/plans/plan-one' });
    expect(JSON.stringify(result)).not.toContain('DO-NOT-RETURN');
    expect(await f.broker.call(f.ctx, 'start_server_plan', { planId: 'plan-one', planHash: hash })).toMatchObject({ approvalRequired: true });
    expect(f.publish.startRun).not.toHaveBeenCalled();
  });
  it('discovers an owner-started ask plan and reads its result without starting another run', async () => {
    const f = fixture({ plan: plan({ coveredByRule: null }) });
    await f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'db.read' });
    f.setPlan(plan({ state: 'used', coveredByRule: null }));
    f.publish.store.runForPlan.mockReturnValue(f.publish.run());
    const result = await f.broker.call(f.ctx, 'start_server_plan', { planId: 'plan-one', planHash: hash });
    expect(result).toEqual({ runId: 'run-one', planId: 'plan-one', targetId: 'target-one', state: 'succeeded', runUrl: '#/publish/runs/run-one' });
    expect(f.publish.store.runForPlan).toHaveBeenCalledWith('plan-one');
    expect(f.publish.startRun).not.toHaveBeenCalled();
    expect(JSON.stringify(await f.broker.call(f.ctx, 'read_server_run', { runId: 'run-one' }))).toContain('Approved result');
    await f.broker.call(f.ctx, 'start_server_plan', { planId: 'plan-one', planHash: hash });
    expect(f.publish.startRun).not.toHaveBeenCalled();
  });
  it('never discovers another session’s plan or a mismatched stored run', async () => {
    const f = fixture({ plan: plan({ state: 'used', coveredByRule: null }) });
    f.publish.store.runForPlan.mockReturnValue(f.publish.run());
    await expect(f.broker.call(f.ctx, 'start_server_plan', { planId: 'plan-one', planHash: hash })).rejects.toMatchObject({ code: 'forbidden' });
    expect(f.publish.store.runForPlan).not.toHaveBeenCalled();
    await f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'db.read' });
    await expect(f.broker.call(f.ctx, 'start_server_plan', { planId: 'plan-one', planHash: 'b'.repeat(64) })).rejects.toMatchObject({ code: 'forbidden' });
    expect(f.publish.store.runForPlan).not.toHaveBeenCalled();
    f.publish.store.runForPlan.mockReturnValue({ ...f.publish.run(), targetId: 'other-project' });
    await expect(f.broker.call(f.ctx, 'start_server_plan', { planId: 'plan-one', planHash: hash })).rejects.toMatchObject({ code: 'forbidden' });
    expect(f.publish.startRun).not.toHaveBeenCalled();
  });
  it.each(['conversation', 'work_item'] as const)('follows its own owner-approved result in a later %s turn without restoring execution authority', async kind => {
    const owner: ImageRunScope['owner'] = kind === 'conversation' ? scope.owner : { type: 'work_item', workItemId: 'task-one' };
    const f = continuityFixture(owner);
    await f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'db.read' });
    f.access.release(); f.started();
    const next = f.next({ owner: kind === 'conversation' ? { type: 'chat_reply', conversationId: 'conversation', messageId: 'next-message' } : owner });
    expect(await f.broker.call(next.ctx, 'start_server_plan', { planId: 'plan-one', planHash: hash })).toMatchObject({ runId: 'run-one' });
    expect(JSON.stringify(await f.broker.call(next.ctx, 'read_server_run', { runId: 'run-one' }))).toContain('Approved result');
    expect(f.publish.startRun).not.toHaveBeenCalled();
    expect(JSON.stringify(f.bindings)).not.toContain(f.token);
    await expect(f.broker.call(f.ctx, 'read_server_run', { runId: 'run-one' })).rejects.toMatchObject({ code: 'unauthorized' });
    next.access.release();
    await expect(f.broker.call(next.ctx, 'read_server_run', { runId: 'run-one' })).rejects.toMatchObject({ code: 'unauthorized' });
  });
  it('returns the same pending owner review across turns even if automatic policy later permits execution', async () => {
    const f = continuityFixture();
    const planned = await f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'app.restart' });
    f.access.release();
    const next = f.next();
    for (const state of ['awaiting_approval', 'approved'] as const) {
      f.setPlan(plan({ state, coveredByRule: 'ssh-policy' }));
      expect(await f.broker.call(next.ctx, 'start_server_plan', { planId: 'plan-one', planHash: hash })).toMatchObject({
        ...(planned as object), state, approvalRequired: true, ownerActionRequired: true,
      });
    }
    expect(f.publish.startRun).not.toHaveBeenCalled();
    f.started();
    expect(await f.broker.call(next.ctx, 'start_server_plan', { planId: 'plan-one', planHash: hash })).toMatchObject({ runId: 'run-one' });
    expect(f.publish.startRun).not.toHaveBeenCalled();
  });
  it('refuses another agent, conversation, work item or project even when they know the plan and run ids', async () => {
    const f = continuityFixture();
    await f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'db.read' });
    f.access.release(); f.started();
    for (const over of [
      { agentId: 'other-agent' },
      { owner: { type: 'chat_reply', conversationId: 'other-conversation', messageId: 'message' } as const },
      { owner: { type: 'work_item', workItemId: 'conversation' } as const },
      { projectId: 'project-two' },
    ]) {
      const next = f.next(over);
      await expect(f.broker.call(next.ctx, 'start_server_plan', { planId: 'plan-one', planHash: hash })).rejects.toMatchObject({ code: 'forbidden' });
      await expect(f.broker.call(next.ctx, 'read_server_run', { runId: 'run-one' })).rejects.toMatchObject({ code: 'forbidden' });
      next.access.release();
    }
    const task = continuityFixture({ type: 'work_item', workItemId: 'task-one' });
    await task.broker.call(task.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'db.read' }); task.access.release(); task.started();
    await expect(task.broker.call(task.next({ owner: { type: 'work_item', workItemId: 'task-two' } }).ctx, 'read_server_run', { runId: 'run-one' })).rejects.toMatchObject({ code: 'forbidden' });
    expect(f.publish.startRun).not.toHaveBeenCalled();
  });
  it('requires the exact durable owner approval and current target permission for cross-turn results', async () => {
    const f = continuityFixture();
    await f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'db.read' }); f.access.release();
    const next = f.next();
    for (const approval of [{ scope: 'rule' as const }, { actor: 'agent:agent-one' }, { planHash: 'b'.repeat(64) }]) {
      f.started(approval);
      await expect(f.broker.call(next.ctx, 'read_server_run', { runId: 'run-one' })).rejects.toMatchObject({ code: 'forbidden' });
    }
    f.started(); f.publish.store.approvalsFor.mockReturnValue([]);
    await expect(f.broker.call(next.ctx, 'read_server_run', { runId: 'run-one' })).rejects.toMatchObject({ code: 'forbidden' });
    f.started();
    await expect(f.broker.call(next.ctx, 'start_server_plan', { planId: 'plan-one', planHash: 'b'.repeat(64) })).rejects.toMatchObject({ code: 'forbidden' });
    f.setPlan(plan({ state: 'used', planHash: 'b'.repeat(64) }));
    await expect(f.broker.call(next.ctx, 'read_server_run', { runId: 'run-one' })).rejects.toMatchObject({ code: 'forbidden' });
    f.started(); const policy = defaultSshPolicy(); policy.operations['db.read'] = 'deny';
    f.targets[0]!.configuration = { ssh: { policy: JSON.parse(JSON.stringify(policy)) } };
    await expect(f.broker.call(next.ctx, 'read_server_run', { runId: 'run-one' })).rejects.toMatchObject({ code: 'forbidden' });
    f.targets[0]!.configuration = target().configuration; f.targets[0]!.state = 'archived';
    await expect(f.broker.call(next.ctx, 'read_server_run', { runId: 'run-one' })).rejects.toMatchObject({ code: 'forbidden' });
    expect(f.publish.startRun).not.toHaveBeenCalled();
  });
  it('starts only its own exact hash while a current policy covers it; revoked coverage never starts', async () => {
    const f = fixture();
    await expect(f.broker.call(f.ctx, 'start_server_plan', { planId: 'plan-one', planHash: hash })).rejects.toMatchObject({ code: 'forbidden' });
    await f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'app.restart' });
    await expect(f.broker.call(f.ctx, 'start_server_plan', { planId: 'plan-one', planHash: 'b'.repeat(64) })).rejects.toMatchObject({ code: 'forbidden' });
    expect(await f.broker.call(f.ctx, 'start_server_plan', { planId: 'plan-one', planHash: hash })).toMatchObject({ runId: 'run-one' });
    expect(f.publish.startRun).toHaveBeenCalledWith('plan-one', hash, 'agent:agent-one');
    f.setPlan(plan({ coveredByRule: null }));
    await f.broker.call(f.ctx, 'start_server_plan', { planId: 'plan-one', planHash: hash });
    expect(f.publish.startRun).toHaveBeenCalledTimes(1);
  });
  it('does not retain authority from a plan prepared after the token was revoked', async () => {
    const f = continuityFixture(); let finish!: (p: PlanView) => void;
    f.publish.sshOperationPlan.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const pending = f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'app.restart' });
    f.access.release(); finish(plan());
    await expect(pending).rejects.toMatchObject({ code: 'unauthorized' });
    expect(f.publish.startRun).not.toHaveBeenCalled();
    expect(f.events.append).not.toHaveBeenCalled();
  });
  it('maps publishing to the typed publishing planner and rejects arbitrary payload additions', async () => {
    const f = fixture();
    await f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'app.publish' });
    expect(f.publish.createPlan).toHaveBeenCalledWith('target-one', 'publish', 'agent:agent-one');
    await expect(f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'app.publish', payload: { command: 'evil' } })).rejects.toMatchObject({ code: 'validation_error' });
  });
  it('reads only its own plans and whitelists approved operation output, suppressing it after revocation', async () => {
    const f = fixture();
    await expect(f.broker.call(f.ctx, 'read_server_run', { runId: 'run-one' })).rejects.toMatchObject({ code: 'forbidden' });
    await f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'db.read' });
    const result = await f.broker.call(f.ctx, 'read_server_run', { runId: 'run-one' });
    expect(JSON.stringify(result)).toContain('Approved result');
    expect(JSON.stringify(result)).not.toMatch(/DO-NOT-RETURN|password|input/);
    const policy = defaultSshPolicy(); policy.operations['db.read'] = 'deny';
    f.targets[0]!.configuration = { ssh: { policy: JSON.parse(JSON.stringify(policy)) } };
    expect(JSON.stringify(await f.broker.call(f.ctx, 'read_server_run', { runId: 'run-one' }))).not.toContain('Approved result');
  });
  it('uses JSON-RPC tool errors for refusals and exposes no unlocalized internal exception', async () => {
    const f = fixture();
    const result = await f.broker.handle(f.ctx, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'plan_server_operation', arguments: { targetId: 'other-project', operation: 'app.restart' } } });
    expect(result).toMatchObject({ result: { isError: true } });
    expect(await f.broker.handle(f.ctx, { jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
    expect(await f.broker.handle(f.ctx, { jsonrpc: '2.0', id: 2, method: 'initialize' })).toMatchObject({ result: { serverInfo: { name: SSH_NAME } } });
  });
  it('whitelists nested inspection facts and preserves operation and backup ids for follow-up operations', async () => {
    const f = fixture();
    await f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'server.inspect' });
    const run = f.publish.run();
    run.steps[0]!.checkpoint = { operation: 'server.inspect', operationId: 'inspect-one', os: { id: 'ubuntu', version: '24.04', supported: true, password: 'DO-NOT-RETURN' }, ports: { http: true, https: true, token: 'DO-NOT-RETURN' }, database: { kind: 'postgresql', ready: true, config: 'DO-NOT-RETURN' } };
    f.publish.run.mockReturnValue(run);
    const inspected = JSON.stringify(await f.broker.call(f.ctx, 'read_server_run', { runId: 'run-one' }));
    expect(inspected).toContain('inspect-one'); expect(inspected).toContain('ubuntu'); expect(inspected).not.toContain('DO-NOT-RETURN');
    await f.broker.call(f.ctx, 'plan_server_operation', { targetId: 'target-one', operation: 'db.backup' });
    run.steps[0]!.checkpoint = { operation: 'db.backup', operationId: 'backup-op', backupId: 'backup-one', verified: true, password: 'DO-NOT-RETURN' };
    const backedUp = JSON.stringify(await f.broker.call(f.ctx, 'read_server_run', { runId: 'run-one' }));
    expect(backedUp).toContain('backup-one'); expect(backedUp).toContain('backup-op'); expect(backedUp).not.toContain('DO-NOT-RETURN');
  });
  it('composes Claude image and SSH capabilities and revokes both when the run ends', async () => {
    const imageRelease = vi.fn(); const sshRelease = vi.fn();
    const mcp = new McpService({
      db: { prepare: () => ({ all: () => [], get: () => undefined }) }, projects: { get: () => ({ repoPath: '/tmp/project' }) }, home: '/tmp/nonexistent-ssh-mcp-test',
      images: { runAccess: () => ({ server: { name: 'orqestria_images', instruction: 'images', builtin: true }, claude: { type: 'http', url: 'http://127.0.0.1:4317/images' }, readDirs: [], release: imageRelease }) },
      ssh: { runAccess: () => ({ server: { name: SSH_NAME, instruction: 'ssh', builtin: true, tools: ['list_server_targets'] }, claude: { type: 'http', url: 'http://127.0.0.1:4317/api/mcp/ssh' }, release: sshRelease }) },
    } as unknown as McpServiceDeps);
    const result = await mcp.forRun('project-one', { ...agent, provider: 'claude-code' }, '/tmp/project', scope);
    expect(result.servers.map((s) => s.name)).toEqual(['orqestria_images', SSH_NAME]);
    expect(Object.keys(result.run!.claude!.definitions)).toEqual(['orqestria_images', SSH_NAME]);
    result.release!(); expect(imageRelease).toHaveBeenCalledOnce(); expect(sshRelease).toHaveBeenCalledOnce();
  });
  it('offers SSH to the first Cortex Antigravity run with other builtins off and no global setup', async () => {
    const f = fixture();
    const mcp = new McpService({
      db: { prepare: () => ({ all: () => [], get: () => undefined }) }, projects: { get: () => ({ repoPath: '/tmp/project' }) }, home: '/tmp/nonexistent-ssh-mcp-test', ssh: f.broker,
    } as unknown as McpServiceDeps);
    expect(mcp.builtinsOn('antigravity')).toBe(true);
    const cortex = await mcp.forCortex('project-one', 'antigravity', '/tmp/project', { agent: { ...agent, system: 'cortex', provider: 'antigravity' }, scope });
    expect(cortex.servers.map((server) => server.name)).toEqual([SSH_NAME]); cortex.release!();
    const result = await mcp.forRun('project-one', { ...agent, provider: 'antigravity' }, '/tmp/project', scope);
    expect(result.servers.map((s) => s.name)).toEqual([SSH_NAME]);
    expect(result.run?.define).toBeUndefined(); expect(result.run?.env?.ORQESTRIA_SSH_URL).toBe('http://127.0.0.1:4317/api/mcp/ssh');
    const token = result.run!.env![SSH_RUN_TOKEN_ENV]!; expect(f.broker.contextFor(token)).not.toBeNull(); result.release!(); expect(f.broker.contextFor(token)).toBeNull();
    expect(await mcp.forRun('empty-project', { ...agent, provider: 'antigravity' }, '/tmp/project', scope)).toEqual({ servers: [] });
  });
  it('keeps SSH capability and revocation while reporting an unavailable external assignment', async () => {
    const f = fixture(); const home = mkdtempSync(join(tmpdir(), 'ssh-mcp-unavailable-'));
    try {
      mkdirSync(join(home, '.gemini/config'), { recursive: true });
      writeFileSync(join(home, '.gemini/config/config.json'), JSON.stringify({ userSettings: { globalPermissionGrants: { allow: ['mcp(external/read)'] } } }));
      const mcp = new McpService({
        // No CLI snapshot rows (the Cloudflare lookup, mcp.ts): every other query gets the external server.
        db: { prepare: (sql: string) => ({ all: () => sql.includes('mcp_snapshots') ? [] : [{ server_name: 'external', instruction: 'External fixture instruction.' }], get: () => ({ servers: JSON.stringify([{ name: 'external', kind: 'own', status: 'on', inProject: 'all' }]) }) }) },
        projects: { get: () => ({ repoPath: '/tmp/project' }) }, home, ssh: f.broker,
      } as unknown as McpServiceDeps);
      const result = await mcp.forRun('project-one', { ...agent, provider: 'antigravity' }, '/tmp/project', scope);
      expect(result.servers.map((server) => server.name)).toEqual([SSH_NAME]);
      expect(result.run?.unavailableAntigravityServers).toEqual(['external']);
      expect(JSON.stringify(result.servers)).not.toContain('External fixture instruction.');
      const token = result.run!.env![SSH_RUN_TOKEN_ENV]!;
      expect(f.broker.contextFor(token)).not.toBeNull(); result.release!(); expect(f.broker.contextFor(token)).toBeNull();
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});
