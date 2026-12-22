/** Host-created execution authority. Model arguments and audit actor labels never mint a grant. */
import { createHash } from 'node:crypto';
import type { ProviderId } from '@orqestria/providers';
import type { Agent } from '../agents.ts';
import type { Db } from '../db.ts';
import type { ImageRunScope } from '../images/service.ts';
import { roadmapTaskFingerprint, type RoadmapRunScope } from '../roadmap/agentMcp.ts';
import type { WorkItem } from '../workItems.ts';

export interface PublishRunScope extends RoadmapRunScope {
  publish?: { kind: 'task'; /** Host dispatch ID; null means prepared but not admitted, omitted preserves legacy brokers. */ executionId?: string | null; runId: string; attemptId: string; role: 'lead' | 'reviewer'; taskFingerprint: string; signal: AbortSignal }
    | { kind: 'chat'; conversationId: string; messageId: string; userMessageId?: string; signal: AbortSignal };
}
export interface PublishAuthorityContext {
  readonly projectId: string; readonly agentId: string; readonly provider: ProviderId;
  readonly mode: ImageRunScope['mode']; readonly owner: ImageRunScope['owner'];
  /** Allows only the broker's typed operations, subject to the engine's current operation policy. */
  readonly externalOperations: boolean;
}
export interface PublishAuthorityLease { readonly context: PublishAuthorityContext; valid(): boolean; release(): void }

export class PublishAgentAuthority {
  private readonly current = new Map<string, PublishAuthorityLease>();
  private readonly db: Db;
  constructor(db: Db) { this.db = db; }

  bind(agent: Agent, projectId: string, scope: PublishRunScope): PublishAuthorityLease | null {
    const binding = scope.publish;
    if (!binding || binding.signal.aborted || !['read_only', 'workspace_write'].includes(scope.mode)
      || !this.agentActive(agent, projectId)) return null;
    const owner = Object.freeze({ ...scope.owner });
    if (binding.kind === 'task' && (owner.type !== 'work_item' || !this.taskActive(agent, projectId, owner.workItemId, binding, scope.mode))) return null;
    if (binding.kind === 'chat' && (owner.type !== 'chat_reply' || owner.messageId !== binding.messageId || owner.conversationId !== binding.conversationId
      || scope.mode !== 'read_only' || !this.chatActive(agent, projectId, binding, false))) return null;
    const source = binding.kind === 'chat' && binding.userMessageId ? this.humanSource(agent, projectId, binding) : null;
    // A claimed human cause must be provable; do not silently turn a forged claim into a usable token.
    if (binding.kind === 'chat' && binding.userMessageId && !source) return null;
    const context: PublishAuthorityContext = Object.freeze({ projectId, agentId: agent.id, provider: agent.provider, mode: scope.mode, owner,
      externalOperations: binding.kind === 'task' ? binding.role === 'lead' && scope.mode === 'workspace_write' : Boolean(source) });
    const key = JSON.stringify([projectId, agent.id, owner]);
    this.current.get(key)?.release();
    let released = false; let executionId: string | null | undefined = binding.kind === 'task' ? binding.executionId : undefined;
    const lease: PublishAuthorityLease = {
      context,
      valid: () => {
        if (released) return false;
        let active = !binding.signal.aborted && this.current.get(key) === lease && this.agentActive(agent, projectId);
        if (active && binding.kind === 'task' && owner.type === 'work_item') {
          active = this.taskActive(agent, projectId, owner.workItemId, binding, scope.mode);
          const execution = active ? this.currentTaskExecution(agent, projectId, binding, scope.mode) : null;
          active = Boolean(execution && (executionId === undefined || executionId === execution));
          if (active) executionId = execution;
        } else if (active && binding.kind === 'chat') {
          active = this.chatActive(agent, projectId, binding, true) && (!source || source === this.humanSource(agent, projectId, binding));
        }
        if (!active) lease.release();
        return active;
      },
      release: () => { released = true; binding.signal.removeEventListener('abort', lease.release); if (this.current.get(key) === lease) this.current.delete(key); },
    };
    this.current.set(key, lease); binding.signal.addEventListener('abort', lease.release, { once: true });
    return lease;
  }

  /** This check narrows an already validated human-source lease to the conversation's primary reply. */
  isPrimaryHumanReply(context: PublishAuthorityContext, binding: NonNullable<PublishRunScope['publish']>): boolean {
    if (binding.kind !== 'chat' || !binding.userMessageId || !context.externalOperations || context.owner.type !== 'chat_reply') return false;
    // A directly mentioned guest can have a valid human source. The reply's stored invitation and
    // speaker ownership distinguish it from the primary agent (or Cortex, whose speaker id is null).
    return Boolean(this.db.prepare(`SELECT 1 FROM chat_messages m JOIN chat_conversations c ON c.id = m.conversation_id
      WHERE m.id = ? AND c.id = ? AND c.project_id = ? AND m.invited_by IS NULL AND m.agent_id IS c.agent_id`)
      .get(binding.messageId, binding.conversationId, context.projectId));
  }

  /** Current host execution for an exact task binding. Null means no execution has been admitted. */
  currentTaskExecution(agent: Agent, projectId: string, binding: Extract<NonNullable<PublishRunScope['publish']>, { kind: 'task' }>, mode: ImageRunScope['mode']): string | null {
    if (!this.db.isOpen) return null;
    const row = this.db.prepare(`SELECT id FROM executions WHERE project_id = ? AND run_id = ? AND attempt_id = ?
      AND agent_id = ? AND role = ? AND provider = ? AND (mode = ? OR (role = 'reviewer' AND ? = 'read_only')) AND state = 'running' ORDER BY started_at DESC, rowid DESC LIMIT 1`)
      .get(projectId, binding.runId, binding.attemptId, agent.id, binding.role, agent.provider, mode, mode) as { id: string } | undefined;
    return row?.id ?? null;
  }

  private agentActive(agent: Agent, projectId: string): boolean {
    if (!this.db.isOpen) return false;
    const row = this.db.prepare("SELECT settings FROM projects WHERE id = ? AND status = 'active'").get(projectId) as { settings: string } | undefined;
    if (!row) return false;
    if (agent.id === 'cortex' && agent.system === 'cortex') return true;
    const actual = this.db.prepare('SELECT active, system FROM agents WHERE id = ?').get(agent.id) as { active: number; system: string | null } | undefined;
    if (!actual?.active) return false;
    try { const settings = JSON.parse(row.settings) as { inactiveAgentIds?: unknown }; return Boolean(actual.system) || !Array.isArray(settings.inactiveAgentIds) || !settings.inactiveAgentIds.includes(agent.id); }
    catch { return false; }
  }

  private taskActive(agent: Agent, projectId: string, workItemId: string, binding: Extract<NonNullable<PublishRunScope['publish']>, { kind: 'task' }>, mode: ImageRunScope['mode']): boolean {
    const row = this.db.prepare(`SELECT r.phases,r.current_phase_index,a.phase,a.lead_agent_id,a.reviewer_agent_ids,
      w.project_id AS projectId,w.parent_id AS parentId,w.type,w.title,w.description,w.acceptance
      FROM runs r JOIN phase_attempts a ON a.run_id = r.id JOIN work_items w ON w.id = r.work_item_id
      WHERE r.id = ? AND a.id = ? AND r.project_id = ? AND w.project_id = ? AND w.id = ? AND r.state = 'active'
        AND w.archived_at IS NULL AND w.deleted_at IS NULL AND w.state NOT IN ('cancelled','done')
        AND a.state IN ('preparing','executing','reviewing')
        AND a.attempt = (SELECT MAX(n.attempt) FROM phase_attempts n WHERE n.run_id = r.id AND n.phase = a.phase)`)
      .get(binding.runId, binding.attemptId, projectId, projectId, workItemId) as (Pick<WorkItem,'projectId'|'parentId'|'type'|'title'|'description'> & { acceptance: string; phases: string; current_phase_index: number; phase: string; lead_agent_id: string | null; reviewer_agent_ids: string }) | undefined;
    if (!row) return false;
    try {
      const phases: unknown = JSON.parse(row.phases), reviewers: unknown = JSON.parse(row.reviewer_agent_ids);
      return Array.isArray(phases) && phases[row.current_phase_index] === row.phase
        && (binding.role === 'lead' ? row.lead_agent_id === agent.id : mode === 'read_only' && Array.isArray(reviewers) && reviewers.includes(agent.id))
        && roadmapTaskFingerprint({ ...row, acceptance: JSON.parse(row.acceptance) as string[] }) === binding.taskFingerprint;
    } catch { return false; }
  }

  private chatActive(agent: Agent, projectId: string, binding: Extract<NonNullable<PublishRunScope['publish']>, { kind: 'chat' }>, provider: boolean): boolean {
    const row = this.db.prepare(`SELECT m.agent_id,m.provider FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id
      WHERE m.id=? AND m.conversation_id=? AND c.project_id=? AND m.role='assistant' AND m.status='running'`)
      .get(binding.messageId,binding.conversationId,projectId) as { agent_id:string|null; provider:string|null } | undefined;
    return Boolean(row && (row.agent_id === agent.id || row.agent_id === null && agent.id === 'cortex' && agent.system === 'cortex')
      && (!provider || row.provider === agent.provider));
  }

  private humanSource(agent: Agent, projectId: string, binding: Extract<NonNullable<PublishRunScope['publish']>, { kind: 'chat' }>): string | null {
    const row = this.db.prepare(`SELECT u.id,u.content,u.author,u.created_at FROM chat_messages u JOIN chat_messages a ON a.conversation_id=u.conversation_id
      WHERE u.id=? AND u.conversation_id=? AND u.role='user' AND u.status='done' AND a.id=? AND u.rowid<a.rowid
        AND NOT EXISTS (SELECT 1 FROM chat_messages n WHERE n.conversation_id=u.conversation_id AND n.role='user' AND n.rowid>u.rowid AND n.rowid<a.rowid)
        AND EXISTS (SELECT 1 FROM events e WHERE e.project_id=? AND e.type='chat.message_posted'
          AND json_extract(e.payload,'$.conversationId')=u.conversation_id AND json_extract(e.payload,'$.userMessageId')=u.id
          AND json_extract(e.payload,'$.messageId')=a.id AND json_extract(e.payload,'$.agentId') IS a.agent_id)`)
      .get(binding.userMessageId ?? '',binding.conversationId,binding.messageId,projectId) as { id:string;content:string;author:string;created_at:string } | undefined;
    return row ? createHash('sha256').update(JSON.stringify([agent.id,row])).digest('hex') : null;
  }
}
