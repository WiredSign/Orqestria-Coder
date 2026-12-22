/** A narrow Team surface. A member can discuss and review proposals, never invoke owner APIs.
 * Only an explicit owner action puts a proposal on the existing board. Execution, approval gates
 * and deployment stay in the normal workflow. The event log is the durable conversation. */
import { m } from '@orqestria/i18n';
import { z } from 'zod';
import { transaction, type Db } from '../../db.ts';
import { DomainError } from '../../errors.ts';
import type { EventStore, StoredEvent } from '../../events.ts';
import { cleanDeviceName } from './store.ts';

export interface TeamDeps {
  events: EventStore;
  owner: () => string;
  createTask: (projectId: string, text: string, actor: string) => string;
}

const request = z.union([
  z.object({ action: z.literal('read'), projectId: z.string().optional() }).strict(),
  z.object({ action: z.enum(['message', 'request']), projectId: z.string(), text: z.string().trim().min(1).max(4000) }).strict(),
  z.object({ action: z.enum(['approve', 'reject', 'queue']), projectId: z.string(), requestId: z.number().int().positive() }).strict(),
]);
const denied = () => new DomainError('forbidden', m.srv_remote_workspace_denied());
const invalid = () => new DomainError('validation_error', m.srv_remote_phone_bad_request());
type Member = { id: string; name: string; project_ids: string; active: number };

function discussionEntry(e: StoredEvent) {
  return {
    id: e.id, actor: e.actor, at: e.createdAt, name: e.payload.name as string, action: e.payload.action as string,
    text: e.payload.text as string | undefined, requestId: e.causationId, workItemId: e.payload.workItemId as string | undefined,
  };
}

export class TeamWorkspace {
  /** Only the local owner may read past conversations without a current service grant. */
  static historyProjects(db: Db) {
    return db.prepare(`SELECT id, name FROM projects WHERE id IN
      (SELECT project_id FROM events WHERE type='workspace.entry') ORDER BY name,id`).all() as { id: string; name: string }[];
  }

  static history(events: EventStore, projectId: string) {
    const entries = events.projectHistory(projectId, 'workspace.entry')
      .map(e => ({ ...discussionEntry(e), workspace: e.payload.workspace }));
    return { projectId, entries };
  }

  private readonly db: Db;
  private readonly deps: TeamDeps;
  private readonly workspace: string;
  private readonly now: Date;

  constructor(db: Db, deps: TeamDeps, workspace: string, now: Date) {
    this.db = db;
    this.deps = deps;
    this.workspace = workspace;
    this.now = now;
  }

  private projects() {
    return this.db.prepare("SELECT id,name FROM projects WHERE status='active' ORDER BY name,id").all() as { id: string; name: string }[];
  }

  private scope(ids: string[]) {
    const allowed = new Set(this.projects().map(p => p.id));
    if (!ids.length || ids.some(id => !allowed.has(id))) throw invalid();
    return [...new Set(ids)];
  }

  members() {
    const rows = this.db.prepare(`SELECT m.id,m.name,m.project_ids,m.credential_id IS NOT NULL AS active
      FROM workspace_members m LEFT JOIN phone_pairings p ON p.id=m.id
      WHERE m.workspace=? AND m.revoked_at IS NULL
      AND (m.credential_id IS NOT NULL OR (p.expires_at>? AND p.state!='rejected')) ORDER BY m.created_at`)
      .all(this.workspace, this.now.toISOString()) as Member[];
    return rows.map(row => ({ id: row.id, name: row.name, projectIds: JSON.parse(row.project_ids) as string[], active: !!row.active }));
  }

  invitation(name: string, ids: string[]) {
    return { workspace: this.workspace, name: cleanDeviceName(name), projectIds: this.scope(ids) };
  }

  manage(id: string, ids: string[] | null) {
    const member = this.members().find(row => row.id === id);
    if (!member) throw denied();
    const projectIds = ids && this.scope(ids);
    transaction(this.db, () => {
      if (projectIds) this.db.prepare('UPDATE workspace_members SET project_ids=? WHERE id=?').run(JSON.stringify(projectIds), id);
      else {
        this.db.prepare('UPDATE workspace_members SET revoked_at=? WHERE id=?').run(this.now.toISOString(), id);
        this.db.prepare("UPDATE phone_pairings SET state='rejected' WHERE id=? AND state!='done'").run(id);
      }
      this.deps.events.append({ actor: 'owner', projectId: null, type: projectIds ? 'workspace.access' : 'workspace.revoked',
        payload: { workspace: this.workspace, name: this.deps.owner(), memberId: id, projectIds } });
    });
  }

  command(actor: string, input: unknown) {
    const parsed = request.safeParse(input);
    if (!parsed.success) throw invalid();
    const cmd = parsed.data;
    const owner = actor === 'owner';
    const member = owner ? null : this.members().find(row => row.id === actor && row.active);
    if (!owner && !member) throw denied();
    const name = member?.name ?? this.deps.owner();
    const projects = this.projects().filter(p => owner || member?.projectIds.includes(p.id));
    const projectId = cmd.projectId ?? projects[0]?.id ?? null;
    if (projectId !== null && !projects.some(p => p.id === projectId)) throw denied();
    const workspace = this.workspace;
    const entries = (projectId ? this.deps.events.matching(projectId, 'workspace.entry', 'workspace', workspace) : []).map(discussionEntry);
    if (cmd.action !== 'read') {
      if (!projectId) throw denied();
      const entry = transaction(this.db, () => {
        let workItemId: string | undefined;
        if ('requestId' in cmd) {
          const proposal = entries.find(e => e.id === cmd.requestId && e.action === 'request');
          if (!proposal?.text) throw denied();
          const prior = entries.filter(e => e.requestId === cmd.requestId);
          if (prior.some(e => e.action === 'queue')) throw new DomainError('conflict', m.srv_remote_workspace_decided());
          if (cmd.action === 'queue') {
            if (!owner) throw denied();
            workItemId = this.deps.createTask(projectId, proposal.text, actor);
          } else if (prior.some(e => e.actor === actor)) throw new DomainError('conflict', m.srv_remote_workspace_decided());
        }
        const text = 'text' in cmd ? cmd.text : undefined;
        const event = this.deps.events.append({ projectId, type: 'workspace.entry', actor,
          ...('requestId' in cmd ? { causationId: cmd.requestId } : {}),
          payload: { workspace, name, action: cmd.action, text, workItemId } });
        return { id: event.id, actor, at: event.createdAt, name, action: cmd.action, text, requestId: event.causationId, workItemId };
      });
      entries.push(entry);
    }
    return { actor, name, projects, projectId, entries };
  }
}
