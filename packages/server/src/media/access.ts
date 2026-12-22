import { randomBytes } from 'node:crypto';
import { m } from '@orqestria/i18n';
import type { ProviderId } from '@orqestria/providers';
import type { BrowserService } from '../browser/service.ts';
import type { BrowserRunContext } from '../browser/mcpServer.ts';
import { FlowController, flowToolsFor } from './flow.ts';
import type { Agent } from '../agents.ts';
import type { Db } from '../db.ts';
import type { DocumentAccess } from '../documents/service.ts';
import { DomainError } from '../errors.ts';
import type { RoadmapRunScope } from '../roadmap/agentMcp.ts';
import { MEDIA_MCP_PATH, MEDIA_NAME, MEDIA_PROMPT, MEDIA_TOKEN_ENV, mediaSchemas, mediaTools, type SpeechArguments } from './tools.ts';
export interface MediaContext {
  projectId: string; agentId: string; cwd: string; mode: 'read_only' | 'workspace_write';
  owner: { type: 'conversation' | 'work_item'; id: string }; readOnly: boolean; scopedExternalOperations?: boolean;
}
export interface MediaOperations {
  view(projectId: string): unknown;
  requestConnection(ctx: MediaContext, provider: 'gemini' | 'flow' | 'flow-music'): unknown;
  speechGenerate(ctx: MediaContext, args: SpeechArguments, options?: { signal: AbortSignal; assertActive(): void }): Promise<unknown>;
}
const denied = () => new DomainError('unauthorized', m.srv_core_unauthorized());
export class MediaAccess {
  private port: number | null = null;
  private sessions = new Map<string, { ctx: MediaContext; expires: number; abort: AbortController; flowContext?: BrowserRunContext; releaseBrowser?: () => void }>();
  private readonly d: { db: Db; service: MediaOperations; browser?: BrowserService; flow?: FlowController };
  constructor(deps: { db: Db; service: MediaOperations; browser?: BrowserService; flow?: FlowController }) { this.d = deps; }
  listening(port: number): void { this.port = port; }
  availableFor(provider: ProviderId): boolean { return this.port !== null && ['claude-code', 'codex', 'antigravity'].includes(provider); }
  close(): void { for (const token of this.sessions.keys()) this.release(token); }
  private release(token: string): void { const session = this.sessions.get(token); if (!session) return; session.abort.abort(); if (session.flowContext) this.d.flow?.release(session.flowContext.key); session.releaseBrowser?.(); this.sessions.delete(token); }
  private check(ctx: MediaContext): void {
    const project = this.d.db.prepare('SELECT status FROM projects WHERE id=?').get(ctx.projectId) as { status: string } | undefined;
    const owner = ctx.owner.type === 'work_item'
      ? this.d.db.prepare('SELECT id FROM work_items WHERE id=? AND project_id=? AND deleted_at IS NULL').get(ctx.owner.id, ctx.projectId)
      : this.d.db.prepare('SELECT id FROM chat_conversations WHERE id=? AND project_id=?').get(ctx.owner.id, ctx.projectId);
    if (project?.status !== 'active' || !owner) throw denied();
  }
  mint(ctx: MediaContext) {
    this.check(ctx);
    for (const [token, session] of this.sessions) if (session.expires <= Date.now()) this.release(token);
    const token = randomBytes(32).toString('base64url');
    this.sessions.set(token, { ctx: Object.freeze({ ...ctx, owner: Object.freeze({ ...ctx.owner }) }), expires: Date.now() + 12 * 3600_000, abort: new AbortController() });
    return { token, release: () => { this.release(token); } };
  }
  contextFor(token: string): MediaContext | null {
    const session = this.sessions.get(token);
    if (!session || session.expires <= Date.now()) { this.release(token); return null; }
    try { this.check(session.ctx); return session.ctx; } catch { this.release(token); return null; }
  }
  private context(token: string): MediaContext { const ctx = this.contextFor(token); if (!ctx) throw denied(); return ctx; }
  tools(token: string) { const ctx = this.context(token); return [...mediaTools(ctx.readOnly), ...(!ctx.readOnly && this.sessions.get(token)?.flowContext ? flowToolsFor('workspace_write') : [])]; }
  async callFlow(token: string, name: string, args: unknown): Promise<object> {
    const ctx = this.context(token); const session = this.sessions.get(token)!;
    if (ctx.readOnly || !session.flowContext || !this.d.flow || !flowToolsFor('workspace_write').some(t => t.name === name)) throw denied();
    if (args !== undefined && (!args || typeof args !== 'object' || Array.isArray(args))) throw new DomainError('validation_error', m.srv_core_invalid_json());
    const result = await this.d.flow.call(session.flowContext, name, (args ?? {}) as Record<string, unknown>, session.abort.signal, ctx.cwd);
    this.context(token); return result;
  }
  async call(token: string, name: string, args: unknown): Promise<unknown> {
    const ctx = this.context(token);
    if (!Object.hasOwn(mediaSchemas, name) || (ctx.readOnly && name !== 'media_connections')) throw denied();
    const parsed = mediaSchemas[name as keyof typeof mediaSchemas].safeParse(args ?? {});
    if (!parsed.success) throw new DomainError('validation_error', m.srv_core_invalid_json());
    if (name === 'media_connections') return this.d.service.view(ctx.projectId);
    if (name === 'media_request_connection') return this.d.service.requestConnection(ctx, (parsed.data as { provider: 'gemini' | 'flow' | 'flow-music' }).provider);
    const result = await this.d.service.speechGenerate(ctx, parsed.data as SpeechArguments, { signal: this.sessions.get(token)!.abort.signal, assertActive: () => { this.context(token); } });
    this.context(token); return result;
  }
  runAccess(agent: Agent, projectId: string, cwd: string, scope: RoadmapRunScope): DocumentAccess | null {
    if (!this.availableFor(agent.provider)) return null;
    const readOnly = scope.roadmap?.role === 'reviewer';
    const owner = scope.owner.type === 'work_item' ? { type: 'work_item' as const, id: scope.owner.workItemId } : { type: 'conversation' as const, id: scope.owner.conversationId };
    const minted = this.mint({ projectId, agentId: agent.id, cwd, mode: scope.mode, owner, readOnly, scopedExternalOperations: scope.mode === 'read_only' && !readOnly });
    if (!readOnly && this.d.browser && this.d.flow) {
      const browserAccess = this.d.browser.runAccess(agent, projectId, { ...scope, mode: 'workspace_write' });
      const browserToken = browserAccess?.codex.env?.ORQESTRIA_BROWSER_TOKEN;
      const flowContext = browserToken ? this.d.browser.contextFor(browserToken) : null;
      if (flowContext && browserAccess) Object.assign(this.sessions.get(minted.token)!, { flowContext, releaseBrowser: browserAccess.release });
      else browserAccess?.release();
    }
    const signal = scope.roadmap?.signal ?? scope.designChat?.signal;
    if (signal?.aborted) { minted.release(); return null; }
    signal?.addEventListener('abort', minted.release, { once: true });
    const url = `http://127.0.0.1:${this.port}${MEDIA_MCP_PATH}`;
    const tools = this.tools(minted.token).map(t => t.name);
    return {
      server: { name: MEDIA_NAME, builtin: true, tools, instruction: MEDIA_PROMPT },
      claude: { type: 'http', url, headers: { Authorization: `Bearer ${minted.token}` }, timeout: 1860000 },
      codex: { define: { [MEDIA_NAME]: { url, bearerTokenEnvVar: MEDIA_TOKEN_ENV, toolTimeoutSec: 1860, ...(!readOnly ? { approveTools: tools } : {}) } }, env: { [MEDIA_TOKEN_ENV]: minted.token } },
      antigravity: { servers: { [MEDIA_NAME]: { definition: { serverUrl: url, headers: { Authorization: `Bearer ${minted.token}` } }, tools } } },
      scopedExternalOperations: scope.mode === 'read_only' && !readOnly,
      release: () => { signal?.removeEventListener('abort', minted.release); minted.release(); },
    };
  }
}
