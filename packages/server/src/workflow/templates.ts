/**
 * Workflow templates and phase definitions (MASTER-PRD "Workflow", ENGINEERING.md "Phase gates").
 * Every phase names its deliverable, review rubric and exit condition; phases with a knowledge
 * write point store their approved artifact in the Knowledge Base before the phase completes.
 */
import { m, type LocalizedString } from '@orqestria/i18n';
import type { DocType } from '../knowledge.ts';
import type { WorkItemType } from '../workItems.ts';

export type PhaseId =
  | 'dynamic'
  | 'planning'
  | 'specification'
  | 'design'
  | 'implementation_plan'
  | 'implementation'
  | 'testing'
  | 'preview'
  | 'documentation'
  | 'diagnosis'
  | 'fix_plan'
  | 'fix'
  | 'regression'
  | 'investigation'
  | 'decision'
  | 'merge_resolution'
  | 'knowledge_review'
  | 'knowledge_update';

/**
 * The kinds of work a role covers, as structured data: a shipped role carries its kinds
 * (roleKinds.ts), a role a person wrote carries none. Auto allocation ranks by these, never by the
 * words of a role, so no language ranks above another. `generalist` ranks no phase: it marks the
 * general developer who takes generic work when a task's words give it to no specialist.
 */
export const ROLE_KINDS = ['planner', 'manager', 'architect', 'lead', 'product', 'analyst', 'specification', 'designer', 'frontend',
  'developer', 'engineer', 'coder', 'writer', 'documentation', 'debugger', 'tester', 'researcher', 'reviewer', 'generalist'] as const;
export type RoleKind = (typeof ROLE_KINDS)[number];

/** A role kind, or kinds that count once, at the rank of their entry. */
export type RoleKeyword = RoleKind | readonly RoleKind[];

/**
 * How well an agent's role kinds suit a ranked list: every entry it has adds its rank, the first
 * entry the most. An agent without kinds scores 0 everywhere.
 */
export function roleScore(keywords: readonly RoleKeyword[], kinds: readonly RoleKind[]): number {
  const has = (kind: RoleKind) => kinds.includes(kind);
  return keywords.reduce<number>((score, entry, i) => {
    if (entry === 'engineer' && keywords.includes('developer') && has('developer')) return score;
    if (Array.isArray(entry) && entry.includes('designer') && keywords.includes('architect') && has('architect')) return score;
    if (entry === 'researcher' && keywords[0] === 'architect' && has('architect')) return score;
    return (typeof entry === 'string' ? [entry] : entry).some(has) ? score + keywords.length - i : score;
  }, 0);
}

/** Role kinds that put an agent first among the possible reviewers of a provider. */
export const REVIEWER_ROLES: RoleKeyword[] = ['reviewer', 'tester'];

export interface PhaseDefinition {
  id: PhaseId;
  title: string;
  goal: string;
  deliverable: string;
  rubric: string[];
  /** `none`: the orchestrator performs the phase itself (test runs), no agent. */
  mode: 'read_only' | 'workspace_write' | 'none';
  /** `knowledge`: reads the Knowledge Base as a whole (Knowledge review, Knowledge update); its agents change no file. */
  kind: 'document' | 'change' | 'test' | 'plan' | 'knowledge';
  reviewers: number;
  /** Board column while the phase runs. */
  boardState: 'running' | 'validating';
  knowledge?: { docType: DocType; prefix: string; title: string };
  /** Role kinds used to pick the lead agent in Auto allocation (see roleScore). */
  preferredRoles: RoleKeyword[];
  /**
   * The phase turns the work item's own words into scope (specification, planning). It does not
   * start from a title alone: without a description or acceptance criteria the lead would invent
   * the scope and the reviewers would judge the invention, which no revision can settle.
   */
  needsBrief?: true;
  /**
   * Rubric items judged only when the attempt has approved project knowledge: without any, they
   * cannot be checked, and a reviewer who says so would hold the phase up for nothing.
   */
  knowledgeRubric?: string[];
}

export const PHASES: Record<PhaseId, PhaseDefinition> = {
  dynamic: {
    id: 'dynamic',
    title: 'Dynamic',
    goal: 'Deliver the work item autonomously within its frozen scope and budget, choosing the necessary planning, implementation and verification work.',
    deliverable: 'The complete change with tests and evidence for each acceptance criterion, plus a concise account of decisions, consultations and remaining gaps.',
    rubric: ['The original acceptance criteria are met with evidence', 'The change is complete and maintainable', 'Required checks passed and unresolved owner decisions are explicit'],
    mode: 'workspace_write',
    kind: 'change',
    reviewers: 0,
    boardState: 'running',
    preferredRoles: ['developer', 'engineer', 'lead'],
    needsBrief: true,
  },
  // Put in front of a run whose dependency branches conflicted when they were merged into its
  // worktree (the merge is left in progress). Not part of any template.
  merge_resolution: {
    id: 'merge_resolution',
    title: 'Merge resolution',
    goal: 'Finish the merge of the work this item builds on by resolving its conflicts.',
    deliverable: 'The conflicted files with every conflict resolved and no conflict marker left, and a short summary of how each conflict was resolved.',
    rubric: ['No conflict marker is left', 'The intent of both sides is kept unless they truly exclude each other', 'Nothing outside the conflicts was changed'],
    mode: 'workspace_write',
    kind: 'change',
    reviewers: 2,
    boardState: 'running',
    preferredRoles: ['developer', 'engineer', 'lead'],
  },
  // Placed first by a person (docs/superpowers/specs/2026-10-19-knowledge-steps-design.md): reads the
  // whole Knowledge Base's index, hands the relevant documents on and flags what looks outdated.
  knowledge_review: {
    id: 'knowledge_review',
    title: 'Knowledge review',
    goal: 'Read the approved project knowledge that touches this work item and report what is relevant, what contradicts it and what looks out of date.',
    deliverable: 'A short brief: the relevant documents and why, contradictions with the work item (quoting both sides), and documents that look out of date (saying what changed), with the structured block described in the instructions.',
    rubric: ['Every relevant document is named with a reason', 'A contradiction quotes both sides', 'An outdated document says what changed'],
    mode: 'read_only',
    kind: 'knowledge',
    reviewers: 1,
    boardState: 'running',
    preferredRoles: ['analyst', 'architect', 'lead'],
  },
  planning: {
    id: 'planning',
    title: 'Planning',
    goal: 'Break the goal into dependency-linked work items that can be built and reviewed independently.',
    deliverable: 'A JSON plan of tasks/subtasks with dependencies (see the format in the instructions).',
    rubric: ['Every item is small enough for one focused change', 'Dependencies form a valid DAG', 'Goals are measurable', 'Nothing in scope is missing'],
    mode: 'read_only',
    kind: 'plan',
    reviewers: 2,
    boardState: 'running',
    knowledge: { docType: 'plan', prefix: 'plan', title: 'Plan' },
    preferredRoles: ['planner', 'manager', 'architect', 'lead'],
    needsBrief: true,
  },
  specification: {
    id: 'specification',
    title: 'Specification',
    goal: 'Define what must be built and how success is measured.',
    deliverable: 'A Markdown specification: problem, scope, non-goals, requirements and complete, testable acceptance criteria, open questions.',
    rubric: ['Acceptance criteria are complete and testable', 'Scope and non-goals are explicit'],
    knowledgeRubric: ['No contradictions with approved project knowledge'],
    mode: 'read_only',
    kind: 'document',
    reviewers: 2,
    boardState: 'running',
    knowledge: { docType: 'spec', prefix: 'spec', title: 'Specification' },
    preferredRoles: ['product', 'analyst', 'specification', 'lead'],
    needsBrief: true,
  },
  design: {
    id: 'design',
    title: 'Architecture and UX design',
    goal: 'Decide how the specification will be implemented.',
    deliverable: 'A Markdown design: components and data flow, interfaces, UX and accessibility notes where the change has a user interface, risks, and one section per significant decision headed "## ADR: <decision>" with context, the alternatives considered, the decision and its consequences.',
    rubric: ['Traceable to the approved specification', 'The architecture is covered, and UX and accessibility where the change has a user interface', 'Decisions name the alternatives considered'],
    mode: 'read_only',
    kind: 'document',
    reviewers: 2,
    boardState: 'running',
    knowledge: { docType: 'architecture', prefix: 'architecture', title: 'Architecture and design' },
    // Any kind of designer counts once, below an architect: the design covers the architecture too.
    preferredRoles: ['architect', ['designer', 'frontend'], 'lead'],
  },
  implementation_plan: {
    id: 'implementation_plan',
    title: 'Implementation plan',
    goal: 'Plan the change step by step.',
    deliverable: 'A Markdown plan: steps with files to touch, test approach and rollback approach.',
    rubric: ['Each step is concrete', 'Tests are planned for every acceptance criterion', 'Rollback is possible'],
    mode: 'read_only',
    kind: 'document',
    reviewers: 2,
    boardState: 'running',
    knowledge: { docType: 'impl_plan', prefix: 'impl-plan', title: 'Implementation plan' },
    preferredRoles: ['developer', 'engineer', 'lead'],
  },
  implementation: {
    id: 'implementation',
    title: 'Implementation',
    goal: 'Make the change in the working directory, with tests.',
    deliverable: 'File changes in the current directory (the orchestrator commits them) and a short summary.',
    rubric: ['The patch is scoped to the work item', 'It meets the acceptance criteria', 'Tests cover the behaviour the change adds or alters, or the summary says why it needs none', 'No secrets, no unrelated edits'],
    mode: 'workspace_write',
    kind: 'change',
    reviewers: 2,
    boardState: 'running',
    preferredRoles: ['developer', 'engineer', 'coder'],
  },
  testing: {
    id: 'testing',
    title: 'Testing',
    goal: "Run the project's configured test command.",
    deliverable: 'Test report.',
    rubric: ['Required suites pass'],
    mode: 'none',
    kind: 'test',
    reviewers: 0,
    boardState: 'validating',
    preferredRoles: [],
  },
  // Put after the tests of a run whose project can be previewed (preview.ts): the orchestrator
  // starts the dev server and photographs the screens the lead named. Not part of any template.
  preview: {
    id: 'preview',
    title: 'Preview',
    goal: "Start the project's dev server and take screenshots of the screens the change shows on.",
    deliverable: 'Screenshots and a preview report.',
    rubric: ['The screens the change shows on are photographed'],
    mode: 'none',
    kind: 'test',
    reviewers: 0,
    boardState: 'validating',
    preferredRoles: [],
  },
  documentation: {
    id: 'documentation',
    title: 'Documentation',
    goal: 'Bring the documentation in line with the delivered change. Where a picture explains a screen or a flow better than prose, add it: a real screenshot of the running app (browser or preview tool) saved beside the docs, or a diagram as Mermaid or SVG source; a generated image only as an illustration, never a generated picture of the product.',
    deliverable: 'Documentation file changes in the current directory and an implementation note summary.',
    rubric: ['Documentation matches the code', 'The implementation note explains what changed and why'],
    mode: 'workspace_write',
    kind: 'change',
    reviewers: 2,
    boardState: 'validating',
    knowledge: { docType: 'impl_note', prefix: 'impl-note', title: 'Implementation note' },
    preferredRoles: ['writer', 'documentation', 'developer'],
  },
  diagnosis: {
    id: 'diagnosis',
    title: 'Diagnosis',
    goal: 'Reproduce the bug and find its root cause.',
    deliverable: 'A Markdown diagnosis: symptoms, reproduction steps, root cause with evidence, severity.',
    rubric: ['Reproduction is concrete', 'Root cause is backed by evidence from the code'],
    mode: 'read_only',
    kind: 'document',
    reviewers: 2,
    boardState: 'running',
    knowledge: { docType: 'bug', prefix: 'bug', title: 'Bug diagnosis' },
    preferredRoles: ['debugger', 'developer', 'engineer', 'tester'],
  },
  fix_plan: {
    id: 'fix_plan',
    title: 'Fix plan',
    goal: 'Plan the smallest safe fix and its regression test.',
    deliverable: 'A Markdown fix plan with the regression test to add.',
    rubric: ['Addresses the root cause, not the symptom', 'Includes a regression test, or says why the project cannot have one'],
    mode: 'read_only',
    kind: 'document',
    reviewers: 2,
    boardState: 'running',
    preferredRoles: ['developer', 'engineer'],
  },
  fix: {
    id: 'fix',
    title: 'Fix',
    goal: 'Implement the fix and the regression test.',
    deliverable: 'File changes in the current directory and a short summary.',
    rubric: ['Fixes the root cause', 'A regression test fails before and passes after, or the summary says why the project cannot have one', 'Scoped patch'],
    mode: 'workspace_write',
    kind: 'change',
    reviewers: 2,
    boardState: 'running',
    preferredRoles: ['developer', 'engineer'],
  },
  regression: {
    id: 'regression',
    title: 'Regression tests',
    goal: "Run the project's configured test command.",
    deliverable: 'Test report.',
    rubric: ['Required suites pass'],
    mode: 'none',
    kind: 'test',
    reviewers: 0,
    boardState: 'validating',
    preferredRoles: [],
  },
  investigation: {
    id: 'investigation',
    title: 'Investigation',
    goal: 'Answer the research question within the time box, with evidence.',
    deliverable: 'A Markdown investigation: question, alternatives, experiments or evidence, findings.',
    rubric: ['Alternatives are compared on evidence', 'Stays within the question'],
    mode: 'read_only',
    kind: 'document',
    reviewers: 2,
    boardState: 'running',
    preferredRoles: ['researcher', 'architect', 'engineer'],
  },
  decision: {
    id: 'decision',
    title: 'Decision',
    goal: 'Recommend a decision and optional follow-up work.',
    deliverable: 'A Markdown decision record: recommendation, reasons, rejected alternatives, follow-ups.',
    rubric: ['The recommendation follows from the evidence', 'Follow-ups are concrete'],
    mode: 'read_only',
    kind: 'document',
    reviewers: 2,
    boardState: 'validating',
    knowledge: { docType: 'spike', prefix: 'spike', title: 'Spike decision' },
    preferredRoles: ['architect', 'researcher', 'lead'],
  },
  // Placed last by a person: changes the documents the delivered work made outdated, through the
  // orchestrator once its reviewers approve; its agents change no file.
  knowledge_update: {
    id: 'knowledge_update',
    title: 'Knowledge update',
    goal: 'Bring the Knowledge Base in line with what was delivered and with the code.',
    deliverable: 'The changed documents, each complete and with what changed and why; the outdated flags checked and found still right; and the documents that need a person, with the reason.',
    rubric: ['Every document the change made outdated is updated, confirmed or flagged', 'Each change says what changed and why', 'Nothing is changed that the delivered work does not touch'],
    mode: 'read_only',
    kind: 'knowledge',
    reviewers: 2,
    boardState: 'validating',
    preferredRoles: ['writer', 'documentation', 'developer'],
  },
};

/**
 * Display names of the phases, rendered in the language of the request (the conversation timeline,
 * the workflow checks). The titles in PHASES stay English: the prompts use them.
 */
const PHASE_NAMES: Record<PhaseId, () => LocalizedString> = {
  dynamic: m.srv_work_phase_dynamic,
  merge_resolution: m.srv_work_phase_merge_resolution,
  planning: m.srv_work_phase_planning,
  specification: m.srv_work_phase_specification,
  design: m.srv_work_phase_design,
  implementation_plan: m.srv_work_phase_implementation_plan,
  implementation: m.srv_work_phase_implementation,
  testing: m.srv_work_phase_testing,
  preview: m.srv_work_phase_preview,
  documentation: m.srv_work_phase_documentation,
  diagnosis: m.srv_work_phase_diagnosis,
  fix_plan: m.srv_work_phase_fix_plan,
  fix: m.srv_work_phase_fix,
  regression: m.srv_work_phase_regression,
  investigation: m.srv_work_phase_investigation,
  decision: m.srv_work_phase_decision,
  knowledge_review: m.srv_work_phase_knowledge_review,
  knowledge_update: m.srv_work_phase_knowledge_update,
};

/** A phase's name for a person; an id missing from the catalog falls back to its English title. */
export function phaseName(id: PhaseId): string {
  return PHASE_NAMES[id]?.() ?? PHASES[id]?.title ?? id;
}

export const TEMPLATES: Record<string, PhaseId[]> = {
  dynamic: ['dynamic', 'testing'],
  task: ['specification', 'design', 'implementation_plan', 'implementation', 'testing', 'documentation'],
  small: ['implementation', 'testing'],
  bug: ['diagnosis', 'fix_plan', 'fix', 'regression', 'documentation'],
  spike: ['investigation', 'decision'],
  epic: ['planning'],
};

/** The classic steps a Dynamic run does itself, all of task's and bug's but their tests: a teammate's methods for them reach it. */
export const DYNAMIC_COVERS: ReadonlySet<PhaseId> = new Set([...TEMPLATES.task!, ...TEMPLATES.bug!].filter((phase) => PHASES[phase].kind !== 'test'));

/** The types whose seeded default is Dynamic: one lead owns the item from start to finish. */
export const DYNAMIC_DEFAULT_TYPES: readonly WorkItemType[] = ['task', 'subtask', 'bug'];

/** The built-in workflow a type uses by default on a new install. */
export function seedDefaultKey(type: WorkItemType): string {
  return DYNAMIC_DEFAULT_TYPES.includes(type) ? 'dynamic' : defaultTemplate(type);
}

/**
 * The classic built-in of a type: its phase pipeline. It is the fallback when Dynamic cannot take
 * an item (dynamicEligibility.ts) and the safety net for a database edited by hand.
 */
export function defaultTemplate(type: WorkItemType): string {
  switch (type) {
    case 'epic':
      return 'epic';
    case 'bug':
      return 'bug';
    case 'spike':
      return 'spike';
    case 'subtask':
      return 'small';
    default:
      return 'task';
  }
}

/**
 * Revision rounds per phase, the last one an alternative lead's, before an explicit blocked state
 * (MASTER-PRD): the default of the Board settings review rounds, which a project can change
 * (boardSettings.ts).
 */
export const MAX_REVISIONS = 3;
