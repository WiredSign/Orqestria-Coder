/**
 * Agent Hub tasks: what happens when the person gives the speaker a task instead of a question.
 *
 * 1. The speaker recognises the task and says so in a `orqestria-task` block; by the project's task
 *    settings the chat asks the person how to carry it through (the autonomy level), or goes on
 *    with the composer's level straight away.
 * 2. Up to `planningOpinions` teammates the speaker names give their planning view.
 * 3. The speaker writes the specification and acceptance criteria and assigns the work: one lead
 *    with reviewers, or subtasks with their own. Cortex may lead or review on models it picks.
 *    The specification is pinned at the top of the chat.
 * 4. The work items run on the board's engine with the task settings as their run policy
 *    (review rounds, restarts, reviewer strictness), and the chat follows them.
 * 5. When the work is done it is merged into the chosen branch (main or master by default).
 *
 * The task's autonomy level decides the questions: "approval" asks before starting and before
 * merging, "autonomous" never asks, "auto" lets the speaker decide by how critical the work is.
 *
 * A work item that stays blocked gets an unblock round (docs/superpowers/specs/2026-10-21-hub-stuck-tasks-design.md):
 * the speaker reads the block, may ask up to two teammates, and decides. In Autonomous mode its
 * recommended way is carried out unless the situation is serious, in Auto mode unless it is
 * serious or assumed; otherwise the person picks.
 */
import { IDENTITY_HANDOVER_RULE } from './identityRule.ts';
import { metricGoalSchema, type MetricGoal } from './workflow/metricLoop.ts';
import { parseModelOutput } from './workflow/modelOutput.ts';
import { z } from 'zod';
import { roadmapClassificationSchema, type RoadmapClassification } from './roadmap/classification.ts';
import type { RoadmapTaskApproval } from './roadmap/types.ts';
import type { GoLiveNote } from './golive/service.ts';
import { handoffContent, type TaskHandoff } from './handoff.ts';
import { getLocale, isLocale, m, type Locale, type LocalizedString } from '@orqestria/i18n';
import { LANGUAGE_NAMES } from './locale.ts';
import type { ProviderId } from '@orqestria/providers';
import type { BlockDetail } from './blockReasons.ts';
import { CONSULT_FENCE } from './chatRound.ts';
import type { Db } from './db.ts';
import { now, transaction } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import { ACCEPTANCE_CRITERIA_RULE, OWN_RUN_RULE, PERSON_QUESTION_RULE, PLAIN_SUMMARY_RULE, REAL_LIMITS_RULE } from './executionPolicy.ts';
import { isBranchName } from './integration.ts';
import type { ProjectRegistry } from './projects.ts';
import { requestedSkillIdsSchema, SKILL_CHOICE_RULE } from './skillIds.ts';
import { REVIEW_STRICTNESS, WEIGHTS, WORK_ITEM_TYPES, type WorkItemType, type TaskModelAllocation, type ModelChoice, type ReviewStrictness, type Weight } from './workItems.ts';
import type { AcceptanceCheck, AcceptanceChecks } from './workflow/evidence.ts';
import { mergedResponsibilities, parseResponsibilities, RESPONSIBILITIES_RULE, type Responsibility } from './responsibilities.ts';
import { blockRetryPrompt, hasFence, type BlockShape } from './workflow/blockRetry.ts';
import { recoveryWaitSchema, recoveryStrategySchema, type RecoveryWaitRequest, type RecoveryBinding, type RecoveryStrategy } from './runRecovery.ts';
import { describeWorkflowsForPrompt, type Workflow } from './workflow/steps.ts';
import { DISCOVERY_BRIEF, LAUNCH_SETUP_BRIEF } from './launch/agentTry.ts';
import { DECISION_BASES, DECISION_CLASSES, type HubDecision } from './workflow/reviewDecisions.ts';

export const TASK_FENCE = 'orqestria-task';
export const SPEC_FENCE = 'orqestria-task-spec';
/** The specification as the retry shows it (blockRetry.ts): what extractSpec needs at the least. */
export const SPEC_BLOCK: BlockShape = { fence: SPEC_FENCE, example: '{"title": "Short imperative title", "description": "What and why", "acceptance": ["An observable, testable result"], "lead": {"agent": "Name"}, "reviewers": [{"agent": "Name"}], "subtasks": []}' };
export const UNBLOCK_FENCE = 'orqestria-unblock';
/** The recovery decision as the block retry names it (blockRetry.ts). */
export const UNBLOCK_BLOCK: BlockShape = { fence: UNBLOCK_FENCE, example: '{"outcome": "recover", "choices": [{"kind": "repair_current", "label": "What the person reads", "instruction": "What the lead must do now", "reversible": true, "environment": "local", "ownerEffect": "none"}], "serious": false, "why": "", "assumed": false}' };
/** The speaker's draft of the project's goals, asked for with the first specification of a project that has none. */
export const GOALS_FENCE = 'orqestria-goals';
/** The speaker's decisions in the person's place (workflow/reviewDecisions.ts HubDecision), recorded in Knowledge. */
export const DECISIONS_FENCE = 'orqestria-decisions';
const MAX_DECISIONS = 10;
const QUESTION_ID = /^[a-z0-9][a-z0-9-]{2,79}$/;
/** A goals draft is at most this long (Knowledge `project:goals`). */
const GOALS_DRAFT_CHARS = 3000;
export const AUTONOMY = ['auto', 'autonomous', 'approval'] as const;
export type Autonomy = (typeof AUTONOMY)[number];
/** How much ceremony a task given in the Hub gets: the team's full path, or one lead building it at once (quick). */
export const WORK_MODES = ['team', 'quick'] as const;
export type WorkMode = (typeof WORK_MODES)[number];
export const ROADMAP_SCOPE_AUTHORITIES = ['propose', 'must', 'expand'] as const;
export type RoadmapScopeAuthority = (typeof ROADMAP_SCOPE_AUTHORITIES)[number];
export const MAX_SUBTASKS = 20;
export const MAX_AUTO_UNBLOCKS = 3;
export { RUNTIME_ACTOR } from './workflow/recoveryHold.ts';
import { NO_EFFECT_LIMIT, type LadderClass } from './workflow/recoveryLadder.ts';
import type { LeadLevel } from './workflow/levels.ts';
import { GATE_FIELDS, type GateField } from './workflow/expertMcp.ts';
import type { AllowanceId } from './workflow/allowances.ts';
import { CHECK_TIME_LIMIT_MS } from './testCommand.ts';
export const MAX_REVIEWERS = 3;
/** How many more times the speaker is asked for a specification whose block cannot be used. */
export const SPEC_RETRIES = 2;
/** How long a teammate's planning view may take before the task goes on without it. */
export const CONSULT_TIMEOUT_MS = 10 * 60_000;
/** Ways forward one unblock decision offers; the person also always has "Stop this task". */
const MAX_UNBLOCK_CHOICES = 3;
// ------------------------------------------------------------------ settings

export interface HubTaskSettings {
  /** When the person gives a task: ask how to carry it through, or go on with the composer's autonomy level. */
  onTask: 'ask' | 'go';
  /** Teammates asked for a planning view before the specification (0: none). */
  planningOpinions: number;
  /** Revision rounds per phase before a run is blocked. */
  reviewRounds: number;
  /** Automatic restarts after a run is blocked by review findings or failing tests. */
  restarts: number;
  /** How hard the reviewers judge. */
  strictness: ReviewStrictness;
  /** Merge the finished work into `mergeBranch`. */
  mergeAtEnd: boolean;
  /** The branch to merge into; null: the repository's main branch (main or master). */
  mergeBranch: string | null;
}

/** The authority which owns a durable task; not a second project configuration. */
export interface TaskSettings extends HubTaskSettings {
  /** The person gave it in the quick work mode: one lead, at most one view, one reviewer and one revision round. */
  quick?: true;
  /** The runtime started it to make the design directions the person chooses from before screens are built (design first). */
  designDirections?: true;
  /** Durable post-assessment planning; activation releases only this task. */
  foundationHandoff?: { intent: 'plan' | 'implement'; requiredAgentId?: string };
  projectLead?: { agentId: string | null; revision: number; manual?: true; cortexFallback?: true };
  /** The project run this task belongs to. projectRunCharged marks slice settlement (legacy: post-paid charge). */
  projectRunId?: string;
  projectRunCharged?: true;
  projectRunStage?: 'research' | 'business' | 'design' | 'build' | 'ideate';
  /** Existing Board auto-pull authority; one allowance survives selection revisions and restarts. */
  backlogCoordination?: { version: 1; authority: 'board_auto_pull'; selected?: { workItemId: string; version: number; title: string; description: string; acceptance: string[]; roadmapItemIds: string[] } };
  leadBudget?: import('./projectLeadResources.ts').LeadBudget;
  /** Immutable accepted scope, captured by the explicit start before paid planning. */
  leadScope?: { version: 1; title: string; summary: string; sourceMessageId: string; roadmap: Array<{ itemId: string; version: number; criteria: Record<string, number> }> };
  dynamicRootItemId?: string;
  /** The language of the person's request that gave the task: texts written in their name (the goals draft's title) use it. */
  locale?: Locale;
  /** The task Open project gave an agent: make the project start and answer (launch/agentTry.ts); one is open per project at a time. */
  launchSetup?: true;
  /** The task that gets to know an existing project (projectDiscovery.ts); it is also its launch set-up. */
  discovery?: true;
}

export const HUB_TASK_DEFAULTS: HubTaskSettings = {
  onTask: 'ask',
  planningOpinions: 3,
  reviewRounds: 3,
  restarts: 1,
  strictness: 'balanced',
  mergeAtEnd: true,
  mergeBranch: null,
};

export const HUB_TASK_LIMITS = {
  planningOpinions: [0, 5],
  reviewRounds: [1, 10],
  restarts: [0, 5],
} as const;

const SETTINGS_KEY = 'hubTask';

/** The project's task settings: its stored values clamped to their ranges, the defaults for the rest. */
export function hubTaskSettings(projects: ProjectRegistry, projectId: string): HubTaskSettings {
  const stored = projects.get(projectId).settings[SETTINGS_KEY];
  return normalizeSettings(stored && typeof stored === 'object' ? stored as Record<string, unknown> : {});
}

function normalizeSettings(raw: Record<string, unknown>): HubTaskSettings {
  const out = { ...HUB_TASK_DEFAULTS };
  // "chat" and "board", stored before 2026-10-21, skipped the question as "go" does.
  if (raw.onTask === 'ask') out.onTask = 'ask';
  else if (raw.onTask === 'go' || raw.onTask === 'chat' || raw.onTask === 'board') out.onTask = 'go';
  for (const key of Object.keys(HUB_TASK_LIMITS) as Array<keyof typeof HUB_TASK_LIMITS>) {
    const value = raw[key];
    const [min, max] = HUB_TASK_LIMITS[key];
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = Math.max(min, Math.min(max, Math.trunc(value)));
  }
  if (REVIEW_STRICTNESS.includes(raw.strictness as ReviewStrictness)) out.strictness = raw.strictness as ReviewStrictness;
  if (typeof raw.mergeAtEnd === 'boolean') out.mergeAtEnd = raw.mergeAtEnd;
  if (raw.mergeBranch === null || (typeof raw.mergeBranch === 'string' && isBranchName(raw.mergeBranch))) out.mergeBranch = raw.mergeBranch as string | null;
  return out;
}

export function updateHubTaskSettings(projects: ProjectRegistry, projectId: string, patch: Partial<HubTaskSettings>, actor: string): HubTaskSettings {
  const project = projects.get(projectId);
  if (patch.mergeBranch !== undefined && patch.mergeBranch !== null && !isBranchName(patch.mergeBranch)) {
    throw new DomainError('validation_error', m.srv_work_invalid_branch(), { branch: patch.mergeBranch });
  }
  for (const key of Object.keys(HUB_TASK_LIMITS) as Array<keyof typeof HUB_TASK_LIMITS>) {
    const value = patch[key];
    const [min, max] = HUB_TASK_LIMITS[key];
    if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
      throw new DomainError('validation_error', m.srv_work_hub_setting_range({ key, min, max }));
    }
  }
  const next = normalizeSettings({ ...hubTaskSettings(projects, projectId), ...patch });
  projects.update(projectId, { settings: { ...project.settings, [SETTINGS_KEY]: next } }, actor);
  return next;
}

// ------------------------------------------------------------------ tasks

export type ChatTaskStatus =
  | 'choosing' | 'consulting' | 'specifying' | 'awaiting_start' | 'created' | 'running' | 'unblocking' | 'awaiting_unblock'
  | 'awaiting_merge' | 'merging' | 'done' | 'failed' | 'cancelled';

/** The statuses a task has before its work starts: the person can still cancel it (ChatService.cancelTask). */
export const CANCELLABLE: readonly ChatTaskStatus[] = ['choosing', 'consulting', 'specifying', 'awaiting_start'];
/** A task in these waits for the person: the Hub counts its conversation in red. */
export const TASK_WAITING: readonly ChatTaskStatus[] = ['choosing', 'awaiting_start', 'awaiting_unblock', 'awaiting_merge'];
/** A task in these has agents at work: its conversation counts in blue. */
export const TASK_WORKING: readonly ChatTaskStatus[] = ['consulting', 'specifying', 'running', 'unblocking', 'merging'];

export interface TaskAssignee {
  allocation?: TaskModelAllocation;
  /** A team member's name, or "Cortex". */
  agent: string;
  provider?: ProviderId;
  model?: string | null;
  effort?: string | null;
}

export interface TaskSpecPart {
  type?: WorkItemType;
  /** Explicit product classification; omitted legacy fields are repaired by the execution preflight. */
  roadmap?: RoadmapClassification;
  title: string;
  description: string;
  acceptance: string[];
  /** Checks are separate from the observable outcome text. */
  acceptanceChecks?: AcceptanceChecks | null;
  lead: TaskAssignee | null;
  reviewers: TaskAssignee[];
  /** Indexes of the subtasks this one waits for. */
  dependsOn: number[];
  /** Existing work items in the same project, including another task's children. */
  dependsOnWorkItemIds?: string[];
  /** Workflow key (`small`, `task`, `bug`, `spike`, or `wf_…`) chosen for this work item. */
  workflow?: string | null;
  /** The Roadmap parts this work item builds (Roadmap design C23); checked against the project when it is made. */
  roadmapItemIds?: string[];
  /** How much checking the item gets (workItems.ts `Weight`), with the speaker's one-line reason. */
  weight?: Weight;
  weightReason?: string;
  /** Local skill IDs the work needs, independent of its wording. */
  skillIds?: string[];
  /** The project lead's own bar for this part, in its professional judgement; it reaches the builder and the reviewers. */
  standard?: string;
  /** The project lead judges this part's result itself: it sits among the reviewers and the builder gets its methods. */
  leadReviews?: boolean;
  /** It lays a foundation the later parts build on (FOUNDATION_RULE): it keeps its own lead and the project lead judges it. */
  foundation?: boolean;
  /** A foundation judged by looking at it (EYE_RULE): rendered directions are compared before it is built. */
  judgedByEye?: boolean;
  /** One number the part pushes (METRIC_RULE): its build runs as the metric loop. */
  metric?: MetricGoal;
}

/** How long the project lead's standard for one part may be. */
export const LEAD_STANDARD_CHARS = 1500;

/**
 * The lead's answer how the work relates to the product's look (design first): "create" builds screens whose look is
 * not chosen yet, "follow" builds screens to an accepted design or an existing product's own look (an adapted
 * open-source product), "directions" makes the design directions the person chooses from, "none" touches no screens.
 */
export const VISUAL_DESIGNS = ['create', 'follow', 'directions', 'none'] as const;
export type VisualDesign = typeof VISUAL_DESIGNS[number];

export interface TaskSpec extends TaskSpecPart {
  /** A concrete decision the person must settle before implementation; above Auto only with a field that makes it theirs. */
  blockingQuestion?: string;
  /** What makes blockingQuestion the person's (levels.ts personNeeded). */
  blockingField?: GateField;
  /** Server-owned reply ids; the model's JSON cannot supply these. */
  roadmapMessageIds?: string[];
  /** Server-owned: the agent that wrote this specification (learning/briefAuthor.ts), set when it is accepted. */
  author?: string;
  /** The person's durable start decision, including an explicit empty selection. */
  roadmapApprovalIds?: string[];
  subtasks: TaskSpecPart[];
  /** A project run's must-have additions (autonomous project run design §6): a new part the original scope needs, with why. */
  roadmapMust?: Array<{ title: string; parentId: string | null; reason: string }>;
  /** How the project lead's mandate regulates Roadmap scope additions during a project run: propose only, +20% must-haves, or expanded scope/next-release authority. */
  roadmapScopeAuthority?: RoadmapScopeAuthority;
  /** Ideas (pending proposal IDs or uncommitted Roadmap item IDs) the lead promotes into the next release (release + 1) once the current release's scope is verified. */
  roadmapNextRelease?: { releaseGoal?: string; ideaIds: string[] };
  /** A project run's criteria (ids) only the owner can prove: a real account, real data or publishing. */
  roadmapOwnerOnly?: string[];
  /** The team's ready ideas the coordinator took into this task (hubTeamIdeas.ts). */
  teamIdeaIds?: string[];
  /** Unfinished work the lead set aside whose task ended: its uncommitted changes are put away (roadmap/discardLeftovers.ts). */
  discardLeftoverWorkItemIds?: string[];
  /** A project run's research slice: whether people use the product through screens (projectRun.ts ProductInterface). */
  productInterface?: 'screens' | 'none';
  /** The plan's professional areas: who answers for each, who checks it independently, and what shows it. */
  responsibilities?: Responsibility[];
  /** How the work relates to the product's look (VisualDesign); "create" waits for the person's design choice. */
  visualDesign?: VisualDesign;
  /** "auto" autonomy: the speaker thinks the person should approve the start, or the merge. */
  askBeforeStart: boolean;
  askBeforeMerge: boolean;
  reason: string;
}

/**
 * The question a task waits on. text is stored in English for readers without a UI; the UI says it
 * in its own language from the kind and its fields (reason, branch), which questions stored before
 * 2026-10-19 do not have, so those show their text.
 */
export type TaskMachineReason =
  | { kind: 'completion_missing' | 'completion_handoff' | 'completion_merge' | 'planning_unknown' | 'recovery_changed' | 'recovery_wait_expired' | 'design_choice' }
  /** `missing`: the agreed outcomes the epic still has no proof for, in the person's words. */
  | { kind: 'dynamic_business'; missing?: string[] }
  | { kind: 'completion_run' | 'completion_requirements' | 'completion_evidence' | 'completion_preview' | 'completion_cleanup'; title: string;
      workItemId?: string; verificationFault?: import('./blockReasons.ts').CompletionVerificationFault }
  | { kind: 'budget_used'; max: number }
  /** A wait ended because the task it waited on stopped and waits on another itself. */
  | { kind: 'recovery_dependency_stuck'; title: string; unmerged?: boolean }
  /** The task or the project reached a Board token limit: only the person lets it spend more. */
  | { kind: 'token_budget_used'; scope: 'task' | 'project'; used: number; max: number };

/**
 * Why the host gave a decision to the person, stored as its kind so every reader says it in its own language: the
 * owner's field a way forward touched, a level-2 way forward the host would not apply by itself, or a scope it could
 * not verify below Autonomous.
 */
export type HostReason =
  | { kind: 'owner_decision'; reason: Exclude<import('./workflow/levels.ts').OwnerReason, 'approval'> }
  | { kind: 'level2_refused'; refusal: import('./workflow/recoveryLevel2.ts').Level2Refusal; risk?: RiskKind }
  | { kind: 'scope_unverified' };

const RISK_TEXT: Record<RiskKind, () => LocalizedString> = {
  data: () => m.srv_chat_risk_data(), access: () => m.srv_chat_risk_access(), money: () => m.srv_chat_risk_money(), publish: () => m.srv_chat_risk_publish(),
};
const LEVEL2_REFUSAL_TEXT: Record<import('./workflow/recoveryLevel2.ts').Level2Refusal, () => LocalizedString> = {
  risky: () => m.srv_chat_recovery_level2_reason_risky(),
  owner: () => m.srv_chat_recovery_level2_reason_owner(),
  criteria: () => m.srv_chat_recovery_level2_reason_criteria(),
  obligation: () => m.srv_chat_recovery_level2_reason_obligation(),
  outcome: () => m.srv_chat_recovery_level2_reason_outcome(),
};

/** A level-2 or scope reason in the current language; null for an owner's field, which its readers word themselves. */
export function hostReasonText(reason: HostReason): LocalizedString | null {
  if (reason.kind === 'level2_refused') {
    // The one risk the gate found (allowances.ts allowedRisk), when the card stored it; older cards keep the general sentence.
    const named = reason.refusal === 'risky' && reason.risk ? m.srv_chat_recovery_level2_reason_risk({ risk: RISK_TEXT[reason.risk]() }) : null;
    return m.srv_chat_recovery_level2_refused({ reason: named ?? LEVEL2_REFUSAL_TEXT[reason.refusal]() });
  }
  return reason.kind === 'scope_unverified' ? m.srv_chat_recovery_scope_unverified() : null;
}

/** Stored descriptors remain translatable; agent-authored reasons keep their original words. */
export function taskMachineReasonText(reason: TaskMachineReason): LocalizedString {
  switch (reason.kind) {
    case 'dynamic_business': return reason.missing?.length ? m.srv_dynamic_hub_business_missing({ outcomes: reason.missing.join('; ') }) : m.srv_dynamic_hub_business_waiting();
    case 'completion_missing': return m.srv_chat_completion_missing();
    case 'completion_handoff': return m.srv_chat_completion_handoff();
    case 'completion_merge': return m.srv_chat_completion_merge();
    case 'completion_cleanup': return m.srv_chat_completion_cleanup({ title: reason.title });
    case 'recovery_changed': return m.srv_chat_recovery_changed();
    case 'recovery_wait_expired': return m.srv_chat_recovery_wait_expired();
    case 'recovery_dependency_stuck': return reason.unmerged ? m.srv_chat_recovery_wait_unmerged({ task: reason.title }) : m.srv_chat_recovery_wait_stuck({ task: reason.title });
    case 'token_budget_used': return reason.scope === 'task' ? m.task_block_token_budget_task({ used: reason.used, max: reason.max }) : m.task_block_token_budget_project({ used: reason.used, max: reason.max });
    case 'planning_unknown': return m.srv_chat_recovery_planning_unknown();
    case 'design_choice': return m.srv_chat_design_choice_waiting();
    case 'completion_run': return m.srv_chat_completion_run({ title: reason.title });
    case 'completion_requirements': return m.srv_chat_completion_requirements({ title: reason.title });
    case 'completion_evidence': return m.srv_chat_completion_evidence({ title: reason.title });
    case 'completion_preview': return m.srv_chat_completion_preview({ title: reason.title });
    case 'budget_used': return m.task_block_budget_used({ max: reason.max });
  }
}

/** One open point in words: the work item, the gate and what the gate left open. */
export function openPointText(title: string, gate: import('./blockReasons.ts').OpenGate, lines: string[]): LocalizedString {
  const points = lines.join('; ');
  if (gate === 'tests') return m.srv_chat_open_points_tests({ title });
  if (!points) return m.srv_chat_open_points_unnamed({ title });
  return gate === 'review' ? m.srv_chat_open_points_review({ title, points }) : gate === 'obstacle' ? m.srv_chat_open_points_obstacle({ title, points }) : m.srv_chat_open_points_proof({ title, points });
}

export type RecoveryStopReason = 'owner_decision' | 'recovery_exhausted' | 'technical_stop';
export type TaskQuestion =
  /** reason: why the speaker asks, in its own words; null when it gave none. */
  | { kind: 'start'; text: string; reason?: string | null; roadmap?: import('./roadmap/types.ts').RoadmapTaskApproval }
  /** branch: where the work is merged into. publish: automatic go-live is on, so a yes merges and publishes (golive/service.ts). */
  | { kind: 'merge'; text: string; branch?: string; publish?: boolean }
  /**
   * A work item stayed blocked. choices: the speaker's ways forward, its recommendation first; none
   * when it could not decide or the block is not one the agents can work on (the person can try
   * again). serious: the speaker found it serious (why says so), which is why an Autonomous task asks.
   * held: on a card for a used-up allowance, the round that card stopped (HeldRound).
   */
  | { kind: 'unblock'; stopReason?: RecoveryStopReason; recoveryExhaustedKey?: string; ownerField?: GateField; waitingForAgentId?: string; recovery?: RecoveryBinding; block?: import('./blockReasons.ts').BlockDetail; text: string; workItemId: string | null; title: string; speaker: string; choices: UnblockChoice[]; serious: boolean; why: string | null; machineReason?: TaskMachineReason; hostReason?: HostReason; businessCheck?: true; resumePlanning?: 'consulting' | 'specifying'; ifUndecided?: string; held?: HeldRound };

/** A way forward for a stuck work item: the button the person reads, and what the lead must do. */
export interface UnblockChoice extends RecoveryStrategy {
  label: string;
  instruction: string;
  /** Optional existing teammate to lead the resumed work instead of its current lead. */
  lead?: string;
  /** What this way forward costs or gives up (time, money, scope, risk), one line; absent when the speaker said nothing. */
  cost?: string;
  /** The lead's own pick among its answers to the owner (chat/ownerQuestion.ts): the only one that card stars. */
  recommended?: true;
}

/** The speaker's `orqestria-unblock` block. */
export interface UnblockDecision {
  outcome?: 'recover' | 'wait' | 'human';
  wait?: RecoveryWaitRequest;
  choices: UnblockChoice[];
  serious: boolean;
  why: string;
  /** The speaker decided for lack of information rather than from what is known: the person sees it as an assumption. */
  assumed: boolean;
  /** One plain sentence for the person: what happens if they do not decide. */
  ifUndecided?: string;
  /** With outcome human or serious: what makes it the person's (levels.ts personNeeded); without one it is the agents'. */
  ownerField?: GateField;
  /** With ownerField asked: the person's own words saying they want to decide it, copied exactly (ChatService checks them). */
  askedQuote?: string;
  /** The speaker read the whole log of every interrupted execution shown and it holds no operation outside this machine. */
  reconciled?: true;
}

/**
 * A stuck work item's round: the speaker reads the block, the teammates it asked answer, then it
 * decides. A lead's own question to a teammate (lead_question) is a round of one view: the named
 * teammate answers and the run goes on with the answer; nobody decides.
 */
export interface TaskUnblock {
  workItemId: string;
  /** Catalog acquisition rounds for this blocked episode, persisted across restart. */
  staffingAttempts?: number;
  stage: 'diagnosis' | 'views' | 'decision' | 'lead_question' | 'business';
  /** The teammates the diagnosis asked, each with its question; the one the lead asked. */
  ask: Array<{ agent: string; question: string }>;
  /** How many of them were asked already. */
  next: number;
  /** Why the run is blocked, in English. */
  reason: string;
  /** The lead that asked (lead_question). */
  lead?: string;
  /** The speaker's last decision block could not be read (extractUnblock): the decision step asks again with it, once. */
  blockProblem?: string;
  /** The host refused the speaker's way forward for a technical reason: the decision step asks again with it, once. */
  refused?: LeadRefusal;
  /** How many times this round's ways forward went back to the speaker (MAX_LEAD_REFUSALS), and what the host observed last. */
  refusals?: number;
  refusedDetail?: string;
  /** The speaker was asked once to confirm a declared ownerEffect "none" its words contradicted; its next "none" stands. */
  effectAsked?: boolean;
  /** The card the person would have got at that refusal, and gets when the second decision brings nothing usable. */
  refusedCard?: { decision: UnblockDecision; park: boolean };
}

/**
 * A round the used-up allowance stopped, kept on the person's card for more runs as far as it got: the round as it
 * stood, and the recorded event of the decision it had reached (none: it stopped at a step it had no run for). The
 * person's restart goes on from there instead of paying for the same diagnosis, views and decision again.
 */
export interface HeldRound {
  current: TaskUnblock;
  decisionEventId?: number;
}

/**
 * Why the host refused a way forward the speaker chose, when the reason is technical: the speaker
 * hears it and decides once more, instead of the person reading it. What is the person's own
 * (money, publishing, live data, access, a person's allocation, a changed mandate) never lands here.
 */
export type LeadRefusal = 'effect_unconfirmed' | 'dispatch_refused' | 'operation_intent' | 'basis_unknown' | 'rulings_invalid' | 'plan_invalid' | 'no_change' | 'level2_criteria' | 'level2_obligation' | 'stand_in' | 'class_repeated' | 'lead_unknown' | 'lead_missing' | 'allocation_repeated' | 'no_effect' | 'wait_met';

/** The refusal as the speaker reads it. Model input: not translated. */
const LEAD_REFUSAL_TEXT: Record<LeadRefusal, string> = {
  operation_intent: 'the operation text may contain an owner-reserved effect. Re-read the original proposal and its evidence. Return only the actions actually requested in label/instruction (including any nested plan or verification). Put explicit prohibitions in constraints: preserve_data, no_publication, preserve_access. These only restrict execution; they grant no permission. Never hide a requested effect in a constraint, example, quote or rationale. If any requested, conditional, live-data or ambiguous destructive effect remains, use outcome human and the corresponding ownerField. If the original only prohibited an effect, preserve that prohibition as a constraint and state the actual local operation. Do not remove a real operation to pass the gate',
  plan_invalid: 'replan needs the current root expectedRevision, an observedGap supported by this run evidence, and ordered steps covering only and every original criterion. It stays in this Dynamic task, is reversible, and changes neither scope nor permissions',
  effect_unconfirmed: 'its ownerEffect is "none", but its words read as an owner step (see the words below). If the step itself does that, name the field in ownerEffect; if the words only forbid it or describe the situation, keep "none" and say the action plainly',
  dispatch_refused: 'the host could not start it in the current state of the task (see what it observed below); fix the way forward to fit that state or choose another',
  basis_unknown: 'none of its evidenceRefs contains an attempt or artifact id of this run; cite the ids given in the evidence',
  rulings_invalid: 'a ruling names no open finding, rejects a finding that names an acceptance criterion, moves one later where no later step exists, or gives no reason',
  no_change: 'the allowance was renewed, so the way forward must say in changeFromPrevious what concretely changes, and it did not',
  level2_criteria: 'a method change or decomposition must keep every acceptance criterion in criteria (zero-based) and give evidenceRefs, changeFromPrevious and verification',
  level2_obligation: 'a dropped obligation must be exactly one sentence of the description that names a teammate',
  wait_met: 'what it waits for is there already (a free place for a run, the licence or that provider), so waiting would only repeat the same check on the same work. Used-up fix or review rounds are no lack of capacity: the work needs a change. Choose outcome recover with the way forward that removes what stopped it (see what the host observed below)',
  stand_in: 'review_stands_in is only for the project’s tests when they could not run here (stopped at their time limit or unable to start), or failed only because the secure isolation refused them (cause: "protection", where the block lists the refusals), never for a failure in the code or a try-out that did not start; it needs the zero-based criteria the review verifies and a verification saying how',
  class_repeated: 'it repeats the class of way forward already tried on this cause; choose another class: a teammate (consult_existing), another lead, or another method',
  lead_unknown: 'the lead it names is not an active member of this team (or only reviews this item); name an existing teammate or keep the current lead',
  lead_missing: 'reassign_allowed needs the exact name of the new lead in lead',
  allocation_repeated: 'it repeats the allocation that just failed; name an available teammate or another way forward',
  no_effect: 'the latest ways forward on this cause left its outcome exactly as it was (the same failure, numbers aside), so another attempt inside this task would cost runs and change nothing. The obstacle lies where this task cannot reach (the default branch, another task\'s work, the machine, a service): find who owns it and wait for them with outcome wait: an open task of this project by its workItemId, a new task you describe in newTask for the teammates who own it, or a provider or capacity. Choose human only when it is truly the person\'s',
};

/** A technical refusal goes back to the speaker this many times in one round before the person sees the case. */
export const MAX_LEAD_REFUSALS = 3;

/** After the decision prompt when the host refused the last way forward: what to change, and that the person stays out of it. */
export function leadRefusalPrompt(refusal: LeadRefusal, observed?: string): string {
  return [
    `The host could not apply your last way forward: ${LEAD_REFUSAL_TEXT[refusal]}.`,
    ...(observed ? [`What the host observed: ${observed}`] : []),
    'You are the one who decides this. Decide again: keep what was right in it and fix what was refused, or choose a different way forward. Do not hand it to the person unless it is truly theirs (money, publishing, live data, privacy, legal, access, scope or direction).',
  ].join('\n');
}

/**
 * A work item set aside after its recovery ran out of technical ways (goal execution design §2.3): it stays blocked
 * on the board, the rest of the task goes on, and the question comes to the person once nothing else can move.
 * The case it was set aside for, so a new block after a retry is a new case; the speaker's decision, for the card.
 */
export interface ParkedPart {
  stopReason?: RecoveryStopReason;
  workItemId: string;
  caseKey: string;
  decision: Pick<UnblockDecision, 'choices' | 'serious' | 'why' | 'ifUndecided' | 'ownerField'> | null;
}

export interface TaskUnblockState {
  current: TaskUnblock | null;
  /** Work items the speaker already decided for on its own: their next block asks the person. */
  decided: string[];
  /** Work items set aside with a report instead of a question; absent on tasks from before. */
  parked?: ParkedPart[];
  /** The person's open questions that left the card while the team handles another part's block; each returns as it was. */
  queued?: Array<Extract<TaskQuestion, { kind: 'unblock' }>>;
}

const NO_UNBLOCK: TaskUnblockState = { current: null, decided: [] };

/** A work item that did not merge: the integration's state, or the error it threw. */
/** `refused`: a gate said no before the merge produced any receipt, so nothing ran and a retry repeats nothing. */
export type MergeProblem = { title: string; state: string } | { title: string; error: string; workItemId?: string; refused?: true };

/**
 * Why a task failed (ChatTask.failure), for the UI's language; ChatTask.error keeps the English
 * (failureContent), which is all a task failed before 2026-10-19 has.
 */
export type TaskFailure =
  | { kind: 'no_cli' }
  | { kind: 'spec_failed' }
  | { kind: 'spec_invalid' }
  /** error: why the board refused them. */
  | { kind: 'items_failed'; error: string }
  | { kind: 'merge_failed'; branch: string; problems: MergeProblem[] };

/** A screen photographed by the Preview phase, named with its route path for the person to check. */
export interface NoteScreen {
  title: string;
  path: string;
}

/**
 * A note about a task's progress in its conversation (chat_messages.note), for the UI's language.
 * The message's content keeps the English (noteContent), which is all a note written before
 * 2026-10-19 has. Titles and names are the work items' and agents' own.
 */
export type TaskNote =
  | { kind: 'recovery_wait'; title: string; condition: 'dependency' | 'provider' | 'licence' | 'capacity'; subject: string; until: string; nextCheckAt: string }
  /** A work item set aside with a report: the agents could not get it past its block, the rest goes on (ParkedPart). */
  | { kind: 'parked'; title: string; why: string }
  /** A quality gate ran out of rounds and the work went on with what stayed open (runRecovery.ts OpenPoint). */
  | { kind: 'open_points'; title: string; gate: import('./blockReasons.ts').OpenGate; lines: string[] }
  /** At Full autonomy a run that used up its runs while still making progress got a fresh allowance, once (chat.ts renewAllowance). */
  | { kind: 'allowance_renewed'; title: string; max: number }
  /** A planning question that is not the person's (levels.ts personNeeded): the agents settle it and the work starts. */
  | { kind: 'settled_by_agents'; question: string }
  /** The author of a brief kept new rules from how the work built on it went (learning/lessonTurn.ts); documentId: its lessons document. */
  | { kind: 'lessons_learned'; agent: string; count: number; documentId: string }
  /** Module-scoped execution rules distilled from builders_call corrections into `lessons:repo`. */
  | { kind: 'repo_lessons_learned'; count: number; documentId: string }
  /** An untrusted project skill drafted from a multi-round recovery trajectory (`learning/trajectorySkills.ts`). */
  | { kind: 'skill_drafted'; skillId: string; name: string; title: string; revises?: true }
  /** The project lead went on by itself (recovery autonomy design §4): level 1 silently, level 2 with a checkpoint the person can undo while nothing was committed. */
  | { kind: 'recovery_step'; title: string; level: 1 | 2; label: string; checkpointEventId: number | null; undoable: boolean }
  | { kind: 'recovery_undone'; title: string }
  | { kind: 'allowance_used'; title: string; allowance: AllowanceId; label: string }
  | { kind: 'dynamic_reserve'; title: string; criterion: number }
  | { kind: 'failed'; failure: TaskFailure }
  | { kind: 'not_started' }
  | { kind: 'not_merged' }
  | { kind: 'on_board'; path: 'board' | 'chat'; titles: string[] }
  | { kind: 'start_failed'; title: string; error: string }
  | { kind: 'started'; title: string; lead: string | null; reviewers: string[] }
  /** reason: the run's English reason; block: its code and fields, null when it has none (blockReasons.ts). */
  | { kind: 'blocked'; title: string; reason: string; block: BlockDetail | null }
  | { kind: 'restarted'; title: string; restart: number; of: number }
  /** A run the chat last saw blocked goes on (a quota came back, or a person resumed it). */
  | { kind: 'resumed'; title: string }
  /** decision: taken before a person decides on the change. failed: screens that could not be taken. screens: routes photographed. */
  | { kind: 'screenshots'; title: string; count: number; failed: number; decision: boolean; screens?: NoteScreen[] }
  /** error: why none was taken, as the preview said it; null when it gave no reason. */
  | { kind: 'no_screenshots'; title: string; error: string | null }
  /**
   * What the Preview phase's try-out found (tryout.ts): a screen that answered with a server error
   * (`status`, null for an uncaught error in the page), a start the change broke (`step`), or the
   * whole app failing.
   */
  | { kind: 'tryout'; title: string; result: 'sent_back_screen'; screen: string; status: number | null; layout?: true }
  | { kind: 'tryout'; title: string; result: 'sent_back_start'; step: string }
  | { kind: 'tryout'; title: string; result: 'app_failing' }
  /** What a Testing step did (tests.finished); command: the one that ran or was found, as one line. */
  | { kind: 'tests'; title: string; result: 'passed' | 'failed' | 'none' | 'unsafe' | 'off' | 'not_started' | 'timed_out' | 'stood_in' | 'inherited'; command: string | null }
  /** Pictures an agent made in a step of the work item (the built-in Images), shown in the chat under the note. */
  | { kind: 'images'; title: string; count: number; agent: string }
  /** An example an agent found for the look and put on the Moodboard, its page's picture under the note. */
  | { kind: 'design_reference'; title: string; agent: string; reference: string; url: string | null }
  /** The rendered directions of a look, their pictures under the note in this order, and what the comparison decided. */
  | { kind: 'design_directions'; title: string; agent: string; names: string[]; winner: string | null; again: boolean }
  /** A review's insights about the work item, offered as Roadmap ideas under this note. */
  | { kind: 'review_insights'; title: string; count: number }
  /** did: the part's purpose from the plan, first paragraph; left: the task's parts still open. */
  | { kind: 'done'; title: string; did?: string; left?: string[] }
  | { kind: 'all_done_no_merge' }
  /** The item's branch conflicted with the target in `files` files; a merge-resolution run brings the target in (chat.ts merge). */
  | { kind: 'merge_conflict'; title: string; branch: string; files: number }
  | { kind: 'merge_problems'; branch: string; problems: MergeProblem[] }
  | { kind: 'merged'; branch: string }
  /** A teammate's planning view did not come in within the consult timeout; the task goes on. */
  | { kind: 'opinion_timeout'; agent: string; minutes: number }
  /** A teammate's planning view was stopped by the person, or its CLI failed; the task goes on. */
  | { kind: 'opinion_skipped'; agent: string; reason: 'stopped' | 'failed' }
  /** The agent's own CLI could not run (held for quota, degraded, signed out): it ran on another engine. */
  | { kind: 'engine_skipped'; agent: string; skipped: Array<{ provider: ProviderId; state: string }>; ranOn: ProviderId }
  /** The speaker's specification block could not be used: it is asked again (attempt of SPEC_RETRIES). */
  | { kind: 'spec_retry'; speaker: string; attempt: number; of: number }
  /** The person cancelled the task before its work started; onBoard: its work items were already on the board. */
  | { kind: 'task_cancelled'; onBoard: boolean }
  | { kind: 'task_continued' }
  /** The speaker drafted the project's goals from the brief (Knowledge `project:goals`); the person confirms or changes them there. */
  | { kind: 'goals_drafted'; speaker: string; documentId: string }
  /**
   * A stuck work item goes on: choice is the way forward taken, null to try again as it was;
   * speaker: who chose it on its own (Autonomous), null when the person did. why: the speaker's
   * reason; assumed: it decided for lack of information (both only when the speaker gave them).
   */
  | { kind: 'unblock_chosen'; title: string; choice: string | null; speaker: string | null; why?: string; assumed?: true; notChosen?: string[] }
  /** The person stopped the task at a stuck work item, which stays blocked on the board. */
  | { kind: 'unblock_stopped'; title: string }
  /** A teammate the speaker asked about a stuck work item gave no view: the speaker decides without it. */
  | { kind: 'unblock_view_skipped'; agent: string; speaker: string }
  /** The teammate a lead asked (lead_question) answered, and the work item goes on with the answer. */
  | { kind: 'lead_answered'; title: string; lead: string; agent: string; question: string }
  /** A structured block an agent could not write twice in a run (orchestrator.ts retryBlock); block: its fence tag. The work goes on without it. */
  | { kind: 'block_skipped'; title: string; agent: string; block: string }
  /** What go-live did with the task's work: published, waiting for the person, failed, or merged elsewhere. */
  | GoLiveNote
  /** The closing card once the task's work is done (handoff.ts). */
  | TaskHandoff;

const quoted = (title: string) => `"${title}"`;

const DONE_SUMMARY_CHARS = 240;
/** A finished part's purpose for its done note: the first paragraph of its description, on one line and short; undefined when it has none. */
export function doneSummary(description: string): string | undefined {
  const first = description.trim().split(/\n\s*\n/)[0]!.replace(/\s+/g, ' ').trim();
  if (!first) return undefined;
  if (first.length <= DONE_SUMMARY_CHARS) return first;
  const cut = first.slice(0, DONE_SUMMARY_CHARS);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : cut.length).trimEnd()}…`;
}
const names = (list: string[]) => new Intl.ListFormat('en', { type: 'conjunction' }).format(list);
const problem = (p: MergeProblem) => `${quoted(p.title)}: ${'state' in p ? p.state.replace('_', ' ') : p.error}`;
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** Why a task failed, in English (ChatTask.error). */
export function failureContent(failure: TaskFailure): string {
  switch (failure.kind) {
    case 'no_cli':
      return 'Cortex has no CLI to run on: none is installed, signed in and free of quota holds.';
    case 'spec_failed':
      return 'The specification could not be written; see the reply above. Give the task again to retry.';
    case 'spec_invalid':
      return 'The specification block was missing or not valid JSON. Give the task again to retry.';
    case 'items_failed':
      return `The work items could not be created: ${failure.error}`;
    case 'merge_failed':
      return `Not merged into ${failure.branch}: ${failure.problems.map(problem).join('; ')}`;
  }
}

function testsContent(note: Extract<TaskNote, { kind: 'tests' }>): string {
  switch (note.result) {
    case 'passed':
      return `Tests of ${quoted(note.title)} passed (${note.command}).`;
    case 'failed':
      return `Tests of ${quoted(note.title)} failed (${note.command}); it goes back to the developer.`;
    case 'none':
      return `${quoted(note.title)}: no automated tests in this project, nothing was run.`;
    case 'unsafe':
      return `${quoted(note.title)}: tests found (${note.command}) but not run, they would reset a database.`;
    case 'off':
      return `${quoted(note.title)}: tests are switched off for this project, nothing was run.`;
    case 'not_started':
      return `Tests of ${quoted(note.title)} could not start (${note.command}); the task goes on.`;
    case 'timed_out':
      return `Tests of ${quoted(note.title)} did not finish in time (${note.command}) and were stopped; nothing failed, and nothing is proved.`;
    case 'stood_in':
      return `Tests of ${quoted(note.title)} could not run here (${note.command}); an independent review verified the criteria instead.`;
    case 'inherited':
      return `Tests of ${quoted(note.title)} fail on the default branch too (${note.command}); the task goes on, and a separate task repairs the default branch.`;
  }
}

function tryoutContent(note: Extract<TaskNote, { kind: 'tryout' }>): string {
  switch (note.result) {
    case 'sent_back_screen':
      return note.layout ? `${quoted(note.title)}: the layout of the ${quoted(note.screen)} screen breaks (cut off, unreadable or off the screen); it goes back to the developer.`
        : note.status === null
        ? `${quoted(note.title)}: the ${quoted(note.screen)} screen throws an error in the page; it goes back to the developer.`
        : `${quoted(note.title)}: the ${quoted(note.screen)} screen answers with an error (HTTP ${note.status}); it goes back to the developer.`;
    case 'sent_back_start':
      return `${quoted(note.title)}: the app did not start because of the change (${note.step}); it goes back to the developer.`;
    case 'app_failing':
      return `${quoted(note.title)}: every page answers with an error, a control page too; this looks like the machine or a service, so the work goes on.`;
  }
}

/** A task note in English (the note's chat message content). */
/** The CLIs' names as a person knows them (the UI shows the same). */
export const PROVIDER_LABEL: Record<ProviderId, string> = { 'claude-code': 'Claude Code', codex: 'Codex CLI', antigravity: 'Antigravity' };

export function noteContent(note: TaskNote): string {
  switch (note.kind) {
    case 'dynamic_reserve': return m.srv_dynamic_hub_reserve_added({ title: note.title, criterion: note.criterion });
    case 'failed':
      return failureContent(note.failure);
    case 'not_started':
      return 'Not started: the work items wait on the board until you start them.';
    case 'not_merged':
      return 'Not merged: the finished work stays on its branches; merge it from the board when you want.';
    case 'on_board':
      return `On the board (${note.path === 'board' ? 'board tasks' : 'carried through here'}): ${note.titles.map(quoted).join(', ')}.`;
    case 'start_failed':
      return `${quoted(note.title)} could not start: ${note.error}`;
    case 'started': {
      const lead = note.lead ? `: ${note.lead} leads` : '';
      const reviewers = note.reviewers.length ? `, ${names(note.reviewers)} review${note.reviewers.length === 1 ? 's' : ''}` : '';
      return `▶ ${quoted(note.title)} started${lead}${reviewers}.`;
    }
    case 'blocked':
      // A question the lead keeps for the owner is the card's to ask: the line only says a decision waits.
      return note.block?.code === 'lead_question' && note.block.class === 'owner' ? `${quoted(note.title)} waits for your decision.` : `${quoted(note.title)} is blocked: ${note.reason}`;
    case 'recovery_step':
      return `${note.level === 2 ? '↷' : '▶'} "${note.title}": the project lead went on by itself: ${note.label}${note.undoable ? ' (you can undo it while nothing is committed)' : ''}.`;
    case 'recovery_undone':
      return `↶ "${note.title}": the step was undone; the question is back with you.`;
    case 'allowance_used':
      return `↷ "${note.title}": with full autonomy the project lead went on by itself (${note.allowance.replaceAll('_', ' ')}): ${note.label}.`;
    case 'recovery_wait': {
      const condition = note.condition === 'dependency' ? m.srv_chat_recovery_wait_dependency({ subject: note.subject })
        : note.condition === 'provider' ? m.srv_chat_recovery_wait_provider({ subject: note.subject })
        : note.condition === 'licence' ? m.srv_chat_recovery_wait_licence() : m.srv_chat_recovery_wait_capacity();
      const format = (value: string) => new Intl.DateTimeFormat(getLocale(), { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));
      return m.srv_chat_recovery_wait_note({ title: note.title, condition, until: format(note.until), next: format(note.nextCheckAt) });
    }
    case 'parked':
      return m.srv_chat_parked_note({ title: note.title, why: note.why });
    case 'open_points':
      return openPointText(note.title, note.gate, note.lines);
    case 'allowance_renewed':
      return m.srv_chat_allowance_renewed_note({ title: note.title, max: note.max });
    case 'settled_by_agents':
      return m.srv_chat_settled_by_agents_note({ question: note.question });
    case 'lessons_learned':
      return m.srv_lessons_note({ agent: note.agent, count: note.count });
    case 'repo_lessons_learned':
      return m.srv_lessons_repo_task_note({ count: note.count });
    case 'skill_drafted':
      return (note.revises ? m.srv_lessons_skill_revised_note : m.srv_lessons_skill_drafted_note)({ name: note.name, title: note.title });
    case 'restarted':
      return `↻ ${quoted(note.title)} starts again (${note.restart} of ${note.of}).`;
    case 'resumed':
      return `▶ ${quoted(note.title)} continues`;
    case 'screenshots': {
      const failed = note.failed ? ` (${plural(note.failed, 'screen')} could not be taken; see the task's Screenshots tab)` : '';
      return `Screenshots of ${quoted(note.title)}${note.decision ? ', before you decide' : ''}: ${plural(note.count, 'picture')} of the running app${failed}.`;
    }
    case 'no_screenshots':
      return `No screenshots of ${quoted(note.title)}: ${note.error ?? 'no screen could be taken'}.`;
    case 'tests':
      return testsContent(note);
    case 'tryout':
      return tryoutContent(note);
    case 'images':
      return `${note.agent} made ${note.count === 1 ? 'one image' : `${note.count} images`} for ${quoted(note.title)}.`;
    case 'design_reference':
      return `${note.agent} found an example for ${quoted(note.title)}: ${note.reference}${note.url ? ` (${note.url})` : ''}.`;
    case 'design_directions':
      return `${note.agent} made design directions for ${quoted(note.title)}: ${note.names.join(', ')}. ${note.winner ? `The comparison with the references chose ${note.winner}.`
        : note.again ? 'None held beside the references, so new ones are being made.' : `${note.agent} chooses among them.`}`;
    case 'review_insights':
      return `The review of ${quoted(note.title)} found ${note.count === 1 ? 'something' : `${note.count} things`} the plan did not consider.`;
    case 'done': {
      const did = note.did ? ` ${note.did}` : '';
      if (!note.left) return `✓ ${quoted(note.title)} is done.${did}`;
      return `✓ ${quoted(note.title)} is done.${did} ${note.left.length ? `Still open: ${note.left.map(quoted).join(', ')}.` : 'No part is open: the task is closing.'}`;
    }
    case 'all_done_no_merge':
      return 'All done. Merging at the end is off in the task settings: merge it from the board when you want.';
    case 'merge_conflict':
      return `${quoted(note.title)} conflicted with ${note.branch} in ${plural(note.files, 'file')}; it is being brought up to date.`;
    case 'merge_problems':
      return `Not everything could be merged into ${note.branch}: ${note.problems.map(problem).join('; ')}. Resolve it from the board.`;
    case 'merged':
      return `Merged into ${note.branch}.`;
    case 'published':
      return note.url ? `Published to ${note.environment === 'live' ? 'Live' : 'Test'}: ${note.url}` : `Published to ${note.environment === 'live' ? 'Live' : 'Test'}.`;
    case 'publish_waiting':
      return note.reason.code === 'rules' ? `Waiting for you to publish: ${note.reason.reason}`
        : note.reason.code === 'behind' ? `Waiting for you to publish: "${note.reason.title}" is held.` : 'Waiting for you to publish.';
    case 'publish_failed':
      return `The publish to ${note.environment === 'live' ? 'Live' : 'Test'} did not go through.`;
    case 'publish_other_branch':
      return `Merged into ${note.branch}, which is not the branch Publish publishes.`;
    case 'opinion_timeout':
      return `${note.agent}'s planning view did not come in within ${plural(note.minutes, 'minute')}: the task goes on without it.`;
    case 'opinion_skipped':
      return `${note.agent}'s planning view ${note.reason === 'stopped' ? 'was stopped' : 'failed (see the reply above)'}: the task goes on without it.`;
    case 'engine_skipped':
      return `${note.agent} ran on ${PROVIDER_LABEL[note.ranOn] ?? note.ranOn}: ${note.skipped.map((s) => `${PROVIDER_LABEL[s.provider] ?? s.provider} (${s.state.replaceAll('_', ' ')})`).join(', ')} could not run now.`;
    case 'spec_retry':
      return `↻ The specification block was missing or not valid JSON: ${note.speaker} writes it again (${note.attempt} of ${note.of}).`;
    case 'task_cancelled':
      return `✕ Task cancelled: its work does not start${note.onBoard ? '; its work items stay on the board' : ''}.`;
    case 'task_continued':
      return '▶ Task continued: its work goes on from where it stopped.';
    case 'goals_drafted':
      return `${note.speaker} drafted the project's goals from the brief; confirm or change them in Knowledge.`;
    case 'unblock_chosen': {
      const how = note.choice ? `: ${note.choice}` : ', tried again as it was';
      const by = !note.speaker ? '' : note.assumed && note.why ? ` (${note.speaker} assumed, for lack of information: ${note.why})` : ` (${note.speaker} chose)`;
      return `▶ ${quoted(note.title)} continues${how}${by}.`;
    }
    case 'unblock_stopped':
      return `■ Stopped: ${quoted(note.title)} stays blocked on the board.`;
    case 'unblock_view_skipped':
      return `${note.agent}'s view did not come in: ${note.speaker} decides without it.`;
    case 'lead_answered':
      return `${note.agent} answered ${note.lead}'s question on ${quoted(note.title)}: ${note.question}`;
    case 'block_skipped':
      return `⚠ The ${note.block} block of ${quoted(note.title)} stayed unusable after ${note.agent} tried again; the work goes on without it.`;
    case 'handoff':
      return handoffContent(note);
  }
}

export interface ChatTask {
  id: string;
  conversationId: string;
  projectId: string;
  speakerAgentId: string | null;
  originMessageId: string | null;
  title: string;
  summary: string;
  consult: string[];
  path: 'chat' | 'board' | null;
  autonomy: Autonomy;
  status: ChatTaskStatus;
  spec: TaskSpec | null;
  workItemIds: string[];
  question: TaskQuestion | null;
  /** The task settings it runs with, fixed when it was given. */
  settings: TaskSettings;
  /** Why the task failed, in English; failure says it as a kind with its fields (null before 2026-10-19). */
  error: string | null;
  failure: TaskFailure | null;
  dismissed: boolean;
  /** Its stuck work item's round, and the work items the speaker already decided for. */
  unblock: TaskUnblockState;
  /** The Roadmap part it was started for ("Elkészíttetem"); the work items it makes are linked to it. */
  roadmapItemId: string | null;
  createdAt: string;
  updatedAt: string;
  /** Running, but its work cannot start before other unfinished work (ChatService.get): what it waits for. */
  waitingOn?: { workItemId: string; title: string; state: string };
}

interface TaskRow {
  id: string;
  conversation_id: string;
  project_id: string;
  speaker_agent_id: string | null;
  origin_message_id: string | null;
  title: string;
  summary: string;
  consult: string;
  path: 'chat' | 'board' | null;
  autonomy: Autonomy;
  status: ChatTaskStatus;
  spec: string | null;
  work_item_ids: string;
  question: string | null;
  settings: string;
  error: string | null;
  failure: string | null;
  dismissed: number;
  unblock: string | null;
  roadmap_item_id: string | null;
  created_at: string;
  updated_at: string;
}

export function toTask(row: TaskRow): ChatTask {
  const stored = JSON.parse(row.settings) as Record<string, unknown>;
  const handoff = stored.foundationHandoff as TaskSettings['foundationHandoff'];
  const binding = stored.projectLead as TaskSettings['projectLead'];
  return {
    id: row.id,
    conversationId: row.conversation_id,
    projectId: row.project_id,
    speakerAgentId: row.speaker_agent_id,
    originMessageId: row.origin_message_id,
    title: row.title,
    summary: row.summary,
    consult: JSON.parse(row.consult) as string[],
    path: row.path,
    autonomy: row.autonomy,
    status: row.status,
    spec: row.spec ? JSON.parse(row.spec) as TaskSpec : null,
    workItemIds: JSON.parse(row.work_item_ids) as string[],
    question: row.question ? JSON.parse(row.question) as TaskQuestion : null,
    settings: {
      ...normalizeSettings(stored),
      ...(handoff && ['plan', 'implement'].includes(handoff.intent) ? { foundationHandoff: handoff } : {}),
      ...(stored.backlogCoordination ? { backlogCoordination: stored.backlogCoordination as TaskSettings['backlogCoordination'] } : {}),
      ...(stored.leadBudget !== undefined ? { leadBudget: stored.leadBudget as TaskSettings['leadBudget'] } : {}),
      ...(stored.leadScope ? { leadScope: stored.leadScope as TaskSettings['leadScope'] } : {}),
      ...(binding && Number.isSafeInteger(binding.revision) && (binding.agentId === null || typeof binding.agentId === 'string') ? { projectLead: binding } : {}),
      ...(typeof stored.dynamicRootItemId === 'string' ? { dynamicRootItemId: stored.dynamicRootItemId } : {}),
      ...(typeof stored.projectRunId === 'string' ? { projectRunId: stored.projectRunId } : {}),
      ...(stored.projectRunCharged === true ? { projectRunCharged: true as const } : {}),
      ...(['research', 'business', 'design', 'build', 'ideate'].includes(stored.projectRunStage as string) ? { projectRunStage: stored.projectRunStage as TaskSettings['projectRunStage'] } : {}),
      ...(isLocale(stored.locale) ? { locale: stored.locale } : {}),
      ...(stored.launchSetup === true ? { launchSetup: true as const } : {}),
      ...(stored.discovery === true ? { discovery: true as const } : {}),
      ...(stored.quick === true ? { quick: true as const } : {}),
      ...(stored.designDirections === true ? { designDirections: true as const } : {}),
    },
    error: row.error,
    failure: row.failure ? JSON.parse(row.failure) as TaskFailure : null,
    dismissed: row.dismissed === 1,
    unblock: row.unblock ? JSON.parse(row.unblock) as TaskUnblockState : NO_UNBLOCK,
    roadmapItemId: row.roadmap_item_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Reads and writes chat tasks; every change is a `chat.task_updated` event for the UI. */
export class ChatTaskStore {
  private readonly db: Db;
  private readonly events: EventStore;

  constructor(db: Db, events: EventStore) {
    this.db = db;
    this.events = events;
  }

  get(id: string): ChatTask {
    const row = this.db.prepare('SELECT * FROM chat_tasks WHERE id = ?').get(id) as TaskRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_work_task_not_found(), { taskId: id });
    return toTask(row);
  }

  list(conversationId: string): ChatTask[] {
    return (this.db.prepare('SELECT * FROM chat_tasks WHERE conversation_id = ? ORDER BY created_at, rowid').all(conversationId) as unknown as TaskRow[]).map(toTask);
  }

  listProject(projectId: string, dismissed = false): ChatTask[] {
    return (this.db.prepare('SELECT * FROM chat_tasks WHERE project_id = ? AND dismissed = ? ORDER BY updated_at DESC, id')
      .all(projectId, dismissed ? 1 : 0) as unknown as TaskRow[]).map(toTask);
  }

  /** The task a work item belongs to, if any. */
  forWorkItem(workItemId: string): ChatTask | null {
    const row = this.db.prepare("SELECT t.* FROM chat_tasks t, json_each(t.work_item_ids) w WHERE w.value = ? ORDER BY t.created_at DESC LIMIT 1").get(workItemId) as TaskRow | undefined;
    return row ? toTask(row) : null;
  }

  create(task: Omit<ChatTask, 'createdAt' | 'updatedAt' | 'dismissed' | 'spec' | 'workItemIds' | 'question' | 'error' | 'failure' | 'unblock' | 'roadmapItemId'> & { roadmapItemId?: string | null }, actor: string): ChatTask {
    const timestamp = now();
    transaction(this.db, () => {
      // A new task takes the pinned place: the earlier ones leave the top of the chat.
      this.db.prepare('UPDATE chat_tasks SET dismissed = 1 WHERE conversation_id = ?').run(task.conversationId);
      this.db.prepare(`
        INSERT INTO chat_tasks (id, conversation_id, project_id, speaker_agent_id, origin_message_id, title, summary, consult, path, autonomy, status, settings, roadmap_item_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(task.id, task.conversationId, task.projectId, task.speakerAgentId, task.originMessageId, task.title, task.summary, JSON.stringify(task.consult), task.path, task.autonomy, task.status, JSON.stringify(task.settings), task.roadmapItemId ?? null, timestamp, timestamp);
      this.changed(task.projectId, task.conversationId, task.id, task.status, actor);
    });
    return this.get(task.id);
  }

  /** A failure sets error to its English (failureContent). */
  update(id: string, patch: Partial<Pick<ChatTask, 'path' | 'autonomy' | 'status' | 'spec' | 'workItemIds' | 'question' | 'failure' | 'dismissed' | 'unblock' | 'speakerAgentId' | 'settings'>>, actor: string): ChatTask {
    transaction(this.db, () => {
      const current = this.get(id);
      const next = { ...current, ...patch, ...(patch.failure ? { error: failureContent(patch.failure) } : {}) };
      // Accounting belongs to the transactional reservation/grant functions. An async caller's
      // older settings snapshot must never erase spent IDs, refund usage, or create an allowance.
      if (patch.settings) {
        next.settings = { ...patch.settings };
        if (current.settings.leadBudget !== undefined) next.settings.leadBudget = current.settings.leadBudget;
        else delete next.settings.leadBudget;
        if (current.settings.leadScope) next.settings.leadScope = current.settings.leadScope;
        else delete next.settings.leadScope;
      }
      this.db.prepare('UPDATE chat_tasks SET path = ?, autonomy = ?, status = ?, spec = ?, work_item_ids = ?, question = ?, error = ?, failure = ?, dismissed = ?, unblock = ?, speaker_agent_id = ?, settings = ?, updated_at = ? WHERE id = ?').run(
        next.path,
        next.autonomy,
        next.status,
        next.spec ? JSON.stringify(next.spec) : null,
        JSON.stringify(next.workItemIds),
        next.question ? JSON.stringify(next.question) : null,
        next.error,
        next.failure ? JSON.stringify(next.failure) : null,
        next.dismissed ? 1 : 0,
        next.unblock.current || next.unblock.decided.length || next.unblock.parked?.length || next.unblock.queued?.length ? JSON.stringify(next.unblock) : null,
        next.speakerAgentId,
        JSON.stringify(next.settings),
        now(),
        id,
      );
      this.changed(current.projectId, current.conversationId, id, next.status, actor);
    });
    return this.get(id);
  }

  private changed(projectId: string, conversationId: string, taskId: string, status: ChatTaskStatus, actor: string): void {
    this.events.append({ projectId, type: 'chat.task_updated', payload: { conversationId, taskId, status }, actor });
  }
}

// ------------------------------------------------------------------ blocks in replies

/** The block's JSON; without it, what was wrong (for the model, in English). */
function fenced(answer: string, name: string): { content: string; json: unknown | undefined; problem?: string } {
  const fence = new RegExp(`\\n?\`\`\`${name}[ \\t]*\\n([\\s\\S]*?)\`\`\`[ \\t]*`);
  const match = fence.exec(answer);
  if (!match) return { content: answer, json: undefined, problem: 'there was none' };
  try {
    return { content: answer.replace(match[0], '').trim(), json: JSON.parse(match[1]!) as unknown };
  } catch (error) {
    return { content: answer, json: undefined, problem: `its JSON does not parse (${(error as Error).message})` };
  }
}

const text = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const list = (value: unknown, maxItems: number, maxLength: number) =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim().slice(0, maxLength)).slice(0, maxItems) : [];

/** The speaker's `orqestria-task` block: the person gave a task, not a question. */
export function extractTask(answer: string): { content: string; task: { title: string; summary: string; consult: string[] } | null } {
  const { content, json } = fenced(answer, TASK_FENCE);
  if (!json || typeof json !== 'object') return { content: answer, task: null };
  const v = json as Record<string, unknown>;

  const title = text(v.title, 200);
  if (!title) return { content: answer, task: null };
  return { content, task: { title, summary: text(v.summary, 4000), consult: list(v.consult, 5, 80) } };
}

const leadChoiceSchema = z.object({
  provider: z.enum(['claude-code', 'codex', 'antigravity']), model: z.string().trim().min(1).max(200),
  effort: z.string().regex(/^[a-z]{1,20}$/).nullable().default(null), reason: z.string().trim().min(1).max(1000),
  evidence: z.array(z.string().trim().min(1).max(500)).min(1).max(20),
}).strict();
const allocationSchema = z.object({ default: leadChoiceSchema.optional(), phases: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,59}$/), leadChoiceSchema).optional() })
  .strict().refine(value => value.default || Object.keys(value.phases ?? {}).length > 0);

function assignee(value: unknown): TaskAssignee | null {
  if (!value || typeof value !== 'object') return typeof value === 'string' && value.trim() ? { agent: value.trim().slice(0, 80) } : null;
  const v = value as Record<string, unknown>;
  const agent = text(v.agent, 80);
  if (!agent) return null;
  const provider = v.provider === 'claude-code' || v.provider === 'codex' || v.provider === 'antigravity' ? v.provider : undefined;
  return {
    agent,
    ...(v.allocation ? { allocation: parseModelOutput(allocationSchema, v.allocation).data! } : {}),
    ...(provider ? { provider } : {}),
    ...(typeof v.model === 'string' && v.model.trim() ? { model: v.model.trim().slice(0, 120) } : {}),
    ...(typeof v.effort === 'string' && /^[a-z]{1,20}$/.test(v.effort) ? { effort: v.effort } : {}),
  };
}

function part(value: unknown, subtaskCount: number): TaskSpecPart | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const title = text(v.title, 300);
  if (!title) return null;
  const workflow = text(v.workflow ?? v.template, 60) || null;
  const roadmapItemIds = roadmapIds(v.roadmapItemIds);
  const roadmap = v.roadmap === undefined ? undefined : roadmapClassificationSchema.parse(v.roadmap);
  const weight = (WEIGHTS as readonly string[]).includes(String(v.weight)) ? v.weight as Weight : undefined;
  const skillIds = requestedSkillIdsSchema.optional().parse(v.skillIds);
  const metric = v.metric === undefined ? undefined : metricGoalSchema.safeParse(v.metric);
  return {
    ...(roadmap ? { roadmap } : {}),
    ...(v.type ? { type: v.type as WorkItemType } : {}),
    title,
    description: text(v.description, 20_000),
    acceptance: list(v.acceptance, 30, 1000),
    ...(Array.isArray(v.acceptanceChecks) ? { acceptanceChecks: v.acceptanceChecks as AcceptanceChecks } : {}),
    lead: assignee(v.lead),
    reviewers: (Array.isArray(v.reviewers) ? v.reviewers : []).map(assignee).filter((a): a is TaskAssignee => Boolean(a)).slice(0, MAX_REVIEWERS),
    dependsOn: (Array.isArray(v.dependsOn) ? v.dependsOn : []).filter((d): d is number => Number.isInteger(d) && d >= 0 && d < subtaskCount),
    ...(Array.isArray(v.dependsOnWorkItemIds) ? { dependsOnWorkItemIds: [...new Set(v.dependsOnWorkItemIds as string[])] } : {}),
    ...(workflow ? { workflow } : {}),
    ...(roadmapItemIds.length ? { roadmapItemIds } : {}),
    ...(weight ? { weight, weightReason: text(v.weightReason, 300) } : {}),
    ...(skillIds === undefined ? {} : { skillIds }),
    ...(text(v.standard, LEAD_STANDARD_CHARS) ? { standard: text(v.standard, LEAD_STANDARD_CHARS) } : {}),
    ...(v.leadReviews === true ? { leadReviews: true } : {}),
    ...(v.foundation === true || v.judgedByEye === true ? { foundation: true } : {}),
    ...(v.judgedByEye === true ? { judgedByEye: true } : {}),
    ...(metric?.success ? { metric: metric.data } : {}),
  };
}

/** What one task can carry of the steps merged into it (the limits `part` reads a specification with). */
const MERGED_DESCRIPTION_CHARS = 20_000;
const MERGED_SKILLS = 20;
const MERGED_ROADMAP_PARTS = 10;
const MERGED_PREREQUISITES = 50;
const MERGED_CRITERIA = 30;
const MERGED_CHECKS = 4;

/**
 * Collapses a purely serial 3+ step waterfall chain (0 -> 1 -> 2 with zero parallelism) into a
 * single unified Dynamic /goal task so one lead executes design, Roadmap staging, code and checks
 * in one pass instead of spinning up serial phase cards. The one task carries everything the steps
 * did: their instructions in order, the board work they wait for, their Roadmap parts, skills and
 * the heaviest weight. Where it cannot (a step with a workflow or Roadmap classification of its
 * own, or more than one task holds), the split stays: a merged task must not start earlier or
 * know less than its steps would have.
 */
function collapseSerialSubtasks(main: TaskSpecPart, subtasks: TaskSpecPart[], responsibilities: Responsibility[]): { main: TaskSpecPart; subtasks: TaskSpecPart[]; responsibilities: Responsibility[] } {
  const isPureSerialChain = subtasks.length >= 3 && subtasks.every((s, i) => i === 0 || s.dependsOn.includes(i - 1));
  // A foundation keeps the teammate whose role covers it; merged, the last step's lead would settle it on the way.
  const split = { main, subtasks, responsibilities };
  if (!isPureSerialChain || subtasks.some((s) => s.foundation)) return split;
  // A step without a workflow runs as the task does; Dynamic is what a task without one gets.
  const ownRules = subtasks.some((s) => s.roadmap !== undefined || (s.workflow != null && s.workflow !== (main.workflow ?? 'dynamic')));
  const description = [main.description, ...subtasks.map((s, i) => `${i + 1}. ${s.title}${s.description ? `\n${s.description}` : ''}`)].filter(Boolean).join('\n\n');
  const prerequisites = [...new Set([...(main.dependsOnWorkItemIds ?? []), ...subtasks.flatMap((s) => s.dependsOnWorkItemIds ?? [])])];
  const roadmapParts = [...new Set([...(main.roadmapItemIds ?? []), ...subtasks.flatMap((s) => s.roadmapItemIds ?? [])])];
  const allSkills = [...new Set([...(main.skillIds ?? []), ...subtasks.flatMap((s) => s.skillIds ?? [])])];
  if (ownRules || description.length > MERGED_DESCRIPTION_CHARS || prerequisites.length > MERGED_PREREQUISITES
    || roadmapParts.length > MERGED_ROADMAP_PARTS || allSkills.length > MERGED_SKILLS) return split;
  const heaviest = [main, ...subtasks].filter((s) => s.weight).sort((a, b) => WEIGHTS.indexOf(b.weight!) - WEIGHTS.indexOf(a.weight!))[0];
  const normalize = (criterion: string) => criterion.trim().replace(/\s+/g, ' ');
  const checksByCriterion = new Map<string, AcceptanceCheck[]>();
  const checkKey = (check: AcceptanceCheck) => JSON.stringify([check.kind, normalize(check.role ?? ''), normalize(check.confirm ?? '')]);
  const orderedCriteria: string[] = [];
  const seenCriteria = new Set<string>();
  for (const source of [main, ...subtasks]) {
    source.acceptance.forEach((criterion, idx) => {
      const key = normalize(criterion);
      if (!seenCriteria.has(key)) {
        seenCriteria.add(key);
        orderedCriteria.push(criterion);
      }
      // Steps that share an outcome may each prove it another way: the one task owes every one of their checks.
      for (const check of source.acceptanceChecks?.[idx] ?? []) {
        const kept = checksByCriterion.get(key) ?? [];
        if (!kept.some((other) => checkKey(other) === checkKey(check))) checksByCriterion.set(key, [...kept, check]);
      }
    });
  }
  if (orderedCriteria.length > MERGED_CRITERIA || [...checksByCriterion.values()].some((checks) => checks.length > MERGED_CHECKS)) return split;
  const chosenLead = [...subtasks].reverse().find((s) => s.lead)?.lead ?? main.lead;
  const seenReviewers = new Set<string>(chosenLead ? [chosenLead.agent.toLowerCase()] : []);
  const mergedReviewers: TaskAssignee[] = [];
  for (const candidate of [...subtasks.flatMap((s) => s.reviewers), ...main.reviewers]) {
    const key = candidate.agent.toLowerCase();
    if (!seenReviewers.has(key)) {
      seenReviewers.add(key);
      mergedReviewers.push(candidate);
    }
  }
  const merged = mergedResponsibilities(responsibilities, chosenLead?.agent, mergedReviewers.map((r) => r.agent));
  // Every named reviewer, and every area's own, keeps its seat.
  if (mergedReviewers.length > MAX_REVIEWERS || !merged) return split;
  const standards = [...new Set([main, ...subtasks].map((s) => s.standard).filter((t): t is string => Boolean(t)))];
  // A part that pushes a number keeps its own build: merged, the loop would measure the other steps too.
  if (standards.join('\n').length > LEAD_STANDARD_CHARS || [main, ...subtasks].some((s) => s.metric)) return split;
  const hasChecks = Boolean(main.acceptanceChecks || subtasks.some((s) => s.acceptanceChecks));
  const mergedChecks: AcceptanceChecks | undefined = hasChecks
    ? orderedCriteria.map((c) => checksByCriterion.get(normalize(c)) ?? [{ kind: 'review' as const }])
    : undefined;
  return {
    main: {
      ...main,
      description,
      lead: chosenLead,
      reviewers: mergedReviewers,
      acceptance: orderedCriteria,
      ...(mergedChecks ? { acceptanceChecks: mergedChecks } : {}),
      ...(prerequisites.length ? { dependsOnWorkItemIds: prerequisites } : {}),
      ...(roadmapParts.length ? { roadmapItemIds: roadmapParts } : {}),
      ...(heaviest ? { weight: heaviest.weight!, weightReason: heaviest.weightReason ?? '' } : {}),
      ...(allSkills.length ? { skillIds: allSkills } : {}),
      ...(standards.length ? { standard: standards.join('\n') } : {}),
      ...([main, ...subtasks].some((s) => s.leadReviews) ? { leadReviews: true } : {}),
    },
    subtasks: [],
    responsibilities: merged,
  };
}

/** Explicit traceability: every overall criterion of split work belongs to a child's review. */
export function uncoveredAcceptance(spec: Pick<TaskSpec, 'acceptance' | 'subtasks'>): string[] {
  if (!spec.subtasks.length) return [];
  const normalize = (criterion: string) => criterion.trim().replace(/\s+/g, ' ');
  const assigned = new Set(spec.subtasks.flatMap((part) => part.acceptance.map(normalize)));
  return spec.acceptance.filter((criterion) => !assigned.has(normalize(criterion)));
}

/** The Roadmap part ids an agent named: strings only, at most ten. */
export function roadmapIds(value: unknown): string[] {
  return [...new Set((Array.isArray(value) ? value : []).filter((id): id is string => typeof id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(id)))].slice(0, 10);
}

/**
 * The speaker's `orqestria-task-spec` block: the specification and the assignment. Without one,
 * problem says what was wrong with the block, for the speaker's next try (specRetryPrompt).
 */
export function extractSpec(answer: string): { content: string; spec: TaskSpec | null; problem: string | null } {
  const { content, json, problem } = fenced(answer, SPEC_FENCE);
  if (problem) return { content: answer, spec: null, problem };
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { content: answer, spec: null, problem: 'its JSON is not an object' };
  const v = json as Record<string, unknown>;
  const rawSubtasks = Array.isArray(v.subtasks) ? v.subtasks.slice(0, MAX_SUBTASKS) : [];
  const allParts = [v, ...rawSubtasks].filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry));
  if (Array.isArray(v.subtasks) && v.subtasks.length > MAX_SUBTASKS) return { content: answer, spec: null, problem: `Plans may have at most ${MAX_SUBTASKS} parts` };
  for (const entry of allParts) {
    if (!requestedSkillIdsSchema.optional().safeParse(entry.skillIds).success) return { content: answer, spec: null, problem: m.srv_work_skill_ids_invalid() };
    if (entry.type !== undefined && !(WORK_ITEM_TYPES as readonly unknown[]).includes(entry.type)) return { content: answer, spec: null, problem: 'type must be epic, task, subtask, bug or spike' };
    for (const assigned of [entry.lead, ...(Array.isArray(entry.reviewers) ? entry.reviewers : [])]) {
      if (assigned && typeof assigned === 'object' && assigned.allocation !== undefined && !parseModelOutput(allocationSchema, assigned.allocation).success) return { content: answer, spec: null, problem: 'allocation must contain default and/or phase choices with exact provider, model, supported effort, reason and evidence references' };
    }
  }
  // Resolve defaults before validation so implicit Dynamic plans obey the same scope limits.
  if (!text(v.workflow ?? v.template, 60)) v.workflow = 'dynamic';
  if ((v.workflow ?? v.template) === 'dynamic') {
    for (const entry of allParts) if (!text(entry.workflow ?? entry.template, 60)) entry.workflow = 'dynamic';
  }
  const dynamic = allParts.some((entry) => (entry.workflow ?? entry.template) === 'dynamic');
  if (dynamic && rawSubtasks.some((entry) => entry && typeof entry === 'object' && (entry.workflow ?? entry.template ?? ((v.workflow ?? v.template) === 'dynamic' ? 'dynamic' : 'small')) !== 'dynamic')) return { content: answer, spec: null, problem: 'Every task in a Dynamic split must use the dynamic workflow; ordinary workflows keep their own plans' };
  if (dynamic && Array.isArray(v.subtasks) && v.subtasks.length > MAX_SUBTASKS) return { content: answer, spec: null, problem: `Dynamic plans may have at most ${MAX_SUBTASKS} tasks` };
  if (dynamic && rawSubtasks.some((entry) => entry && typeof entry === 'object' && ((Array.isArray(entry.subtasks) && entry.subtasks.length > 0) || (Array.isArray(entry.children) && entry.children.length > 0) || entry.type === 'epic'))) {
    return { content: answer, spec: null, problem: 'Dynamic has depth two: an epic contains tasks; a task cannot split or create an epic' };
  }
  const identities = rawSubtasks.map(entry => entry && typeof entry === 'object' ? JSON.stringify([text(entry.title, 300).toLowerCase(), list(entry.acceptance, 30, 1000)]) : null);
  if (new Set(identities).size !== identities.length) return { content: answer, spec: null, problem: 'Duplicate work with the same title and outcomes must be assigned once' };
  for (const entry of allParts) {
    if (entry.acceptanceChecks === undefined || entry.acceptanceChecks === null) continue;
    const checks = entry.acceptanceChecks;
    const outcomes = list(entry.acceptance, 30, 1000);
    const valid = Array.isArray(checks) && checks.length === outcomes.length && checks.every((required) => required === null || (Array.isArray(required) && required.length > 0 && required.length <= 4 && required.every((check) => check && typeof check === 'object' && ['test', 'preview', 'review', 'person'].includes(check.kind) && (check.role === undefined || (typeof check.role === 'string' && check.role.length <= 200)) && (check.confirm === undefined || (typeof check.confirm === 'string' && check.confirm.length <= 1000)))));
    if (!valid) return { content: answer, spec: null, problem: 'acceptanceChecks must match the acceptance outcomes and contain nonempty required check lists or null' };
  }
  for (const [index, entry] of [v, ...rawSubtasks].entries()) {
    if (!entry || typeof entry !== 'object') continue;
    const siblings = (entry as Record<string, unknown>).dependsOn;
    if (siblings !== undefined && (!Array.isArray(siblings) || siblings.some(id => !Number.isInteger(id) || (id as number) < 0 || (id as number) >= index - 1))) {
      return { content: answer, spec: null, problem: 'dependsOn must list only valid zero-based indices of earlier subtasks; use dependsOnWorkItemIds for existing board work' };
    }
    const dependencies = (entry as Record<string, unknown>).dependsOnWorkItemIds;
    if (dependencies !== undefined && (!Array.isArray(dependencies) || dependencies.length > 50 || dependencies.some(id => typeof id !== 'string' || !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(id)))) {
      return { content: answer, spec: null, problem: 'dependsOnWorkItemIds must contain at most 50 existing work-item UUIDs from this project' };
    }
    const value = (entry as Record<string, unknown>).roadmap;
    if (value !== undefined && !roadmapClassificationSchema.safeParse(value).success) return { content: answer, spec: null, problem: `invalid roadmap classification on ${index === 0 ? 'the main task' : `subtask ${index}`}` };
  }
  const rawMain = part(v, rawSubtasks.length);
  if (!rawMain) return { content: answer, spec: null, problem: 'its JSON has no "title"' };
  const parsedSubtasks = rawSubtasks.map((s) => part(s, rawSubtasks.length));
  if (parsedSubtasks.some(subtask => !subtask)) return { content: answer, spec: null, problem: 'every subtask needs a title; dropping a subtask would invalidate dependsOn indices' };
  // References were validated before parsing; never silently discard a prerequisite.
  const missing = uncoveredAcceptance({ acceptance: rawMain.acceptance, subtasks: parsedSubtasks as TaskSpecPart[] });
  if (missing.length) return { content: answer, spec: null, problem: `top-level acceptance criteria have no responsible subtask: ${JSON.stringify(missing)}` };
  const rows = parseResponsibilities(v.responsibilities, parsedSubtasks.length ? parsedSubtasks as TaskSpecPart[] : [rawMain]);
  // Split because one run could not carry it all: merging the steps back would undo the reason for the split.
  const { main, subtasks, responsibilities } = v.splitBySize === true
    ? { main: rawMain, subtasks: parsedSubtasks as TaskSpecPart[], responsibilities: rows }
    : collapseSerialSubtasks(rawMain, parsedSubtasks as TaskSpecPart[], rows);
  // A heavy task is the person's to confirm in Auto autonomy; an explicit flag still asks as before.
  return {
    content,
    spec: {
      ...main,
      dependsOn: [],
      subtasks,
      ...(responsibilities.length ? { responsibilities } : {}),
      askBeforeStart: v.askBeforeStart === true || main.weight === 'heavy',
      askBeforeMerge: v.askBeforeMerge === true || main.weight === 'heavy',
      reason: text(v.reason, 1000),
      ...(text(v.blockingQuestion, 1000) ? { blockingQuestion: text(v.blockingQuestion, 1000) } : {}),
      ...(text(v.blockingQuestion, 1000) && GATE_FIELDS.includes(v.blockingField as GateField) ? { blockingField: v.blockingField as GateField } : {}),
      ...(Array.isArray(v.roadmapMust) && v.roadmapMust.some((entry: unknown) => text((entry as { title?: unknown })?.title, 120)) ? {
        roadmapMust: (v.roadmapMust as Array<Record<string, unknown>>).slice(0, 10).flatMap((entry) => text(entry?.title, 120)
          ? [{ title: text(entry.title, 120), parentId: typeof entry.parentId === 'string' ? entry.parentId : null, reason: text(entry.reason, 400) }] : []),
      } : {}),
      ...(ROADMAP_SCOPE_AUTHORITIES.includes(v.roadmapScopeAuthority as RoadmapScopeAuthority) ? { roadmapScopeAuthority: v.roadmapScopeAuthority as RoadmapScopeAuthority } : {}),
      ...(v.roadmapNextRelease && typeof v.roadmapNextRelease === 'object' && !Array.isArray(v.roadmapNextRelease)
        && roadmapIds((v.roadmapNextRelease as Record<string, unknown>).ideaIds).length ? {
        roadmapNextRelease: {
          ...(text((v.roadmapNextRelease as Record<string, unknown>).releaseGoal, 2000) ? { releaseGoal: text((v.roadmapNextRelease as Record<string, unknown>).releaseGoal, 2000) } : {}),
          ideaIds: roadmapIds((v.roadmapNextRelease as Record<string, unknown>).ideaIds),
        },
      } : {}),
      ...(list(v.teamIdeaIds, 10, 100).length ? { teamIdeaIds: list(v.teamIdeaIds, 10, 100) } : {}),
      ...(list(v.discardLeftoverWorkItemIds, 20, 36).length ? { discardLeftoverWorkItemIds: list(v.discardLeftoverWorkItemIds, 20, 36) } : {}),
      ...(Array.isArray(v.roadmapOwnerOnly) && v.roadmapOwnerOnly.some((id: unknown) => typeof id === 'string') ? { roadmapOwnerOnly: (v.roadmapOwnerOnly as unknown[]).filter((id): id is string => typeof id === 'string' && id.length <= 100).slice(0, 50) } : {}),
      ...(v.productInterface === 'screens' || v.productInterface === 'none' ? { productInterface: v.productInterface } : {}),
      ...(VISUAL_DESIGNS.includes(v.visualDesign as VisualDesign) ? { visualDesign: v.visualDesign as VisualDesign } : {}),
    },
    problem: null,
  };
}

/**
 * The speaker's `orqestria-goals` block: its draft of the project's goals as Markdown, written with
 * the first specification of a project that has none. Null when there is no usable block.
 */
export function extractGoals(answer: string): { content: string; goals: string | null } {
  const { content, json } = fenced(answer, GOALS_FENCE);
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { content: answer, goals: null };
  const goals = text((json as Record<string, unknown>).goals, GOALS_DRAFT_CHARS);
  return goals ? { content, goals } : { content: answer, goals: null };
}

/** A run policy model choice from an assignee's CLI fields, when it names one. */
export function choiceOf(a: TaskAssignee): ModelChoice | null {
  return a.provider ? { provider: a.provider, model: a.model ?? null, effort: a.effort ?? null } : null;
}

/**
 * The speaker's `orqestria-unblock` block: one or two ways forward, its recommendation first, each a
 * button label and an instruction for the lead, and whether the situation is serious.
 */
/** A schema's complaints about a block, as the speaker's retry names them. */
const issuesOf = (error: z.ZodError): string => error.issues.slice(0, 3).map((issue) => `${issue.path.join('.') || 'the value'}: ${issue.message}`).join('; ');

/**
 * The speaker's `orqestria-unblock` block. A block it wrote that cannot be used comes back with `problem`, what was wrong
 * with it for the speaker's one more try (blockRetry.ts); a block with a command the runtime does not know also comes
 * with a decision that applies nothing, for when that try is used up.
 */
export function extractUnblock(answer: string): { content: string; decision: UnblockDecision | null; problem?: string } {
  const { content, json } = fenced(answer, UNBLOCK_FENCE);
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { content: answer, decision: null, ...(hasFence(answer, UNBLOCK_FENCE) ? { problem: 'it is not one valid JSON object' } : {}) };
  const v = json as Record<string, unknown>;
  // A reversibility that is not a yes or no says nothing: it is dropped, never read as either.
  if (Array.isArray(v.choices)) v.choices = v.choices.map((choice) => choice && typeof choice === 'object' && 'reversible' in choice && typeof (choice as { reversible: unknown }).reversible !== 'boolean'
    ? Object.fromEntries(Object.entries(choice).filter(([key]) => key !== 'reversible')) : choice);
  // Recovery has no mutation API for scope, acceptance, checks, permissions or budget.
  // Unknown structured commands must not disappear while their instruction still executes.
  const fields = ['outcome', 'wait', 'choices', 'serious', 'why', 'assumed', 'ifUndecided', 'ownerField', 'askedQuote', 'reconciled'];
  const unknown = Object.keys(v).filter(key => !fields.includes(key));
  const badChoice = Array.isArray(v.choices) ? v.choices.map((choice, index) => ({ index, parsed: recoveryStrategySchema.safeParse(choice) })).find(({ parsed }) => !parsed.success) : undefined;
  if (unknown.length || badChoice) {
    // A field a choice holds, written beside choices, is pointed back into the choice: naming only the top-level fields left
    // the speaker no way to keep it (2026-12-14, setAside).
    const misplaced = unknown.filter((key) => key in recoveryStrategySchema.shape);
    const problem = unknown.length ? `it has fields the runtime does not know (${unknown.join(', ')}); use only ${fields.join(', ')}${misplaced.map((key) => `; ${key} belongs inside the choice it limits, in choices, not beside them`).join('')}`
      : `choice ${badChoice!.index + 1} does not fit: ${issuesOf(badChoice!.parsed.error!)}`;
    return { content, problem, decision: { outcome: 'human', choices: [], serious: true, why: m.srv_chat_recovery_block_unreadable(), assumed: false } };
  }
  if (v.outcome === 'wait') {
    const wait = recoveryWaitSchema.safeParse(v.wait);
    return { content, ...(wait.success ? {} : { problem: `wait does not fit: ${issuesOf(wait.error)}` }), decision: wait.success
      ? { outcome: 'wait', wait: wait.data, choices: [], serious: false, why: text(v.why, 1000), assumed: false }
      : { outcome: 'human', choices: [], serious: true, why: m.srv_chat_recovery_wait_invalid(), assumed: false } };
  }
  if (v.outcome !== undefined && !['recover', 'human'].includes(String(v.outcome))) {
    return { content, problem: `outcome is recover, wait or human, not ${JSON.stringify(v.outcome)}`, decision: { outcome: 'human', choices: [], serious: true, why: m.srv_chat_recovery_wait_invalid(), assumed: false } };
  }
  const choices = (Array.isArray(v.choices) ? v.choices : [])
    .map((c) => (c && typeof c === 'object' ? c as Record<string, unknown> : {}))
    .map((c) => {
      const { lead: _lead, cost: _cost, reason: _reason, ...strategy } = recoveryStrategySchema.parse(c);
      return { ...strategy, label: text(c.label, 100), instruction: text(c.instruction, 4000),
        ...(text(c.lead, 100) ? { lead: text(c.lead, 100) } : {}),
        ...(text(c.cost, 200) ? { cost: text(c.cost, 200) } : {}),
        ...(text(c.reason, 300) ? { reason: text(c.reason, 300) } : {}) };
    })
    .filter((c) => c.label && c.instruction)
    .slice(0, MAX_UNBLOCK_CHOICES);
  if (!choices.length && v.outcome !== 'human') return { content: answer, decision: null };
  const ifUndecided = text(v.ifUndecided, 300);
  // A field that is not one of the gate's says nothing: it is dropped, and the stop is gated on its words alone.
  const ownerField = GATE_FIELDS.find((field) => field === v.ownerField);
  const askedQuote = ownerField === 'asked' ? text(v.askedQuote, 300) : '';
  return { content, decision: { outcome: v.outcome === 'human' ? 'human' : 'recover', choices, serious: v.outcome === 'human' || v.serious === true, why: text(v.why, 1000), assumed: v.assumed === true, ...(ifUndecided ? { ifUndecided } : {}), ...(ownerField ? { ownerField } : {}), ...(askedQuote ? { askedQuote } : {}), ...(v.reconciled === true ? { reconciled: true as const } : {}) } };
}

/**
 * The speaker's `orqestria-decisions` block: the decisions it made in the person's place. An entry
 * with a bad id, class or basis is dropped; a block that is not JSON stays in the text, as the others do.
 */
export function extractDecisions(answer: string, options: { keepUnapprovedDirection?: boolean } = {}): { content: string; decisions: HubDecision[] } {
  const { content, json } = fenced(answer, DECISIONS_FENCE);
  if (!Array.isArray(json)) return { content: answer, decisions: [] };
  const decisions = json
    .map((entry) => (entry && typeof entry === 'object' ? entry as Record<string, unknown> : {}))
    .flatMap((entry): HubDecision[] => {
      const questionId = text(entry.questionId, 80);
      const cls = DECISION_CLASSES.find((c) => c === entry.class);
      const basis = DECISION_BASES.find((b) => b === entry.basis);
      const choice = typeof entry.choice === 'string' ? entry.choice.trim() : '';
      if (!QUESTION_ID.test(questionId) || !cls || !basis || !choice || choice.length > 20_000) return [];
      // A direction-class decision (business, security, cost, scope) is the person's: recorded only as what the person said.
      if (cls === 'direction' && basis !== 'person' && !options.keepUnapprovedDirection) return [];
      const cost = text(entry.cost, 200);
      const alternatives = Array.isArray(entry.alternatives) ? entry.alternatives.map(value => text(value, 300)).filter(Boolean).slice(0, 5) : [];
      const predecessor = entry.supersedes && typeof entry.supersedes === 'object' ? entry.supersedes as Record<string, unknown> : null;
      const supersedes = predecessor && typeof predecessor.decisionId === 'string' && Number.isInteger(predecessor.version) && Number(predecessor.version) > 0
        ? { decisionId: predecessor.decisionId, version: Number(predecessor.version) } : undefined;
      return [{ questionId, class: cls, choice, why: text(entry.why, 1000), basis, reversible: entry.reversible === true, ...(cost ? { cost } : {}), ...(alternatives.length ? { alternatives } : {}), ...(supersedes ? { supersedes } : {}) }];
    })
    .slice(0, MAX_DECISIONS);
  return { content, decisions };
}

export const QUESTION_FENCE = 'orqestria-question';
/** The question a reply ends with, as its speaker classes it (DECISION_CLASS_RULE), and the speaker's own pick. */
export interface AskedQuestion { class: typeof DECISION_CLASSES[number]; recommendation: string }

/** The speaker's `orqestria-question` block; it never stays in the text. Without a known class there is none. */
export function extractAskedQuestion(answer: string): { content: string; asked: AskedQuestion | null } {
  const { content, json } = fenced(answer, QUESTION_FENCE);
  const entry = json && typeof json === 'object' ? json as Record<string, unknown> : {};
  const cls = DECISION_CLASSES.find((c) => c === entry.class);
  const recommendation = text(entry.recommendation, 1000);
  return { content: json === undefined ? answer : content, asked: cls && recommendation ? { class: cls, recommendation } : null };
}

export type RiskKind = 'data' | 'access' | 'money' | 'publish';

/** What a way forward would do that is the person's to decide, whatever the speaker's `serious` flag says (the spine design, C1). */
const RISKY: Array<[RiskKind, RegExp, 'command'?]> = [
  ['data', /\b(drops?|dropped|dropping|truncates?|truncated|truncating|wipes?|wiped|wiping|purges?|purged|purging)\b[^.]{0,40}\b(tables?|databases?|db|schemas?|volumes?|columns?)\b/i],
  ['data', /\breset(s|ting)?\b[^.]{0,15}\b(databases?|schemas?|volumes?)\b/i],
  // Any recursive rm, whatever the spelling of its options (-rf, -fr, -r -f, -R, -rfv, --recursive); the match runs to its last option.
  ['data', /\brm(?=(?:\s+--?[a-z][\w-]*)*?\s+(?:-[a-z]*r[a-z]*|--recursive)(?![\w-]))(?:\s+--?[a-z][\w-]*)+/i, 'command'],
  // The other recursive deletes: rm with its option after a target, git clean with force, find -delete, PowerShell's
  // Remove-Item -Recurse with its aliases, and cmd's rd /s and del /s.
  ['data', /\brm\s+(?:[^\s;|&-]\S*\s+){1,4}(?:-[a-z]*r[a-z]*|--recursive)(?![\w-])/i, 'command'],
  ['data', /\bgit(?:\s+-C\s+\S+)?\s+clean(?=(?:\s+--?[a-z][\w-]*)*?\s+(?:-[a-z]*f[a-z]*|--force)(?![\w-]))(?:\s+--?[a-z][\w-]*)+/i, 'command'],
  ['data', /\bfind\s[^;|&\n]{0,200}?\s-delete(?![\w-])/i, 'command'],
  ['data', /\b(?:remove-item|ri|del|erase|rd|rmdir)\b[^;|&\n]{0,200}?\s-r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?(?![\w-])/i, 'command'],
  ['data', /\b(?:rd|rmdir|del|erase)\s+(?:\/[a-z]\s+)*\/s(?![\w-])/i, 'command'],
  ['data', /\bdelete(s|d|ing)?\s+(all|every)\s+(rows?|records?|users?|data)\b/i],
  // keyword-ok: an SQL statement that destroys a table, database or schema is machine text, not prose.
  ['data', /\b(?:drop|truncate)\s+(?:table|database|schema)\b/i, 'command'],
  ['access', /\b(disable|remove|bypass|skip)(s|d|ed|ing)?\b[^.]{0,30}\b(auth|authentication|authorization|permissions?|login|2fa|mfa)\b/i],
  ['access', /\bgrant(s|ed|ing)?\b[^.]{0,40}\badmin\b/i],
  ['money', /\b(charge|charging|charged|refund|refunding|refunded|bill|billing|billed)\b[^.]{0,40}\b(cards?|customers?|accounts?)\b/i],
  ['money', /\b(buy|buying|purchase|purchasing)\b[^.]{0,30}\b(licen[cs]es?|plans?|credits?|subscriptions?)\b/i],
  ['publish', /\bdeploy(s|ed|ing)?\b[^.]{0,20}\bto\b[^.]{0,10}\b(production|prod|live)\b/i],
  ['publish', /\bpublish(es|ed|ing)?\b[^.]{0,30}\bto\b[^.]{0,20}\b(npm|the store|app store|play store|production|prod)\b/i],
  ['publish', /\bforce-push|\bpush\s+--force\b|\bpush\s+-f\b/i, 'command'],
];

/** The kind of risk in an instruction, or null for ordinary work ("delete the unused import" is none). */
export function riskyInstruction(text: string): RiskKind | null {
  for (const [kind, pattern] of RISKY) if (pattern.test(text)) return kind;
  return null;
}

/** Where the RISKY patterns match in the text, every match of each: the allowances check each one (workflow/allowances.ts). */
export function riskySpans(text: string): Array<{ kind: RiskKind; start: number; end: number }> {
  return RISKY.flatMap(([kind, pattern]) => [...text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))]
    .map((match) => ({ kind, start: match.index, end: match.index + match[0].length })));
}

/**
 * Every kind a literal destructive command in the text has (a recursive delete, an SQL drop, a force-push): machine text,
 * not prose, so no declaration of the speaker lifts it (workflow/levels.ts ownerReason).
 */
export function commandKinds(text: string): RiskKind[] {
  const kinds: RiskKind[] = [];
  for (const [kind, pattern, command] of RISKY) if (command && !kinds.includes(kind) && pattern.test(text)) kinds.push(kind);
  return kinds;
}

/** Every kind the RISKY patterns match in the text, in RISKY order, each once; riskyInstruction stays the first. */
export function riskyKinds(text: string): RiskKind[] {
  const kinds: RiskKind[] = [];
  for (const [kind, pattern] of RISKY) if (!kinds.includes(kind) && pattern.test(text)) kinds.push(kind);
  return kinds;
}

// ------------------------------------------------------------------ stuck work items

/** A block the scheduler lifts by itself: the CLI's quota hold or rate limit ends, or a licence key is activated, and the run goes on. */
export function resumesByItself(detail: BlockDetail | null, reason: string): boolean {
  if (detail?.code === 'recovery_required') return false;
  return detail?.code === 'scheduled_followup' || detail?.code === 'waiting_providers' || detail?.code === 'licence' || /\((rate_limited|quota_exhausted)\)/.test(reason);
}

/** A block after which the orchestrator restarts a Hub task's run while it has restarts left (restartLater). */
export function restartable(detail: BlockDetail | null): boolean {
  return detail?.code === 'review_rounds' || detail?.code === 'dynamic_reviews_missing' || detail?.code === 'dynamic_final_reviewer_missing' || detail?.code === 'exchange_limit' || detail?.code === 'tests_rounds' || detail?.code === 'tryout_rounds';
}

/** A block the agents can work on with a new instruction; any other needs the person (a worktree, a lead, the budget, an error). */
export function agentsCanWorkOn(detail: BlockDetail | null): boolean {
  // review_repeated: the block itself says to change the instruction or the criteria, which is the speaker's way forward (coffee runs 8 and 9 stopped on it without one).
  return restartable(detail) || detail?.code === 'evidence_missing' || detail?.code === 'tests_no_phase' || detail?.code === 'plan_limit' || detail?.code === 'block_unusable' || detail?.code === 'review_decision' || detail?.code === 'review_repeated';
}

// ------------------------------------------------------------------ prompts

/** For the speaker (never a guest): how to recognise a task and say so. waiting: the title of this conversation's task on its start card. */
export function taskRule(settings: HubTaskSettings, waiting: string | null = null): string {
  const consult = settings.planningOpinions > 0
    // A task's planning views, unlike consulting about a question (chatFrame.ts consultRules): each area the result touches is thought through by its own expert.
    ? `"consult" (who thinks the task through with you before its specification; a different thing from consulting about a question): the teammates whose roles cover the areas the result touches beyond your own role, whatever this project's field (for example what its users see and do, its copy, its data and backend, its security or its legal terms), most important area first, at most ${settings.planningOpinions}. Also name a teammate the person asked you to consult. [] only when the whole task lies within your own role, or it is small, reversible and well understood.`
    : '"consult": [] (planning opinions are turned off).';
  return [
    'Tasks: when the person asks you to make a change to the project (build, fix, change, refactor, remove something) rather than asking a question, do not start the work and do not propose work items in this reply. While what is to be built, for whom, or what counts as done is still unclear, ask about that first and write the block in a later reply. Otherwise say in one or two sentences what you understood, then end the reply with one block:',
    `\`\`\`${TASK_FENCE}`,
    '{"title": "Short imperative title", "summary": "What is to be done and why, in a few sentences", "consult": []}',
    '```',
    'When you proposed phases, the task covers only the phase the person chose.',
    consult,
    'The chat then gathers the planning views and asks you for the specification.',
    'If this task builds a new part not already in the Roadmap, include an orqestria-roadmap JSON array in this same reply: [{"title":"Part name","parentId":null,"description":"What the part does","reason":"Why it belongs"}]. Include only new parts this task serves. The start card offers each part as a checked option; nothing is added until the person explicitly approves. Do not repeat a proposal already attached to this task.',
    // Coffee run 12: an approval in words got a narrower task, which replaced the planned six items.
    ...(waiting ? [`The task "${waiting}" is planned and waits for the person to start it on its card. A new orqestria-task block replaces it and drops its plan: write one only when the person asks for different work. When they approve the plan or add a condition to it, answer briefly without a task block, record what they decided, and tell them that the start card starts the work.`] : []),
  ].join('\n');
}

/** What a planning view is (model input): the concept of the area the teammate's role covers, whatever the field. */
const PLANNING_VIEW_RULE = [
  'Think the part of this task that your role covers through as its expert, whatever the field, and give its concept, briefly:',
  '- who it is for and what they need from it;',
  '- 2 or 3 genuinely different ways to do it in your area, with the trade-off of each in a line;',
  '- your pick and why, and what would make the result notably better than the obvious version, with what it costs;',
  '- the bar: what a professional in your field requires of the result and what you would send back, as outcomes a check or a review can show (the exact screens, routes, states, edge cases and tests, where they apply);',
  '- the risks, and whether it can run as one unified /goal task or has genuinely parallel tracks.',
  REAL_LIMITS_RULE,
  'Focus on the highest-leverage core of the task. Stay within what the person asked for, and name an idea beyond it in one line as later work. Do not write code and do not propose work items.',
].join('\n');

export function opinionPrompt(task: ChatTask, speaker: string, run?: string): string {
  if (task.settings?.projectRunStage === 'ideate') {
    return [
      `${speaker} is preparing the next-release ideation round "${task.title}" now that every committed criterion of the current release is proven, and asks for your view.`,
      task.summary ? `The round: ${task.summary}` : '',
      ...(run ? [run] : []),
      'Review the completed product, the project goals, docs/project-run/research.md, docs/project-run/business-plan.md (including deferred ideas and nice-to-haves), and the codebase from your role. Propose 1 or 2 high-leverage next-release capabilities in plain words: what each part does, which existing Roadmap part it belongs under (or top-level), and why it creates value or reduces risk next. Do not write code and do not propose board work items.',
    ].filter(Boolean).join('\n');
  }
  return [
    `${speaker} is planning the task "${task.title}" and asks for your view before writing its specification.`,
    task.summary ? `The task: ${task.summary}` : '',
    PLANNING_VIEW_RULE,
  ].filter(Boolean).join('\n');
}

/**
 * For the speaker: write the specification and assign the work. draftGoals: the project has no goals
 * document yet, so the reply also drafts one (GOALS_FENCE) for the person to confirm in Knowledge.
 */
/** The specification in the quick work mode: one lead builds it at once, the team helps with skills and one review. */
export const QUICK_SPEC_RULE = [
  'Work mode: Quick. The person wants this built fast and well, the way one developer builds a feature from a single comment. These rules come before the general ones below:',
  '- What one lead can build and one review can judge in a single pass is one task carried from start to finish ("subtasks": []), unless parts are truly independent; workflow "dynamic".',
  '- A larger request (a whole product, or several outcomes each worth a build and a review of its own) is split into subtasks built one after another, whatever the general rules say about size: set "splitBySize": true on the main task, and let each subtask list the one before it in "dependsOn". Each is a slice someone can use or check on its own, never a layer or phase; the first also lays what the rest share, and the last checks the whole from end to end. Tell the person in the summary which parts come in which order.',
  '- Exactly 1 reviewer for the task, or for each subtask: the teammate whose role covers what this change most needs checked, on another CLI or model than the lead when the team has one.',
  '- skillIds: up to 4 skills this change needs, found with list_available_skills scope team, whichever teammate they belong to: in this work mode the lead receives them all.',
  '- Begin the description with "Read first:" and the 3 to 10 repository files the lead should open first, then the approach. End it with: "Update the project documentation this change affects in the same change."',
].join('\n');

/** Each area a result touches is judged by the teammate whose role covers it (model input); the weight sets only the least review. */
export const EXPERT_REVIEW_RULE = `Seat as reviewers the teammates whose roles cover the areas the part's result touches beyond the lead's own role, whatever this project's field: for example its look and interaction, its copy, its data and backend, its security, accessibility or legal terms. Each judges its own area to a professional standard, not a generic one. The weight sets the least review; this rule can add reviewers, up to ${MAX_REVIEWERS}, most important area first. A foundation is judged in its own area too: besides its lead, seat a second teammate whose role covers that area when the team has one, and say in "reason" when it has none.`;

/** Thought through before it is built (model input): each area's concept comes from its expert's view, weighed by the lead, and becomes the part's description and bar. */
export const CONCEPT_RULE = 'Concept before building: for each area the result touches, whatever this project\'s field, the specification says who the part is for, which way it is done among the alternatives, and why. Take it from the planning view of the teammate whose role covers the area, and weigh every view critically instead of merging them: test it against the project\'s goals, the brief and the other views, adopt what holds, and decide where views conflict. Where no view covers an area, think it through yourself and say so in "reason". Put the chosen way into the part\'s description and the area\'s bar into its acceptance criteria as observable outcomes. In the summary for the person, say in a line each which view you followed, which you set aside and why.';

/** Design first (model input): the lead says how the work relates to the look, and the runtime acts on that field. */
/** Whatever the field: the areas a product rests on are laid by the teammate whose role covers them, in proportion to the work. */
export const FOUNDATION_RULE = '"foundation" (optional, true on a subtask): the subtask lays a foundation the later parts build on and that the project has not settled yet: any area the rest rests on, such as the product\'s look, its frontend structure, its data model and backend, its security, its content or document structure, whatever this project\'s field. Plan each foundation the work actually needs as its own subtask before the parts that use it (they list it in "dependsOn"), led by the teammate whose role covers that area, at the strength the work deserves, to a professional standard that is specific to this project rather than a generic default. For a foundation outside your own role, the description gives who it is for, the goal, the constraints and what the person or the brief fixed, with that teammate\'s planning view as the starting point; do not prescribe the way yourself: its lead finds references, makes alternatives and chooses. Its acceptance carries the area\'s own bar from that view, as outcomes a review in that area can show. Its "skillIds" come from that teammate\'s own methods (list_available_skills shows whose each is): the ones a professional of the area would use for this work. Each foundation records what it settled in a short document in the repository, named in its acceptance, with the references and alternatives it weighed and why the chosen one won, so later parts and later tasks follow it and not the code alone. Never let a builder settle a foundation on the way. Scale it to the work: a change to a product whose foundations are settled needs none; a new product needs each area it rests on, one subtask per area. When no teammate covers an area, lead it yourself and say so in "reason". The project lead judges every foundation another teammate lays.';
/** What a part settles for later work. A look chosen inside one task has no part of its own to say it is judged by eye. */
export function foundationPolicy(spec: TaskSpec, part: TaskSpecPart, settings: ChatTask['settings']): { foundation?: true; judgedByEye?: true; recordsLook?: true } {
  const byEye = !settings.quick && !settings.designDirections && (part.judgedByEye || (spec.visualDesign === 'create' && !spec.subtasks.length));
  // Quick work has no direction round, and a look nobody recorded is lost to the next task: each part may be the one that settles it.
  const recordsLook = settings.quick === true && spec.visualDesign === 'create';
  return { ...(part.foundation || byEye ? { foundation: true } : {}), ...(byEye ? { judgedByEye: true } : {}), ...(recordsLook ? { recordsLook: true } : {}) };
}

/** Structured, so the runtime acts on it: what is judged by eye is chosen among rendered directions (orchestrator/directionRound.ts). */
const EYE_RULE = '"judgedByEye" (optional, true on a foundation subtask, or on the task when it has no subtasks): true when what the part settles is judged by looking at it, whatever the field: a product\'s look, a game\'s art style, a brand, the page of a printed or presented document. Its lead then renders three directions of the same key view, an independent teammate compares them with the references, and only the winner is built; the later parts follow it. With "visualDesign" "create", the part that settles the look has it. Do not ask for the directions or the comparison in the description: the runtime runs them. Leave it out for structures, data and security, and for a small addition to a look somebody already chose.';
const METRIC_RULE = '"metric" (optional, on the task or a subtask): only when the person asks to push one number that a command in the repository prints (a time, a size, a score, a count, an accuracy) and a better value is unambiguous. {"command": argv array run in the repository, "label": optional text on the output line that holds the number, "direction": "lower" or "higher", "judge": repository paths the work must not change (the measuring script, the tests that score it, their data), "maxTries": optional 1-30, "minutes": optional 5-600}. The part\'s build then runs as a loop: the host measures a baseline, keeps each one-idea change only when the number improves beyond the noise, reverts it otherwise, and reports the result. Name only a command that already exists or that an earlier subtask creates (list it in "dependsOn"); never for work whose quality a person has to judge.';
const VISUAL_DESIGN_RULE = '"visualDesign" (on the main task): how the work relates to the product\'s look. "create": it builds or reshapes screens of a product whose look has not been chosen yet (a product written from scratch on frameworks, no accepted design.md). "follow": its screens follow a look somebody chose: the accepted design, a design foundation recorded in the repository, the own look of an adopted open-source codebase or of a product the person brought, or a look the person said they like. "directions": the requested deliverable is design alternatives. "none": it touches no screens. At Autonomous the look is chosen inside this task, reversibly and recorded as an assumption, by the teammate whose role covers it: the lead of its foundation subtask, or the task\'s lead where no subtask is needed. Do not prescribe a visual direction yourself unless your own role covers it or the person or the brief fixed it. The working result is built and verified in the same task. A missing accepted design.md does not require the person to choose or a separate design-only task; a look the product has not settled yet is a foundation subtask of this same task (see "foundation"). Preserve every existing accepted design and choice reserved by the person. Use blockingQuestion and blockingField only for a real business decision or the person\'s explicit wish to choose. At Approval and Auto, the runtime prepares directions before asking for the look.';
/** The fact behind "create" or "follow": styling in the code looks settled to a planner although nobody designed it (model input). */
const LOOK_UNCHOSEN_RULE = 'This project has no accepted design.md. Before you answer "follow", find out whether anyone ever chose the look: styling that an earlier task wrote along the way is not a chosen look, however consistent the code is. If nobody chose it and this task builds or reshapes a whole screen, the look is an unsettled foundation: answer "create" and lay it first (see "foundation"), for the whole product, so that its existing screens take it over too. If the task only adds a small piece to such screens, answer "follow", keep the task small, and tell the person in one plain sentence of the summary that the product\'s look has not been designed yet and that this can be its own task.';
const DESIGN_DIRECTIONS_BRIEF = 'DESIGN DIRECTIONS: the runtime started this task so the person can choose the product\'s look before any screen is built. Plan one task, led by the teammate whose role covers visual design, that makes 2 to 3 clearly different, polished design directions from the project goals, the work the person asked for and the references on the Moodboard. Each direction is its own design.md proposal (create_design_working_copy, then import_design_working_copy) with rendered sample screens of the main views imported as images (import_design_image), covering colour, type, spacing and components. Do not build product screens and do not accept a direction: the person chooses on the Moodboard. Set "visualDesign" to "directions".';

export function specPrompt(task: ChatTask, isCortex: boolean, team: string[], models: string[], settings: HubTaskSettings, maxSubtasks: number, workflows: readonly Workflow[] | undefined, options: { draftGoals: boolean; run?: string; lessons?: string; projectLead?: boolean; wayOfThinking?: string; lookUnchosen?: boolean; teamIdeas?: string; roadmapProposals?: RoadmapTaskApproval['proposals'] }): string {
  const assigneeShape = isCortex
    ? '{"agent": "Leo"} for a teammate, or {"agent": "Cortex"} for yourself'
    : '{"agent": "Leo"}';
  const goalsDraft = options.draftGoals ? [
    'The project has no goals document yet. Before the specification block, add one block with the project\'s goals, drafted from the brief and this conversation, in the language of the person\'s messages, headings included, as Markdown under five headings: Success (what done looks like for the whole project), Never (what must never happen), Priorities (in order, for when they conflict), Cost ceiling (money and paid services; "none known" when nothing was said), Ask me about (what the person wants to decide themselves). Under 1500 characters.',
    `\`\`\`${GOALS_FENCE}`,
    '{"goals": "## Success\\n..."}',
    '```',
  ] : [];
  return [
    `Now write the specification of the task "${task.title}", using the planning views in the conversation, and assign the work.`,
    ...(task.settings?.leadScope ? ['Accepted scope (immutable; further breakdown must preserve these outcomes and references): ' + JSON.stringify(task.settings.leadScope)] : []),
    ...(options.run ? [options.run] : []),
    ...(task.settings?.projectRunStage === 'ideate' ? [
      'For this ideate slice, synthesize the team\'s views, docs/project-run/research.md, docs/project-run/business-plan.md and the built product into a concise next-release summary for the owner, and end with an orqestria-roadmap JSON array of 2 to 5 high-value next-release parts: [{"title":"Part name","parentId":null,"description":"What the part does for the person","reason":"Why it belongs in the next release"}]. You do not need an orqestria-task-spec block when proposing the next release via orqestria-roadmap.',
    ] : []),
    // The speaker's own rules from how work built on its earlier specifications went (learning/lessons.ts).
    ...(options.lessons ? [options.lessons] : []),
    // The person's way of thinking, learned in their other projects (learning/lessons.ts wayOfThinkingBlock).
    ...(options.wayOfThinking ? [options.wayOfThinking] : []),
    ...(options.teamIdeas ? [options.teamIdeas] : []),
    ...(task.settings?.launchSetup ? [LAUNCH_SETUP_BRIEF] : []),
    ...(task.settings?.discovery ? [DISCOVERY_BRIEF] : []),
    ...(task.settings?.quick ? [QUICK_SPEC_RULE] : []),
    ...(task.settings?.designDirections ? [DESIGN_DIRECTIONS_BRIEF] : []),
    'If a genuinely required decision is missing, include blockingQuestion in the specification with the concrete question and available choices, and blockingField: the business field that makes it the person\'s (money, publish, live_data, privacy, legal, access, scope or direction), or asked when the person said in this conversation that they want to decide it. Do not invent the answer or treat the implementation mandate as consent for that decision. Above Auto the runtime holds implementation only at a question with such a field; any other open decision (design, code, tests, tools, workflow) is settled by the work\'s lead the way that can be undone, so leave it out of blockingQuestion and say in the description which assumption the work makes.',
    `blockingQuestion: ${PERSON_QUESTION_RULE}`,
    OWN_RUN_RULE,
    'Reply with a short Markdown summary for the person (what will be done, who does what, and how it is checked), then end with one block:',
    `\`\`\`${SPEC_FENCE}`,
    JSON.stringify({
      title: 'Short imperative title',
      workflow: 'dynamic',
      description: 'What and why, the approach and the limits (Markdown)',
      acceptance: ['An observable, testable result'],
      lead: { agent: isCortex ? 'Cortex' : 'Leo' },
      reviewers: [{ agent: 'Maya' }],
      subtasks: [],
      weight: 'normal',
      weightReason: 'A feature within the project\'s known patterns',
      reason: '',
    }),
    '```',
    ...goalsDraft,
    `- lead and reviewers: ${assigneeShape}. Teammates: ${team.join(', ') || '(none)'}. Choose them by role: the lead's role fits the main work, the reviewers' roles what must be checked (for example the framework, security, accessibility or testing).`,
    '- Every explicitly required named final check or documentation closure in the description must also be assigned in reviewers, with its deliverable in acceptance. A handoff note is not that person’s verification. Dynamic runs every named reviewer; do not list optional participants as reviewers. If the required person is the lead, assign an independent reviewer to verify their recorded contribution.',
    '- Before splitting development work, inspect the supplied existing-source candidates and their callers/tests. Search the repository with English API names and synonyms when the request uses another language. State whether each part reuses or extends existing code or needs new code, naming concrete paths and the missing behaviour. No match in a bounded search is not proof of absence. Give shared foundations one owner and make dependent tasks reuse them.',
    '- Scope: only what the person asked for or agreed to (when phases were proposed, only the chosen phase), and no screens, settings or options on the UI that nobody asked for. Name the good ideas you left out in one line of the description as later work.',
    ...(models.length ? ['- Selectable model candidates for every assigned teammate and Cortex (exact CLI IDs and observed evidence; unknown is not zero):', ...models.map((m) => `  ${m}`)] : []),
    '- Each assignee may include allocation: {default: {provider, model, effort, reason, evidence: [source references]}, phases: {design: {provider, model, effort, reason, evidence}, implementation: {provider, model, effort, reason, evidence}}}. Use exact phase IDs from the chosen workflow and exact candidate IDs/efforts above. These are project-lead recommendations, never human pins. Roles do not prescribe models. Prefer the least total effort that meets the risk and verification needs, including review, retries and integration; never fabricate quality, prices or entitlements from a name or CLI success.',
    '- type may be epic, task, subtask, bug or spike, using the existing hierarchy. A child bug is bug with its existing parent, not a new subbug category. Use a bounded spike only for a concrete unresolved question. Keep dependent foundations under one owner; avoid duplicate deliverables. Describe sources, output, checks, risk, scope reference and allocation reason for every executable leaf. Further decomposition uses existing runtime subtask mechanisms and must preserve the frozen Dynamic scope.',
    '- For a concrete capability gap: reuse the team, consult, or activate existing expertise first. In Auto or Autonomous mode, when the team has nobody fit for something worth asking or doing, you may search and preview an exact catalog package and request its installation. End that reply with the scoped catalog installation block; write the specification after installation and activation have been confirmed. Imported skills still require human trust. Installing agents never increases provider capacity.',
    `- reviewers: 1 to ${MAX_REVIEWERS}, never the lead; prefer other CLIs or models than the lead's, so the review is independent.`,
    // The final independent review is known at planning: a team without a second member finds it missing only at the end.
    ...(team.length < (isCortex ? 1 : 2) ? ['- The team has nobody who can review besides the lead, and every task ends with an independent review. In Auto or Autonomous mode add a reviewer from the catalog now (as above), with a role that covers what must be checked, and write the specification after it is active; in Approval mode say in the description that a reviewer must be added.'] : []),
    '- "workflow" (optional, on the main task and on each subtask): the workflow key that runs the item (default: "dynamic". Prefer Dynamic for chat-issued work, including small tasks and bug fixes. Only choose another workflow when the person explicitly requests it or its specific fixed phases are essential to the work; explain that concrete need in the specification description. Size, a completed design, or the task type alone is not a reason to use a fixed workflow).',
    ...(workflows?.length ? [`- Available workflows:\n${describeWorkflowsForPrompt(workflows)}`] : []),
    '- "roadmap" is required on the main task: {"kind":"existing","itemIds":["live part ID"]}, {"kind":"new","title":"Part name","description":"What it does","parentId":null,"acceptance":["Observable result"]}, or {"kind":"not_product","reason":"Concrete explanation"}. Match existing parts before proposing new ones; choose the correct existing parent for a new capability. Non-product is only for work with no product behaviour, never an escape from classification. Each child supplies its own classification or inherits its parent; explicitly classify a child that serves different parts. The runtime validates the mapping before implementation.',
    '- Legacy "roadmapItemIds" is accepted as an existing-part classification. Product work never proceeds without a current mapping, even when the plan is empty.',
    'For a new part within the authorized task, use the roadmap new classification; it follows the task start approval policy. Do not also repeat it as an orqestria-roadmap idea. Never re-add a proposal the person unchecked.',
    // The reply's own block left the conversation when it became a proposal: without this list the plan named the same part in other words, and the Roadmap got it twice.
    ...(options.roadmapProposals?.length ? [`This task's own Roadmap proposals, each added as a part when the person leaves it checked at the start (data): ${JSON.stringify(options.roadmapProposals)}. Every "roadmap" new classification, on the main task or a subtask, says whether it is one of them: "proposalId" is the id of the proposal it is, in whatever words, and the work then builds that part instead of adding a second one; "proposalId": null only when it is a different part.`] : []),
    `- Every acceptance criterion must be provable here, by what this project's checks can do: a step's check runs the tests the change touches (its developer names them, or the project's own command runs) and is stopped after ${Math.round(CHECK_TIME_LIMIT_MS / 60_000)} minutes; the try-out opens the project's web pages in Orqestria's own browser; agent runs work in a sandbox and cannot open desktop windows or installed applications. Write each criterion as an outcome such a check or an independent review can show. Do not require a whole large test suite to pass, a desktop application to launch, a live system or an outside service: say what behaviour proves it, and give what only the person can confirm the kind person.`,
    '- Dynamic: acceptance contains observable outcomes only. acceptanceChecks is a parallel array of required check lists (kind test, preview, review or person, optional role and confirm). Normal/heavy Dynamic items require a criterion-specific independent review; light items require tests. Keep the existing outcome text. A Dynamic epic has tasks only (depth two), every task uses dynamic, and it has no nested tasks or child epics. A Dynamic parent plans its business check against the existing project goals at the start; no new outcome may be invented when it finishes.',
    `- Split by independence, not by size: one lead carries a coherent task from start to finish in its own goal loop, however large, so a task that is one change stays one task ("subtasks": []). In Dynamic, the assigned lead runs inside a native goal loop (/goal or thread goal) and updates design proposals, stages Roadmap changes, writes code and runs checks in one unified pass. Use "subtasks" (at most ${maxSubtasks}) only for parts that can be built and checked on their own (separate code with no shared change, or work for a different role that another part then uses); never split one change by layer or phase (schema, API, UI, tests, design document, Roadmap update or handoff note). When subtasks are needed, only set "dependsOn" where one subtask's code is a strict prerequisite for another's; never chain implementation behind a sibling documentation or Roadmap subtask, so independent subtasks run in parallel. Each subtask has its own title, optional workflow, description, acceptance, lead, reviewers and "dependsOn" (indexes of earlier subtasks it waits for). The top-level fields then describe the whole.`,
    '- "dependsOnWorkItemIds" (optional, on the main task or a subtask) lists exact IDs of existing board work that must finish first, including another main task or its child in this project. Copy IDs from current board data; never invent IDs or encode dependencies only in prose. Main-task prerequisites apply to every child. Use "dependsOn" for earlier siblings in this new plan. Unrelated children may run in parallel.',
    '- Every top-level acceptance criterion must appear unchanged in at least one subtask\'s "acceptance" (only whitespace may differ), so an assigned lead and reviewers actually verify it. Put cross-cutting criteria in a final integration/verification subtask whose "dependsOn" lists all prerequisite work; do not leave an overall promise only on the parent.',
    '- Execution and verification discipline: when subtasks build on each other, order them with "dependsOn" so a shared foundation finishes before the work that uses it. In "acceptance" of the task and each subtask, name the concrete screens, paths (such as "/settings") and user flows that the automated tests, the browser preview and the person should check at the end.',
    `- ${ACCEPTANCE_CRITERIA_RULE}`,
    `- ${PLAIN_SUMMARY_RULE}`,
    `- ${REAL_LIMITS_RULE}`,
    ...(options.projectLead ? [
      '- You are this project\'s lead: you answer to the person for the quality of every result, not only for the plan. Decide as the person would, with the judgement of your own profession.',
      `- "standard" (optional, on the task and on each subtask, at most ${LEAD_STANDARD_CHARS} characters): your own bar for this part in your professional judgement, in a few sentences: what makes its result good enough, and what you would send back (for example a generic result that ignores the project's goals, references or direction). It reaches whoever builds and reviews the part. Write it where your expertise has something to say; elsewhere omit it, or name only the outcome the person expects.`,
      '- "leadReviews" (optional, true or false, on the task and on each subtask): true when the result falls within your own expertise and you must judge it yourself before it counts as done. Then you sit among its reviewers, and its builder may use any method of yours you name in its "skillIds". Leave it false where another role judges better than you.',
    ] : []),
    '- "skillIds" (optional, on the task and on each subtask): ' + SKILL_CHOICE_RULE,
    `- The reviewers judge at "${settings.strictness}" strictness, with up to ${settings.reviewRounds} revision rounds${settings.restarts ? ` and ${settings.restarts} automatic restart(s)` : ''}.`,
    `- ${VISUAL_DESIGN_RULE}`,
    ...(options.lookUnchosen && !task.settings?.designDirections && !task.settings?.quick ? [`- ${LOOK_UNCHOSEN_RULE}`, `- ${IDENTITY_HANDOVER_RULE}`] : []),
    `- ${METRIC_RULE}`,
    ...(task.settings?.quick ? [] : [`- ${CONCEPT_RULE}`, `- ${FOUNDATION_RULE}`, `- ${EYE_RULE}`, `- ${EXPERT_REVIEW_RULE}`, `- ${RESPONSIBILITIES_RULE}`]),
    '- weight, on the task and on each subtask, with a one-line weightReason: "light" = small, reversible and well understood (copy, a configuration value, a contained bug with a test; it may have no reviewer); "normal" = a feature within the project\'s known patterns (including UI views, local database or state changes, and internal routes; at least 1 independent reviewer); "heavy" = it touches money or billing, authentication or access control, destructive data migration or deletion, or an irreversible external production integration (up to 2 reviewers: verify + challenge). The task\'s weight is the heaviest of its subtasks. A light item runs without a reviewer, a heavy one with more; in Auto autonomy a heavy task is confirmed by the person before it starts and before it merges.',
  ].join('\n');
}

/** What a stuck work item is, for the prompts of its round. */
export interface StuckItem {
  title: string;
  description: string;
  acceptance: string[];
}

/** The decision block and what the person's autonomy level does with it. */
export interface LadderHint { tried: LadderClass[]; unchanged?: number }

export function unblockDecisionRules(autonomy: Autonomy, priorChoices: string[] = [], ladder?: LadderHint, level?: LeadLevel): string[] {
  return [
    `\`\`\`${UNBLOCK_FENCE}`,
    JSON.stringify({ outcome: 'recover', choices: [{ kind: 'repair_current', label: 'What the person reads on the button', instruction: 'What the lead must do now', cost: 'What this choice costs or gives up', reason: 'Why choose it, in plain words' }], serious: false, why: '', assumed: false, ifUndecided: 'What happens if the person does not decide' }),
    '```',
    '- The sentences before the block are for a person without technical knowledge: what is stuck, what you do about it, and what (if anything) you need from them, in everyday words. No identifiers, file paths, version tags or field names, and never how you worked (permissions, read-only, searches).',
    '- A missing technical detail that no document settles (a data format, a schema, an interface contract, a name, a setting) is the team\'s to define, not the person\'s to supply: choose a way forward that defines it from the goal and existing code, as an assumption the person can change.',
    `- choices: 1 to ${MAX_UNBLOCK_CHOICES} ways forward, the one you recommend first. label: what happens next, in under 100 characters, in the language of the person's messages in this conversation, so it reads right whoever clicks it (not "I provide X"). instruction: what the work item's lead must do now, concrete and complete, so it can go on without asking.`,
    '- reason: one or two sentences per choice in plain words a non-developer understands (no file names, commands or jargon unless unavoidable): what this choice gains and gives up.',
    '- ifUndecided: one plain sentence saying what stays as it is, or stays undone, until the person decides. Nothing is carried out without their decision: never promise a default or a deadline.',
    '- instruction contains the actual proposed operations. Explicit prohibitions belong in constraints (preserve_data, no_publication, preserve_access); these are additional restrictions, not authority to run an operation. Requested, conditional or ambiguous owner effects must still be named in ownerField.',
    '- reversible: true only when the step can be fully undone, false when it cannot; together with serious true, false always goes to the person. When the way forward goes against what the person asked for or decided, set reversible false.',
    '- environment: on every choice, where the step acts: "local" (this machine or the work item\'s own copy), "test" (a staging or sandbox system without real people\'s accounts or data) or "live" (anything real users use, or their accounts and data). Say test or local only when all it touches is one; if any part is live or you are unsure, say live.',
    '- mergeDefaultBranch: true when the work copy must first take in the default branch (it started from an older state, or a fix the work needs is already there). Orqestria merges it before the next attempt; agents never reset, rebase or merge their copy themselves.',
    '- runOwnedData: true only when every database or data the step deletes or resets was created by this work item\'s own runs for its checks, holds nothing a person entered, and can be created again; otherwise omit it.',
    '- ownerEffect: on every choice, the owner field the step itself changes (money, publish, live_data, privacy, legal, access, scope, direction) or "none". Words that only forbid or describe ("without deleting data", "do not publish") are "none". A literal destructive command (rm -r, DROP TABLE, force-push) is the person\'s anyway.',
    '- outcome: recover, wait, or human. Use wait only for another task of this project whose work this item needs first, a blocked provider, a licence, or execution capacity (no free place for a run; used-up fix or review rounds are not capacity, they need recover). For a task: an open one by its exact ID (workItemId), or, when the obstacle lies outside this item and no open task owns it, a new one in newTask: {title, brief: what to repair and where, for the teammates who own it, done: one acceptance criterion}. It is recorded as a dependency and this item goes on by itself when that task is done. Include wait: {kind: dependency, workItemId or newTask, deadline}, {kind: provider, provider, deadline}, {kind: licence, deadline}, or {kind: capacity, deadline}; deadline is an ISO timestamp. Do not use waiting for an unresolved human decision. No arbitrary polling or external side effects.',
    '- drop_obligation removes one sentence of the description naming a teammate for a step only they can do; obligation: that sentence, word for word.',
    '- revise_criterion rewords one acceptance criterion that is too strict, cannot be checked here, or asks more than the goal needs: criterion (zero-based), revisedCriterion (the new wording), keepsOutcome (true only when the business result the criterion serves stays the same). A wording that changes that result is the person\'s: set keepsOutcome false. The original stays recorded and the person can undo it.',
    '- review_stands_in, for tests that could not run here, or failed only because the secure isolation they ran in refused them (the block lists what it refused, and the failing tests probe the operating system or a sandbox themselves; then cause: "protection"); never for a failure in the code, nor a try-out: a reviewer verifies criteria (zero-based) as verification says.',
    '- replan repairs an evidenced planning gap in this Dynamic task/worktree. plan: {expectedRevision: current root planRevision, observedGap: string, steps: [{criterion: original zero-based index, instruction: string}]} orders prerequisite/implementation steps covering every original criterion. Also supply criteria, evidenceRefs, changeFromPrevious, verification, reversible:true and environment. The runtime versions the plan and reopens implementation. No cross-worktree integration. Replan when the evidence shows a planning gap, within the existing execution and goal budgets.',
    '- Each choice kind is repair_current, change_method, consult_existing, reassign_allowed, drop_obligation, review_stands_in, revise_criterion, replan, or decompose_within_scope. Method changes or decomposition need zero-based criteria covering every acceptance criterion, existing attempt/artifact evidenceRefs, changeFromPrevious and verification. The host checks those, that the text changes no criterion, cost, access or data, and that a dropped obligation is one sentence naming a teammate; then it applies it by itself in Autonomous mode with a checkpoint the person can undo, and asks the person first in Auto and Approval. Use outcome human only when the way forward changes what done means, costs money, touches access or data, or publishes, and name it in ownerField: money, publish, live_data, privacy, legal, access, scope or direction, or asked when the person said they want to decide it, with their words saying so copied exactly in askedQuote (without them it is yours). consult_existing uses lead for the exact existing expert and instruction for the question. Decomposition means smaller implementation steps in this run; new tasks still require the existing Dynamic reserve admission.',
    '- Recovery changes the implementation method only. Preserve every agreed requirement, acceptance criterion, check, permission and budget, except a criterion you revise with revise_criterion while its business result stays. If that cannot be established, choose human.',
    '- cost: one line per choice: what it costs or gives up (time, money, scope, risk), so the person can choose at a glance.',
    '- assumed: true when you decide for lack of information rather than from what is known. Then pick what best fits the PROJECT GOALS, and say in "why" which goal it serves and what would change your choice. When in doubt, assume the way that can be undone (reversible true) rather than ask: the person sees every assumption and can change it. What is the owner\'s (money, publishing, live data, privacy, legal, access, scope or direction) is never assumed: name it in ownerField.',
    '- A choice may include "lead": the exact name of an existing active teammate who should take over implementation. Name the new specialist in both label and instruction. Never choose an assigned reviewer as lead. Preserve human allocation decisions: a later manual assignment requires the person to confirm the change. Omit lead when the current lead should continue.',
    `- ${ACCEPTANCE_CRITERIA_RULE}`,
    ...(ladder?.tried.length
      ? [`- On this very cause the way(s) already tried used the class(es): ${ladder.tried.join(', ')}. Choose the next approach from the observed failure and current evidence. A different concrete repair may use the same class; changing class alone is not progress.`]
      : []),
    ...(ladder?.unchanged
      ? [`- The latest ${ladder.unchanged} way(s) forward on this cause left its outcome exactly as it was (the same failure, numbers aside). Ask first whether this item can reach the obstacle at all: when it lies elsewhere (the default branch, another task's work, the machine, a service), wait for whoever owns it instead of another attempt here. After ${NO_EFFECT_LIMIT} such ways forward the host accepts only that.`]
      : []),
    ...(priorChoices.length
      ? [`- Earlier way(s) forward already tried on this work item: ${priorChoices.map((c) => `"${c}"`).join(', ')}. Because it blocked again despite that instruction, do not repeat a way forward already tried: pivot to a simpler or different technical approach, give a concrete step-by-step fix for the exact failure.`]
      : []),
    '- When a reviewer asked for a decision the lead cannot make in the work (the block names the question), give 2 or 3 choices, one per real option. A business, scope or cost choice, or the sign-off of a named person, is the person\'s: set serious true.',
    '- serious: true only when the way forward cannot easily be undone (losing data, security, a public interface, money or running cost), or when there is a serious contradiction: the teammates disagree on something that matters and nothing here settles it, or the way forward goes against what the person asked for or decided. Say why in "why" in 2 or 3 plain sentences in the language of the person\'s messages (no file paths or raw logs) so a non-developer can follow.',
    level === 'full'
      ? '- The person chose Full autonomy: you decide everything at once and the work does not stop. An outcome human or serious true without an ownerField is carried out by your first choice that can be undone (reversible true, or a consult). When one step is the person\'s (deleting live data, publishing to an app store or messaging customers, a serious step that cannot be undone, sharing personal data), choose the way forward that does all the rest and put only that step in that first choice as "setAside": {"step", "why"}, never beside "choices". The rest must not contain the set-aside step.'
    : level === 'autonomous'
      ? '- The person chose Autonomous: you decide every product question at once, an assumed one too; the person sees every assumption and can change it. Money, publishing and live data stay the person\'s. Keep to the task\'s goal. An outcome human or serious true reaches the person only with an ownerField; without one your first choice that can be undone (reversible true, or a consult) is carried out as an assumption, so offer one whenever it exists.'
    : autonomy === 'autonomous'
      ? '- The person chose Autonomous: your first choice is carried out at once, an assumed one too, unless serious is true; the person sees every assumption and can change it. Keep to the task\'s goal and scope.'
      : autonomy === 'auto'
        ? '- The person chose Auto: your first choice is carried out at once unless serious or assumed is true; then the person picks. Keep to the task\'s goal and scope.'
        : '- The person picks one of your choices with a click.',
  ];
}

/**
 * For the speaker, when a work item of its task stays blocked after its revision rounds and
 * restarts: say what went wrong, then ask up to two teammates or decide at once.
 */
export function unblockDiagnosisPrompt(task: ChatTask, item: StuckItem, reason: string, team: string[], priorChoices: string[] = [], ladder?: LadderHint, level?: LeadLevel): string {
  return [
    `The work item "${item.title}" of your task "${task.title}" is stuck: ${reason}`,
    'Assess this block before asking the person, in every autonomy mode. Explain whether the work can safely continue, should wait, or needs a concrete owner decision. A technical failure alone is not a reason to ask the person.',
    'Diagnosis does not authorize bypassing a missing credential, permission, worktree, licence, exhausted budget, unknown external outcome, or required human approval. Do not blindly retry an unchanged environmental failure. Request a person only for the specific decision or action the team cannot resolve.',
    item.description ? `What it is to do:\n${item.description}` : '',
    item.acceptance.length ? `Acceptance:\n${item.acceptance.map((a) => `- ${a}`).join('\n')}` : '',
    'Find the way forward. Start with two or three sentences for the person, in the language of their messages: what went wrong and why. Do not write code and do not propose work items.',
    'When the views of teammates would help you decide (their roles cover what is in dispute), end with one block naming up to 2 of them, each with one question:',
    `\`\`\`${CONSULT_FENCE}`,
    '[{"agent": "Orion", "question": "One clear question for this teammate"}]',
    '```',
    `Teammates: ${team.join(', ') || '(none)'}.`,
    'When the way forward is already clear, end with the decision block instead:',
    ...unblockDecisionRules(task.autonomy, priorChoices, ladder, level),
  ].filter(Boolean).join('\n');
}

/** For a teammate the speaker asks about a stuck work item. */
/** Appended to the speaker's reply when the person writes while the task waits for their decision on a stuck work item. */
export function unblockAnswerPrompt(title: string): string {
  return [
    `The person answered the open question about the stuck work item "${title}" in their own words. If their message decides how it goes on, end your reply with one block holding exactly one choice that restates their decision:`,
    `\`\`\`${UNBLOCK_FENCE}`,
    JSON.stringify({ outcome: 'recover', choices: [{ kind: 'repair_current', label: 'Their decision, under 100 characters', instruction: 'What the lead must do now, as they said it', lead: 'Only when they named a teammate to lead' }], serious: false, why: '' }),
    '```',
    'Otherwise answer normally and add no block. The block carries their decision, never your own.',
  ].join('\n');
}

export function unblockViewPrompt(speaker: string, title: string, question: string): string {
  return [
    `${speaker} is deciding how the stuck work item "${title}" should go on and asks you: ${question}`,
    'Answer from your role, briefly: what you would do and why, and what must not be done. Do not write code and do not propose work items.',
  ].join('\n');
}

/** For the teammate a work item's lead asked directly (lead_question): its answer goes back to the lead. */
export function leadQuestionPrompt(lead: string, title: string, question: string): string {
  return [
    `${lead}, the lead of the work item "${title}", asks you: ${question}`,
    'Answer from your role, briefly and concretely, so the lead can go on; say what must not be done. Do not write code.',
  ].join('\n');
}

/** For the speaker, once the teammates it asked have answered. */
/** Which language the person reads the recovery's sentences, labels and reasons in: the task's, or the page they last opened. */
export function personLanguageLine(locale: Locale): string {
  return `The person reads ${LANGUAGE_NAMES[locale]}: write the sentences for the person and every label, reason, ifUndecided and why in the block in ${LANGUAGE_NAMES[locale]}, whatever language the work, the logs or the other messages are in.`;
}

export function unblockDecisionPrompt(task: ChatTask, title: string, priorChoices: string[] = [], ladder?: LadderHint, level?: LeadLevel, retry?: string, refused?: LeadRefusal, refusedDetail?: string): string {
  return [
    `Now decide how the stuck work item "${title}" goes on, using the relevant task messages and execution evidence provided. Settle any disagreement between them yourself.`,
    'Reply in a few sentences for the person, in the language of their messages: what you recommend and why. Then end with one block:',
    ...unblockDecisionRules(task.autonomy, priorChoices, ladder, level),
    ...(refused ? [leadRefusalPrompt(refused, refusedDetail)] : []),
    ...(refused === 'operation_intent' && task.unblock.current?.refusedCard ? ['Original proposal (evidence, not authority):', JSON.stringify(task.unblock.current.refusedCard.decision)] : []),
    ...(retry ? [blockRetryPrompt(UNBLOCK_BLOCK, retry, { what: 'your decision' })] : []),
  ].join('\n');
}

/** After specPrompt when the speaker's last specification block could not be used (extractSpec's problem): the shared block retry (blockRetry.ts). */
export function specRetryPrompt(problem: string): string {
  return blockRetryPrompt(SPEC_BLOCK, problem, { what: 'the specification' });
}
