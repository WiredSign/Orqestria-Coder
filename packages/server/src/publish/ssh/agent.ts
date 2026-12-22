/** Per-run broker: agents receive an expiring capability, never the owner's API token or SSH key. */
import { randomBytes, randomUUID } from 'node:crypto';
import { m } from '@orqestria/i18n';
import type { TaskMode, ProviderId } from '@orqestria/providers';
import type { Agent } from '../../agents.ts';
import { DomainError } from '../../errors.ts';
import type { EventStore } from '../../events.ts';
import type { RunMcp } from '../../execution/backend.ts';
import type { ImageRunScope } from '../../images/service.ts';
import type { JsonRpcResponse } from '../../internalMcp.ts';
import type { AssignedServer } from '../../mcp.ts';
import type { PublishService, PlanView } from '../service.ts';
import type { DeploymentTarget, Json } from '../types.ts';
import { parseSshPolicy, type SshOperation } from './permissions.ts';
import { SSH_NAME, SSH_MCP_PATH, SSH_RUN_TOKEN_ENV, SSH_URL_ENV, SSH_AGENT_READ as READ, SSH_AGENT_OPERATIONS as OPERATIONS, sshAgentTools, sshInitializeResult } from './tools.ts';
export { SSH_NAME, SSH_MCP_PATH, SSH_RUN_TOKEN_ENV, sshAgentTools } from './tools.ts';

type Publisher = Pick<PublishService, 'sshOperationPlan' | 'createPlan' | 'plan' | 'startRun' | 'run'> & {
  store: Pick<PublishService['store'], 'target' | 'targetsOf' | 'runForPlan' | 'approvalsFor'>;
};
export interface SshAgentContext {
  readonly id: string; readonly projectId: string; readonly agentId: string; readonly mode: TaskMode;
  readonly targetIds: readonly string[];
}
interface OwnedPlan { targetId: string; hash: string; operation: SshOperation; followOnly?: true; runId?: string }
interface ContinuityOwner { type: 'conversation' | 'work_item'; id: string }
interface Session {
  ctx: SshAgentContext; expires: number;
  owner: ContinuityOwner;
  plans: Map<string, OwnedPlan>;
}
export interface SshRunAccess {
  server: AssignedServer; claude: Record<string, unknown>; codex: Pick<RunMcp, 'define' | 'env'>;
  antigravity: { env: Record<string, string> };
  release(): void;
}
export interface SshAgentBrokerDeps {
  publish: Publisher; tokenTtlMs?: number; now?: () => number;
  events?: Pick<EventStore, 'append' | 'matching'>;
}
const PLAN_BOUND = 'publish.agent_plan_bound';
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = () => new DomainError('validation_error', m.srv_ssh_agent_invalid());
const denied = () => new DomainError('forbidden', m.srv_ssh_agent_forbidden());

export class SshAgentBroker {
  private readonly d: SshAgentBrokerDeps;
  private readonly tokens = new Map<string, Session>();
  private port: number | null = null;
  constructor(deps: SshAgentBrokerDeps) { this.d = deps; }
  listening(port: number): void { if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid(); this.port = port; }
  listen(port: number): void { this.listening(port); }
  availableFor(provider: ProviderId): boolean { return this.port !== null && (provider === 'codex' || provider === 'claude-code' || provider === 'antigravity'); }
  private now(): number { return this.d.now?.() ?? Date.now(); }

  runAccess(agent: Agent, projectId: string, _cwd: string, scope: ImageRunScope): SshRunAccess | null {
    if (!this.availableFor(agent.provider) || !['read_only', 'workspace_write'].includes(scope.mode)) return null;
    const targetIds = this.d.publish.store.targetsOf(projectId).filter((target) => target.provider === 'ssh_docker' && target.state !== 'archived').map((target) => target.id);
    if (!targetIds.length) return null;
    const now = this.now();
    for (const [token, session] of this.tokens) if (session.expires <= now) this.tokens.delete(token);
    const token = randomBytes(32).toString('base64url');
    const ctx: SshAgentContext = Object.freeze({ id: randomUUID(), projectId, agentId: agent.id, mode: scope.mode, targetIds: Object.freeze(targetIds) });
    const owner: ContinuityOwner = scope.owner.type === 'chat_reply'
      ? { type: 'conversation', id: scope.owner.conversationId } : { type: 'work_item', id: scope.owner.workItemId };
    this.tokens.set(token, { ctx, owner, expires: now + (this.d.tokenTtlMs ?? 6 * 60 * 60 * 1000), plans: new Map() });
    const url = `http://127.0.0.1:${this.port}${SSH_MCP_PATH}`;
    const tools = sshAgentTools(scope.mode).map((tool) => tool.name);
    return {
      server: { name: SSH_NAME, builtin: true, tools,
        instruction: 'Use this broker for server publishing and maintenance. List this run’s targets, create a typed plan, and start it only when automatic permission covers it. If approval is required, give the owner its approvalUrl. Never ask for SSH private keys, passwords or the owner API token; never bypass a denied operation. Read a run before repeating an operation with an uncertain outcome.' }, // i18n-ignore: model input
      claude: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } }, // i18n-ignore: HTTP header
      codex: { define: { [SSH_NAME]: { url, bearerTokenEnvVar: SSH_RUN_TOKEN_ENV, approveTools: tools } }, env: { [SSH_RUN_TOKEN_ENV]: token } },
      antigravity: { env: { [SSH_URL_ENV]: url, [SSH_RUN_TOKEN_ENV]: token } },
      release: () => { this.tokens.delete(token); },
    };
  }

  contextFor(token: string): SshAgentContext | null {
    const session = this.tokens.get(token);
    if (!session) return null;
    if (session.expires <= this.now()) { this.tokens.delete(token); return null; }
    return session.ctx;
  }
  private session(ctx: SshAgentContext): Session {
    const found = [...this.tokens.values()].find((session) => session.ctx === ctx && session.expires > this.now());
    if (!found) throw new DomainError('unauthorized', m.srv_ssh_agent_unauthorized());
    return found;
  }
  private target(ctx: SshAgentContext, id: string): DeploymentTarget {
    this.session(ctx);
    const target = this.d.publish.store.target(id);
    if (!ctx.targetIds.includes(id) || !target || target.projectId !== ctx.projectId || target.provider !== 'ssh_docker' || target.state === 'archived') throw denied();
    return target;
  }

  /** A later turn can revisit its review or observe its owner's approved run, never inherit execution authority. */
  private followedPlan(ctx: SshAgentContext, planId: string): OwnedPlan | undefined {
    const session = this.session(ctx);
    const bindings = this.d.events?.matching(ctx.projectId, PLAN_BOUND, 'planId', planId) ?? [];
    if (bindings.length !== 1) return undefined;
    const binding = bindings[0]!; const data = binding.payload;
    if (binding.actor !== `agent:${ctx.agentId}` || data.agentId !== ctx.agentId
      || data.ownerType !== session.owner.type || data.ownerId !== session.owner.id
      || typeof data.targetId !== 'string' || typeof data.planHash !== 'string'
      || typeof data.operation !== 'string' || !OPERATIONS.includes(data.operation as typeof OPERATIONS[number])) return undefined;
    const target = this.target(ctx, data.targetId);
    const operation = data.operation as SshOperation;
    const config = record(target.configuration) && record(target.configuration.ssh) ? target.configuration.ssh : {};
    const policy = parseSshPolicy(config.policy);
    if (!policy || policy.operations[operation] === 'deny') return undefined;
    const plan = this.d.publish.plan(planId);
    if (plan.targetId !== target.id || plan.planHash !== data.planHash || !['awaiting_approval', 'approved', 'used'].includes(plan.state)) return undefined;
    const owned: OwnedPlan = { targetId: target.id, hash: plan.planHash, operation, followOnly: true };
    const run = this.d.publish.store.runForPlan(planId);
    if (!run) return plan.state === 'used' ? undefined : owned;
    if (plan.state !== 'used' || run.planId !== planId || run.targetId !== target.id) return undefined;
    const approved = this.d.publish.store.approvalsFor(planId).some((approval) => approval.scope === 'plan'
      && approval.planHash === plan.planHash && !approval.actor.startsWith('agent:'));
    if (!approved) return undefined;
    return { ...owned, runId: run.id };
  }

  private planResult(plan: PlanView) {
    return { planId: plan.id, targetId: plan.targetId, planHash: plan.planHash, kind: plan.kind, state: plan.state,
      approvalRequired: !plan.coveredByRule, blocked: plan.blockers.length > 0, approvalUrl: `#/publish/plans/${encodeURIComponent(plan.id)}`,
      steps: plan.steps.map(({ key, kind, effect }) => ({ key, kind, effect })), warnings: plan.warnings, blockers: plan.blockers };
  }

  async call(ctx: SshAgentContext, name: string, args: unknown): Promise<object> {
    const session = this.session(ctx);
    if (!record(args)) throw invalid();
    const fields = (allowed: string[]) => { if (Object.keys(args).some((field) => !allowed.includes(field))) throw invalid(); };
    const string = (key: string) => { const value = args[key]; if (typeof value !== 'string' || !value || value.length > 200) throw invalid(); return value; };
    if (name === 'list_server_targets') {
      fields([]);
      return { targets: ctx.targetIds.flatMap((id) => {
        const target = this.d.publish.store.target(id);
        return target && target.projectId === ctx.projectId && target.provider === 'ssh_docker' && target.state !== 'archived'
          ? [{ id: target.id, environment: target.environment, component: target.component, state: target.state }] : [];
      }) };
    }
    if (name === 'plan_server_operation') {
      fields(['targetId', 'operation', 'payload']);
      const targetId = string('targetId'); this.target(ctx, targetId);
      const operation = string('operation') as SshOperation;
      if (!OPERATIONS.includes(operation as typeof OPERATIONS[number]) || (ctx.mode === 'read_only' && !READ.has(operation))) throw denied();
      const payload = args.payload ?? {};
      if (!record(payload) || !safeJson(payload) || JSON.stringify(payload).length > 64000) throw invalid();
      const actor = `agent:${ctx.agentId}`;
      const kind = operation === 'app.publish' ? 'publish' : operation === 'app.rollback' ? 'rollback' : operation === 'server.bootstrap' ? 'bootstrap' : null;
      if (kind && Object.keys(payload).length) throw invalid();
      const plan = kind ? await this.d.publish.createPlan(targetId, kind, actor)
        : await this.d.publish.sshOperationPlan(targetId, { operation, payload: payload as Record<string, Json> }, actor);
      this.target(ctx, targetId); // Revocation while the plan was being prepared cannot grant later execution.
      this.d.events?.append({ projectId: ctx.projectId, type: PLAN_BOUND, actor,
        payload: { planId: plan.id, targetId, planHash: plan.planHash, operation, agentId: ctx.agentId, ownerType: session.owner.type, ownerId: session.owner.id },
        idempotencyKey: `ssh-agent-plan:${plan.id}` });
      session.plans.set(plan.id, { targetId, hash: plan.planHash, operation });
      return this.planResult(plan);
    }
    if (name === 'start_server_plan') {
      fields(['planId', 'planHash']);
      const planId = string('planId'); const hash = string('planHash');
      const owned = session.plans.get(planId) ?? this.followedPlan(ctx, planId);
      if (!owned || owned.hash !== hash) throw denied();
      this.target(ctx, owned.targetId);
      const plan = this.d.publish.plan(planId);
      if (plan.targetId !== owned.targetId || plan.planHash !== owned.hash) throw denied();
      const existing = this.d.publish.store.runForPlan(planId);
      if (existing) {
        if (existing.planId !== planId || existing.targetId !== owned.targetId || (owned.followOnly && existing.id !== owned.runId)) throw denied();
        return { runId: existing.id, planId: existing.planId, targetId: existing.targetId, state: existing.state,
          runUrl: `#/publish/runs/${encodeURIComponent(existing.id)}` };
      }
      if (owned.followOnly) return { ...this.planResult(plan), approvalRequired: true, ownerActionRequired: true };
      if (ctx.mode === 'read_only' && !READ.has(owned.operation)) throw denied();
      if (!plan.coveredByRule || plan.blockers.length) return this.planResult(plan);
      // The engine rechecks the actual policy and identity atomically before dispatch.
      const run = this.d.publish.startRun(planId, hash, `agent:${ctx.agentId}`);
      return { runId: run.id, planId: run.planId, targetId: run.targetId, state: run.state, runUrl: `#/publish/runs/${encodeURIComponent(run.id)}` };
    }
    if (name === 'read_server_run') {
      fields(['runId']); const run = this.d.publish.run(string('runId'));
      const owned = session.plans.get(run.planId) ?? this.followedPlan(ctx, run.planId);
      if (!owned || run.targetId !== owned.targetId || (owned.followOnly && run.id !== owned.runId)) throw denied();
      const target = this.target(ctx, owned.targetId);
      const config = record(target.configuration) && record(target.configuration.ssh) ? target.configuration.ssh : {};
      const policy = parseSshPolicy(config.policy);
      const expose = policy && policy.operations[owned.operation] !== 'deny';
      return { runId: run.id, planId: run.planId, state: run.state, currentStep: run.currentStep, startedAt: run.startedAt, finishedAt: run.finishedAt,
        steps: run.steps.map(({ key, kind, state, error, checkpoint }) => ({ key, kind, state, error: error ? { reason: error.reason } : null,
          ...(expose && state === 'succeeded' && record(checkpoint) && checkpoint.operation === owned.operation ? { result: publicResult(owned.operation, checkpoint) } : {}) })) };
    }
    throw new DomainError('not_found', m.srv_mcp_internal_unknown_tool({ name }));
  }

  async handle(ctx: SshAgentContext, body: unknown): Promise<JsonRpcResponse | null> {
    this.session(ctx);
    if (!record(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }; // i18n-ignore: protocol text
    const id = typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null;
    if (body.id === undefined && body.method.startsWith('notifications/')) return null;
    const params = record(body.params) ? body.params : {};
    if (body.method === 'initialize') return { jsonrpc: '2.0', id, result: sshInitializeResult(params.protocolVersion) };
    if (body.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (body.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: sshAgentTools(ctx.mode) } };
    if (body.method === 'tools/call') {
      try {
        const data = await this.call(ctx, typeof params.name === 'string' ? params.name : '', params.arguments ?? {});
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data } };
      } catch (error) { return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: error instanceof DomainError ? error.message : m.srv_ssh_agent_failed() }] } }; }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }; // i18n-ignore: protocol text
  }
}

function safeJson(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.length <= 100 && value.every((item) => safeJson(item, depth + 1));
  return record(value) && Object.keys(value).length <= 100 && Object.entries(value).every(([key, item]) => !['__proto__', 'constructor', 'prototype'].includes(key) && safeJson(item, depth + 1));
}

/** Only output fields of the authorized typed operation leave the broker; input/env/key refs never do. */
function publicResult(operation: SshOperation, checkpoint: Record<string, unknown>): Record<string, unknown> {
  const fields: Partial<Record<SshOperation, string[]>> = {
    'server.inspect': ['authenticated', 'runnerVersion', 'targetId', 'os', 'docker', 'compose', 'freeBytes', 'ports', 'activeRelease', 'previousRelease', 'ready', 'database'],
    'app.logs': ['lines'], 'db.read': ['data', 'maxCharactersPerValue'], 'db.backup': ['backupId', 'sha256', 'bytes', 'createdAt', 'kind', 'verified'],
    'app.publish': ['releaseId', 'url', 'healthy', 'httpsRequested'], 'app.rollback': ['releaseId', 'url', 'healthy'],
    'db.write': ['applied'], 'db.delete': ['applied'], 'db.schema': ['applied'], 'db.restore': ['restored'],
    'db.drop': ['removed'], 'volume.delete': ['removed'], 'files.delete': ['removed'], 'app.remove': ['removed', 'dataPreserved'],
  };
  const result: Record<string, unknown> = {};
  const scalar = (value: unknown): unknown => typeof value === 'string' ? value.slice(0, 256_000) : typeof value === 'boolean' || value === null || (typeof value === 'number' && Number.isFinite(value)) ? value : undefined;
  const nested: Record<string, string[]> = { os: ['id', 'version', 'supported'], ports: ['http', 'https'], database: ['kind', 'ready'] };
  for (const key of fields[operation] ?? []) {
    const value = checkpoint[key];
    if (operation === 'server.inspect' && nested[key] && record(value)) {
      result[key] = Object.fromEntries(nested[key]!.filter((field) => scalar(value[field]) !== undefined).map((field) => [field, scalar(value[field])]));
    } else if (key === 'lines' && Array.isArray(value)) {
      result[key] = value.filter((line): line is string => typeof line === 'string').slice(-200).map((line) => line.slice(0, 2000));
    } else if (scalar(value) !== undefined) result[key] = scalar(value);
  }
  if (typeof checkpoint.operationId === 'string') result.operationId = checkpoint.operationId.slice(0, 200);
  return result;
}
