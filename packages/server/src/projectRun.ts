/**
 * A project run (docs/superpowers/specs/2026-11-05-autonomous-project-run-design.hu.md): the owner starts it
 * once; it freezes the committed Roadmap items as its scope and holds an allowance in agent runs and an end
 * time. It lives in `projects.settings.projectRun`, as the project lead's policy does. Reading it past its end
 * time, settling it at its allowance or finding its scope proven stops it, once.
 */
import { m } from '@orqestria/i18n';
import { randomUUID } from 'node:crypto';
import { now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import { reconcileProjectRunAccounting } from './projectLeadResources.ts';
import type { ProjectLeadService } from './projectLead.ts';
import type { ProjectRegistry } from './projects.ts';
import type { RoadmapEvidence } from './roadmap/evidence.ts';
import { computeProgress } from './roadmap/progress.ts';
import { runScopeProgress, type RunScopeProgress } from './roadmap/runScope.ts';
import type { RoadmapStore } from './roadmap/store.ts';

export interface ProjectRun {
  id: string;
  status: 'active' | 'stopped' | 'done';
  startedAt: string;
  startedBy: string;
  deadline: string;
  budget: number;
  spent: number;
  /** Version 1 charges each dispatch before invocation; absence is legacy slice-close accounting. */
  accountingVersion?: 1;
  scopeItemIds: string[];
  initialCommitted: number;
  mustAdded: string[];
  ownerOnlyCriterionIds: string[];
  /** The MCP servers the owner marked as paid for this run; only their calls are counted and capped. */
  paidServers: string[];
  paidCaps: Record<string, number>;
  paidCalls: Record<string, number>;
  stoppedReason?: 'deadline' | 'budget' | 'done' | 'person' | 'failed';
  stoppedAt?: string;
  /** Agent runs the design stage used, and whether a design slice closed (the design stage is then over). */
  designSpent?: number;
  designDone?: boolean;
  /** Agent runs the post-completion ideate stage used, and whether the ideate slice closed. */
  ideateSpent?: number;
  ideateDone?: boolean;
  /** Whether people use the product through screens, as the research slice's lead answered; unknown until then. */
  productInterface?: ProductInterface;
  /** How the project lead's mandate regulates Roadmap scope additions and next-release promotion during this run. */
  scopeAuthority?: 'propose' | 'must' | 'expand';
  /** Promoted idea parts that joined the scope when the lead advanced to the next release (release + 1). */
  promotedItemIds?: string[];
  /** The hand-off message written when the run stopped (chat.ts handOffProjectRun); once. */
  handoffMessageId?: string;
}

export type ProjectRunStage = 'research' | 'business' | 'design' | 'build' | 'ideate';

/** Minimum remaining agent runs needed to open a new slice (planning + implementation reserve). */
export const PROJECT_RUN_SLICE_RESERVE = 10;

/** The documents a run's research and business slices write, which the later slices build on (design §5). */
export const PROJECT_RUN_DOCUMENTS = { research: 'docs/project-run/research.md', business: 'docs/project-run/business-plan.md' } as const satisfies Partial<Record<ProjectRunStage, string>>;
/** `screens`: people use the product through a user interface; `none`: it has none (a CLI, a library, a data job, documents). */
export type ProductInterface = 'screens' | 'none';

export interface ProjectRunInput { budget: number; deadline: string; paidServers?: string[]; paidCaps?: Record<string, number> }

/** Calls per paid server in a run's tool names (`mcp__<server>__<tool>`). */
export function paidCallsOf(toolCalls: string[] | undefined, paidServers: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const name of toolCalls ?? []) {
    // Claude Code names tools after the server with every character outside [A-Za-z0-9_-] as '_'; Codex keeps the name.
    const server = paidServers.find((paid) => name.startsWith(`mcp__${paid}__`) || name.startsWith(`mcp__${paid.replace(/[^A-Za-z0-9_-]/g, '_')}__`));
    if (server) counts[server] = (counts[server] ?? 0) + 1;
  }
  return counts;
}

/** An active run's paid server whose cap is used up: later runs leave it out. */
export function capReached(run: Pick<ProjectRun, 'status' | 'paidServers' | 'paidCaps' | 'paidCalls'>, server: string): boolean {
  const cap = run.paidCaps[server];
  return run.status === 'active' && run.paidServers.includes(server) && cap !== undefined && (run.paidCalls[server] ?? 0) >= cap;
}

const MAX_HOURS = 48;

/** What a finished release may grow into: the pending proposals and the uncommitted ideas of the Roadmap. */
export function nextReleaseIdeas(roadmap: Pick<RoadmapStore, 'proposals' | 'items'> | undefined, projectId: string) {
  return [
    ...(roadmap?.proposals(projectId) ?? []).filter((p) => p.status === 'pending')
      .map((p) => ({ id: p.id, kind: 'proposal' as const, title: p.title, reason: p.reason || p.description })),
    ...(roadmap?.items(projectId) ?? []).filter((item) => !item.committed)
      .map((item) => ({ id: item.id, kind: 'idea_item' as const, title: item.title, reason: item.description })),
  ];
}

export class ProjectRunService {
  private readonly d: { db: Db; events: EventStore; projects: ProjectRegistry; projectLead: ProjectLeadService; roadmap: RoadmapStore; roadmapEvidence: RoadmapEvidence };
  constructor(deps: ProjectRunService['d']) { this.d = deps; }

  /** The project's run, the last one when none is active; a run past its end time is stopped here. */
  get(projectId: string): ProjectRun | null {
    return transaction(this.d.db, () => {
      const run = this.read(projectId);
      if (run?.status === 'active' && Date.parse(run.deadline) <= Date.now()) return this.finish(projectId, run, 'deadline', 'system');
      return run;
    });
  }

  start(projectId: string, input: ProjectRunInput, actor: string): ProjectRun {
    return transaction(this.d.db, () => {
      if (this.get(projectId)?.status === 'active') throw new DomainError('conflict', m.srv_project_lead_run_active());
      const lead = this.d.projectLead.get(projectId);
      if (!lead.configured || !lead.available || !lead.policy.agentId) throw new DomainError('conflict', m.srv_project_lead_run_no_lead());
      if (lead.policy.autonomy === 'approval') throw new DomainError('conflict', m.srv_project_lead_run_approval_level());
      const deadline = Date.parse(input.deadline);
      if (!Number.isFinite(deadline) || deadline <= Date.now() || deadline > Date.now() + MAX_HOURS * 3_600_000) throw new DomainError('validation_error', m.srv_project_lead_run_deadline());
      if (!Number.isSafeInteger(input.budget) || input.budget < 1) throw new DomainError('validation_error', m.srv_project_lead_run_budget());
      const scope = this.d.roadmap.items(projectId).filter((item) => item.committed).map((item) => item.id);
      if (!scope.length) throw new DomainError('conflict', m.srv_project_lead_run_empty_scope());
      if (Object.keys(input.paidCaps ?? {}).some((server) => !(input.paidServers ?? []).includes(server))) throw new DomainError('validation_error', m.srv_project_lead_run_cap_not_paid());
      const run: ProjectRun = {
        id: randomUUID(), status: 'active', startedAt: now(), startedBy: actor, deadline: new Date(deadline).toISOString(),
        budget: input.budget, spent: 0, accountingVersion: 1, scopeItemIds: scope, initialCommitted: scope.length, mustAdded: [], ownerOnlyCriterionIds: [],
        paidServers: [...new Set(input.paidServers ?? [])],
        paidCaps: Object.fromEntries(Object.entries(input.paidCaps ?? {}).filter(([server, cap]) => (input.paidServers ?? []).includes(server) && Number.isSafeInteger(cap) && cap > 0)), paidCalls: {},
      };
      this.write(projectId, run);
      this.d.events.append({ projectId, type: 'project.run_started', actor, payload: { runId: run.id, budget: run.budget, deadline: run.deadline, scope: scope.length, paidCaps: run.paidCaps } });
      return run;
    });
  }

  stop(projectId: string, reason: NonNullable<ProjectRun['stoppedReason']>, actor: string): ProjectRun {
    return transaction(this.d.db, () => {
      const run = this.get(projectId);
      if (!run || run.status !== 'active') throw new DomainError('conflict', m.srv_project_lead_run_none());
      return this.finish(projectId, run, reason, actor);
    });
  }

  /** Closing a slice settles progress; dispatch already consumed its allowance atomically. */
  settle(projectId: string): ProjectRun {
    return transaction(this.d.db, () => {
      const run = this.get(projectId);
      if (!run) throw new DomainError('conflict', m.srv_project_lead_run_none());
      if (run.status !== 'active') return run;
      const state = this.progress(projectId)?.state;
      if ((state === 'done' || state === 'done_pending_owner') && (run.ideateDone || run.budget - run.spent < PROJECT_RUN_SLICE_RESERVE)) {
        return this.finish(projectId, run, 'done', 'system');
      }
      if (run.spent >= run.budget) return this.finish(projectId, run, 'budget', 'system');
      return run;
    });
  }

  /** A must-have addition joins the scope while fewer than a fifth of the initial items (at least one) were added, or without a percentage cap when expanded scope authority applies. */
  addMust(projectId: string, itemId: string, actor: string, options: { unlimited?: boolean } = {}): boolean {
    return transaction(this.d.db, () => {
      const run = this.active(projectId);
      if (run.scopeItemIds.includes(itemId)) return true;
      if (!options.unlimited && run.mustAdded.length >= Math.max(1, Math.floor(run.initialCommitted / 5))) return false;
      this.write(projectId, { ...run, scopeItemIds: [...run.scopeItemIds, itemId], mustAdded: [...run.mustAdded, itemId] });
      this.d.events.append({ projectId, type: 'project.run_must_added', actor, payload: { runId: run.id, itemId } });
      return true;
    });
  }

  /** A criterion only the person can prove: a real account, real data or publishing. */
  markOwnerOnly(projectId: string, criterionId: string, actor: string): void {
    return transaction(this.d.db, () => {
      const run = this.active(projectId);
      if (run.ownerOnlyCriterionIds.includes(criterionId)) return;
      this.write(projectId, { ...run, ownerOnlyCriterionIds: [...run.ownerOnlyCriterionIds, criterionId] });
      this.d.events.append({ projectId, type: 'project.run_owner_only', actor, payload: { runId: run.id, criterionId } });
    });
  }

  /** Counts an execution's calls to the run's paid servers; nothing without an active run. */
  countToolCalls(projectId: string, toolCalls: string[] | undefined): void {
    return transaction(this.d.db, () => {
      const run = this.get(projectId);
      if (run?.status !== 'active') return;
      for (const [server, calls] of Object.entries(paidCallsOf(toolCalls, run.paidServers))) this.countPaid(projectId, server, calls);
    });
  }

  /** A closed slice of `stage` used `executions`; a design or ideate slice that `closed` ends its stage. */
  noteSlice(projectId: string, stage: ProjectRunStage, executions: number, closed = true): void {
    return transaction(this.d.db, () => {
      if (stage !== 'design' && stage !== 'ideate') return;
      const run = this.active(projectId);
      if (stage === 'ideate') this.write(projectId, { ...run, ideateSpent: (run.ideateSpent ?? 0) + executions, ...(closed ? { ideateDone: true } : {}) });
      else this.write(projectId, { ...run, designSpent: (run.designSpent ?? 0) + executions, ...(closed ? { designDone: true } : {}) });
    });
  }

  /** The research lead's answer whether the product has screens (design §5): it decides whether the run has a design stage. */
  noteInterface(projectId: string, productInterface: ProductInterface, actor: string): void {
    return transaction(this.d.db, () => {
      const run = this.active(projectId);
      if (run.productInterface === productInterface) return;
      this.write(projectId, { ...run, productInterface });
      this.d.events.append({ projectId, type: 'project.run_interface', actor, payload: { runId: run.id, productInterface } });
    });
  }

  /** Records the project lead's Roadmap scope authority as interpreted from its mandate. */
  noteScopeAuthority(projectId: string, scopeAuthority: 'propose' | 'must' | 'expand', actor: string): void {
    return transaction(this.d.db, () => {
      const run = this.active(projectId);
      if (run.scopeAuthority === scopeAuthority) return;
      this.write(projectId, { ...run, scopeAuthority });
      this.d.events.append({ projectId, type: 'project.run_scope_authority', actor, payload: { runId: run.id, scopeAuthority } });
    });
  }

  /** Adds parts promoted into the next release (`release + 1`) to the active run's scope once the current release is proven. */
  advanceReleaseScope(projectId: string, itemIds: string[], release: number, actor: string): ProjectRun {
    return transaction(this.d.db, () => {
      const run = this.active(projectId);
      const added = itemIds.filter((id) => !run.scopeItemIds.includes(id));
      if (!added.length) return run;
      const next: ProjectRun = {
        ...run,
        scopeItemIds: [...run.scopeItemIds, ...added],
        mustAdded: [...run.mustAdded, ...added],
        promotedItemIds: [...(run.promotedItemIds ?? []), ...added],
        ideateDone: false,
      };
      this.write(projectId, next);
      this.d.events.append({ projectId, type: 'project.run_release_advanced', actor, payload: { runId: run.id, release, itemIds: added } });
      return next;
    });
  }

  /** Records the hand-off of a run that is no longer active; false when it already has one. */
  markHandedOff(projectId: string, messageId: string): boolean {
    return transaction(this.d.db, () => {
      const run = this.read(projectId);
      if (!run || run.status === 'active' || run.handoffMessageId) return false;
      this.write(projectId, { ...run, handoffMessageId: messageId });
      return true;
    });
  }

  countPaid(projectId: string, server: string, calls: number): ProjectRun {
    return transaction(this.d.db, () => {
      const run = this.active(projectId);
      const counted = { ...run, paidCalls: { ...run.paidCalls, [server]: (run.paidCalls[server] ?? 0) + calls } };
      this.write(projectId, counted);
      return counted;
    });
  }

  progress(projectId: string): RunScopeProgress | null {
    const run = this.read(projectId);
    if (!run) return null;
    const items = this.d.roadmap.items(projectId);
    const criteria = this.d.roadmap.criteria(projectId);
    const progress = computeProgress({ items, criteria, links: this.d.roadmap.links(projectId), verifications: this.d.roadmapEvidence.verifications(projectId), checks: this.d.roadmapEvidence.currentChecks(projectId, undefined, 'all') });
    return runScopeProgress(progress, criteria, { itemIds: run.scopeItemIds, ownerOnlyCriterionIds: run.ownerOnlyCriterionIds });
  }

  private active(projectId: string): ProjectRun {
    const run = this.get(projectId);
    if (!run || run.status !== 'active') throw new DomainError('conflict', m.srv_project_lead_run_none());
    return run;
  }

  private finish(projectId: string, run: ProjectRun, reason: NonNullable<ProjectRun['stoppedReason']>, actor: string): ProjectRun {
    const finished: ProjectRun = { ...run, status: reason === 'done' ? 'done' : 'stopped', stoppedReason: reason, stoppedAt: now() };
    this.write(projectId, finished);
    this.d.events.append({ projectId, type: 'project.run_stopped', actor, payload: { runId: run.id, reason, spent: run.spent } });
    return finished;
  }

  private read(projectId: string): ProjectRun | null {
    this.d.projects.get(projectId); // Retain the registry's not-found contract.
    return reconcileProjectRunAccounting(this.d.db, projectId);
  }

  private write(projectId: string, run: ProjectRun): void {
    const settings = this.d.projects.get(projectId).settings;
    this.d.db.prepare('UPDATE projects SET settings = ?, updated_at = ? WHERE id = ?').run(JSON.stringify({ ...settings, projectRun: run }), now(), projectId);
  }
}
