/**
 * The Roadmap's shapes (Roadmap design §10): the plan of a project and its parts. A part is an idea
 * until it is committed to the release; everything else a row shows is derived (design C1).
 */
import type { CheckExecution } from './checks.ts';
export type RoadmapKind = 'group' | 'page' | 'capability';
export type RoadmapOrigin = 'person' | 'agent' | 'compose';

/** Where a part came from: a Hub conversation, a work item, the code, or the words someone wrote. */
export type RoadmapSource =
  | { kind: 'conversation'; conversationId: string; messageId?: string }
  | { kind: 'work_item'; workItemId: string }
  | { kind: 'code'; path: string }
  | { kind: 'text'; text: string };

export interface RoadmapPlan {
  projectId: string;
  goal: string;
  audience: string;
  releaseGoal: string;
  release: number;
  /** Counts every Roadmap change of the project (design C4). */
  version: number;
  updatedAt: string | null;
}

export interface RoadmapItem {
  id: string;
  projectId: string;
  parentId: string | null;
  position: number;
  title: string;
  description: string;
  kind: RoadmapKind;
  /** A page's path in the app, for "Megnyitás az appban". */
  route: string | null;
  /** In the release; false for an idea. */
  committed: boolean;
  origin: RoadmapOrigin;
  sources: RoadmapSource[];
  createdBy: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface RoadmapNote {
  id: string;
  projectId: string;
  itemId: string;
  text: string;
  author: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** An agent's idea for the plan (design C12): it becomes an idea item only when the person accepts it. */
export interface RoadmapIdeaProposal {
  id: string;
  projectId: string;
  /** The part it belongs under; null for the top level. */
  anchorItemId: string | null;
  title: string;
  description: string;
  reason: string;
  status: 'pending' | 'applied' | 'dismissed';
  chatMessageId: string | null;
  createdBy: string;
  createdAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  appliedItemId: string | null;
}

/** The exact proposal paths shown on a task start card. */
export interface RoadmapTaskApproval {
  expectedVersion: number;
  proposals: Array<{ id: string; path: string }>;
}

export interface IdeaInput {
  title: string;
  anchorItemId: string | null;
  description?: string;
  reason?: string;
}

/** The top of one archived group: the part, and how many parts went with it (itself included). */
export interface ArchivedPart {
  id: string;
  title: string;
  archivedAt: string;
  count: number;
}

export interface RoadmapCriterion {
  id: string;
  projectId: string;
  itemId: string;
  position: number;
  text: string;
  weight: number;
  weightReason: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** A part's link to a work item of the same project, with the work item's title, state and type. */
export interface RoadmapLink {
  itemId: string;
  workItemId: string;
  title: string;
  state: string;
  type: string;
  createdAt: string;
}

/** One step of a browser check (design §7.1); the runtime runs them in order on the launched app. */
export type BrowserStep =
  | { goto: string }
  | { click: string }
  | { fill: string; value: string }
  | { select: string; option: string }
  | { check: string }
  | { press: string }
  | { reload: true }
  | { expectText: string }
  | { expectNoText: string }
  | { expectUrl: string }
  | { screenshot: string };

export interface ApiRequest { method: string; path: string; json?: unknown; expectStatus?: number; expectJson?: Record<string, unknown> }

/**
 * A program run without a shell in the repository, or in `cwd`, a folder inside it: it proves the criterion when
 * it exits with `expectExit` (0 when not given) and, when given, prints `expectStdout` on standard output.
 */
export interface CommandCheck { argv: string[]; cwd?: string; expectExit?: number; expectStdout?: string; timeoutSeconds?: number }

/** A check of one criterion, as an agent writes it in an `orqestria-checks` block (design §7.1, C14). */
/**
 * What running a browser or API check changes, as its author declares it: nothing, only the try-out app's own data,
 * or something outside it (mail, payment, another service). Absent counts as external: the replay fence holds.
 */
export type CheckEffect = 'none' | 'local' | 'external';

/** `login`: signs in first, as the first test user (true) or as the user of the role it names (roadmap/login.ts). */
export type CheckDef = { criterionId: string; login?: true | string } & (
  | { kind: 'browser'; steps: BrowserStep[]; effect?: CheckEffect }
  | { kind: 'api'; requests: ApiRequest[]; effect?: CheckEffect }
  | { kind: 'test'; file: string; name: string }
  | ({ kind: 'command' } & CommandCheck)
);

export interface RoadmapCheck {
  id: string;
  projectId: string;
  criterionId: string;
  criterionVersion: number;
  definition: CheckDef;
  writtenBy: string;
  workItemId: string | null;
  scope: VerificationStage;
  sourceRunId: string | null;
  sourceCommit: string | null;
  createdAt: string;
}

/** What evidence counts (design C10): a runtime-run check of one of its kinds, or the person. */
export type EvidenceKind = CheckDef['kind'] | 'person';
/** `branch`: passed in a task's Preview, waiting for the merge; `default`: on the default branch (design C22). */
export type VerificationStage = 'branch' | 'default';

/** An existing host result carried forward without dispatching the check again. */
export interface ReusedVerification {
  attemptId: string;
  artifactId: string;
  verificationId: string;
  checkId: string;
  checkedCommit: string;
  checkedAt: string;
}

export interface VerificationEvidence {
  reusedFrom?: ReusedVerification;
  log: string[];
  /** Host-owned process receipt retained with this check result. */
  execution?: CheckExecution;
  /** Attachment ids of the check's pictures. */
  pictures: string[];
  failedStep: number | null;
  reason: string | null;
  commit: string | null;
  workItemId: string | null;
}

export interface RoadmapVerification {
  /** Historical proof kept for the changed marker; never counts after invalidation. */
  invalidatedAt?: string;
  id: string;
  projectId: string;
  criterionId: string;
  criterionVersion: number;
  checkId: string | null;
  kind: EvidenceKind;
  result: 'passed' | 'failed';
  stage: VerificationStage;
  evidence: VerificationEvidence;
  by: string;
  createdAt: string;
}

/** A criterion as the page marks it: open, waiting for the merge, proven by a check or by the person, failed, changed since it was proven, or held back by an open bug. */
export type CriterionState = 'open' | 'waiting_merge' | 'verified' | 'confirmed' | 'failed' | 'changed' | 'bug';
/** A row's chip, first match wins (design §5.2; Készül and Rád vár come with the work links in M4). */
export type RowChip = 'idea' | 'unassessed' | 'confirmed' | 'verified' | 'awaiting' | 'planned';

export interface ItemProgress { percent: number | null; verified: number; count: number; chip: RowChip }

export interface RoadmapProgress {
  total: { percent: number | null; verified: number; count: number; unassessed: string[] };
  items: Record<string, ItemProgress>;
  criteria: Record<string, { state: CriterionState; by: string | null; at: string | null; evidence: VerificationEvidence | null }>;
  /** Proof that stopped counting in the last days, and why (design §6, R12). */
  lost: Array<{ reason: 'changed' | 'failed' | 'bug'; count: number }>;
}

export const ROADMAP_CRITERIA_MAX = 30;
export const ROADMAP_CRITERION_MAX = 1000;

export const ROADMAP_KINDS: readonly RoadmapKind[] = ['group', 'page', 'capability'];
export const ROADMAP_MAX_DEPTH = 4;
/** The shape every author of the plan keeps (model input): the pass that drafts it (aiPrompts.ts) and the lead that keeps it current after each task (maintenance.ts). */
export const ROADMAP_SHAPE_RULE = 'The plan is a tree of parts: main parts (groups of the app) → pages or features → expected behaviour, at most four levels, no empty groups, no part twice under one parent.';
export const ROADMAP_TITLE_MAX = 200;
export const ROADMAP_TEXT_MAX = 5000;
export const ROADMAP_GOAL_MAX = 400;
export const ROADMAP_MAX_ITEMS = 2000;
