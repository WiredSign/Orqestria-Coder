/** Run-scoped Roadmap MCP. No owner credential or caller-supplied project/run authority enters a tool. */
import { toolInputSchema } from '../mcpSchema.ts';
import { designAgentTools, callDesignTool, isDesignTool } from '../moodboard/agentTools.ts';
import type { MoodboardStore } from '../moodboard/store.ts';
import { designChatActionSchema, designChatInstructions, type DesignChatAction } from '../moodboard/chatActions.ts';
import type { DesignUserAuthorization, MoodboardReference } from '../moodboard/types.ts';
import type { ReferencePicture } from '../moodboard/pagePicture.ts';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { m } from '@orqestria/i18n';
import type { ProviderId } from '@orqestria/providers';
import type { Agent } from '../agents.ts';
import type { Db } from '../db.ts';
import type { WorkItem } from '../workItems.ts';
import { DomainError } from '../errors.ts';
import type { RunMcp } from '../execution/backend.ts';
import type { ImageRunScope } from '../images/service.ts';
import type { JsonRpcResponse } from '../internalMcp.ts';
import type { AssignedServer } from '../mcp.ts';
import type { AntigravityRunServer } from '../publish/ssh/agyDefinitions.ts';
import { roadmapClassificationSchema, type RoadmapClassificationService } from './classification.ts';
import { stageInputSchema, type RoadmapMaintenance } from './maintenance.ts';
import type { RoadmapStore } from './store.ts';
import { taskFollowupTool } from '../taskFollowups.ts';
import { environmentStatusInput, environmentStatusTool, prepareEnvironmentTool } from '../environment/agentTools.ts';
import { launchStatusInput, launchStatusTool, tryLaunchTool } from '../launch/agentTry.ts';
import type { KnowledgeStore } from '../knowledge.ts';
import { agentKnowledgeMetadata, decisionReadSchema, knowledgeAgentTools, knowledgeReadSchema, knowledgeSearchSchema, knowledgeManifestSchema, knowledgeManifestTool } from '../knowledgeTools.ts';

export const ROADMAP_MCP_NAME = 'orqestria_roadmap';
export const ROADMAP_MCP_PATH = '/api/mcp/roadmap';
export const ROADMAP_RUN_TOKEN_ENV = 'ORQESTRIA_ROADMAP_RUN_TOKEN';
export interface RoadmapRunBinding { runId: string; attemptId: string; role: 'lead' | 'reviewer'; taskFingerprint: string; signal?: AbortSignal }
/** Exactly the task snapshot used to build this execution's prompt, before asynchronous preparation. */
export function roadmapTaskFingerprint(item: Pick<WorkItem, 'projectId' | 'parentId' | 'type' | 'title' | 'description' | 'acceptance'>): string {
  return createHash('sha256').update(JSON.stringify([item.projectId, item.parentId, item.type, item.title, item.description, item.acceptance])).digest('hex');
}
export interface RoadmapRunScope extends ImageRunScope {
  roadmap?: RoadmapRunBinding;
  designChat?: { primary: boolean; signal?: AbortSignal };
  roadmapChat?: { isCurrent: () => boolean; signal?: AbortSignal };
  knowledgeChat?: { isCurrent: () => boolean; signal?: AbortSignal };
}
export interface RoadmapAgentContext {
  readonly projectId: string; readonly workItemId: string; readonly runId: string; readonly attemptId: string;
  readonly agentId: string; readonly provider: ProviderId; readonly role: 'lead' | 'reviewer'; readonly mode: ImageRunScope['mode'];
}
interface RoadmapChatContext {
  readonly kind: 'chat'; readonly projectId: string; readonly conversationId: string; readonly messageId: string;
  readonly agentId: string; readonly provider: ProviderId; readonly cortex: boolean; readonly mode: 'read_only';
  readonly knowledgeOnly?: boolean; readonly projectRoadmap?: boolean; readonly isCurrent?: () => boolean;
  readonly userMessageId: string; readonly userContentHash: string; readonly userActor: string;
}
type BrokerContext = RoadmapAgentContext | RoadmapChatContext;
const chatContext = (ctx: BrokerContext): ctx is RoadmapChatContext => 'kind' in ctx && ctx.kind === 'chat';
export interface RoadmapAgentDeps {
  db: Db; roadmap: RoadmapStore; moodboard?: MoodboardStore; referencePicture?: ReferencePicture;
  /** A run's reference, with its picture when there is one: shown in the task's conversation. */
  onReference?: (ctx: RoadmapAgentContext, reference: MoodboardReference) => void;
  knowledge?: KnowledgeStore;
  classification?: Pick<RoadmapClassificationService, 'classifyWorkItem' | 'decision'>;
  maintenance?: Pick<RoadmapMaintenance, 'stage' | 'status' | 'change'>;
  scheduleFollowup?: (ctx: RoadmapAgentContext, input: unknown) => object;
  /** The task's development environment (environment/agentTools.ts): prepare what its folder declares, and its job state. */
  environment?: { prepare: (ctx: RoadmapAgentContext, cwd: string) => object; status: (ctx: RoadmapAgentContext, jobId: string) => object };
  /** The agent's own try of Open project from its folder (launch/agentTry.ts), and its state. */
  launchTry?: { start: (ctx: RoadmapAgentContext) => object; status: (ctx: RoadmapAgentContext, tryId: string) => Promise<object> };
  now?: () => number; tokenTtlMs?: number;
}
export interface RoadmapRunAccess {
  /** Host-only per-dispatch grant rotation. Revoke the previous token and bind the supplied execution row. */
  bindExecution?(executionId: string): RoadmapRunAccess;
  server: AssignedServer; claude: Record<string, unknown>; codex: Pick<RunMcp, 'define' | 'env'>;
  antigravity: { servers: Record<string, AntigravityRunServer> }; release: () => void;
}
interface Session { cwd: string; ctx: BrokerContext; taskFingerprint?: string; expires: number; signal?: AbortSignal; executionId: string | null; release: () => void }
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = () => new DomainError('validation_error', m.srv_roadmap_agent_invalid());
const unauthorized = () => new DomainError('unauthorized', m.srv_roadmap_agent_unauthorized());
const readSchema = z.object({ query: z.string().trim().max(400).optional(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(100).optional(), expectedVersion: z.number().int().min(0).optional() }).strict();
const itemSchema = z.object({ itemId: z.string().min(1).max(200) }).strict();
const statusSchema = z.object({ changeId: z.string().min(1).max(200).optional() }).strict();
function parse<T>(schema: z.ZodType<T>, input: unknown): T { const result = schema.safeParse(input); if (!result.success) throw invalid(); return result.data; }

const tool = (name: string, description: string, schema: z.ZodType, readOnly: boolean) => ({ name, description, inputSchema: toolInputSchema(schema), readOnlyEffect: readOnly, annotations: { readOnlyHint: readOnly, destructiveHint: false } });
function roadmapReadTools(chat = false) {
  return [
    tool('read_roadmap', 'Read or search this project’s complete Roadmap, including descriptions and criteria. Page using offset/limit and expectedVersion. The project is bound to this run.', readSchema, true),
    tool('get_roadmap_item', 'Read one live Roadmap item, its acceptance criteria and immediate children in this project.', itemSchema, true),
    tool('roadmap_change_status', chat ? 'Read a staged Roadmap change by changeId in this project. A staged change is not applied until successful integration.' : 'Read this work item’s classification and the staged Roadmap changes for this run. Use changeId to inspect a referenced change/conflict in this same project before proposing its reviewed repair. A staged change is not applied until successful integration.', statusSchema, true),
  ];
}

/** Schemas and instructions are model input; runtime refusals are localized. */
export function roadmapAgentTools(ctx: Pick<RoadmapAgentContext, 'mode' | 'role'>, design = false) {
  const tools = roadmapReadTools();
  if (ctx.role === 'lead') tools.push(tool('classify_roadmap_work_item', 'Classify this task: link existing parts, create a missing part with acceptance criteria under its proper parent, or explain why it is not product work. Read/search first to avoid duplicate parts. Cannot classify a different task.', roadmapClassificationSchema, false));
  if (ctx.role === 'lead' && ctx.mode === 'workspace_write') tools.push(tool('stage_roadmap_changes', 'Declare the actual additions, edits, moves or removals implemented by this task. Changes are staged against expectedVersion and applied after successful merge, never directly by this tool. Use stable requestId for retries; reuse with different content is rejected. Source paths must support each change; an empty changes array needs a reason.', stageInputSchema, false));
  if (design) tools.push(...designAgentTools(ctx));
  return tools;
}

export class RoadmapAgentBroker {
  private readonly sessions = new Map<string, Session>();
  private port: number | null = null;
  private readonly d: RoadmapAgentDeps;
  constructor(deps: RoadmapAgentDeps) { this.d = deps; }
  private now(): number { return this.d.now?.() ?? Date.now(); }
  listening(port: number): void { if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid(); this.port = port; }
  availableFor(provider: ProviderId): boolean { return this.port !== null && ['codex', 'claude-code', 'antigravity'].includes(provider); }
  close(): void { for (const session of [...this.sessions.values()]) session.release(); this.port = null; }

  runAccess(agent: Agent, projectId: string, cwd: string, scope: RoadmapRunScope): RoadmapRunAccess | null {
    if (!this.availableFor(agent.provider)) return null;
    let ctx: BrokerContext; let signal: AbortSignal | undefined; let taskFingerprint: string | undefined;
    if (scope.owner.type === 'work_item' && scope.roadmap) {
      const binding = scope.roadmap;
      if (!['read_only', 'workspace_write'].includes(scope.mode) || !['lead', 'reviewer'].includes(binding.role)) return null;
      ctx = Object.freeze({ projectId, workItemId: scope.owner.workItemId, runId: binding.runId, attemptId: binding.attemptId, agentId: agent.id, provider: agent.provider, role: binding.role, mode: scope.mode });
      const fingerprint = this.taskFingerprint(ctx); if (!fingerprint || fingerprint !== binding.taskFingerprint) return null;
      taskFingerprint = fingerprint; signal = binding.signal;
    } else if (scope.owner.type === 'chat_reply' && scope.knowledgeChat && scope.mode === 'read_only' && this.d.knowledge) {
      ctx = Object.freeze({ kind: 'chat', projectId, conversationId: scope.owner.conversationId, messageId: scope.owner.messageId, agentId: agent.id, provider: agent.provider, cortex: agent.system === 'cortex', mode: 'read_only', knowledgeOnly: true, isCurrent: scope.knowledgeChat.isCurrent, userMessageId: '', userContentHash: '', userActor: '' });
      signal = scope.knowledgeChat.signal;
    } else if (scope.owner.type === 'chat_reply' && scope.mode === 'read_only' && !scope.knowledgeChat) {
      const { conversationId, messageId } = scope.owner;
      const source = scope.designChat?.primary && this.d.moodboard ? this.chatSource(conversationId, messageId) : undefined;
      const design = source && { userMessageId: source.id, userContentHash: createHash('sha256').update(source.content).digest('hex'), userActor: source.author };
      if (!design && !scope.roadmapChat) return null;
      ctx = Object.freeze({ kind: 'chat', projectId, conversationId, messageId, agentId: agent.id, provider: agent.provider, cortex: agent.system === 'cortex', mode: 'read_only',
        projectRoadmap: Boolean(scope.roadmapChat), ...(design ?? { isCurrent: scope.roadmapChat!.isCurrent, userMessageId: '', userContentHash: '', userActor: '' }) });
      signal = design ? scope.designChat?.signal : scope.roadmapChat?.signal;
    } else return null;
    if (signal?.aborted || !this.active(ctx, false)) return null;
    for (const old of [...this.sessions.values()]) if (old.expires <= this.now() || (chatContext(ctx) && chatContext(old.ctx) && old.ctx.projectId === ctx.projectId && old.ctx.conversationId === ctx.conversationId && old.ctx.messageId === ctx.messageId)) old.release();
    const token = randomBytes(32).toString('base64url');
    const release = () => { this.sessions.delete(token); signal?.removeEventListener('abort', release); };
    this.sessions.set(token, { cwd, ctx, taskFingerprint, expires: this.now() + (this.d.tokenTtlMs ?? 6 * 60 * 60 * 1000), signal, executionId: null, release });
    signal?.addEventListener('abort', release, { once: true });
    const url = `http://127.0.0.1:${this.port}${ROADMAP_MCP_PATH}`;
    const definitions = this.tools(ctx);
    const tools = definitions.map(tool => tool.name);
    // Native readOnlyHint may only promise an unchanged source folder (try_launch). Recovery needs an explicit effect contract.
    const readOnlyTools = definitions.filter(tool => 'readOnlyEffect' in tool && tool.readOnlyEffect === true).map(tool => tool.name);
    return {
      server: { name: ROADMAP_MCP_NAME, builtin: true, tools, readOnlyTools, instruction: chatContext(ctx) ? ctx.knowledgeOnly ? 'Exact source/decision reads only; no mutation authority.' : [
        ...(ctx.projectRoadmap ? ['Use the project Roadmap read tools for current plan details. Follow nextOffset with expectedVersion.'] : []),
        ...(ctx.userMessageId ? [designChatInstructions(ctx.userMessageId)] : []),
      ].join(' ') : ['Use this project- and run-scoped Roadmap before making changes. Read/search the plan and make sure this work item is classified in its correct part; create a missing part only for this authorized task. Before finishing implementation, stage the actual additions, updates, moves and removals, or explicitly record no Roadmap change with a reason. Use source paths and acceptance criteria. Staging does not prove implementation or mark anything verified. Never bypass a refusal or request the owner API token.',
        ...(tools.includes(prepareEnvironmentTool.name) ? ['This server also prepares the development tools your folder\'s launch recipe declares (prepare_environment): use it instead of installing tools by hand.'] : []),
        ...(tools.includes(tryLaunchTool.name) ? ['It starts the project the way Open project does, from a copy of your folder (try_launch), to check that it answers: use it instead of starting the app by hand.'] : [])].join(' ') }, // i18n-ignore: model input
      claude: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } }, // i18n-ignore: HTTP header
      codex: { define: { [ROADMAP_MCP_NAME]: { url, bearerTokenEnvVar: ROADMAP_RUN_TOKEN_ENV, approveTools: tools } }, env: { [ROADMAP_RUN_TOKEN_ENV]: token } },
      antigravity: { servers: { [ROADMAP_MCP_NAME]: { definition: { serverUrl: url, headers: { Authorization: `Bearer ${token}` } }, tools } } }, // i18n-ignore: HTTP header
      release,
    };
  }

  /** Authority is checked against current database state, not merely the token’s creation time. */
  private tools(ctx: BrokerContext) {
    return [...(this.d.knowledge ? knowledgeAgentTools : []), ...(chatContext(ctx) ? ctx.knowledgeOnly ? [] : [
      ...(ctx.projectRoadmap ? roadmapReadTools(true) : []),
      ...(ctx.userMessageId ? designAgentTools({ role: 'reviewer', mode: 'read_only' }) : []),
    ] : [
      ...(this.d.knowledge ? [knowledgeManifestTool] : []),
      ...roadmapAgentTools(ctx, Boolean(this.d.moodboard)),
      ...(ctx.role === 'lead' && this.d.scheduleFollowup ? [taskFollowupTool] : []),
      ...(this.d.environment && ctx.mode !== 'read_only' ? [prepareEnvironmentTool, environmentStatusTool] : []),
      // A try runs in a copy and changes nothing in the folder: a reviewer can check the work with it too.
      ...(this.d.launchTry ? [tryLaunchTool, launchStatusTool] : []),
    ])];
  }
  private chatSource(conversationId: string, messageId: string): { id: string; content: string; author: string } | undefined {
    return this.d.db.prepare(`SELECT id,content,author FROM chat_messages WHERE conversation_id=? AND role='user' AND kind='message' AND status='done'
      AND agent_id IS NULL AND invited_by IS NULL AND round IS NULL AND task_id IS NULL
      AND rowid<(SELECT rowid FROM chat_messages WHERE id=? AND conversation_id=?)
      AND id=(SELECT latest.id FROM chat_messages latest WHERE latest.conversation_id=? AND latest.role='user' AND latest.kind='message'
        AND NOT EXISTS (SELECT 1 FROM chat_messages q WHERE q.conversation_id=latest.conversation_id AND json_extract(q.wait_job,'$.queued')=1 AND json_extract(q.wait_job,'$.humanUserMessageId')=latest.id)
        ORDER BY latest.created_at DESC,latest.rowid DESC LIMIT 1)
      ORDER BY created_at DESC,rowid DESC LIMIT 1`)
      .get(conversationId, messageId, conversationId, conversationId) as { id: string; content: string; author: string } | undefined;
  }
  private active(ctx: BrokerContext, requireProvider = true): boolean {
    if (!this.d.db.isOpen) return false;
    if (chatContext(ctx)) {
      if (!ctx.userMessageId) {
        if (!ctx.isCurrent?.()) return false;
        const row = this.d.db.prepare(`SELECT m.agent_id,m.author,m.provider,g.active,g.system,p.settings FROM chat_messages m
          JOIN chat_conversations c ON c.id=m.conversation_id JOIN projects p ON p.id=c.project_id LEFT JOIN agents g ON g.id=m.agent_id
          WHERE m.id=? AND c.id=? AND c.project_id=? AND p.status='active' AND m.role='assistant' AND m.status='running'`).get(ctx.messageId,ctx.conversationId,ctx.projectId) as {agent_id:string|null;author:string;provider:string;active:number|null;system:string|null;settings:string} | undefined;
        if (!row || (requireProvider && row.provider !== ctx.provider) || (row.agent_id !== ctx.agentId && !(row.agent_id === null && ctx.cortex && row.author === 'Cortex')) || (row.agent_id && row.active !== 1)) return false;
        try { return !!row.system || !(JSON.parse(row.settings) as {inactiveAgentIds?:string[]}).inactiveAgentIds?.includes(ctx.agentId); } catch { return false; }
      }
      const row = this.d.db.prepare(`SELECT m.agent_id,m.author,m.provider,c.agent_id AS conversation_agent,g.active,g.system,p.settings FROM chat_messages m
        JOIN chat_conversations c ON c.id=m.conversation_id JOIN projects p ON p.id=c.project_id LEFT JOIN agents g ON g.id=m.agent_id
        WHERE m.id=? AND c.id=? AND c.project_id=? AND p.status='active' AND m.role='assistant' AND m.kind='message' AND m.status='running'
        AND m.invited_by IS NULL AND m.round IS NULL AND m.task_id IS NULL`).get(ctx.messageId,ctx.conversationId,ctx.projectId) as {agent_id:string|null;author:string;provider:string;conversation_agent:string|null;active:number|null;system:string|null;settings:string} | undefined;
      if (!row || (requireProvider && row.provider !== ctx.provider) || row.conversation_agent !== row.agent_id
        || (row.agent_id !== ctx.agentId && !(row.agent_id === null && ctx.cortex && row.author === 'Cortex')) || (row.agent_id && row.active !== 1)) return false;
      try {
        const inactive = (JSON.parse(row.settings) as {inactiveAgentIds?:string[]}).inactiveAgentIds;
        if (!row.system && inactive?.includes(ctx.agentId)) return false;
        const source = this.chatSource(ctx.conversationId,ctx.messageId);
        return !!source && source.id === ctx.userMessageId && source.author === ctx.userActor && createHash('sha256').update(source.content).digest('hex') === ctx.userContentHash;
      } catch { return false; }
    }
    const row = this.d.db.prepare(`SELECT r.phases, r.current_phase_index, a.phase, a.lead_agent_id, a.reviewer_agent_ids, p.settings, g.system
      FROM runs r JOIN phase_attempts a ON a.run_id = r.id JOIN work_items w ON w.id = r.work_item_id
      JOIN projects p ON p.id = r.project_id JOIN agents g ON g.id = ?
      WHERE r.id = ? AND a.id = ? AND r.project_id = ? AND r.work_item_id = ? AND w.project_id = r.project_id
        AND r.state = 'active' AND p.status = 'active' AND g.active = 1 AND w.archived_at IS NULL AND w.deleted_at IS NULL
        AND w.state NOT IN ('cancelled', 'done') AND a.state IN ('preparing', 'executing', 'reviewing')
        AND a.attempt = (SELECT MAX(newer.attempt) FROM phase_attempts newer WHERE newer.run_id = r.id AND newer.phase = a.phase)`)
      .get(ctx.agentId, ctx.runId, ctx.attemptId, ctx.projectId, ctx.workItemId) as { phases: string; current_phase_index: number; phase: string; lead_agent_id: string | null; reviewer_agent_ids: string; settings: string; system: string | null } | undefined;
    if (!row) return false;
    try {
      const settings = JSON.parse(row.settings) as { inactiveAgentIds?: unknown };
      if (!row.system && Array.isArray(settings.inactiveAgentIds) && settings.inactiveAgentIds.includes(ctx.agentId)) return false;
      const phases: unknown = JSON.parse(row.phases); const reviewers: unknown = JSON.parse(row.reviewer_agent_ids);
      return Array.isArray(phases) && phases[row.current_phase_index] === row.phase
        && (ctx.role === 'lead' ? row.lead_agent_id === ctx.agentId : Array.isArray(reviewers) && reviewers.includes(ctx.agentId) && ctx.mode === 'read_only');
    } catch { return false; }
  }
  private taskFingerprint(ctx: RoadmapAgentContext): string | null {
    const task = this.d.db.prepare('SELECT project_id AS projectId, parent_id AS parentId, type, title, description, acceptance FROM work_items WHERE id = ? AND project_id = ?').get(ctx.workItemId, ctx.projectId) as (Pick<WorkItem, 'projectId' | 'parentId' | 'type' | 'title' | 'description'> & { acceptance: string }) | undefined;
    return task ? roadmapTaskFingerprint({ ...task, acceptance: JSON.parse(task.acceptance) as string[] }) : null;
  }
  private valid(session: Session, requireExecution: boolean): boolean {
    if (session.expires <= this.now() || session.signal?.aborted || !this.active(session.ctx,requireExecution) || (!chatContext(session.ctx) && this.taskFingerprint(session.ctx) !== session.taskFingerprint)) { session.release(); return false; }
    if (!requireExecution || chatContext(session.ctx)) return true;
    const ctx = session.ctx;
    const row = this.d.db.prepare(`SELECT id FROM executions WHERE project_id = ? AND run_id = ? AND attempt_id = ? AND agent_id = ?
      AND role = ? AND provider = ? AND (mode = ? OR (role = 'reviewer' AND ? = 'read_only')) AND state = 'running' ORDER BY started_at DESC, rowid DESC LIMIT 1`)
      // A reviewer writes files in the task folder (orchestrator reviewerWrites); its tools keep a reading run's authority.
      .get(ctx.projectId, ctx.runId, ctx.attemptId, ctx.agentId, ctx.role, ctx.provider, ctx.mode, ctx.mode) as { id: string } | undefined;
    if (!row || (session.executionId !== null && session.executionId !== row.id)) { session.release(); return false; }
    session.executionId = row.id; return true;
  }
  contextFor(token: string): BrokerContext | null { const session = this.sessions.get(token); return session && this.valid(session, true) ? session.ctx : null; }
  private session(ctx: BrokerContext): Session {
    const session = [...this.sessions.values()].find(value => value.ctx === ctx);
    if (!session || !this.valid(session, true)) throw unauthorized();
    return session;
  }
  async call(ctx: BrokerContext, name: string, input: unknown): Promise<object> {
    this.session(ctx);
    if (!record(input) || JSON.stringify(input).length > 256_000) throw invalid();
    if (name === 'read_knowledge_manifest' && this.d.knowledge && !chatContext(ctx)) {
      const args = parse(knowledgeManifestSchema, input); return this.d.knowledge.readManifestPage(ctx.attemptId, args.offset, args.limit);
    }
    if (name === 'search_knowledge' && this.d.knowledge) {
      const result = this.d.knowledge.searchKnowledge(ctx.projectId, parse(knowledgeSearchSchema, input));
      return { ...result, items: result.items.map(item => ({ ...item, metadata: agentKnowledgeMetadata(item.metadata) })) };
    }
    if (name === 'read_decision' && this.d.knowledge) {
      const args = parse(decisionReadSchema, input), decision = this.d.knowledge.decisions.get(ctx.projectId, args.decisionId, args.version);
      const { choice, why, ...record } = decision;
      const full = JSON.stringify({ choice, why }), offset = args.offset ?? 0, limit = args.limit ?? 12000;
      if (offset > full.length) throw invalid();
      const content = full.slice(offset, offset + limit), nextOffset = offset + content.length < full.length ? offset + content.length : null;
      const manifest = { ...record, decisionId: decision.id, offset, nextOffset, complete: offset === 0 && nextOffset === null, deliveredChars: content.length, contentHash: createHash('sha256').update(full).digest('hex') };
      if (!chatContext(ctx)) this.d.knowledge.recordRead(ctx.projectId, ctx.attemptId, { ...manifest, reason: 'decision_tool_read', agentId: ctx.agentId, role: ctx.role });
      return { ...manifest, content };
    }
    if (name === 'read_knowledge' && this.d.knowledge) {
      const args = parse(knowledgeReadSchema, input);
      const { content, metadata: sourceMetadata, ...manifest } = this.d.knowledge.readDocument(ctx.projectId, args.documentId, args);
      const metadata = agentKnowledgeMetadata(sourceMetadata);
      if (!chatContext(ctx)) this.d.knowledge.recordRead(ctx.projectId, ctx.attemptId, { ...manifest, metadata, deliveredChars: content.length, deliveredHash: createHash('sha256').update(content).digest('hex'), agentId: ctx.agentId, role: ctx.role, reason: 'tool_read' });
      return { ...manifest, metadata, content };
    }
    const canReadRoadmap = !chatContext(ctx) || ctx.projectRoadmap;
    if (canReadRoadmap && name === 'read_roadmap') {
      const args = parse(readSchema, input); const plan = this.d.roadmap.plan(ctx.projectId);
      if (args.expectedVersion !== undefined && args.expectedVersion !== plan.version) throw new DomainError('version_conflict', m.srv_roadmap_version_conflict({ current: plan.version, expected: args.expectedVersion }));
      const criteria = this.d.roadmap.criteria(ctx.projectId);
      const items = args.query
        ? this.d.roadmap.searchItems(ctx.projectId, args.query).map(({ item, criteria: itemCriteria }) => ({ ...item, criteria: itemCriteria }))
        : this.d.roadmap.items(ctx.projectId).map(item => ({ ...item, criteria: criteria.filter(criterion => criterion.itemId === item.id) }));
      const offset = args.offset ?? 0; const limit = args.limit ?? 50;
      return { plan, ...(!chatContext(ctx) ? { workItemId: ctx.workItemId } : {}), items: items.slice(offset, offset + limit), total: items.length, nextOffset: offset + limit < items.length ? offset + limit : null };
    }
    if (canReadRoadmap && name === 'get_roadmap_item') {
      const { itemId } = parse(itemSchema, input); const item = this.d.roadmap.item(ctx.projectId, itemId);
      return { item, criteria: this.d.roadmap.criteria(ctx.projectId).filter(criterion => criterion.itemId === item.id), children: this.d.roadmap.items(ctx.projectId).filter(child => child.parentId === item.id) };
    }
    if (canReadRoadmap && name === 'roadmap_change_status') {
      const args = parse(statusSchema, input);
      const task = chatContext(ctx) ? null : ctx;
      return {
        classification: task ? this.d.classification?.decision(task.workItemId) ?? null : null,
        changes: args.changeId ? this.d.maintenance?.change(ctx.projectId, args.changeId) ?? null
          : task ? this.d.maintenance?.status(task.workItemId, task.runId) ?? null : null,
      };
    }
    if (chatContext(ctx)) {
      if (!ctx.userMessageId || name !== 'read_design' || !this.d.moodboard) throw new DomainError('forbidden',m.srv_roadmap_agent_forbidden());
      const args = parse(z.object({version:z.number().int().positive().optional()}).strict(), input);
      const snapshot = this.d.moodboard.snapshot(ctx.projectId), version = args.version ?? snapshot.design?.revision.version;
      const revision = version ? snapshot.revisions.find(revision => revision.version === version) : null;
      if (version && !revision) throw new DomainError('not_found',m.srv_core_no_such_route());
      const bundle = revision ? await this.d.moodboard.bundle(ctx.projectId,revision.version) : null;
      this.session(ctx);
      return {design:revision && snapshot.design ? {...snapshot.design,document:{...snapshot.design.document,currentVersion:revision.version},revision,referenceIds:revision.referenceIds} : null,proposals:snapshot.proposals,references:snapshot.references,bundle,instructions:designChatInstructions(ctx.userMessageId)};
    }
    if (name === prepareEnvironmentTool.name || name === environmentStatusTool.name) {
      if (!this.d.environment || ctx.mode === 'read_only') throw new DomainError('forbidden', m.srv_roadmap_agent_forbidden());
      if (name === prepareEnvironmentTool.name) return this.d.environment.prepare(ctx, this.session(ctx).cwd);
      return this.d.environment.status(ctx, parse(environmentStatusInput, input).jobId);
    }
    if (name === tryLaunchTool.name || name === launchStatusTool.name) {
      if (!this.d.launchTry) throw new DomainError('forbidden', m.srv_roadmap_agent_forbidden());
      this.session(ctx);
      if (name === tryLaunchTool.name) return this.d.launchTry.start(ctx);
      return this.d.launchTry.status(ctx, parse(launchStatusInput, input).tryId);
    }
    if (name === taskFollowupTool.name) {
      if (ctx.role !== 'lead') throw new DomainError('forbidden', m.srv_roadmap_agent_forbidden());
      if (!this.d.scheduleFollowup) throw new DomainError('conflict', m.srv_roadmap_agent_unavailable());
      return this.d.scheduleFollowup(ctx, input);
    }
    if (isDesignTool(name) && this.d.moodboard) {
      const attempt = this.d.db.prepare('SELECT context_refs FROM phase_attempts WHERE id=?').get(ctx.attemptId) as { context_refs: string };
      const refs = JSON.parse(attempt.context_refs) as Array<{ canonicalKey?: string; version?: number }>;
      const pinned = refs.find(ref => ref.canonicalKey === 'project:design')?.version;
      const result = await callDesignTool(this.d.moodboard, ctx, this.session(ctx).cwd, name, input, () => { this.session(ctx); }, pinned, this.d.referencePicture);
      if (name === 'add_design_reference') this.d.onReference?.(ctx, result as MoodboardReference);
      return result;
    }
    if (name === 'classify_roadmap_work_item') {
      if (ctx.role !== 'lead') throw new DomainError('forbidden', m.srv_roadmap_agent_forbidden());
      const decision = parse(roadmapClassificationSchema, input);
      if (!this.d.classification) throw new DomainError('conflict', m.srv_roadmap_agent_unavailable());
      return this.d.classification.classifyWorkItem(ctx.workItemId, decision, `agent:${ctx.agentId}`);
    }
    if (name === 'stage_roadmap_changes') {
      if (ctx.role !== 'lead' || ctx.mode !== 'workspace_write') throw new DomainError('forbidden', m.srv_roadmap_agent_forbidden());
      const stage = parse(stageInputSchema, input);
      if (!this.d.maintenance) throw new DomainError('conflict', m.srv_roadmap_agent_unavailable());
      return this.d.maintenance.stage(ctx, stage);
    }
    throw new DomainError('not_found', m.srv_mcp_internal_unknown_tool({ name }));
  }
  async applyDesignForReply(projectId: string, conversationId: string, messageId: string, input: DesignChatAction): Promise<{message:string}> {
    const session = [...this.sessions.values()].find(value => chatContext(value.ctx) && value.ctx.projectId === projectId && value.ctx.conversationId === conversationId && value.ctx.messageId === messageId);
    if (!session || !chatContext(session.ctx) || !session.ctx.userMessageId || !this.valid(session,true) || !this.d.moodboard) throw unauthorized();
    const ctx = session.ctx, action = parse(designChatActionSchema,input), actor = `agent:${ctx.agentId}`;
    const authorization: DesignUserAuthorization = {conversationId,userMessageId:ctx.userMessageId,replyMessageId:messageId,actor:ctx.userActor};
    const requestId = `chat-design:${messageId}`;
    const store = this.d.moodboard;
    if (action.action === 'update_design' || action.action === 'propose_design_update') {
      const {action:kind,...args} = action;
      const result = kind === 'update_design' ? store.saveDesignFromChat(projectId,{...args,requestId},actor,authorization) : store.proposeDesignFromChat(projectId,{...args,requestId},actor,authorization);
      return {message:result.revision ? m.srv_moodboard_chat_saved({version:result.revision.version}) : m.srv_moodboard_chat_proposed()};
    }
    if (action.action === 'add_reference') {
      const {action:_kind,...args} = action;
      const reference = store.addReference(projectId,{...args,requestId},actor);
      return {message:m.srv_moodboard_chat_reference_added({title:reference.title})};
    }
    const {action:kind,referenceId,...args} = action;
    const reference = kind === 'delete_reference' ? store.deleteReference(projectId,referenceId,{...args,requestId},actor,authorization) : store.updateReferenceFromChat(projectId,referenceId,{...args,requestId},actor,authorization);
    return {message:kind === 'delete_reference' ? m.srv_moodboard_chat_reference_deleted({title:reference.title}) : m.srv_moodboard_chat_reference_updated({title:reference.title})};
  }
  async handle(ctx: BrokerContext, body: unknown): Promise<JsonRpcResponse | null> {
    this.session(ctx);
    if (!record(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }; // i18n-ignore: protocol text
    const id = typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null;
    if (body.id === undefined && body.method.startsWith('notifications/')) return null;
    const params = record(body.params) ? body.params : {};
    if (body.method === 'initialize') {
      const versions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
      return { jsonrpc: '2.0', id, result: { protocolVersion: versions.includes(String(params.protocolVersion)) ? params.protocolVersion : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: ROADMAP_MCP_NAME, version: '1.0.0' } } };
    }
    if (body.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (body.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: this.tools(ctx).map(tool => {
      const { readOnlyEffect: _effect, ...definition } = { readOnlyEffect: undefined as boolean | undefined, ...tool };
      return definition;
    }) } };
    if (body.method === 'tools/call') {
      try { const data = await this.call(ctx, typeof params.name === 'string' ? params.name : '', params.arguments ?? {});
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data } };
      } catch (error) { return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: error instanceof DomainError ? error.message : m.srv_roadmap_agent_failed() }] } }; }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }; // i18n-ignore: protocol text
  }
}
