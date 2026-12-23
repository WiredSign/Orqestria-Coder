/** Only missing recovery metadata; execution ownership and outcomes stay in their existing stores. */
import { createHash } from 'node:crypto';
import type { LadderState } from './workflow/recoveryLadder.ts';
import { m } from '@orqestria/i18n';
import { transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import type { Run, Attempt } from './orchestrator.ts';
import type { WorkItem } from './workItems.ts';
import { z } from 'zod';
import { rulingSchema } from './workflow/leadRulings.ts';
import { OWNER_FIELDS } from './workflow/expertMcp.ts';

export const recoveryWaitSchema = z.discriminatedUnion('kind', [
  // Another task of the project this item needs first: an open one by its id, or a new one recovery describes for the
  // obstacle's owner (newTask). Exactly one of the two (scheduleRecoveryWait).
  z.object({ kind: z.literal('dependency'), workItemId: z.string().min(1).optional(),
    newTask: z.object({ title: z.string().trim().min(1).max(200), brief: z.string().trim().min(1).max(4000), done: z.string().trim().min(1).max(500) }).strict().optional(),
    deadline: z.string().datetime({ offset: true }) }).strict(),
  z.object({ kind: z.literal('provider'), provider: z.enum(['codex', 'claude-code', 'antigravity']), deadline: z.string().datetime({ offset: true }) }).strict(),
  z.object({ kind: z.literal('licence'), deadline: z.string().datetime({ offset: true }) }).strict(),
  z.object({ kind: z.literal('capacity'), deadline: z.string().datetime({ offset: true }) }).strict(),
]);
export type RecoveryWaitRequest = z.infer<typeof recoveryWaitSchema>;
export interface RecoveryWait {
  condition: { kind: 'dependency'; workItemId: string }
    | Omit<Extract<RecoveryWaitRequest, { kind: 'provider' }>, 'deadline'> | { kind: 'licence' | 'capacity' };
  deadline: string;
  nextCheckAt: string;
  checks: number;
  decisionEventId: number;
}

export const recoveryBindingSchema = z.object({ runId: z.string().min(1).max(100), workItemId: z.string().min(1).max(100),
  attemptId: z.string().min(1).max(100).nullable(), caseKey: z.string().length(64), inputHash: z.string().length(64),
  operationGeneration: z.number().int().nonnegative() }).strict();
export type RecoveryBinding = z.infer<typeof recoveryBindingSchema>;

export const recoveryPlanSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  observedGap: z.string().trim().min(1).max(2000),
  steps: z.array(z.object({ criterion: z.number().int().nonnegative(), instruction: z.string().trim().min(1).max(2000) }).strict()).min(1),
}).strict();
export type RecoveryPlan = z.infer<typeof recoveryPlanSchema>;

export const recoveryStrategySchema = z.object({
  kind: z.enum(['repair_current', 'change_method', 'consult_existing', 'reassign_allowed', 'decompose_within_scope', 'drop_obligation', 'review_stands_in', 'revise_criterion', 'replan']).optional(),
  plan: recoveryPlanSchema.optional(),
  label: z.string(), instruction: z.string(), lead: z.string().optional(), cost: z.string().optional(),
  criteria: z.array(z.number().int().nonnegative()).optional(), evidenceRefs: z.array(z.string().min(1)).optional(),
  changeFromPrevious: z.string().optional(), verification: z.string().optional(),
  /** review_stands_in for failed tests: their failure comes from the secure isolation they ran in, not from the code (blockReasons.ts canStandIn). */
  cause: z.enum(['protection']).optional(),
  /** drop_obligation: the exact sentence of the description to remove, naming the teammate it obliges (recoveryLevel2.ts). */
  obligation: z.string().min(1).max(500).optional(),
  /** revise_criterion: the zero-based criterion, its new wording, and whether the business result it serves stays (recoveryLevel2.ts). */
  criterion: z.number().int().nonnegative().optional(), revisedCriterion: z.string().max(500).optional(), keepsOutcome: z.boolean().optional(),
  /** For the person: what this way forward gains and gives up, in plain words (lead-decides-by-level design §6). */
  reason: z.string().optional(),
  /**
   * true: before the next attempt the runtime merges the project's default branch into the work copy (worktrees.queueMerge);
   * Git is the runtime's, so an agent never moves its own copy, and a conflict goes to the work's merge step.
   */
  mergeDefaultBranch: z.boolean().optional(),
  /** false: the step cannot be undone; with serious it always goes to the person (workflow/levels.ts). */
  reversible: z.boolean().optional(),
  /**
   * Where the step acts, as the speaker declares it: only test or local lets the test-environment allowance lift an access
   * stop, absent lifts nothing, and live with weakened access is the owner's at every level (workflow/allowances.ts, levels.ts).
   */
  environment: z.enum(['live', 'test', 'local']).optional(),
  /** true: every data the step deletes or resets was created by this run for its checks and holds nothing a person entered (allowances.ts). */
  runOwnedData: z.boolean().optional(),
  /**
   * Which owner field this step itself changes (money, publishing, live data, privacy, legal, access, scope, direction),
   * or none: what it forbids or mentions is not what it does. Absent counts every text pattern (workflow/levels.ts).
   */
  ownerEffect: z.enum([...OWNER_FIELDS, 'none']).optional(),
  /** Prohibitions are data, never executable advice or an authority grant. */
  constraints: z.array(z.enum(['preserve_data', 'no_publication', 'preserve_access'])).max(3).optional(),
  /** Full autonomy: the one step that stays the person's while the rest goes on (design §5). */
  setAside: z.object({ step: z.string().min(1).max(1000), why: z.string().min(1).max(500) }).strict().optional(),
  /** The lead's rulings on the review findings a round keeps circling on (workflow/leadRulings.ts). */
  rulings: z.array(rulingSchema).max(20).optional(),
}).strict();
export type RecoveryStrategy = z.infer<typeof recoveryStrategySchema>;

/** All executable advice, including nested plan steps, passes the same scope and owner checks. */
export function recoveryInstruction(choice: RecoveryStrategy, includeConstraints = false): string {
  const instruction = choice.kind === 'replan' && choice.plan
    ? [choice.instruction, `Observed planning gap: ${choice.plan.observedGap}`, ...choice.plan.steps.map((step, index) => `${index + 1}. [criterion ${step.criterion}] ${step.instruction}`), `Verification: ${choice.verification ?? ''}`].join('\n')
    : choice.instruction;
  return [instruction, ...(includeConstraints ? recoveryRestrictions(choice) : [])].join('\n');
}

/** Retain prohibitions on every execution path without treating them as operations or authority. */
export function recoveryRestrictions(choice: Pick<RecoveryStrategy, 'constraints'>): string[] {
  if (!choice.constraints?.length) return [];
  const restrictions = {
    preserve_data: 'Preserve every existing database, volume and record. Use new isolated synthetic fixtures; retain their data.',
    no_publication: 'Do not publish, deploy, upload a release or send external messages.',
    preserve_access: 'Do not weaken authentication, authorization or access controls, or grant new access.',
  };
  return ['Additional prohibitions (never permissions):', ...choice.constraints.map(key => `${key}: ${restrictions[key]}`)];
}

/**
 * What a quality gate left open when its rounds ran out and the run went on without a person (orchestrator.ts
 * continueWithOpenPoints): the step, the gate and the gate's own lines. The hand-off shows them; completion and the merge
 * read them instead of the proof that gate would have given.
 */
export interface OpenPoint { phase: import('./workflow/templates.ts').PhaseId; gate: import('./blockReasons.ts').OpenGate; lines: string[]; at: string }

export interface RecoveryState {
  schemaVersion: 1;
  operationGeneration: number;
  openPoints?: OpenPoint[];
  /** Rechecking a completed run preserves its original merge baseline and exact source. */
  completionVerification?: { fault: import('./blockReasons.ts').CompletionVerificationFault; checkedCommit: string; completedAt: string };
  /** The project lead let an independent review stand in for the run's test check, which cannot run here (orchestrator.ts resume). */
  standIn?: { criteria: number[]; verification: string; by: string; at: string };
  scopeBasis?: {
    sourceRefs: Array<{ kind: 'knowledge'; id: string; version: number } | { kind: 'event'; id: number } | { kind: 'dynamic'; workItemId: string }>;
    originalFieldsIfUnversioned?: ReturnType<typeof scopeFields>;
    verified: boolean;
  };
  case?: { key: string; inputHash: string; operationEventId: number };
  wait?: RecoveryWait;
  /** Autonomous steps per cause and the clock without progress (recoveryLadder.ts). */
  ladder?: LadderState;
}

export function recoveryState(db: Db, runId: string): RecoveryState {
  const row = db.prepare('SELECT recovery_state FROM runs WHERE id = ?').get(runId) as { recovery_state: string | null } | undefined;
  if (!row) throw new DomainError('conflict', m.srv_chat_recovery_unavailable());
  if (!row.recovery_state) return { schemaVersion: 1, operationGeneration: 0 };
  const state = JSON.parse(row.recovery_state) as RecoveryState;
  if (state.schemaVersion !== 1 || !Number.isSafeInteger(state.operationGeneration) || state.operationGeneration < 0) {
    throw new DomainError('conflict', m.srv_chat_recovery_unavailable());
  }
  return state;
}

/** The one plain write of a run's recovery state; admitRecovery's guarded one opens a new decision. */
export function saveRecoveryState(db: Db, runId: string, state: RecoveryState): void {
  db.prepare('UPDATE runs SET recovery_state = ? WHERE id = ?').run(JSON.stringify(state), runId);
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function scopeFields(item: WorkItem) {
  const { weightReason: _reason, weightRaise: _raise, ...runPolicy } = item.runPolicy;
  return { description: item.description, acceptance: item.acceptance, acceptanceChecks: item.acceptanceChecks ?? null,
    template: item.template, approvalPhases: item.approvalPhases, runPolicy };
}

/** Existing automatic weight raises strengthen checks; recovery must never lower them. */
function scopePreserved(original: ReturnType<typeof scopeFields>, current: ReturnType<typeof scopeFields>): boolean {
  const { weight: before = 'normal', ...oldPolicy } = original.runPolicy;
  const { weight: after = 'normal', ...newPolicy } = current.runPolicy;
  const weights = ['light', 'normal', 'heavy'];
  return weights.indexOf(after) >= weights.indexOf(before)
    && hash({ ...original, runPolicy: oldPolicy }) === hash({ ...current, runPolicy: newPolicy });
}

function goalRefs(db: Db, item: WorkItem): Array<{ kind: 'knowledge'; id: string; version: number }> {
  return (db.prepare("SELECT id, current_version AS version FROM knowledge_documents WHERE project_id = ? AND (canonical_key = 'project:goals' OR id IN (SELECT value FROM json_each(?))) ORDER BY id")
    .all(item.projectId, JSON.stringify(item.pinnedDocumentIds)) as Array<{ id: string; version: number }>).map(ref => ({ kind: 'knowledge', ...ref }));
}

/** New runs retain the unversioned original once; legacy runs need evidence of their baseline. */
export function recoveryScopeBasis(db: Db, item: WorkItem, starting = false): NonNullable<RecoveryState['scopeBasis']> {
  const created = db.prepare("SELECT id, payload FROM events WHERE project_id = ? AND type = 'work_item.created' AND json_extract(payload, '$.workItem.id') = ? ORDER BY id LIMIT 1")
    .get(item.projectId, item.id) as { id: number; payload: string } | undefined;
  const original = created ? (JSON.parse(created.payload) as { workItem: WorkItem }).workItem : null;
  return { sourceRefs: [...goalRefs(db, item), ...(created ? [{ kind: 'event' as const, id: created.id }] : []),
    ...(item.dynamicContract ? [{ kind: 'dynamic' as const, workItemId: item.id }] : [])],
    ...(!item.dynamicContract ? { originalFieldsIfUnversioned: scopeFields(starting || !original ? item : original) } : {}),
    verified: starting || Boolean(item.dynamicContract) || Boolean(original && scopePreserved(scopeFields(original), scopeFields(item))) };
}

export function recoveryScopeCurrent(db: Db, runId: string, item: WorkItem): boolean {
  const basis = recoveryState(db, runId).scopeBasis ?? recoveryScopeBasis(db, item);
  return basis.verified && (!basis.originalFieldsIfUnversioned || scopePreserved(basis.originalFieldsIfUnversioned, scopeFields(item)))
    && hash(basis.sourceRefs.filter(ref => ref.kind === 'knowledge')) === hash(goalRefs(db, item));
}

export function recoveryInput(db: Db, run: Run, item: WorkItem, attempt: Attempt | null | undefined): Omit<RecoveryBinding, 'operationGeneration'> {
  // A resume followed by the same error is a new episode even before a new attempt exists.
  const cause = db.prepare("SELECT MAX(id) AS id FROM events WHERE project_id = ? AND type = 'run.resumed' AND json_extract(payload, '$.workItemId') = ?")
    .get(item.projectId, item.id) as { id: number | null };
  // Host observations are evidence, not human permission or progress. Bind only the owning task
  // and, when present, the exact run/attempt; a new observation invalidates stale recovery output.
  const observation = db.prepare(`SELECT e.id FROM events e JOIN chat_tasks t ON t.id = json_extract(e.payload, '$.taskId')
    JOIN json_each(t.work_item_ids) owned ON owned.value = ?
    WHERE e.project_id = ? AND t.project_id = e.project_id AND e.type = 'chat.message_posted'
      AND json_extract(e.payload, '$.hostEvidence.fingerprint') IS NOT NULL
      AND (json_extract(e.payload, '$.hostEvidence.runId') IS NULL OR
        (json_extract(e.payload, '$.hostEvidence.workItemId') = ? AND json_extract(e.payload, '$.hostEvidence.runId') = ?
          AND json_extract(e.payload, '$.hostEvidence.attemptId') IS ?))
    ORDER BY e.id DESC LIMIT 1`).get(item.id, item.projectId, item.id, run.id, attempt?.id ?? null) as { id: number } | undefined;
  // A recovered native transcript changes the facts behind a decision, not its
  // authority. Only evidence belonging to this run's still-open interruptions
  // participates; another project's logs cannot renew this recovery episode.
  const transcripts = db.prepare(`SELECT e.id, e.log,
      json_extract(a.selection, '$.sessionLogWhole.' || e.id) AS whole
    FROM phase_attempts a JOIN executions e ON e.attempt_id = a.id
    WHERE a.run_id = ? AND json_extract(a.selection, '$.recoveryRequired') = 1
      AND json_extract(a.selection, '$.recoveryAccepted') IS NULL
      AND e.id IN (SELECT value FROM json_each(a.selection, '$.interruptedExecutionIds'))
      AND e.log <> '' ORDER BY e.id`).all(run.id);
  const caseKey = hash([run.id, attempt?.id ?? null, cause.id, run.blockedDetail, run.blockedReason,
    ...(observation ? [observation.id] : []), ...(transcripts.length ? [hash(transcripts)] : [])]);
  const project = db.prepare('SELECT settings, status FROM projects WHERE id = ?').get(item.projectId);
  const permissions = db.prepare('SELECT provider, server_name, project_id, mode, allowed FROM mcp_tool_policies WHERE project_id = ? OR project_id IS NULL ORDER BY provider, server_name, project_id').all(item.projectId);
  return { runId: run.id, workItemId: item.id, attemptId: attempt?.id ?? null, caseKey,
    inputHash: hash([caseKey, item.version, scopeFields(item), item.preferredLeadAgentId, item.manualReviewerIds, run.dynamicContract,
      run.budget.maxExecutions, goalRefs(db, item), project, permissions]) };
}

export function admitRecovery(db: Db, events: EventStore, projectId: string, input: Omit<RecoveryBinding, 'operationGeneration'>,
  command: { taskId: string; messageId: string; kind: string; projectLeadRevision?: number }, actor: string,
  scopeBasis: NonNullable<RecoveryState['scopeBasis']>): RecoveryBinding {
  return transaction(db, () => {
    const previous = recoveryState(db, input.runId);
    const binding: RecoveryBinding = { ...input, operationGeneration: previous.operationGeneration + 1 };
    const event = events.append({ projectId, type: 'recovery.action_requested', actor, payload: { ...command, ...binding },
      idempotencyKey: `recovery:${binding.runId}:${binding.operationGeneration}:requested` });
    const state: RecoveryState = { ...previous, scopeBasis: previous.scopeBasis ?? scopeBasis, operationGeneration: binding.operationGeneration,
      case: { key: input.caseKey, inputHash: input.inputHash, operationEventId: event.id } };
    const saved = db.prepare("UPDATE runs SET recovery_state = ? WHERE id = ? AND COALESCE(json_extract(recovery_state, '$.operationGeneration'), 0) = ?")
      .run(JSON.stringify(state), binding.runId, previous.operationGeneration);
    if (!saved.changes) throw new DomainError('conflict', m.srv_chat_recovery_unavailable());
    return binding;
  });
}

export function recoveryBindingCurrent(db: Db, binding: RecoveryBinding, input: Omit<RecoveryBinding, 'operationGeneration'>): boolean {
  const state = recoveryState(db, input.runId);
  return binding.runId === input.runId && binding.workItemId === input.workItemId && binding.attemptId === input.attemptId
    && binding.caseKey === input.caseKey && binding.inputHash === input.inputHash
    && binding.operationGeneration === state.operationGeneration && state.case?.key === binding.caseKey;
}

/**
 * Whether a done work item's work is in the default branch: it has no branch of its own left to bring in, or its latest
 * integration there completed. Done comes before the merge, and a conflicting merge reopens the item; work that waits for
 * another task's work waits for this, not for done alone.
 */
export function landedIn(db: Db, workItemId: string, defaultBranch: string): boolean {
  if (!db.prepare("SELECT 1 FROM worktrees WHERE work_item_id = ? AND status = 'active'").get(workItemId)) return true;
  const last = db.prepare('SELECT state, target_branch AS target FROM integrations WHERE work_item_id = ? ORDER BY rowid DESC LIMIT 1')
    .get(workItemId) as { state: string; target: string } | undefined;
  return Boolean(last && ['completed', 'nothing_to_integrate'].includes(last.state) && last.target === defaultBranch);
}
