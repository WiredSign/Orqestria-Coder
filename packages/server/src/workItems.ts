/**
 * Work items and their state machine (ENGINEERING.md "State machines"):
 * backlog → ready → running → validating → done, with blocked / waiting_approval / paused /
 * failed / cancelled branches. Transitions are optimistic-locked by `version` and recorded as
 * events. The orchestrator (orchestrator.ts) drives runs and phase attempts on top of this.
 *
 * Archive and delete (ContentTrail's drop zones) take a work item with its subtasks off the board.
 * Archived ones can be restored; deleted ones are gone from every list, but their rows, runs and
 * events stay for the audit trail. Lists, dependencies and children leave both out.
 */
import { randomUUID } from 'node:crypto';
import { requestedSkillIdsSchema } from './skillIds.ts';
import { m, type LocalizedString } from '@orqestria/i18n';
import { boardThresholds } from './boardSettings.ts';
import { now, transaction, type Db } from './db.ts';
import { openPoints } from './blockReasons.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import type { WorkflowStore } from './workflow/store.ts';
import type { RoadmapClassification } from './roadmap/classification.ts';
import { acceptanceChecksSchema, evidenceGaps, type AcceptanceChecks, type Evidence, type EvidenceKind } from './workflow/evidence.ts';
import type { DynamicContract } from './workflow/dynamicContract.ts';
import { dynamicDefaultSkip, type DynamicDefaultSkip } from './workflow/dynamicEligibility.ts';
import type { MetricGoalInput } from './workflow/metricLoop.ts';
import { defaultTemplate } from './workflow/templates.ts';

/** The mark on run proof that a criterion revision superseded (reviseAcceptance). */
export const CRITERION_REVISION = 'criterion-revision';
import { missingDynamicReviewers } from './workflow/reviews.ts';

export const WORK_ITEM_TYPES = ['epic', 'task', 'subtask', 'bug', 'spike'] as const;
export const PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;
export const STATES = ['backlog', 'ready', 'running', 'validating', 'done', 'blocked', 'waiting_approval', 'paused', 'failed', 'cancelled'] as const;

export type WorkItemType = (typeof WORK_ITEM_TYPES)[number];
export type Priority = (typeof PRIORITIES)[number];
export type WorkItemState = (typeof STATES)[number];

export const TRANSITIONS: Record<WorkItemState, readonly WorkItemState[]> = {
  backlog: ['ready', 'blocked', 'cancelled'],
  ready: ['running', 'backlog', 'blocked', 'cancelled'],
  running: ['validating', 'blocked', 'waiting_approval', 'paused', 'failed', 'cancelled'],
  validating: ['done', 'running', 'blocked', 'waiting_approval', 'paused', 'failed', 'cancelled'],
  blocked: ['ready', 'running', 'validating', 'cancelled'],
  waiting_approval: ['running', 'validating', 'ready', 'cancelled'],
  paused: ['running', 'validating', 'ready', 'cancelled'],
  failed: ['ready', 'cancelled'],
  done: [],
  cancelled: [],
};

/** Each state as its Board column is called, for a sentence a person reads. */
const STATE_NAMES: Record<WorkItemState, () => LocalizedString> = {
  backlog: m.srv_workflow_state_backlog,
  ready: m.srv_workflow_state_ready,
  running: m.srv_workflow_state_running,
  validating: m.srv_workflow_state_validating,
  done: m.srv_workflow_state_done,
  blocked: m.srv_workflow_state_blocked,
  waiting_approval: m.srv_workflow_state_waiting_approval,
  paused: m.srv_workflow_state_paused,
  failed: m.srv_workflow_state_failed,
  cancelled: m.srv_workflow_state_cancelled,
};

export interface WorkItem {
  scheduledTaskId?: string | null;
  dueAt?: string | null;
  id: string;
  projectId: string;
  parentId: string | null;
  type: WorkItemType;
  title: string;
  description: string;
  acceptance: string[];
  acceptanceChecks: AcceptanceChecks | null;
  dynamicContract: DynamicContract | null;
  dynamicState: Record<string, unknown>;
  priority: Priority;
  state: WorkItemState;
  /** The key of the workflow it runs. Set when the item is created; null only on rows older than that. */
  template: string | null;
  /** The preferred lead (allocation "preferred") or the fixed lead (allocation "manual"). */
  preferredLeadAgentId: string | null;
  /** MASTER-PRD allocation modes: auto (default), preferred, manual. */
  allocationMode: AllocationMode;
  /** Fixed reviewers when allocation is "manual"; never includes the lead. */
  manualReviewerIds: string[];
  /** Phases that pause for human approval (approval gates default off). */
  approvalPhases: string[];
  /** Skills the lead and the reviewers always get, on top of the skill rules (a "disabled" rule still wins). */
  pinnedSkillIds: string[];
  /** Approved Knowledge Base documents the lead and the reviewers always read. */
  pinnedDocumentIds: string[];
  /** Who wrote it: a person, an agent (planning) or Sentry. Non-user text is fenced as data in prompts. */
  source: WorkItemSource;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** Set while the work item is in the archive. */
  archivedAt: string | null;
  /** Agent Hub task settings for its runs (review rounds, restarts, strictness, models). */
  runPolicy: RunPolicy;
  /** The Agent Hub conversation it came from; set for "chat" items. */
  chatConversationId: string | null;
  /** Which agent wrote its brief (learning/briefAuthor.ts): an agent id, 'cortex', or null when a person wrote it. */
  briefAuthor: string | null;
  /** What proves each acceptance criterion (workflow/evidence.ts): the test, preview and review steps write theirs; the person's own checks have no run. */
  evidence: Evidence[];
}

export const REVIEW_STRICTNESS = ['lenient', 'balanced', 'strict', 'maximalist'] as const;
export type ReviewStrictness = (typeof REVIEW_STRICTNESS)[number];

/** The CLI, model and effort one lead or reviewer runs on for this work item. */
export interface ModelChoice {
  provider: 'claude-code' | 'codex' | 'antigravity';
  model: string | null;
  effort: string | null;
}

/**
 * How much checking a work item gets (docs/superpowers/specs/2026-10-29-roles-modes-decisions-design.md, A3):
 * light runs without a reviewer unless one is chosen, normal keeps the step's settings, heavy gets
 * more seats on the strongest models. It rises on its own (WeightRaise) and never falls on its own.
 */
export const WEIGHTS = ['light', 'normal', 'heavy'] as const;
export type Weight = (typeof WEIGHTS)[number];
/** What raised a work item's weight to heavy on its own. */
export type WeightRaise = 'repeated_finding' | 'failed_attempt' | 'block' | 'sensitive_path' | 'external_effect';

/**
 * How a work item's runs go when it came from an Agent Hub task. Absent fields fall back to the
 * project's Board settings and the agents' own models.
 */
/** Model advice is scoped to a task and phase; it never replaces a human exact choice. */
export interface LeadModelChoice extends ModelChoice {
  model: string;
  reason: string;
  evidence: string[];
}
export interface TaskModelAllocation {
  default?: LeadModelChoice;
  phases?: Record<string, LeadModelChoice>;
}
export interface LeadAllocation extends TaskModelAllocation {
  decisionId: string;
  projectId: string;
  taskId: string;
  leadAgentId: string | null;
  revision: number;
  workVersion: number;
  workFingerprint: string;
}

export interface RunPolicy {
  /** Revision rounds per phase (overrides Board settings maxReviewRounds). */
  reviewRounds?: number;
  /** Automatic restarts after the run is blocked by review findings or failing tests. */
  restarts?: number;
  /** How hard the reviewers judge: which findings block a phase. */
  strictness?: ReviewStrictness;
  /** Per agent id (Cortex included): the CLI, model and effort it runs on for this item. */
  models?: Record<string, ModelChoice>;
  /** Server-owned recommendations, distinct from manual and legacy exact pins. */
  leadAllocations?: Record<string, LeadAllocation>;
  /** How much checking the item gets; normal when absent (`weightOf`). */
  weight?: Weight;
  /** The one line the speaker or the person gave for the weight. */
  weightReason?: string;
  /** Set when the weight rose on its own; a person's change clears it. */
  weightRaise?: { by: WeightRaise; detail: string };
  /** One number the work pushes (workflow/metricLoop.ts): its first code build runs as the metric loop. */
  metric?: MetricGoalInput;
  /** Explicit Best-of-2 cross-provider Arena mode: runs 2 orthogonal providers in parallel worktrees on code changes. */
  arena?: boolean;
  /** Model-selected capability IDs. A request does not grant access or pin a skill. */
  skillIds?: string[];
  /** The Hub's quick work mode, or the project lead's methods given to the builder: requested skills may belong to any teammate. */
  skillsFromTeam?: true;
  /** The project lead's own bar for this work (chatTasks.ts TaskSpecPart.standard): the builder and the reviewers read it. */
  leadStandard?: string;
  /** It lays a foundation the later parts build on (chatTasks.ts TaskSpecPart.foundation): its lead chooses the way from references and alternatives, its reviewers judge that choice. */
  foundation?: true;
  /** A foundation judged by looking at it: its first build compares rendered directions (orchestrator/directionRound.ts). */
  judgedByEye?: true;
  /** It settles the product's look on the way, without that round (the Hub's quick work mode): its lead records the look, kept as the working design. */
  recordsLook?: true;
  /** Retained for old stored work items. Never used for skill selection or staffing. */
  skillKeywords?: string[];
  /** The workflow came from the type's default, not from a choice: each start decides it again (redecideDefaultTemplate). */
  templateDefaulted?: true;
}


export function weightOf(item: Pick<WorkItem, 'runPolicy'>): Weight {
  return item.runPolicy.weight ?? 'normal';
}

/** Paths a change makes risky when the project names none of its own (`settings.sensitivePaths`). */
export const SENSITIVE_PATHS_DEFAULT = ['payments/', 'auth/', 'migrations/'] as const;

/** Whether a path falls under one of the patterns: a pattern matches a whole path segment, so `oauth/` does not match `auth/`. */
export function sensitivePath(path: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => pattern && `/${path}`.includes(`/${pattern}`));
}

export interface CreateWorkItemInput {
  /** Internal scheduled-template provenance; not accepted by the general create API. */
  scheduledTaskId?: string;
  dueAt?: string;
  /** Validated classification; absent tasks are classified by the mandatory execution preflight. */
  roadmap?: RoadmapClassification;
  projectId: string;
  type: WorkItemType;
  title: string;
  description?: string;
  acceptance?: string[];
  acceptanceChecks?: AcceptanceChecks | null;
  priority?: Priority;
  parentId?: string;
  template?: string;
  preferredLeadAgentId?: string;
  approvalPhases?: string[];
  dependsOn?: string[];
  source?: WorkItemSource;
  runPolicy?: RunPolicy;
  chatConversationId?: string | null;
  /** The agent that wrote the brief; never from a request a person made. */
  briefAuthor?: string;
}

export type WorkItemSource = 'user' | 'agent' | 'sentry' | 'errors' | 'security' | 'chat';
export type AllocationMode = 'auto' | 'preferred' | 'manual';

export interface WorkItemPatch {
  title?: string;
  description?: string;
  acceptance?: string[];
  acceptanceChecks?: AcceptanceChecks | null;
  priority?: Priority;
  /** Another workflow, while the item is in Backlog or Ready. Its gates replace the item's unless the patch carries `approvalPhases`. */
  template?: string;
  approvalPhases?: string[];
  allocation?: { mode: AllocationMode; leadAgentId?: string | null; reviewerAgentIds?: string[] };
  pinnedSkillIds?: string[];
  pinnedDocumentIds?: string[];
  /** The weight, with its reason; `raise` only when the orchestrator raises it on its own. */
  weight?: { weight: Weight; reason?: string; raise?: { by: WeightRaise; detail: string } };
  expectedVersion?: number;
}

interface WorkItemRow {
  scheduled_task_id?: string | null;
  due_at?: string | null;
  id: string;
  project_id: string;
  parent_id: string | null;
  type: WorkItemType;
  title: string;
  description: string;
  acceptance: string;
  acceptance_checks: string | null;
  dynamic_contract: string | null;
  dynamic_state: string;
  priority: Priority;
  state: WorkItemState;
  template: string | null;
  preferred_lead_agent_id: string | null;
  allocation_mode: AllocationMode;
  manual_reviewer_ids: string;
  approval_phases: string;
  pinned_skill_ids: string;
  pinned_document_ids: string;
  source: WorkItemSource;
  version: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  deleted_at: string | null;
  run_policy?: string;
  chat_conversation_id?: string | null;
  evidence?: string;
  brief_author?: string | null;
}

/** On the board: neither archived nor deleted. */
const LIVE = 'archived_at IS NULL AND deleted_at IS NULL';

export class WorkItemStore {
  private readonly db: Db;
  private readonly events: EventStore;
  private readonly workflows: WorkflowStore;
  private roadmapClassifier?: (item: WorkItem, decision: RoadmapClassification | undefined, actor: string) => void;

  constructor(db: Db, events: EventStore, workflows: WorkflowStore) {
    this.db = db;
    this.events = events;
    this.workflows = workflows;
  }

  /** Runtime hook runs inside creation so classification and inherited links cannot be half-persisted. */
  setRoadmapClassifier(classifier: (item: WorkItem, decision: RoadmapClassification | undefined, actor: string) => void): void {
    this.roadmapClassifier = classifier;
  }

  /**
   * The workflow a new item runs: the one named, or else its type's default. A Dynamic default that
   * the item cannot take (dynamicEligibility.ts) gives way to the type's classic built-in, and the
   * reason goes into the creation event. A workflow a person named is never changed.
   */
  private templateFor(input: CreateWorkItemInput, parent: WorkItem | null): { template: string; defaultSkipped?: DynamicDefaultSkip } {
    if (input.template != null) return { template: this.workflows.requireActive(input.template).key };
    const template = this.workflows.defaultKeyFor(input.type);
    if (template !== 'dynamic') return { template };
    const skipped = dynamicDefaultSkip(input.acceptance ?? [], parent);
    const classic = skipped ? this.workflows.resolve(defaultTemplate(input.type), input.type).workflow : null;
    return classic && classic.key !== 'dynamic' ? { template: classic.key, defaultSkipped: skipped! } : { template };
  }

  /**
   * The type default decided again for an item whose workflow came from it (runPolicy.templateDefaulted) and that no
   * Dynamic contract binds yet: criteria a person added or removed since creation decide between Dynamic and the
   * classic workflow now. Gates the person set on the item stay; gates that were the old workflow's follow the new one.
   */
  redecideDefaultTemplate(id: string, actor: string): { item: WorkItem; defaultSkipped?: DynamicDefaultSkip } {
    return transaction(this.db, () => {
      const item = this.get(id);
      if (!item.runPolicy.templateDefaulted || item.dynamicContract) return { item };
      const parent = item.parentId ? this.get(item.parentId) : null;
      const { template, defaultSkipped } = this.templateFor({ projectId: item.projectId, type: item.type, title: item.title, acceptance: item.acceptance }, parent);
      if (template === item.template) return { item, ...(defaultSkipped ? { defaultSkipped } : {}) };
      const gates = JSON.stringify(item.approvalPhases) === JSON.stringify(this.workflows.gatedTypes(item.template ?? '')) ? this.workflows.gatedTypes(template) : item.approvalPhases;
      this.db.prepare('UPDATE work_items SET template = ?, approval_phases = ?, version = version + 1, updated_at = ? WHERE id = ?').run(template, JSON.stringify(gates), now(), id);
      this.events.append({ projectId: item.projectId, type: 'work_item.updated', payload: { workItemId: id, changes: ['template'], template, ...(defaultSkipped ? { defaultSkipped } : {}) }, actor });
      return { item: this.get(id), ...(defaultSkipped ? { defaultSkipped } : {}) };
    });
  }

  /**
   * Stores the workflow it runs: the one named, which has to exist and not be archived, or else the
   * type's default. Without `approvalPhases` the item starts with the gates that workflow sets; a
   * list sent, even an empty one, is used as it is.
   */
  create(input: CreateWorkItemInput, actor: string): WorkItem {
    return transaction(this.db, () => {
      const project = this.db.prepare('SELECT status FROM projects WHERE id = ?').get(input.projectId) as { status: string } | undefined;
      if (!project) throw new DomainError('not_found', m.srv_work_project_not_found(), { projectId: input.projectId });
      if (project.status !== 'active') throw new DomainError('conflict', m.srv_work_project_archived(), { projectId: input.projectId });
      const title = input.title.trim();
      if (!title) throw new DomainError('validation_error', m.srv_work_title_required());
      const parent = input.parentId ? this.get(input.parentId) : null;
      if (parent) {
        if (parent.projectId !== input.projectId) throw new DomainError('validation_error', m.srv_work_parent_other_project());
        const limit = this.childLimit(parent.id, [title], input.source ?? 'user');
        if (limit) throw new DomainError('validation_error', this.childLimitMessage(limit.limit, parent.projectId, title, input.source === 'agent'), { parentId: parent.id, limit: limit.limit });
      }
      const requested = requestedSkillIdsSchema.optional().safeParse(input.runPolicy?.skillIds);
      if (!requested.success) throw new DomainError('validation_error', m.srv_work_skill_ids_invalid());
      const runPolicy = { ...input.runPolicy, ...(requested.data === undefined ? {} : { skillIds: requested.data }), ...(input.template == null ? { templateDefaulted: true as const } : {}) };
      const checks = this.checkAcceptance(input.acceptance ?? [], input.acceptanceChecks ?? null);
      const { template, defaultSkipped } = this.templateFor(input, parent);
      const timestamp = now();
      const id = randomUUID();
      this.db.prepare(`
        INSERT INTO work_items (id, project_id, parent_id, type, title, description, acceptance, priority, state, template,
          preferred_lead_agent_id, allocation_mode, approval_phases, source, run_policy, chat_conversation_id, evidence, version, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'backlog', ?, ?, ?, ?, ?, ?, ?, '[]', 1, ?, ?)
      `).run(
        id,
        input.projectId,
        input.parentId ?? null,
        input.type,
        title,
        input.description?.trim() ?? '',
        JSON.stringify(input.acceptance ?? []),
        input.priority ?? 'medium',
        template,
        input.preferredLeadAgentId ?? null,
        input.preferredLeadAgentId ? 'preferred' : 'auto',
        JSON.stringify(input.approvalPhases ?? this.workflows.gatedTypes(template)),
        input.source ?? 'user',
        JSON.stringify(runPolicy),
        input.chatConversationId ?? null,
        timestamp,
        timestamp,
      );
      if (checks) this.db.prepare('UPDATE work_items SET acceptance_checks = ? WHERE id = ?').run(JSON.stringify(checks), id);
      if (input.briefAuthor) this.db.prepare('UPDATE work_items SET brief_author = ? WHERE id = ?').run(input.briefAuthor, id);
      if (input.scheduledTaskId) this.db.prepare('UPDATE work_items SET scheduled_task_id = ?, due_at = ? WHERE id = ?').run(input.scheduledTaskId, input.dueAt ?? null, id);
      for (const dep of input.dependsOn ?? []) this.addDependency(id, dep);
      const item = this.get(id);
      if (input.roadmap && !this.roadmapClassifier) throw new DomainError('conflict', m.srv_roadmap_classification_required());
      this.roadmapClassifier?.(item, input.roadmap, actor);
      this.events.append({ projectId: input.projectId, type: 'work_item.created', payload: { workItem: item, dependsOn: input.dependsOn ?? [], ...(defaultSkipped ? { defaultSkipped } : {}) }, actor });
      return item;
    });
  }

  get(id: string): WorkItem {
    const row = this.db.prepare('SELECT * FROM work_items WHERE id = ?').get(id) as WorkItemRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_work_work_item_not_found(), { workItemId: id });
    return toWorkItem(row);
  }

  /** The board's work items, or with `archived` the archive (most recently archived first). */
  list(projectId: string, options: { archived?: boolean } = {}): WorkItem[] {
    const sql = options.archived
      ? 'SELECT * FROM work_items WHERE project_id = ? AND archived_at IS NOT NULL AND deleted_at IS NULL ORDER BY archived_at DESC, created_at'
      : `SELECT * FROM work_items WHERE project_id = ? AND ${LIVE} ORDER BY created_at`;
    return (this.db.prepare(sql).all(projectId) as unknown as WorkItemRow[]).map(toWorkItem);
  }

  children(parentId: string): WorkItem[] {
    return (this.db.prepare(`SELECT * FROM work_items WHERE parent_id = ? AND ${LIVE} ORDER BY created_at`).all(parentId) as unknown as WorkItemRow[]).map(toWorkItem);
  }

  /** Subtasks at any depth that are on the board. */
  descendants(id: string): WorkItem[] {
    return this.subtree(id, (w) => `${w}.archived_at IS NULL AND ${w}.deleted_at IS NULL`).filter((i) => i.id !== id);
  }

  /** Levels above the work item: 0 for a top-level item, 1 for its subtask, and so on. */
  depth(id: string): number {
    let depth = 0;
    const seen = new Set<string>([id]);
    let parent = (this.db.prepare('SELECT parent_id FROM work_items WHERE id = ?').get(id) as { parent_id: string | null } | undefined)?.parent_id ?? null;
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      depth++;
      parent = (this.db.prepare('SELECT parent_id FROM work_items WHERE id = ?').get(parent) as { parent_id: string | null } | undefined)?.parent_id ?? null;
    }
    return depth;
  }

  /**
   * Why work items with these titles cannot be created, in this order, under the parent, or null
   * (Board settings guardrails, ContentTrail's AgentTaskService::create). The nesting depth applies
   * to everyone. The open and total subtasks of one parent and a duplicate open title apply only to
   * work an agent creates, as in ContentTrail, where people's subtasks are checked for depth only.
   */
  childLimit(parentId: string, titles: string[], source: WorkItemSource): { limit: 'maxSubtaskDepth' | 'maxTotalSubtasksPerParent' | 'maxOpenSubtasksPerParent' | 'duplicate'; message: string } | null {
    const parent = this.get(parentId);
    const limits = boardThresholds(this.db, parent.projectId);
    const agent = source === 'agent';
    if (this.depth(parent.id) + 1 > limits.maxSubtaskDepth) {
      return { limit: 'maxSubtaskDepth', message: `Subtasks cannot be nested deeper than ${limits.maxSubtaskDepth} levels.${agent ? ' Finish or block the current subtask instead.' : ''}` };
    }
    if (!agent) return null;
    const children = this.children(parent.id);
    let total = children.length;
    const open = children.filter((c) => c.state !== 'done' && c.state !== 'cancelled').map((c) => normalizeTitle(c.title));
    for (const title of titles) {
      if (total >= limits.maxTotalSubtasksPerParent) {
        return { limit: 'maxTotalSubtasksPerParent', message: `This parent task already has the maximum total number of subtasks (${limits.maxTotalSubtasksPerParent}). Reuse, finish, or archive existing subtasks instead of creating more.` };
      }
      if (open.length >= limits.maxOpenSubtasksPerParent) {
        return { limit: 'maxOpenSubtasksPerParent', message: `This parent task already has the maximum number of open subtasks (${limits.maxOpenSubtasksPerParent}). Finish or archive an existing subtask before creating another one.` };
      }
      const key = normalizeTitle(title);
      if (open.includes(key)) {
        return { limit: 'duplicate', message: `A similar open subtask already exists under this parent task ("${title}"). Reuse or update the existing subtask instead of creating a duplicate.` };
      }
      total++;
      open.push(key);
    }
    return null;
  }

  /**
   * childLimit's reason in the reader's language, for the person or agent creating the work item.
   * childLimit's own message stays English: the orchestrator gives it to agents and stores it.
   */
  private childLimitMessage(limit: NonNullable<ReturnType<WorkItemStore['childLimit']>>['limit'], projectId: string, title: string, agent: boolean): LocalizedString {
    const limits = boardThresholds(this.db, projectId);
    switch (limit) {
      case 'maxSubtaskDepth':
        return agent ? m.srv_work_limit_depth_agent({ max: limits.maxSubtaskDepth }) : m.srv_work_limit_depth({ max: limits.maxSubtaskDepth });
      case 'maxTotalSubtasksPerParent':
        return m.srv_work_limit_total({ max: limits.maxTotalSubtasksPerParent });
      case 'maxOpenSubtasksPerParent':
        return m.srv_work_limit_open({ max: limits.maxOpenSubtasksPerParent });
      case 'duplicate':
        return m.srv_work_limit_duplicate({ title });
    }
  }

  /** How many more work items an agent may create under the parent now (open and total limits). */
  childCapacity(parentId: string): number {
    const parent = this.get(parentId);
    const limits = boardThresholds(this.db, parent.projectId);
    const children = this.children(parent.id);
    const open = children.filter((c) => c.state !== 'done' && c.state !== 'cancelled').length;
    return Math.max(0, Math.min(limits.maxTotalSubtasksPerParent - children.length, limits.maxOpenSubtasksPerParent - open));
  }

  /** Adds a dependency edge; refuses cycles and edges across projects. */
  addDependency(workItemId: string, dependsOnId: string): void {
    transaction(this.db, () => {
      const item = this.get(workItemId);
      const dep = this.get(dependsOnId);
      if (item.projectId !== dep.projectId) throw new DomainError('validation_error', m.srv_work_dependency_other_project());
      if (workItemId === dependsOnId || this.reachable(dependsOnId, workItemId)) {
        throw new DomainError('validation_error', m.srv_work_dependency_cycle(), { workItemId, dependsOnId });
      }
      this.db.prepare('INSERT OR IGNORE INTO work_item_dependencies (work_item_id, depends_on_id) VALUES (?, ?)').run(workItemId, dependsOnId);
    });
  }

  dependencies(workItemId: string): WorkItem[] {
    return (this.db.prepare(`
      SELECT w.* FROM work_item_dependencies d JOIN work_items w ON w.id = d.depends_on_id
      WHERE d.work_item_id = ? AND w.archived_at IS NULL AND w.deleted_at IS NULL ORDER BY w.created_at
    `).all(workItemId) as unknown as WorkItemRow[]).map(toWorkItem);
  }

  dependents(workItemId: string): WorkItem[] {
    return (this.db.prepare(`
      SELECT w.* FROM work_item_dependencies d JOIN work_items w ON w.id = d.work_item_id
      WHERE d.depends_on_id = ? AND w.archived_at IS NULL AND w.deleted_at IS NULL ORDER BY w.created_at
    `).all(workItemId) as unknown as WorkItemRow[]).map(toWorkItem);
  }

  /** Atomic, optimistic-locked state change with a durable event (idempotent with a key). */
  transition(
    id: string,
    to: WorkItemState,
    options: {
      actor: string;
      reason?: string;
      expectedVersion?: number;
      idempotencyKey?: string;
      /** The agent whose work moved the item (the board animates its cursor carrying the card). */
      agentId?: string | null;
    },
  ): WorkItem {
    return transaction(this.db, () => {
      if (options.idempotencyKey) {
        const done = this.db.prepare('SELECT id FROM events WHERE idempotency_key = ?').get(options.idempotencyKey);
        if (done) return this.get(id);
      }
      const item = this.get(id);
      if (options.expectedVersion !== undefined && options.expectedVersion !== item.version) {
        throw new DomainError('version_conflict', m.srv_work_changed_since_read(), { expected: options.expectedVersion, actual: item.version });
      }
      if (item.state === to) return item;
      if (!TRANSITIONS[item.state].includes(to)) {
        throw new DomainError('invalid_transition', m.srv_work_invalid_transition({ from: item.state, to }), { from: item.state, to, allowed: TRANSITIONS[item.state] });
      }
      if (to === 'done' && (item.template === 'dynamic' || item.dynamicContract)) this.checkDynamicCompletion(item);
      const result = this.db.prepare('UPDATE work_items SET state = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?')
        .run(to, now(), id, item.version);
      if (result.changes !== 1) throw new DomainError('version_conflict', m.srv_work_changed_concurrently());
      const event = {
        projectId: item.projectId,
        type: 'work_item.state_changed',
        payload: { workItemId: id, from: item.state, to, reason: options.reason ?? null, version: item.version + 1, ...(options.agentId ? { agentId: options.agentId } : {}) },
        actor: options.actor,
      };
      this.events.append(options.idempotencyKey ? { ...event, idempotencyKey: options.idempotencyKey } : event);
      return this.get(id);
    });
  }

  /**
   * Edits title, description, acceptance criteria, priority, workflow, approval gates and the
   * allocation (MASTER-PRD: auto by default, a preferred lead, or a manual lead and reviewers). The
   * rules stay: a reviewer is never the lead, and manual reviewers are distinct agents. Pinned skills
   * must be trusted in their current version and pinned documents approved, both of this project.
   * The workflow can only change before the work starts (Backlog or Ready), and takes its gates with it.
   */
  update(id: string, patch: WorkItemPatch, actor: string): WorkItem {
    return transaction(this.db, () => {
      const item = this.get(id);
      if (patch.expectedVersion !== undefined && patch.expectedVersion !== item.version) {
        throw new DomainError('version_conflict', m.srv_work_changed_meanwhile(), { version: item.version });
      }
      const title = patch.title !== undefined ? patch.title.trim() : item.title;
      if (!title) throw new DomainError('validation_error', m.srv_work_title_required());
      let template = item.template;
      let approvalPhases = patch.approvalPhases ?? item.approvalPhases;
      if (patch.template !== undefined) {
        if (item.state !== 'backlog' && item.state !== 'ready') {
          throw new DomainError('invalid_transition', m.srv_workflow_change_before_start({ state: STATE_NAMES[item.state]() }), { state: item.state });
        }
        template = this.workflows.requireActive(patch.template).key;
        approvalPhases = patch.approvalPhases ?? this.workflows.gatedTypes(template);
      }
      let lead = item.preferredLeadAgentId;
      let mode = item.allocationMode;
      let reviewers = item.manualReviewerIds;
      if (patch.allocation) {
        mode = patch.allocation.mode;
        lead = mode === 'auto' ? null : patch.allocation.leadAgentId ?? null;
        reviewers = mode === 'manual' ? [...new Set(patch.allocation.reviewerAgentIds ?? [])] : [];
        if (mode !== 'auto' && !lead) throw new DomainError('validation_error', m.srv_work_choose_lead({ mode }));
        if (lead && reviewers.includes(lead)) throw new DomainError('validation_error', m.srv_work_reviewer_is_lead());
        for (const agentId of [lead, ...reviewers].filter((x): x is string => Boolean(x))) {
          if (!this.db.prepare('SELECT 1 FROM agents WHERE id = ? AND deleted_at IS NULL').get(agentId)) throw new DomainError('not_found', m.srv_work_agent_not_found(), { agentId });
        }
      }
      const pinnedSkills = patch.pinnedSkillIds ? [...new Set(patch.pinnedSkillIds)] : item.pinnedSkillIds;
      const pinnedDocuments = patch.pinnedDocumentIds ? [...new Set(patch.pinnedDocumentIds)] : item.pinnedDocumentIds;
      // Only new pins are checked: a pin whose skill lost trust since stays removable (selection skips it).
      for (const skillId of pinnedSkills.filter((s) => !item.pinnedSkillIds.includes(s))) this.checkPinnableSkill(skillId, item.projectId);
      for (const documentId of pinnedDocuments.filter((d) => !item.pinnedDocumentIds.includes(d))) this.checkPinnableDocument(documentId, item.projectId);
      // The weight keeps the rest of the run policy; a raise is written only when given, else cleared (a person's change ends it).
      let runPolicy = item.runPolicy;
      // A workflow picked for the item is a choice from now on: the start no longer decides the type default again.
      if (patch.template !== undefined && runPolicy.templateDefaulted) {
        const { templateDefaulted: _defaulted, ...chosen } = runPolicy;
        runPolicy = chosen;
      }
      if (patch.weight) {
        const { weightRaise: _raise, ...rest } = item.runPolicy;
        runPolicy = {
          ...rest, weight: patch.weight.weight, weightReason: patch.weight.reason ?? item.runPolicy.weightReason ?? '',
          ...(patch.weight.raise ? { weightRaise: patch.weight.raise } : {}),
        };
      }
      const changes = Object.keys(patch).filter((k) => k !== 'expectedVersion');
      if (!changes.length) return item;
      // A changed list of criteria: the proof tied to a criterion's place no longer says what it proved; run-wide proof stays.
      const acceptanceChanged = patch.acceptance !== undefined && JSON.stringify(patch.acceptance) !== JSON.stringify(item.acceptance);
      const checksChanged = patch.acceptanceChecks !== undefined && JSON.stringify(patch.acceptanceChecks) !== JSON.stringify(item.acceptanceChecks);
      if (item.dynamicContract && (acceptanceChanged || checksChanged || (patch.template !== undefined && patch.template !== item.template))) {
        throw new DomainError('conflict', m.srv_dynamic_core_frozen());
      }
      const checks = this.checkAcceptance(patch.acceptance ?? item.acceptance, patch.acceptanceChecks === undefined ? item.acceptanceChecks : patch.acceptanceChecks);

      const evidence = acceptanceChanged ? item.evidence.filter((entry) => entry.criterion === null) : item.evidence;
      this.db.prepare(`
        UPDATE work_items SET title = ?, description = ?, acceptance = ?, priority = ?, template = ?, approval_phases = ?, preferred_lead_agent_id = ?,
          allocation_mode = ?, manual_reviewer_ids = ?, pinned_skill_ids = ?, pinned_document_ids = ?, run_policy = ?, evidence = ?, version = version + 1, updated_at = ? WHERE id = ?
      `).run(
        title,
        patch.description !== undefined ? patch.description.trim() : item.description,
        JSON.stringify(patch.acceptance ?? item.acceptance),
        patch.priority ?? item.priority,
        template,
        JSON.stringify(approvalPhases),
        lead,
        mode,
        JSON.stringify(reviewers),
        JSON.stringify(pinnedSkills),
        JSON.stringify(pinnedDocuments),
        JSON.stringify(runPolicy),
        JSON.stringify(evidence),
        now(),
        id,
      );
      this.db.prepare('UPDATE work_items SET acceptance_checks = ? WHERE id = ?').run(checks ? JSON.stringify(checks) : null, id);
      const updated = this.get(id);
      this.events.append({ projectId: item.projectId, type: 'work_item.updated', payload: { workItemId: id, changes, workItem: updated }, actor });
      return updated;
    });
  }

  /** Server-only: bind once; a retry with the identical contract is harmless. */
  setDynamicContract(id: string, contract: DynamicContract, actor: string): WorkItem {
    return transaction(this.db, () => {
      const item = this.get(id);
      if (item.dynamicContract) {
        if (JSON.stringify(item.dynamicContract) === JSON.stringify(contract)) return item;
        throw new DomainError('conflict', m.srv_dynamic_core_frozen());
      }
      const root = this.get(contract.rootItemId);
      if (root.projectId !== item.projectId || !Number.isSafeInteger(contract.maxExecutions) || contract.maxExecutions < 1
        || !Number.isSafeInteger(contract.maxConsults) || contract.maxConsults < 0) throw new DomainError('validation_error', m.srv_dynamic_core_invalid_contract());
      this.db.prepare('UPDATE work_items SET dynamic_contract = ?, version = version + 1, updated_at = ? WHERE id = ?').run(JSON.stringify(contract), now(), id);
      this.events.append({projectId:item.projectId,type:'work_item.dynamic_bound',payload:{workItemId:id,revision:contract.revision,rootItemId:contract.rootItemId},actor});
      return this.get(id);
    });
  }

  /** Server-only: a person's restart raises a frozen Dynamic allowance; nothing else in the contract changes. */
  raiseDynamicAllowance(id: string, maxExecutions: number, actor: string): WorkItem {
    return transaction(this.db, () => {
      const item = this.get(id);
      if (!item.dynamicContract || maxExecutions <= item.dynamicContract.maxExecutions) return item;
      this.db.prepare("UPDATE work_items SET dynamic_contract = json_set(dynamic_contract, '$.maxExecutions', ?), version = version + 1, updated_at = ? WHERE id = ?").run(maxExecutions, now(), id);
      this.events.append({ projectId: item.projectId, type: 'work_item.dynamic_allowance_raised', payload: { workItemId: id, from: item.dynamicContract.maxExecutions, to: maxExecutions }, actor });
      return this.get(id);
    });
  }

  /** Internal durable coordinator state; never accepted by general work-item patch routes. */
  /** The agent that wrote the brief of an item made from its words (a Dynamic proposal); the first writer stays. */
  setBriefAuthor(id: string, author: string): void {
    this.db.prepare('UPDATE work_items SET brief_author = ? WHERE id = ? AND brief_author IS NULL').run(author, id);
  }

  updateDynamicState(id: string, patch: Record<string, unknown>, actor: string): WorkItem {
    return transaction(this.db, () => {
      const item = this.get(id);
      this.db.prepare('UPDATE work_items SET dynamic_state = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(JSON.stringify({...item.dynamicState,...patch}),now(),id);
      this.events.append({projectId:item.projectId,type:'work_item.dynamic_state',payload:{workItemId:id,fields:Object.keys(patch)},actor});
      return this.get(id);
    });
  }

  private checkAcceptance(acceptance: string[], checks: AcceptanceChecks | null): AcceptanceChecks | null {
    if (checks === null) return null;
    const parsed = acceptanceChecksSchema.safeParse(checks);
    if (!parsed.success || parsed.data.length !== acceptance.length) throw new DomainError('validation_error', m.srv_dynamic_core_invalid_checks());
    return parsed.data;
  }

  private checkDynamicCompletion(item: WorkItem): void {
    const latest = this.db.prepare('SELECT id FROM runs WHERE work_item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(item.id) as {id:string}|undefined;
    // A run that went on with open points (runRecovery.ts OpenPoint) ends with them instead of this proof.
    if (openPoints(this.db, latest?.id).length) return;
    if (evidenceGaps(item, latest?.id ?? null).length) throw new DomainError('conflict', m.srv_dynamic_core_missing_proof());
    this.requireNamedReviews(item, latest?.id ?? null);
    if (item.type === 'epic' && item.dynamicContract) {
      const business = item.dynamicState.business as {status?:string}|undefined;
      const ids = [...item.dynamicContract.plannedItemIds, ...(Array.isArray(item.dynamicState.reserveItemIds) ? item.dynamicState.reserveItemIds as string[] : [])].filter(id => id !== item.id);
      if (business?.status !== 'approved' || !ids.length || ids.some(id => this.get(id).state !== 'done')) throw new DomainError('conflict', m.srv_dynamic_core_missing_proof());
    } else if (weightOf(item) !== 'light' || item.acceptanceChecks?.some(checks => checks?.some(check => check.kind === 'review'))) {
      const verified = latest && this.db.prepare("SELECT id FROM phase_attempts WHERE run_id = ? AND phase = 'dynamic' AND state IN ('approved','complete') AND json_extract(selection, '$.dynamicFinalReview.status') = 'approved' ORDER BY attempt DESC LIMIT 1").get(latest.id);
      if (!verified) throw new DomainError('conflict', m.srv_dynamic_core_missing_proof());
    }
  }

  /** Recheck even legacy Done items before integration; their completion may predate this gate. */
  requireNamedReviews(item: WorkItem, runId?: string | null): void {
    const latest = runId === undefined ? this.db.prepare('SELECT id FROM runs WHERE work_item_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(item.id) as {id:string}|undefined : undefined;
    // The same rule as completion (checkDynamicCompletion): work that went on with open points ends with them, the
    // review it never reached among them; the merge must not ask again for what completion let go.
    if (openPoints(this.db, runId === undefined ? latest?.id : runId).length) return;
    const missing = missingDynamicReviewers(this.db, item, runId === undefined ? latest?.id ?? null : runId);
    if (missing.length) {
      const names = missing.map(id => (this.db.prepare('SELECT name FROM agents WHERE id=?').get(id) as {name:string}|undefined)?.name ?? id);
      throw new DomainError('conflict', m.srv_dynamic_core_named_reviews_missing({names:names.join(', ')}), {reviewerAgentIds:missing});
    }
  }

  /** The skill trust checks, at pin time: trusted in its current version, available, this project's or global. */
  private checkPinnableSkill(skillId: string, projectId: string): void {
    const skill = this.db.prepare('SELECT name, trust, trusted_hash, content_hash, status, project_id FROM skills WHERE id = ?').get(skillId) as
      { name: string; trust: string; trusted_hash: string | null; content_hash: string; status: string; project_id: string | null } | undefined;
    if (!skill) throw new DomainError('not_found', m.srv_work_skill_not_found(), { skillId });
    if (skill.project_id && skill.project_id !== projectId) throw new DomainError('validation_error', m.srv_work_other_project({ name: skill.name }), { skillId });
    if (skill.trust === 'blocked') throw new DomainError('validation_error', m.srv_work_skill_blocked({ name: skill.name }), { skillId });
    if (skill.trust !== 'trusted' || skill.trusted_hash !== skill.content_hash) {
      throw new DomainError('validation_error', m.srv_work_skill_untrusted({ name: skill.name }), { skillId });
    }
    if (skill.status !== 'available') throw new DomainError('validation_error', m.srv_work_skill_missing({ name: skill.name }), { skillId });
  }

  private checkPinnableDocument(documentId: string, projectId: string): void {
    const doc = this.db.prepare('SELECT title, status, project_id FROM knowledge_documents WHERE id = ?').get(documentId) as { title: string; status: string; project_id: string } | undefined;
    if (!doc) throw new DomainError('not_found', m.srv_work_document_not_found(), { documentId });
    if (doc.project_id !== projectId) throw new DomainError('validation_error', m.srv_work_other_project({ name: doc.title }), { documentId });
    if (doc.status !== 'approved') throw new DomainError('validation_error', m.srv_work_document_not_approved({ title: doc.title, status: doc.status }), { documentId });
  }

  /** Who created the work item (the actor of its created event). */
  createdBy(id: string): string | null {
    const row = this.db.prepare("SELECT actor FROM events WHERE type = 'work_item.created' AND json_extract(payload, '$.workItem.id') = ? LIMIT 1").get(id) as { actor: string } | undefined;
    return row?.actor ?? null;
  }

  /**
   * Rewords acceptance criteria in place: a recovery's revise_criterion step and its undo (chat.ts). The
   * list keeps its length, so a Dynamic item's frozen shape holds; a review check that confirmed the old
   * wording confirms the new one, and run proof tied to a changed criterion is kept as superseded audit
   * (it no longer says what it proved). A person's own check is never touched. Every change is recorded
   * with its old and new wording.
   */
  reviseAcceptance(id: string, acceptance: readonly string[], actor: string, record: (criterion: number) => Record<string, unknown> = () => ({})): WorkItem {
    return transaction(this.db, () => {
      const item = this.get(id);
      if (acceptance.length !== item.acceptance.length || acceptance.some((text) => !text.trim())) throw new DomainError('validation_error', m.srv_work_criteria_revision_invalid());
      const changed = item.acceptance.flatMap((text, index) => (text !== acceptance[index] ? [index] : []));
      if (!changed.length) return item;
      const checks = item.acceptanceChecks?.map((list, index) => !changed.includes(index) ? list
        : list?.map((check) => (check.kind === 'review' && check.confirm === item.acceptance[index] ? { ...check, confirm: acceptance[index]! } : check))) ?? null;
      const evidence = item.evidence.map((entry) => entry.kind === 'person' || entry.criterion === null || !changed.includes(entry.criterion) || entry.invalidatedByAttempt
        ? entry : { ...entry, invalidatedByAttempt: CRITERION_REVISION });
      this.db.prepare('UPDATE work_items SET acceptance = ?, acceptance_checks = ?, evidence = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(acceptance), checks ? JSON.stringify(checks) : null, JSON.stringify(evidence), now(), id);
      for (const criterion of changed) {
        this.events.append({ projectId: item.projectId, type: 'work_item.criterion_revised', payload: { workItemId: id, criterion, from: item.acceptance[criterion], to: acceptance[criterion], ...record(criterion) }, actor });
      }
      return this.get(id);
    });
  }

  /** Puts back what a criterion revision changed (the undo of a recovery step, chat.ts): wording, checks and proof as they were. */
  restoreAcceptance(id: string, saved: { acceptance: string[]; acceptanceChecks: AcceptanceChecks | null; evidence: Evidence[] }, actor: string): WorkItem {
    return transaction(this.db, () => {
      const item = this.get(id);
      this.db.prepare('UPDATE work_items SET acceptance = ?, acceptance_checks = ?, evidence = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(saved.acceptance), saved.acceptanceChecks ? JSON.stringify(saved.acceptanceChecks) : null, JSON.stringify(saved.evidence), now(), id);
      for (const [criterion, text] of saved.acceptance.entries()) {
        if (item.acceptance[criterion] !== undefined && item.acceptance[criterion] !== text) {
          this.events.append({ projectId: item.projectId, type: 'work_item.criterion_revised', payload: { workItemId: id, criterion, from: item.acceptance[criterion], to: text }, actor });
        }
      }
      return this.get(id);
    });
  }

  /**
   * Appends what proves acceptance criteria (workflow/evidence.ts): the test, preview and review
   * steps write theirs with the run's id; the person's own check has none and holds for every run.
   */
  addEvidence(id: string, entries: Array<Omit<Evidence, 'at'>>, actor: string): WorkItem {
    return transaction(this.db, () => {
      const item = this.get(id);
      const at = now();
      const added = entries.map((entry) => ({ ...entry, at }));
      const result = this.db.prepare('UPDATE work_items SET evidence = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?')
        .run(JSON.stringify([...item.evidence, ...added]), at, id, item.version);
      if (result.changes !== 1) throw new DomainError('version_conflict', m.srv_work_changed_concurrently());
      this.events.append({ projectId: item.projectId, type: 'work_item.evidence_added', payload: { workItemId: id, entries: added }, actor });
      return this.get(id);
    });
  }

  /**
   * The run's reviews of single criteria stand in for the check kinds it could not produce
   * (`unavailable`), each for the kinds its criterion's checks ask for. Recorded on the entry, so
   * every reader of the evidence sees which proof a review replaced.
   */
  standInReviews(id: string, runId: string | null, unavailable: EvidenceKind[], actor: string, entryKinds: EvidenceKind[] = ['review']): void {
    transaction(this.db, () => {
      const item = this.get(id);
      const entries = item.evidence.map((entry) => {
        if (!entryKinds.includes(entry.kind) || entry.runId !== runId || entry.criterion === null || entry.invalidatedByAttempt) return entry;
        const kinds = (item.acceptanceChecks?.[entry.criterion] ?? []).map((check) => check.kind).filter((kind) => unavailable.includes(kind));
        return kinds.length && JSON.stringify(kinds) !== JSON.stringify(entry.standsInFor ?? []) ? { ...entry, standsInFor: kinds } : entry;
      });
      if (!entries.some((entry, index) => entry !== item.evidence[index])) return;
      this.db.prepare('UPDATE work_items SET evidence = ?, version = version + 1, updated_at = ? WHERE id = ?').run(JSON.stringify(entries), now(), id);
      this.events.append({ projectId: item.projectId, type: 'work_item.evidence_stood_in', payload: { workItemId: id, runId, unavailable }, actor });
    });
  }

  /** Retain superseded proof for audit; changed executable source needs current verification. */
  invalidateRunEvidence(id: string, runId: string, attemptId: string, actor: string): void {
    transaction(this.db, () => {
      const item = this.get(id);
      const entries = item.evidence.map(entry => entry.runId === runId && entry.kind !== 'person' && !entry.invalidatedByAttempt
        ? { ...entry, invalidatedByAttempt: attemptId } : entry);
      if (!entries.some((entry, index) => entry !== item.evidence[index])) return;
      this.db.prepare('UPDATE work_items SET evidence = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(entries), now(), id);
      this.events.append({ projectId: item.projectId, type: 'work_item.evidence_invalidated', payload: { workItemId: id, runId, attemptId }, actor });
    });
  }

  /** Preserve old proof for audit while a fresh Dynamic writing attempt requires new checks. */
  invalidateDynamicEvidence(id: string, runId: string, attemptId: string, actor: string): void {
    transaction(this.db, () => {
      const item = this.get(id);
      if (!item.dynamicContract) return;
      const entries = item.evidence.map(entry => entry.runId === runId && entry.kind !== 'person' && !entry.invalidatedByAttempt
        ? {...entry, invalidatedByAttempt: attemptId} : entry);
      if (!entries.some((entry,index) => entry !== item.evidence[index])) return;
      this.db.prepare('UPDATE work_items SET evidence = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(entries),now(),id);
      this.events.append({projectId:item.projectId,type:'work_item.evidence_invalidated',payload:{workItemId:id,runId,attemptId},actor});
    });
  }

  /** Integration failed after a completed run. Keep its verified evidence and branch for recovery. */
  blockIntegration(id: string, options: { actor: string; reason: string }): WorkItem {
    return this.blockCompleted(id, { ...options, integrationBlocked: true });
  }

  /** Reconcile a finished result without erasing its retained evidence or replaying the task. */
  blockCompleted(id: string, options: { actor: string; reason: string; integrationBlocked?: boolean }): WorkItem {
    return transaction(this.db, () => {
      const item = this.get(id);
      if (item.state !== 'done') return item;
      const result = this.db.prepare("UPDATE work_items SET state = 'blocked', version = version + 1, updated_at = ? WHERE id = ? AND version = ?")
        .run(now(), id, item.version);
      if (result.changes !== 1) throw new DomainError('version_conflict', m.srv_work_changed_concurrently());
      this.events.append({ projectId: item.projectId, type: 'work_item.state_changed',
        payload: { workItemId: id, from: 'done', to: 'blocked', reason: options.reason, version: item.version + 1,
          ...(options.integrationBlocked ? { integrationBlocked: true } : { completionBlocked: true }) },
        actor: options.actor });
      return this.get(id);
    });
  }

  /**
   * Reopens a finished work item (a Sentry issue recurred after its fix). Done is otherwise
   * final, so this is a separate, explicit operation rather than a board transition.
   */
  reopen(id: string, options: { actor: string; reason: string; approvalPhases?: string[] }): WorkItem {
    return transaction(this.db, () => {
      const item = this.get(id);
      if (item.state !== 'done') throw new DomainError('invalid_transition', m.srv_work_reopen_not_done({ state: item.state }));
      const result = this.db.prepare("UPDATE work_items SET state = ?, approval_phases = ?, evidence = '[]', version = version + 1, updated_at = ? WHERE id = ? AND version = ?")
        .run('backlog', JSON.stringify(options.approvalPhases ?? item.approvalPhases), now(), id, item.version);
      if (result.changes !== 1) throw new DomainError('version_conflict', m.srv_work_changed_concurrently());
      this.events.append({
        projectId: item.projectId,
        type: 'work_item.state_changed',
        payload: { workItemId: id, from: 'done', to: 'backlog', reason: options.reason, version: item.version + 1, reopened: true },
        actor: options.actor,
      });
      return this.get(id);
    });
  }

  /** Takes the work item and its subtasks off the board, into the archive. */
  archive(id: string, actor: string): WorkItem[] {
    return transaction(this.db, () => {
      const item = this.live(id);
      if (item.archivedAt) return [];
      const items = this.subtree(id, (w) => `${w}.archived_at IS NULL AND ${w}.deleted_at IS NULL`);
      this.refuseOpenRuns(items, 'archived');
      const timestamp = now();
      for (const i of items) {
        this.db.prepare('UPDATE work_items SET archived_at = ?, version = version + 1, updated_at = ? WHERE id = ?').run(timestamp, timestamp, i.id);
      }
      this.events.append({ projectId: item.projectId, type: 'work_item.archived', payload: { workItemId: id, workItemIds: items.map((i) => i.id), title: item.title }, actor });
      return items.map((i) => this.get(i.id));
    });
  }

  /**
   * Archives the project's done work items: ContentTrail's "archive all items" on the Done column,
   * and with `updatedBefore` its auto-archive (tasks:auto-archive-done). An item goes to the
   * archive with its subtasks, so it goes only when all of them are finished too; a finished
   * subtask of open work goes alone. Done items that stay on the board (an unfinished subtask, or
   * an open run) come back as `kept`.
   */
  archiveDone(projectId: string, actor: string, options: { updatedBefore?: string } = {}): { archived: string[]; kept: string[] } {
    const cutoff = options.updatedBefore ? ' AND updated_at <= ?' : '';
    const due = this.db.prepare(`SELECT id FROM work_items WHERE project_id = ? AND state = 'done' AND ${LIVE}${cutoff}`)
      .all(projectId, ...(options.updatedBefore ? [options.updatedBefore] : [])) as Array<{ id: string }>;
    const archived: string[] = [];
    const kept: string[] = [];
    // Parents first: archiving one takes its subtasks along, which are then skipped.
    const ordered = due.map((r) => ({ id: r.id, depth: this.depth(r.id) })).sort((a, b) => a.depth - b.depth);
    for (const { id } of ordered) {
      if (!this.onBoard(id)) continue;
      if (this.descendants(id).some((c) => c.state !== 'done' && c.state !== 'cancelled')) {
        kept.push(id);
        continue;
      }
      try {
        archived.push(...this.archive(id, actor).map((i) => i.id));
      } catch (error) {
        if (!(error instanceof DomainError)) console.error(`archive of work item ${id} failed`, error);
        kept.push(id);
      }
    }
    return { archived, kept };
  }

  /** Puts an archived work item back on the board, with the subtasks archived together with it. */
  restore(id: string, actor: string): WorkItem[] {
    return transaction(this.db, () => {
      const item = this.live(id);
      if (!item.archivedAt) throw new DomainError('conflict', m.srv_work_not_archived(), { workItemId: id });
      const items = this.subtree(id, (w) => `${w}.deleted_at IS NULL AND ${w}.archived_at = ?`, item.archivedAt);
      const timestamp = now();
      for (const i of items) {
        this.db.prepare('UPDATE work_items SET archived_at = NULL, version = version + 1, updated_at = ? WHERE id = ?').run(timestamp, i.id);
      }
      const restored = items.map((i) => this.get(i.id));
      this.events.append({
        projectId: item.projectId,
        type: 'work_item.restored',
        payload: { workItemId: id, workItemIds: restored.map((i) => i.id), workItems: restored.map((i) => ({ ...i, dependsOn: this.dependencies(i.id).map((d) => d.id) })) },
        actor,
      });
      return restored;
    });
  }

  /**
   * Deletes the work item and its subtasks (archived ones too) from the board, the archive and
   * every list. Their rows, runs, events and branches stay: the audit trail is never rewritten.
   */
  remove(id: string, actor: string): WorkItem[] {
    return transaction(this.db, () => {
      const item = this.live(id);
      const items = this.subtree(id, (w) => `${w}.deleted_at IS NULL`);
      this.refuseOpenRuns(items, 'deleted');
      const timestamp = now();
      for (const i of items) {
        this.db.prepare('UPDATE work_items SET deleted_at = ?, version = version + 1, updated_at = ? WHERE id = ?').run(timestamp, timestamp, i.id);
      }
      this.events.append({ projectId: item.projectId, type: 'work_item.deleted', payload: { workItemId: id, workItemIds: items.map((i) => i.id), title: item.title }, actor });
      return items;
    });
  }

  /** True when the work item exists and is on the board (neither archived nor deleted). */
  onBoard(id: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM work_items WHERE id = ? AND ${LIVE}`).get(id));
  }

  /** A work item that has not been deleted. */
  private live(id: string): WorkItem {
    const row = this.db.prepare('SELECT deleted_at FROM work_items WHERE id = ?').get(id) as { deleted_at: string | null } | undefined;
    if (!row || row.deleted_at) throw new DomainError('not_found', m.srv_work_work_item_not_found(), { workItemId: id });
    return this.get(id);
  }

  /** The work item and its subtasks at any depth, each matching `where` (given the table alias). */
  private subtree(id: string, where: (w: string) => string, ...params: string[]): WorkItem[] {
    return (this.db.prepare(`
      WITH RECURSIVE tree(id) AS (
        SELECT w.id FROM work_items w WHERE w.id = ? AND ${where('w')}
        UNION ALL
        SELECT c.id FROM work_items c JOIN tree t ON c.parent_id = t.id WHERE ${where('c')}
      )
      SELECT work_items.* FROM work_items JOIN tree ON tree.id = work_items.id ORDER BY work_items.created_at
    `).all(id, ...params, ...params) as unknown as WorkItemRow[]).map(toWorkItem);
  }

  /** Work with an agent on it (an active, paused or approval-waiting run) is stopped first. */
  private refuseOpenRuns(items: WorkItem[], what: 'archived' | 'deleted'): void {
    const busy = items.filter((i) => this.db.prepare("SELECT 1 FROM runs WHERE work_item_id = ? AND state IN ('active', 'waiting_approval', 'paused')").get(i.id));
    if (busy.length) {
      const title = busy[0]!.title;
      const message = what === 'archived' ? m.srv_work_open_run_archive({ title }) : m.srv_work_open_run_delete({ title });
      throw new DomainError('conflict', message, { busy: busy.map((i) => ({ id: i.id, title: i.title })) });
    }
  }

  /** Approval gates of a work item (Sentry mode changes set them before a run starts). */
  setApprovalPhases(id: string, phases: string[]): void {
    this.db.prepare('UPDATE work_items SET approval_phases = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(phases), now(), id);
  }

  private reachable(from: string, target: string): boolean {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) {
      const current = stack.pop()!;
      if (current === target) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      // A parent's completion also waits for its children. Include those implicit edges so a
      // child cannot wait for its own ancestor, even through a different task hierarchy.
      const next = this.db.prepare(`SELECT depends_on_id FROM work_item_dependencies WHERE work_item_id = ?
        UNION SELECT id AS depends_on_id FROM work_items WHERE parent_id = ? AND archived_at IS NULL AND deleted_at IS NULL`)
        .all(current, current) as Array<{ depends_on_id: string }>;
      for (const n of next) stack.push(n.depends_on_id);
    }
    return false;
  }
}

/** ContentTrail's normalizeSubtaskTitle: case and punctuation do not make a title different. */
function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function toWorkItem(row: WorkItemRow): WorkItem {
  return {
    scheduledTaskId: row.scheduled_task_id ?? null,
    dueAt: row.due_at ?? null,
    id: row.id,
    projectId: row.project_id,
    parentId: row.parent_id,
    type: row.type,
    title: row.title,
    description: row.description,
    acceptance: JSON.parse(row.acceptance) as string[],
    acceptanceChecks: row.acceptance_checks ? JSON.parse(row.acceptance_checks) as AcceptanceChecks : null,
    dynamicContract: row.dynamic_contract ? JSON.parse(row.dynamic_contract) as DynamicContract : null,
    dynamicState: JSON.parse(row.dynamic_state ?? '{}') as Record<string, unknown>,
    priority: row.priority,
    state: row.state,
    template: row.template,
    preferredLeadAgentId: row.preferred_lead_agent_id,
    allocationMode: row.allocation_mode,
    manualReviewerIds: JSON.parse(row.manual_reviewer_ids) as string[],
    approvalPhases: JSON.parse(row.approval_phases) as string[],
    pinnedSkillIds: JSON.parse(row.pinned_skill_ids) as string[],
    pinnedDocumentIds: JSON.parse(row.pinned_document_ids) as string[],
    source: row.source,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at ?? null,
    runPolicy: JSON.parse(row.run_policy ?? '{}') as RunPolicy,
    chatConversationId: row.chat_conversation_id ?? null,
    briefAuthor: row.brief_author ?? null,
    evidence: JSON.parse(row.evidence ?? '[]') as Evidence[],
  };
}
