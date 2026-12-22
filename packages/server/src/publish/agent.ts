/** Scoped publishing capability. Models never receive owner or provider credentials. */
import { randomBytes, randomUUID } from 'node:crypto';
import type { DeploymentMonitoring } from '../projectStatus/deployment.ts';
import { m } from '@orqestria/i18n';
import type { ProviderId } from '@orqestria/providers';
import type { Agent } from '../agents.ts';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import type { RunMcp } from '../execution/backend.ts';
import type { JsonRpcResponse } from '../internalMcp.ts';
import type { AssignedServer } from '../mcp.ts';
import type { PublishAgentAuthority, PublishAuthorityContext, PublishAuthorityLease, PublishRunScope } from './agentAuthority.ts';
import { PUBLISH_MCP_NAME, PUBLISH_MCP_PATH, PUBLISH_RUN_TOKEN_ENV, publishAgentTools, publishInitializeResult, publishToolSchemas } from './agentTools.ts';
import { doPolicyDecision, doSettings } from './digitalOcean/permissions.ts';
import { fileSettings } from './fileHosting/connection.ts';
import { filePolicyDecision } from './fileHosting/permissions.ts';
import { mcpConnectionInputSchema, type McpSetupRequests, type McpSetupRequestView } from './mcpSetupRequests.ts';
import type { PublishService, PlanView, RunView } from './service.ts';
import type { PublishSetupInput, PublishSetupRequestView } from './setupRequests.ts';
import type { AntigravityRunServer } from './ssh/agyDefinitions.ts';
import { evaluateSshPolicy, parseSshPolicy } from './ssh/permissions.ts';
import type { DeploymentTarget } from './types.ts';
export { PUBLISH_MCP_NAME, PUBLISH_MCP_PATH, PUBLISH_RUN_TOKEN_ENV, PUBLISH_URL_ENV, publishAgentTools } from './agentTools.ts';

const PROVIDERS = ['vercel', 'ssh_docker', 'sftp', 'do_app'] as const;
type HostingProvider = typeof PROVIDERS[number];
type Operation = 'publish' | 'rollback';
type Permission = 'allow' | 'ask' | 'deny';
type Owner = { type: 'conversation' | 'work_item'; id: string };
type Publisher = Pick<PublishService, 'createPlan' | 'plan' | 'startRun' | 'run'> & {
  store: Pick<PublishService['store'], 'target' | 'targetsOf' | 'runForPlan' | 'approvalsFor'>;
};
export interface PublishAgentBrokerDeps {
  monitoring?: Pick<DeploymentMonitoring, 'reference' | 'prepare'>;
  publish: Publisher; authority: Pick<PublishAgentAuthority, 'bind'>;
  requests: {
    propose(projectId: string, agentId: string, owner: Owner, input: PublishSetupInput): PublishSetupRequestView | Promise<PublishSetupRequestView>;
    get(projectId: string, id: string): PublishSetupRequestView;
  };
  integrations: Pick<McpSetupRequests, 'propose' | 'get'>;
  events?: Pick<EventStore, 'append' | 'matching'>; now?: () => number; tokenTtlMs?: number; platform?: NodeJS.Platform;
}
export interface PublishAgentContext extends PublishAuthorityContext { readonly id: string }
export interface PublishRunAccess {
  server: AssignedServer; claude: Record<string, unknown>; codex: Pick<RunMcp, 'define' | 'env'>;
  antigravity: { servers: Record<string, AntigravityRunServer> }; scopedExternalOperations?: true; release(): void;
}
interface BoundPlan { targetId: string; hash: string; operation: Operation; followOnly?: true }
interface Session { ctx: PublishAgentContext; lease: PublishAuthorityLease; expires: number; plans: Map<string, BoundPlan>; release(): void }
const PLAN_BOUND = 'publish.hosting_agent_plan_bound';
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = () => new DomainError('validation_error', m.srv_publish_agent_invalid());
const denied = () => new DomainError('forbidden', m.srv_publish_agent_forbidden());
const unauthorized = () => new DomainError('unauthorized', m.srv_publish_agent_unauthorized());
const text = (value: unknown, max = 255): string | undefined => typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) ? value : undefined;
const ownerOf = (ctx: PublishAuthorityContext): Owner => ctx.owner.type === 'chat_reply' ? { type: 'conversation', id: ctx.owner.conversationId } : { type: 'work_item', id: ctx.owner.workItemId };
const setupUrl = (target: DeploymentTarget) => `#/publish/setup/${target.environment}${target.component === 'app' ? '' : `/${encodeURIComponent(target.component)}`}`;
const configuration = (target: DeploymentTarget, key: string): Record<string, unknown> => record(target.configuration) && record(target.configuration[key]) ? target.configuration[key] : {};

/** This summary never claims a standing Vercel rule covers a plan that has not been priced yet. */
function permission(target: DeploymentTarget, operation: Operation, plan?: PlanView): Permission {
  const operations = plan?.steps.flatMap(step => record(step.input) && Array.isArray(step.input.operations) ? step.input.operations.filter((op): op is string => typeof op === 'string') : []) ?? [];
  if (target.provider === 'ssh_docker') {
    const settings = configuration(target, 'ssh'); const policy = parseSshPolicy(settings.policy);
    return policy && settings.policyConfirmed === true ? evaluateSshPolicy(policy, operations.length ? operations : [`app.${operation}`]).decision : 'deny';
  }
  if (target.provider === 'sftp') return filePolicyDecision(target, operations.length ? operations : [`files.${operation}`]).decision;
  if (target.provider === 'do_app') return doPolicyDecision(target, operations.length ? operations : [`do.${operation}`]).decision;
  return target.provider === 'vercel' ? 'ask' : 'deny';
}
function ready(target: DeploymentTarget): boolean {
  if (target.provider === 'vercel') return target.state === 'ready';
  const s = target.provider === 'ssh_docker' ? configuration(target, 'ssh') : target.provider === 'sftp' ? fileSettings(target) : doSettings(target);
  return s.ready === true && s.policyConfirmed === true;
}
function targetSummary(target: DeploymentTarget) {
  return { id: target.id, provider: target.provider as HostingProvider, environment: target.environment, component: target.component, state: target.state,
    ready: ready(target), setupUrl: setupUrl(target), operations: (['publish', 'rollback'] as const).map(operation => ({ operation, permission: permission(target, operation) })) };
}
function safeSetup(target: DeploymentTarget) {
  const result: Record<string, unknown> = { target: targetSummary(target), valueNames: Object.keys(target.secretRefs ?? {}).filter(name => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)).sort(), ownerActionRequired: !ready(target) };
  if (target.provider === 'vercel') return result;
  const s = target.provider === 'ssh_docker' ? configuration(target, 'ssh') : target.provider === 'sftp' ? fileSettings(target) : doSettings(target);
  const source = s as unknown as Record<string, unknown>; const connection = record(source.connection) ? source.connection : null;
  if (connection) {
    result.connection = Object.fromEntries(['host', 'username', 'protocol', 'root', 'publicUrl'].flatMap(key => { const value = text(connection[key], key === 'publicUrl' ? 2048 : 1024); return value === undefined ? [] : [[key, value]]; }));
    if (Number.isInteger(connection.port) && Number(connection.port) > 0 && Number(connection.port) <= 65535) (result.connection as Record<string, unknown>).port = connection.port;
    result.hostTrusted = typeof connection.fingerprint === 'string' && connection.fingerprint.length > 0;
  }
  if (typeof source.publicKey === 'string' && /^ssh-ed25519 [A-Za-z0-9+/=]+(?: [^\r\n]*)?$/.test(source.publicKey) && source.publicKey.length < 2048) result.publicKey = source.publicKey;
  const account = record(source.account) ? source.account : null; if (account && text(account.name)) result.account = { name: account.name };
  result.permissionsConfirmed = source.policyConfirmed === true;
  return result;
}
function planSummary(plan: PlanView) {
  const notices = (values: PlanView['warnings']) => values.map(value => ({ code: value.code }));
  return { planId: plan.id, targetId: plan.targetId, planHash: plan.planHash, kind: plan.kind, state: plan.state,
    approvalRequired: !plan.coveredByRule, blocked: plan.blockers.length > 0, approvalUrl: `#/publish/plans/${encodeURIComponent(plan.id)}`,
    steps: plan.steps.map(({ key, kind, effect }) => ({ key, kind, effect })), warnings: notices(plan.warnings), blockers: notices(plan.blockers) };
}
function runSummary(run: Pick<RunView, 'id' | 'planId' | 'targetId' | 'state'>) {
  return { runId: run.id, planId: run.planId, targetId: run.targetId, state: run.state, runUrl: `#/publish/runs/${encodeURIComponent(run.id)}` };
}

export class PublishAgentBroker {
  private readonly sessions = new Map<string, Session>(); private port: number | null = null;
  private readonly d: PublishAgentBrokerDeps;
  constructor(deps: PublishAgentBrokerDeps) { this.d = deps; }
  private now(): number { return this.d.now?.() ?? Date.now(); }
  listening(port: number): void { if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid(); this.port = port; }
  listen(port: number): void { this.listening(port); }
  availableFor(provider: ProviderId): boolean { return (this.d.platform ?? process.platform) === 'darwin' && this.port !== null && ['codex', 'claude-code', 'antigravity'].includes(provider); }
  close(): void { for (const session of [...this.sessions.values()]) session.release(); this.port = null; }
  inventory(projectId: string) {
    const available = this.availableFor('codex');
    return { providers: PROVIDERS.map(provider => ({ provider, supported: available })), tools: available ? publishAgentTools(true).map(tool => tool.name) : [],
      targets: this.d.publish.store.targetsOf(projectId).filter(target => target.projectId === projectId && target.state !== 'archived' && (PROVIDERS as readonly string[]).includes(target.provider)).map(targetSummary) };
  }
  runAccess(agent: Agent, projectId: string, _cwd: string, scope: PublishRunScope): PublishRunAccess | null {
    if (!this.availableFor(agent.provider)) return null;
    const lease = this.d.authority.bind(agent, projectId, scope); if (!lease) return null;
    for (const session of [...this.sessions.values()]) if (session.expires <= this.now()) session.release();
    const token = randomBytes(32).toString('base64url'); const ctx = Object.freeze({ ...lease.context, id: randomUUID() });
    const release = () => { this.sessions.delete(token); lease.release(); };
    this.sessions.set(token, { ctx, lease, expires: this.now() + (this.d.tokenTtlMs ?? 6 * 60 * 60 * 1000), plans: new Map(), release });
    const url = `http://127.0.0.1:${this.port}${PUBLISH_MCP_PATH}`; const tools = publishAgentTools(ctx.externalOperations).map(tool => tool.name);
    return { server: { name: PUBLISH_MCP_NAME, builtin: true, tools,
      instruction: 'Use these scoped tools to discover hosting, propose public hosting settings or MCP connections for owner review, and publish through existing permissions. MCP proposals never install connections or grant tools: the owner does both in the existing installer. Never request credentials or bypass a refusal. Return owner review/setup links when needed. SSH maintenance remains in orqestria_ssh. Read the existing run before retrying an uncertain outcome.' },
      claude: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } }, // i18n-ignore: protocol header
      codex: { define: { [PUBLISH_MCP_NAME]: { url, bearerTokenEnvVar: PUBLISH_RUN_TOKEN_ENV, approveTools: tools } }, env: { [PUBLISH_RUN_TOKEN_ENV]: token } },
      antigravity: { servers: { [PUBLISH_MCP_NAME]: { definition: { serverUrl: url, headers: { Authorization: `Bearer ${token}` } }, tools } } }, // i18n-ignore: protocol header
      ...(ctx.externalOperations && ctx.mode === 'read_only' && ctx.owner.type === 'chat_reply' ? { scopedExternalOperations: true as const } : {}), release };
  }
  contextFor(token: string): PublishAgentContext | null {
    const session = this.sessions.get(token); if (!session) return null;
    if (session.expires <= this.now() || !session.lease.valid()) { session.release(); return null; } return session.ctx;
  }
  private session(ctx: PublishAgentContext): Session {
    const session = [...this.sessions.values()].find(value => value.ctx === ctx);
    if (!session || session.expires <= this.now() || !session.lease.valid()) { session?.release(); throw unauthorized(); } return session;
  }
  private target(ctx: PublishAgentContext, id: string): DeploymentTarget {
    this.session(ctx); const target = this.d.publish.store.target(id);
    if (!target || target.projectId !== ctx.projectId || target.state === 'archived' || !(PROVIDERS as readonly string[]).includes(target.provider)) throw denied(); return target;
  }
  private bound(ctx: PublishAgentContext, planId: string): BoundPlan {
    const session = this.session(ctx), own = session.plans.get(planId); if (own) return own;
    const entries = this.d.events?.matching(ctx.projectId, PLAN_BOUND, 'planId', planId) ?? []; if (entries.length !== 1) throw denied();
    const event = entries[0]!, data = event.payload, owner = ownerOf(ctx);
    if (event.actor !== `agent:${ctx.agentId}` || data.agentId !== ctx.agentId || data.ownerType !== owner.type || data.ownerId !== owner.id
      || typeof data.targetId !== 'string' || typeof data.planHash !== 'string' || !['publish', 'rollback'].includes(String(data.operation))) throw denied();
    return { targetId: data.targetId, hash: data.planHash, operation: data.operation as Operation, followOnly: true };
  }
  private currentPlan(ctx: PublishAgentContext, planId: string, owned: BoundPlan): PlanView {
    const target = this.target(ctx, owned.targetId), plan = this.d.publish.plan(planId);
    if (plan.targetId !== target.id || plan.planHash !== owned.hash || plan.kind !== owned.operation || !['awaiting_approval', 'approved', 'used'].includes(plan.state)
      || permission(target, owned.operation, plan) === 'deny') throw denied(); return plan;
  }
  private followedRun(ctx: PublishAgentContext, plan: PlanView, owned: BoundPlan): void {
    if (owned.followOnly && !this.d.publish.store.approvalsFor(plan.id).some(approval => approval.planHash === plan.planHash
      && (approval.actor === `agent:${ctx.agentId}` && ['plan', 'rule'].includes(approval.scope)
        || approval.scope === 'plan' && !approval.actor.startsWith('agent:')))) throw denied();
  }
  private request(ctx: PublishAgentContext, request: PublishSetupRequestView): PublishSetupRequestView {
    this.session(ctx); const owner = ownerOf(ctx);
    if (request.projectId !== ctx.projectId || request.agentId !== ctx.agentId || request.owner.type !== owner.type || request.owner.id !== owner.id) throw denied();
    return { id: request.id, projectId: request.projectId, agentId: request.agentId, owner: { ...request.owner }, input: request.input,
      requestHash: request.requestHash, status: request.status, createdAt: request.createdAt, expiresAt: request.expiresAt,
      reviewUrl: request.reviewUrl, continueUrl: request.continueUrl, targetId: request.targetId };
  }
  private integration(ctx: PublishAgentContext, request: McpSetupRequestView): McpSetupRequestView {
    this.session(ctx); const owner = ownerOf(ctx);
    if (request.projectId !== ctx.projectId || request.agentId !== ctx.agentId || request.provider !== ctx.provider
      || request.owner.type !== owner.type || request.owner.id !== owner.id) throw denied();
    const parsed = mcpConnectionInputSchema.safeParse(request.spec); if (!parsed.success) throw invalid();
    return { id: request.id, projectId: request.projectId, agentId: request.agentId, owner: { type: request.owner.type, id: request.owner.id },
      provider: request.provider, spec: parsed.data, createdAt: request.createdAt, expiresAt: request.expiresAt, status: request.status,
      reviewUrl: `#/publish/mcp-requests/${encodeURIComponent(request.id)}` };
  }
  async call(ctx: PublishAgentContext, name: string, args: unknown): Promise<object> {
    const session = this.session(ctx);
    if (!Object.hasOwn(publishToolSchemas, name)) throw new DomainError('not_found', m.srv_mcp_internal_unknown_tool({ name }));
    if (['propose_publish_setup', 'propose_mcp_connection', 'plan_publish_operation', 'start_publish_plan', 'prepare_application_monitoring'].includes(name) && !ctx.externalOperations) throw denied();
    const parsed = publishToolSchemas[name as keyof typeof publishToolSchemas].safeParse(args); if (!parsed.success) throw invalid();
    const input = parsed.data as Record<string, unknown>;
    if (name === 'list_publish_tools') return { ...this.inventory(ctx.projectId), tools: publishAgentTools(ctx.externalOperations).map(tool => tool.name), sshMaintenance: { server: 'orqestria_ssh' } };
    if (name === 'get_publish_setup') return safeSetup(this.target(ctx, String(input.targetId)));
    if (name === 'get_application_monitoring' || name === 'prepare_application_monitoring') {
      const target = this.target(ctx, String(input.targetId));
      if (!this.d.monitoring) throw denied();
      if (name === 'get_application_monitoring') return this.d.monitoring.reference(target.id);
      const authorize = () => { if (permission(this.target(ctx, target.id), 'publish') === 'deny') throw denied(); };
      authorize();
      return this.d.monitoring.prepare(target.id, `agent:${ctx.agentId}`, authorize);
    }
    if (name === 'get_publish_request') return this.request(ctx, this.d.requests.get(ctx.projectId, String(input.requestId)));
    if (name === 'get_mcp_connection_request') return this.integration(ctx, this.d.integrations.get(ctx.projectId, String(input.requestId)));
    if (name === 'propose_mcp_connection') {
      if (ctx.provider !== 'codex' && ctx.provider !== 'claude-code' && ctx.provider !== 'antigravity') throw denied();
      return this.integration(ctx, await this.d.integrations.propose(ctx.projectId, ctx.agentId, ownerOf(ctx), ctx.provider, parsed.data));
    }
    if (name === 'propose_publish_setup') {
      const request = await this.d.requests.propose(ctx.projectId, ctx.agentId, ownerOf(ctx), parsed.data as PublishSetupInput); return this.request(ctx, request);
    }
    if (name === 'plan_publish_operation') {
      const target = this.target(ctx, String(input.targetId)), operation = input.operation as Operation;
      if (permission(target, operation) === 'deny') throw denied();
      const plan = await this.d.publish.createPlan(target.id, operation, `agent:${ctx.agentId}`);
      const current = this.target(ctx, target.id); if (plan.targetId !== target.id || plan.kind !== operation || permission(current, operation, plan) === 'deny') throw denied();
      const owner = ownerOf(ctx);
      this.d.events?.append({ projectId: ctx.projectId, type: PLAN_BOUND, actor: `agent:${ctx.agentId}`,
        payload: { planId: plan.id, targetId: target.id, planHash: plan.planHash, operation, agentId: ctx.agentId, ownerType: owner.type, ownerId: owner.id }, idempotencyKey: `hosting-agent-plan:${plan.id}` });
      session.plans.set(plan.id, { targetId: target.id, hash: plan.planHash, operation }); return planSummary(plan);
    }
    if (name === 'start_publish_plan') {
      const planId = String(input.planId), owned = this.bound(ctx, planId); if (owned.hash !== input.planHash) throw denied();
      const plan = this.currentPlan(ctx, planId, owned), existing = this.d.publish.store.runForPlan(planId);
      if (existing) { if (existing.planId !== planId || existing.targetId !== owned.targetId) throw denied(); this.followedRun(ctx, plan, owned); return runSummary(existing); }
      if (owned.followOnly) return { ...planSummary(plan), approvalRequired: true, ownerActionRequired: true };
      if (!plan.coveredByRule || plan.blockers.length) return planSummary(plan);
      this.session(ctx); return runSummary(this.d.publish.startRun(planId, owned.hash, `agent:${ctx.agentId}`));
    }
    const run = this.d.publish.run(String(input.runId)); if (!run) throw denied();
    const owned = this.bound(ctx, run.planId), plan = this.currentPlan(ctx, run.planId, owned);
    if (run.targetId !== owned.targetId) throw denied(); this.followedRun(ctx, plan, owned);
    return { ...runSummary(run), currentStep: run.currentStep, startedAt: run.startedAt, finishedAt: run.finishedAt,
      steps: run.steps.map(({ key, kind, state, error }) => ({ key, kind, state, error: error ? { reason: error.reason } : null })) };
  }
  async handle(ctx: PublishAgentContext, body: unknown): Promise<JsonRpcResponse | null> {
    this.session(ctx);
    if (!record(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }; // i18n-ignore: protocol
    const id = typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null;
    if (body.id === undefined && body.method.startsWith('notifications/')) return null;
    const params = record(body.params) ? body.params : {};
    if (body.method === 'initialize') return { jsonrpc: '2.0', id, result: publishInitializeResult(params.protocolVersion) };
    if (body.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (body.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: publishAgentTools(ctx.externalOperations) } };
    if (body.method === 'tools/call') {
      try { const data = await this.call(ctx, typeof params.name === 'string' ? params.name : '', params.arguments ?? {}); this.session(ctx); return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data } }; }
      catch (error) { return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: error instanceof DomainError ? error.message : m.srv_publish_agent_failed() }] } }; }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }; // i18n-ignore: protocol
  }
}
