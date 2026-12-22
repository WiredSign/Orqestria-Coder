/** One durable project owner and its bounded mandate, using the existing project settings. */
import { m } from '@orqestria/i18n';
import type { AgentRegistry } from './agents.ts';
import { now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import type { ProjectRegistry } from './projects.ts';
import { ALLOWANCE_IDS, isAllowanceId, type AllowanceId } from './workflow/allowances.ts';

export type ProjectLeadAutonomy = 'auto' | 'autonomous' | 'approval';
export interface ProjectLeadSelection {
  agentId: string | null;
  autonomy: ProjectLeadAutonomy;
  instructions: string;
  /** The steps the owner allowed in addition under the Autonomous default (workflow/allowances.ts); missing: none. */
  allowances?: AllowanceId[];
}
export interface ProjectLeadPolicy extends ProjectLeadSelection { revision: number; allowancesUpdatedAt?: string }

/** The ticked allowances in the catalog's order, so two saves of the same set compare equal. */
function canonicalAllowances(list: ReadonlyArray<AllowanceId> | undefined): AllowanceId[] {
  return ALLOWANCE_IDS.filter((id) => list?.includes(id));
}
function validAllowances(list: unknown): list is AllowanceId[] | undefined {
  return list === undefined || (Array.isArray(list) && list.every(isAllowanceId) && new Set(list).size === list.length);
}
const sameAllowances = (a: ReadonlyArray<AllowanceId> | undefined, b: ReadonlyArray<AllowanceId>): boolean =>
  canonicalAllowances(a).join(',') === canonicalAllowances(b).join(',');
export interface ProjectLeadUpdate extends ProjectLeadSelection { expectedRevision: number }
export interface ProjectLeadState {
  policy: ProjectLeadPolicy;
  configured: boolean;
  available: boolean;
  defaultAgentId: string | null;
  defaultInstructions: string;
}

/** Called inside the same transaction that turns an agent off: later reactivation is not consent. */
export function revokeProjectLead(db: Db, events: EventStore, projectId: string, agentId: string, actor: string): void {
  const row = db.prepare('SELECT settings FROM projects WHERE id = ?').get(projectId) as { settings: string } | undefined;
  if (!row) return;
  const settings = JSON.parse(row.settings) as Record<string, unknown>;
  const previous = settings.projectLead as ProjectLeadPolicy | undefined;
  if (!previous || previous.agentId !== agentId) return;
  const policy: ProjectLeadPolicy = { ...previous, agentId: null, revision: previous.revision + 1 };
  db.prepare('UPDATE projects SET settings = ?, updated_at = ? WHERE id = ?').run(JSON.stringify({ ...settings, projectLead: policy }), now(), projectId);
  events.append({ projectId, type: 'project.lead_changed', actor, payload: { previous, policy, previousRevision: previous.revision, revision: policy.revision, reason: 'agent_disabled' } });
}

export class ProjectLeadService {
  private readonly deps: { db: Db; events: EventStore; projects: ProjectRegistry; agents: AgentRegistry };

  constructor(deps: ProjectLeadService['deps']) { this.deps = deps; }

  /** Initial empty selection is Cortex; removing an earlier mandate never silently replaces it. */
  allowsCortex(projectId: string): boolean {
    const state = this.get(projectId);
    return this.deps.projects.get(projectId).status === 'active' && state.policy.agentId === null
      && !this.deps.db.prepare("SELECT 1 FROM events WHERE project_id = ? AND type = 'project.lead_changed' AND (json_extract(payload, '$.previous.agentId') IS NOT NULL OR json_extract(payload, '$.reason') = 'agent_disabled') LIMIT 1").get(projectId);
  }

  /** Pure reads: opening a page or polling healthy supervision cannot create work or events. */
  get(projectId: string): ProjectLeadState {
    const { projects, agents } = this.deps;
    const project = projects.get(projectId);
    const raw = project.settings.projectLead;
    const configured = raw !== undefined;
    const policy = configured ? this.readPolicy(raw) : { agentId: null, autonomy: 'autonomous' as const, instructions: '', revision: 0, allowances: [] };
    const team = agents.list();
    const inactive = agents.inactiveInProject(projectId);
    return {
      policy,
      configured,
      available: project.status === 'active' && policy.agentId !== null && team.some((a) => a.id === policy.agentId && a.active && !inactive.has(a.id)),
      // Orion is a suggestion, never a fallback that silently replaces a missing saved owner.
      defaultAgentId: team.find((a) => a.active && a.name === 'Orion')?.id ?? null,
      defaultInstructions: m.srv_project_lead_default_instructions(),
    };
  }

  /** Reject invalid setup choices before creating files or registering a new project. */
  validateSelection(input: ProjectLeadSelection): void {
    if (!input || (input.agentId !== null && (typeof input.agentId !== 'string' || !input.agentId.trim()))
      || !['auto', 'autonomous', 'approval'].includes(input.autonomy)
      || typeof input.instructions !== 'string' || input.instructions.length > 16_000 || !validAllowances(input.allowances)) {
      throw new DomainError('validation_error', m.srv_project_lead_invalid_policy());
    }
    if (input.agentId !== null && !this.deps.agents.list().some((a) => a.id === input.agentId && a.active)) {
      throw new DomainError('validation_error', m.srv_project_lead_owner_unavailable(), { agentId: input.agentId });
    }
  }

  update(projectId: string, input: ProjectLeadUpdate, actor: string): ProjectLeadState {
    return transaction(this.deps.db, () => {
      const current = this.get(projectId);
      if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
        throw new DomainError('validation_error', m.srv_project_lead_invalid_policy());
      }
      if (input.expectedRevision !== current.policy.revision) {
        throw new DomainError('version_conflict', m.srv_project_lead_revision_conflict(), { expectedRevision: input.expectedRevision, revision: current.policy.revision });
      }
      this.validateSelection(input);
      const project = this.deps.projects.get(projectId);
      if (project.status !== 'active' || (input.agentId !== null && this.deps.agents.inactiveInProject(projectId).has(input.agentId))) {
        throw new DomainError('validation_error', m.srv_project_lead_owner_unavailable(), { agentId: input.agentId });
      }
      const allowances = canonicalAllowances(input.allowances);
      const unchangedAllowances = sameAllowances(current.policy.allowances, allowances);
      const store = (policy: ProjectLeadPolicy) => this.deps.db.prepare('UPDATE projects SET settings = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify({ ...project.settings, projectLead: policy }), now(), projectId);
      if (current.configured && current.policy.agentId === input.agentId && current.policy.autonomy === input.autonomy && current.policy.instructions === input.instructions) {
        if (unchangedAllowances) return current;
        // Allowances alone: the revision is the authority token of the running lead jobs and recovery steps, and a tick
        // must not invalidate them. The gates read the allowances live (workflow/allowances.ts taskAllowances).
        const policy: ProjectLeadPolicy = { ...current.policy, allowances, allowancesUpdatedAt: now() };
        store(policy);
        this.deps.events.append({ projectId, type: 'project.lead_allowances_changed', actor, payload: { previous: current.policy.allowances ?? [], allowances, revision: policy.revision } });
        return this.get(projectId);
      }
      const policy: ProjectLeadPolicy = {
        agentId: input.agentId, autonomy: input.autonomy, instructions: input.instructions, allowances, revision: current.policy.revision + 1,
        ...(unchangedAllowances ? (current.policy.allowancesUpdatedAt ? { allowancesUpdatedAt: current.policy.allowancesUpdatedAt } : {}) : { allowancesUpdatedAt: now() }),
      };
      store(policy);
      this.deps.events.append({ projectId, type: 'project.lead_changed', actor, payload: { previous: current.configured ? current.policy : null, policy, previousRevision: current.policy.revision, revision: policy.revision } });
      return this.get(projectId);
    });
  }

  /** Only explicit creation choices may activate a selected global team member in the new project. */
  initialize(projectId: string, input: ProjectLeadSelection, actor: string): ProjectLeadState {
    return transaction(this.deps.db, () => {
      this.validateSelection(input);
      if (input.agentId !== null && this.deps.agents.inactiveInProject(projectId).has(input.agentId)) {
        this.deps.agents.activateInProject(projectId, [input.agentId], actor);
      }
      return this.update(projectId, { ...input, expectedRevision: 0 }, actor);
    });
  }

  private readPolicy(raw: unknown): ProjectLeadPolicy {
    const policy = raw as Partial<ProjectLeadPolicy> | null;
    if (!policy || (policy.agentId !== null && typeof policy.agentId !== 'string')
      || !['auto', 'autonomous', 'approval'].includes(policy.autonomy ?? '')
      || typeof policy.instructions !== 'string' || policy.instructions.length > 16_000
      || !Number.isSafeInteger(policy.revision) || policy.revision! < 1 || !validAllowances(policy.allowances)
      || (policy.allowancesUpdatedAt !== undefined && typeof policy.allowancesUpdatedAt !== 'string')) {
      throw new DomainError('validation_error', m.srv_project_lead_invalid_policy());
    }
    return {
      agentId: policy.agentId!, autonomy: policy.autonomy!, instructions: policy.instructions, revision: policy.revision!,
      // A policy saved before allowances existed has none.
      allowances: canonicalAllowances(policy.allowances), ...(policy.allowancesUpdatedAt ? { allowancesUpdatedAt: policy.allowancesUpdatedAt } : {}),
    };
  }
}
