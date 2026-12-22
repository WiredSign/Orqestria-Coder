/** Scoped application operations. Domain operations are statically composed by the host, never loaded from model input. */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { m } from '@orqestria/i18n';
import type { ProviderId } from '@orqestria/providers';
import type { Agent, AgentRegistry } from '../agents.ts';
import type { Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { JsonRpcResponse } from '../internalMcp.ts';
import { toolInputSchema } from '../mcpSchema.ts';
import { PublishAgentAuthority, type PublishAuthorityContext, type PublishAuthorityLease, type PublishRunScope } from '../publish/agentAuthority.ts';
import type { RoadmapRunAccess } from '../roadmap/agentMcp.ts';
import type { SkillRegistry } from '../skills.ts';
import type { McpService } from '../mcp.ts';
import type { ProviderMonitor } from '../providerMonitor.ts';
import { PROVIDERS } from '../providerMonitor.ts';
import type { ProviderHealthService } from '../providerHealth.ts';
import type { SystemLoadMonitor } from '../systemLoad.ts';
import { listPage, listPageSchema } from './paging.ts';
import { providerObservations, systemObservation } from './observations.ts';
import { assertReadableWorkItem, visibleWorkItemIds, type WorkItemReader } from './ownership.ts';

export const APPLICATION_MCP_NAME = 'orqestria_application';
export const APPLICATION_MCP_PATH = '/api/mcp/application';
export const APPLICATION_RUN_TOKEN_ENV = 'ORQESTRIA_APPLICATION_RUN_TOKEN';
export interface ApplicationContext extends PublishAuthorityContext {
  readonly binding: Readonly<NonNullable<PublishRunScope['publish']>>;
  /** Application-domain sibling tools granted at composition; not a census of later Catalog/Browser tools. */
  readonly handoffs: readonly { server: string; tools: readonly string[] }[];
}
export interface ApplicationOperationContext {
  readonly authority: ApplicationContext;
  /** Call immediately before effects and after awaited preparation; broker also checks after every result. */
  assertCurrent(): void;
  assertReadableWorkItem(id: string): ReturnType<typeof assertReadableWorkItem>;
  visibleWorkItemIds(): Set<string>;
}
export interface ApplicationOperation<T = unknown> {
  name: string; description: string; schema: z.ZodType<T>; readOnly: boolean;
  /** Explicit repeatable-read contract: local receipts/caches are allowed, externally meaningful actions are not. Missing means unknown. */
  readOnlyEffect?: boolean;
  available?(context: ApplicationContext): boolean;
  enabled?(): boolean;
  execute(input: T, context: ApplicationOperationContext): object | Promise<object>;
}
/** Type erasure stays inside this adapter: parsing and execute always use the same schema. */
export function applicationOperation<T>(operation: ApplicationOperation<T>): ApplicationOperation {
  return { ...operation, execute: (input, context) => operation.execute(input as T, context) };
}
export interface ApplicationAgentDeps {
  db: Db; agents(): AgentRegistry; workItems(): WorkItemReader;
  skills?(): Pick<SkillRegistry, 'listTeamSkills'>;
  mcp?(): Pick<McpService, 'agentToolInventory'>;
  load?(): Pick<SystemLoadMonitor, 'status'>;
  monitor?(): Pick<ProviderMonitor, 'status'>;
  providers?(): Pick<ProviderHealthService, 'cached'>;
  operations?: readonly ApplicationOperation[];
  assertEnabled?(): void;
}
interface Session { lease: PublishAuthorityLease; context: ApplicationContext; expires: number; agentProvider: string | null; release(): void }
const unauthorized = () => new DomainError('unauthorized', m.srv_core_unauthorized());
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
export class ApplicationAgentBroker {
  private readonly sessions = new Map<string, Session>();
  private readonly authority: PublishAgentAuthority;
  private readonly d: ApplicationAgentDeps;
  private readonly operations = new Map<string, ApplicationOperation>();
  private port: number | null = null;
  constructor(deps: ApplicationAgentDeps) {
    this.d = deps; this.authority = new PublishAgentAuthority(deps.db);
    const add = <T>(op: ApplicationOperation<T>) => this.register(applicationOperation(op));
    add({ name: 'list_application_capabilities', description: 'Discover live scoped application operations, application-domain handoffs, unavailable dependencies and owner-only boundaries. Handoffs are not a complete MCP inventory; Catalog and Browser tools are advertised separately. Metadata never grants permission.', schema: z.object({}).strict(), readOnly: true, readOnlyEffect: true,
      execute: (_, ctx) => ({ capabilities: [...this.operations.values()].map(op => ({ name: op.name, readOnly: op.readOnly, availability: !this.advertised(op) ? 'unavailable' : this.allowed(op, ctx.authority) ? 'available' : 'forbidden' })),
        handoffs: ctx.authority.handoffs,
        ownerOnly: ['agent_activation', 'provider_configuration', 'integration_credentials', 'git_commit_merge_push', 'security_source_configuration', 'security_sync', 'security_finding_actions', 'proposal_apply'] }) });
    add({ name: 'list_project_agents', description: 'List project team metadata, including inactive members. Listing does not authorize activation. Follow nextOffset with snapshotHash.', schema: listPageSchema, readOnly: true, readOnlyEffect: true,
      execute: (input, ctx) => listPage(this.agents(ctx.authority.projectId), input, { projectId: ctx.authority.projectId, operation: 'list_project_agents' }) });
    add({ name: 'get_project_agent', description: 'Read one project teammate, permitted skill and integration metadata and visible running work. Never returns skill content, configuration or credentials.', schema: z.object({ agentId: z.string().min(1).max(200), ...listPageSchema.shape }).strict(), readOnly: true, readOnlyEffect: true,
      execute: (input, ctx) => this.agent(input, ctx) });
    add({ name: 'read_system_status', description: 'Read measured machine load and anonymous concurrency aggregates. Missing measurements remain unknown.', schema: z.object({}).strict(), readOnly: true, readOnlyEffect: true, enabled: () => Boolean(this.d.load),
      execute: () => systemObservation(this.d.load!().status(), this.d.monitor?.().status() ?? []) });
    add({ name: 'read_provider_status', description: 'Read cached provider health, hold and concurrency state and measured quota windows. Does not probe providers; unknown remaining tokens stay null.', schema: z.object({}).strict(), readOnly: true, readOnlyEffect: true, enabled: () => Boolean(this.d.monitor || this.d.providers),
      execute: () => providerObservations(this.d.monitor?.().status() ?? [], PROVIDERS.flatMap(id => this.d.providers?.().cached(id) ?? [])) });
    for (const operation of deps.operations ?? []) this.register(operation);
  }
  /** Host startup composition only: freeze the tool surface before any token can be issued. */
  register(operation: ApplicationOperation): void {
    if (this.port !== null || this.operations.has(operation.name)) throw new DomainError('conflict', m.srv_application_registration_conflict());
    this.operations.set(operation.name, operation);
  }
  listening(port: number): void { this.port = port; }
  availableFor(provider: ProviderId): boolean { return this.port !== null && PROVIDERS.includes(provider); }
  close(): void { for (const session of [...this.sessions.values()]) session.release(); this.port = null; }
  private enabled(op: ApplicationOperation): boolean { return (op.readOnly || Boolean(this.d.assertEnabled)) && (op.enabled?.() ?? true); }
  private advertised(op: ApplicationOperation): boolean {
    if (!this.enabled(op)) return false;
    if (op.readOnly) return true;
    try { this.d.assertEnabled!(); return true; }
    catch { return false; }
  }
  private canWrite(context: ApplicationContext): boolean {
    return context.binding.kind === 'chat'
      ? this.authority.isPrimaryHumanReply(context, context.binding)
      : context.externalOperations && context.binding.role === 'lead' && context.mode === 'workspace_write';
  }
  private allowed(op: ApplicationOperation, context: ApplicationContext): boolean {
    // A write MUST supply an explicit host policy; broad externalOperations alone is not a grant.
    return (op.readOnly || Boolean(op.available) && this.canWrite(context)) && (op.available?.(context) ?? true);
  }
  private tools(context: ApplicationContext) {
    return [...this.operations.values()].filter(op => this.advertised(op) && this.allowed(op, context)).map(op => ({ name: op.name, description: op.description, inputSchema: toolInputSchema(op.schema, { io: 'input' }), annotations: { readOnlyHint: op.readOnly, destructiveHint: false, openWorldHint: false } }));
  }
  runAccess(agent: Agent, projectId: string, cwd: string, scope: PublishRunScope, handoffs: readonly { server: string; tools: readonly string[] }[] = []): (RoadmapRunAccess & { scopedExternalOperations: boolean }) | null {
    if (!this.availableFor(agent.provider)) return null;
    if (scope.publish?.kind === 'task' && scope.publish.executionId === undefined) {
      const binding = scope.publish;
      // Pin an already-running host execution immediately; normal preparation has no admitted execution yet.
      scope = { ...scope, publish: { ...binding, executionId: this.authority.currentTaskExecution(agent, projectId, binding, scope.mode) } };
    }
    const lease = this.authority.bind(agent, projectId, scope); if (!lease) return null;
    const context: ApplicationContext = Object.freeze({ ...lease.context, binding: Object.freeze({ ...scope.publish! }), handoffs: Object.freeze(handoffs.map(entry => Object.freeze({ server: entry.server, tools: Object.freeze([...entry.tools]) }))) });
    for (const session of [...this.sessions.values()]) if (session.expires <= Date.now()) session.release();
    const token = randomBytes(32).toString('base64url'), signal = scope.publish!.signal;
    const release = () => { this.sessions.delete(token); signal.removeEventListener('abort', release); lease.release(); };
    const stored = this.d.db.prepare('SELECT provider FROM agents WHERE id = ? AND deleted_at IS NULL').get(agent.id) as { provider: string } | undefined;
    this.sessions.set(token, { lease, context, expires: Date.now() + 6 * 60 * 60 * 1000, agentProvider: stored?.provider ?? null, release });
    signal.addEventListener('abort', release, { once: true });
    const definitions = this.tools(context), tools = definitions.map(tool => tool.name);
    const readOnlyTools = [...this.operations.values()].filter(op => op.readOnlyEffect === true && op.readOnly && tools.includes(op.name)).map(op => op.name);
    const url = `http://127.0.0.1:${this.port}${APPLICATION_MCP_PATH}`;
    const bindExecution = scope.publish!.kind === 'task' ? (executionId: string): RoadmapRunAccess => {
      release();
      const actual = this.d.db.prepare('SELECT provider FROM agents WHERE id = ? AND deleted_at IS NULL').get(agent.id) as { provider: string } | undefined;
      if (!executionId || scope.publish!.kind !== 'task' || (actual?.provider ?? null) !== (stored?.provider ?? null)) throw unauthorized();
      const next = this.runAccess(agent, projectId, cwd, { ...scope, publish: { ...scope.publish!, executionId } }, handoffs);
      if (!next) throw unauthorized();
      return next;
    } : undefined;
    // Native isolation must cover writes that could become available if power changes during the grant.
    const scopedExternalOperations = scope.mode === 'read_only' && [...this.operations.values()].some(op => !op.readOnly && this.enabled(op) && this.allowed(op, context));
    return { ...(bindExecution ? { bindExecution } : {}), server: { name: APPLICATION_MCP_NAME, builtin: true, tools, readOnlyTools, instruction: 'Use application operations within their listed scope. Follow pagination and report unavailable or unknown data accurately. A pending proposal is not an applied change. Discovery and team metadata do not authorize activation or owner actions.' },
      claude: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } },
      codex: { define: { [APPLICATION_MCP_NAME]: { url, bearerTokenEnvVar: APPLICATION_RUN_TOKEN_ENV, approveTools: tools } }, env: { [APPLICATION_RUN_TOKEN_ENV]: token } },
      antigravity: { servers: { [APPLICATION_MCP_NAME]: { definition: { serverUrl: url, headers: { Authorization: `Bearer ${token}` } }, tools } } }, scopedExternalOperations, release };
  }
  private session(token: string): Session {
    const session = this.sessions.get(token);
    if (!session || session.expires <= Date.now() || !session.lease.valid()) { session?.release(); throw unauthorized(); }
    const stored = this.d.db.prepare('SELECT provider FROM agents WHERE id = ? AND deleted_at IS NULL').get(session.context.agentId) as { provider: string } | undefined;
    if (session.agentProvider !== (stored?.provider ?? null)) { session.release(); throw unauthorized(); }
    return session;
  }
  contextFor(token: string): ApplicationContext | null { try { return this.session(token).context; } catch { return null; } }
  private agents(projectId: string) {
    return this.d.agents().projectAgents(projectId).map(a => ({ id: a.id, name: a.name, role: a.role, provider: a.provider, model: a.preferredModel, active: a.active, activeInProject: a.activeInProject })).sort((a, b) => a.id.localeCompare(b.id));
  }
  private agent(input: { agentId: string; offset?: number; limit?: number; snapshotHash?: string }, ctx: ApplicationOperationContext) {
    const projectId = ctx.authority.projectId, agent = this.agents(projectId).find(a => a.id === input.agentId);
    if (!agent) throw new DomainError('not_found', m.srv_chat_agent_not_found());
    const visible = ctx.visibleWorkItemIds();
    const work = (this.d.db.prepare("SELECT e.id,e.run_id AS runId,r.work_item_id AS workItemId,e.role,e.state,e.started_at AS startedAt FROM executions e JOIN runs r ON r.id=e.run_id WHERE e.project_id=? AND r.project_id=? AND e.agent_id=? AND e.state='running' ORDER BY e.started_at,e.id").all(projectId, projectId, agent.id) as Array<{ id: string; runId: string; workItemId: string; role: string; state: string; startedAt: string }>).filter(row => visible.has(row.workItemId));
    const skills = []; let offset: number | null = 0;
    if (agent.activeInProject && this.d.skills) while (offset !== null) {
      const page = this.d.skills().listTeamSkills(projectId, [agent.id], { offset, limit: 50 });
      skills.push(...page.skills.map(skill => ({ id: skill.id, name: skill.name, description: skill.description, contentHash: skill.contentHash, phases: skill.phasesByAgent[agent.id] })));
      offset = page.nextOffset;
    }
    const integrations = this.d.mcp?.().agentToolInventory(projectId, agent.id, ctx.authority.owner.type === 'chat_reply' ? 'chat' : 'task').integrations ?? [];
    const rows = [...skills.map(value => ({ kind: 'skill' as const, ...value })), ...integrations.map(value => ({ kind: 'mcp' as const, name: value.name, tools: value.tools, mode: value.mode, available: value.available })), ...work.map(value => ({ kind: 'execution' as const, ...value }))];
    const { agentId: _, ...page } = input;
    return { agent, details: listPage(rows, page, { projectId, agentId: agent.id, owner: ctx.authority.owner }), metadataAvailability: { skills: Boolean(this.d.skills), mcp: Boolean(this.d.mcp) } };
  }
  private async call(token: string, name: string, args: unknown): Promise<object> {
    const { context } = this.session(token), op = this.operations.get(name);
    if (!op || !this.enabled(op)) throw new DomainError('not_found', m.srv_mcp_internal_unknown_tool({ name }));
    if (!this.allowed(op, context)) throw new DomainError('forbidden', m.srv_work_status_read_only());
    const input = op.schema.safeParse(args ?? {}); if (!input.success) throw new DomainError('validation_error', m.srv_core_invalid_json());
    const assertCurrent = () => {
      this.session(token);
      if (!op.readOnly) {
        if (!this.allowed(op, context)) throw new DomainError('forbidden', m.srv_work_status_read_only());
        this.d.assertEnabled!();
      }
    };
    assertCurrent();
    const result = await op.execute(input.data, { authority: context, assertCurrent,
      assertReadableWorkItem: id => { assertCurrent(); return assertReadableWorkItem(this.d.workItems(), context, id); },
      visibleWorkItemIds: () => { assertCurrent(); return visibleWorkItemIds(this.d.workItems(), context); } });
    assertCurrent(); return result;
  }
  async handle(token: string, body: unknown): Promise<JsonRpcResponse | null> {
    const { context } = this.session(token);
    if (!record(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }; // i18n-ignore: protocol
    const id = typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null;
    if (body.id === undefined && body.method.startsWith('notifications/')) return null;
    const params = record(body.params) ? body.params : {};
    if (body.method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(String(params.protocolVersion)) ? params.protocolVersion : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: APPLICATION_MCP_NAME, version: '1.0.0' } } };
    if (body.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (body.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: this.tools(context) } };
    if (body.method === 'tools/call') {
      try {
        const result = await this.call(token, typeof params.name === 'string' ? params.name : '', params.arguments);
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result } };
      } catch (error) {
        if (error instanceof DomainError && error.code === 'unauthorized') throw error;
        return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: error instanceof DomainError ? error.message : m.srv_application_failed() }] } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }; // i18n-ignore: protocol
  }
}
