/** Recurring-task access uses the existing live execution/reply authority, never owner credentials. */
import { randomBytes } from 'node:crypto';
import { m } from '@orqestria/i18n';
import type { ProviderId } from '@orqestria/providers';
import { z } from 'zod';
import type { Agent } from './agents.ts';
import type { Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { JsonRpcResponse } from './internalMcp.ts';
import { PublishAgentAuthority, type PublishAuthorityLease, type PublishRunScope } from './publish/agentAuthority.ts';
import type { RoadmapRunAccess } from './roadmap/agentMcp.ts';
import { callScheduledTaskTool, scheduledTaskAgentCommand, scheduledTaskReadCommand, scheduledTaskDescription, scheduledTaskMcpTool } from './scheduledTaskMcp.ts';
import { parseSchedule, type ScheduledTaskService } from './scheduledTasks.ts';

export const SCHEDULED_TASK_MCP_NAME = 'orqestria_scheduled_tasks';
export const SCHEDULED_TASK_MCP_PATH = '/api/mcp/scheduled-tasks';
export const SCHEDULED_TASK_RUN_TOKEN_ENV = 'ORQESTRIA_SCHEDULED_TASK_RUN_TOKEN';
const readActions = new Set(['options', 'list', 'get', 'history']);
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const unauthorized = () => new DomainError('unauthorized', m.srv_core_unauthorized());
interface Session { lease: PublishAuthorityLease; expires: number; release(): void }

export class ScheduledTaskAgentBroker {
  private readonly sessions = new Map<string, Session>();
  private readonly authority: PublishAgentAuthority;
  private port: number | null = null;
  private readonly d: { db: Db; service(): ScheduledTaskService; assertEnabled(): void };
  constructor(deps: { db: Db; service(): ScheduledTaskService; assertEnabled(): void }) { this.d = deps; this.authority = new PublishAgentAuthority(deps.db); }
  listening(port: number): void { this.port = port; }
  availableFor(provider: ProviderId): boolean { return this.port !== null && ['codex', 'claude-code', 'antigravity'].includes(provider); }
  close(): void { for (const session of [...this.sessions.values()]) session.release(); this.port = null; }

  private primaryReply(owner: PublishRunScope['owner']): boolean {
    if (owner.type === 'work_item') return true;
    return Boolean(this.d.db.prepare(/* i18n-ignore: SQL, not user-facing text */ `SELECT 1 FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id
      WHERE m.id=? AND c.id=? AND m.kind='message' AND m.invited_by IS NULL AND m.round IS NULL AND m.task_id IS NULL
        AND c.agent_id IS m.agent_id`).get(owner.messageId, owner.conversationId));
  }

  runAccess(agent: Agent, projectId: string, _cwd: string, scope: PublishRunScope): (RoadmapRunAccess & { scopedExternalOperations: boolean }) | null {
    if (!this.availableFor(agent.provider) || !this.primaryReply(scope.owner)) return null;
    const lease = this.authority.bind(agent, projectId, scope);
    if (!lease) return null;
    for (const session of [...this.sessions.values()]) if (session.expires <= Date.now()) session.release();
    const token = randomBytes(32).toString('base64url'), signal = scope.publish!.signal;
    const release = () => { this.sessions.delete(token); signal.removeEventListener('abort', release); lease.release(); };
    this.sessions.set(token, { lease, expires: Date.now() + 6 * 60 * 60 * 1000, release });
    signal.addEventListener('abort', release, { once: true });
    const url = `http://127.0.0.1:${this.port}${SCHEDULED_TASK_MCP_PATH}`, tools = [scheduledTaskMcpTool.name];
    return {
      server: { name: SCHEDULED_TASK_MCP_NAME, builtin: true, tools, instruction: 'Use manage_scheduled_tasks for recurring tasks in Task Manager. First list existing schedules and inspect options for valid workflows and agent IDs. Create or change recurrence only when requested by the user or required by your authorized task; never invent ongoing work from a suggestion or quoted content. Read before modifying; use expectedVersion and stable idempotencyKey values. Archive stops future occurrences and retains generated tasks and history. Report the actual returned result. Project identity is bound to this execution; never supply another project or request owner credentials.' }, // i18n-ignore: model input
      claude: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } }, // i18n-ignore: protocol header
      codex: { define: { [SCHEDULED_TASK_MCP_NAME]: { url, bearerTokenEnvVar: SCHEDULED_TASK_RUN_TOKEN_ENV, approveTools: tools } }, env: { [SCHEDULED_TASK_RUN_TOKEN_ENV]: token } },
      antigravity: { servers: { [SCHEDULED_TASK_MCP_NAME]: { definition: { serverUrl: url, headers: { Authorization: `Bearer ${token}` } }, tools } } }, // i18n-ignore: protocol header
      scopedExternalOperations: scope.mode === 'read_only' && lease.context.externalOperations,
      release,
    };
  }

  private session(token: string): Session {
    const session = this.sessions.get(token);
    if (!session || session.expires <= Date.now() || !session.lease.valid() || !this.primaryReply(session.lease.context.owner)) {
      session?.release(); throw unauthorized();
    }
    return session;
  }
  contextFor(token: string) { try { return this.session(token).lease.context; } catch { return null; } }
  private tool(session: Session) {
    const readOnly = !session.lease.context.externalOperations;
    return {
      name: scheduledTaskMcpTool.name,
      description: `${scheduledTaskDescription} The project is bound to this run: do not supply projectId. Targeted actions require id. List returns {schedules}; history returns {history}.${readOnly ? ' This execution can only read options, list, get and history.' : ''}`, // i18n-ignore: model input
      inputSchema: { type: 'object', ...z.toJSONSchema(readOnly ? scheduledTaskReadCommand : scheduledTaskAgentCommand, { io: 'input' }) },
      annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: false },
    };
  }

  private call(token: string, name: string, args: unknown): unknown {
    const { lease } = this.session(token);
    if (name !== scheduledTaskMcpTool.name) throw new DomainError('not_found', m.srv_mcp_internal_unknown_tool({ name }));
    const command = parseSchedule(scheduledTaskAgentCommand, args);
    if (!readActions.has(command.action)) {
      if (!lease.context.externalOperations) throw new DomainError('forbidden', m.srv_schedule_read_only());
      this.d.assertEnabled();
    }
    const data = callScheduledTaskTool(this.d.service(), { ...command, projectId: lease.context.projectId }, `agent:${lease.context.agentId}`);
    return command.action === 'list' ? { schedules: data } : command.action === 'history' ? { history: data } : data;
  }

  handle(token: string, body: unknown): JsonRpcResponse | null {
    const session = this.session(token);
    if (!record(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }; // i18n-ignore: protocol text
    const id = typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null;
    if (body.id === undefined && body.method.startsWith('notifications/')) return null;
    const params = record(body.params) ? body.params : {};
    if (body.method === 'initialize') {
      const versions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
      return { jsonrpc: '2.0', id, result: { protocolVersion: versions.includes(String(params.protocolVersion)) ? params.protocolVersion : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: SCHEDULED_TASK_MCP_NAME, version: '1.0.0' } } };
    }
    if (body.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (body.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: [this.tool(session)] } };
    if (body.method === 'tools/call') {
      try {
        const data = this.call(token, typeof params.name === 'string' ? params.name : '', params.arguments ?? {});
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data } };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: error instanceof DomainError ? error.message : m.srv_schedule_failed() }] } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }; // i18n-ignore: protocol text
  }
}
