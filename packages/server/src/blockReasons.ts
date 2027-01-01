/**
 * Why a run is blocked, as a code with its fields: stored with the run (runs.blocked_detail) and
 * sent with its run.blocked event, so the UI says it in its language. blockReason() writes the
 * English kept in runs.blocked_reason for every other reader (the agents, the CLI, notes, runs
 * blocked before 2026-10-19). A reason that is not Orqestria's own sentence (an agent's plan that
 * does not parse, a DomainError) has no detail and keeps its text.
 */
import { m } from '@orqestria/i18n';
import type { OwnerField, PersonChoice } from './workflow/expertMcp.ts';
import { PHASES, type PhaseId } from './workflow/templates.ts';
import type { Db } from './db.ts';
import type { OpenPoint } from './runRecovery.ts';

/** What the secure isolation refused, as a failure names it: the first six, the rest in the ellipsis. */
export const blockedList = (blocked: readonly string[]): string => blocked.slice(0, 6).join(', ') + (blocked.length > 6 ? ', …' : '');

/** A CLI the run waits for: held for quota (hold says why, in English), or its output stopped parsing (hold null). */
export interface WaitingProvider {
  provider: string;
  hold: string | null;
  /** When it may run again; null when not known. */
  until: string | null;
  /** A person paused the CLI by hand: it waits for them to resume it, not for a time. */
  paused?: true;
  /** The status probe failed; a successful automatic check releases the work. */
  checkFailed?: true;
}

/** A completion reader's exact missing observation; it grants no authority to repeat an effect. */
export interface CompletionVerificationFault {
  workItemId: string;
  workItemVersion: number;
  runId: string;
  phase: PhaseId;
  attemptId: string;
  taskFingerprint: string;
  checkedRevision: string | null;
  reason: 'artifact_missing' | 'receipt_missing' | 'observation_missing';
}

export type BlockDetail =
  | { code: 'worktree_missing' }
  | { code: 'recovery_changed' }
  /** An agent handed its browser tab to the person and waited 30 minutes for an answer. */
  | { code: 'browser_wait_timed_out' }
  /** phase: the phase id. */
  | { code: 'needs_brief'; phase: string }
  /** agent: whose work waits, for the notices (notices.ts); absent in blocks stored before 2026-10-21. */
  /** refused: the agent's other CLIs that could not run the work (its sign-in or model), so it waits for these. */
  | { code: 'waiting_providers'; providers: WaitingProvider[]; agent?: string; refused?: Array<{ provider: string; state: string }> }
  | { code: 'scheduled_followup'; until: string; reason: string; requestId: string; agent: string }
  /** No CLI of the agent's engines can run it now; each state is why one cannot (engines.ts EngineBlock, or the CLI's error class). */
  // signIn: for an `auth` engine, the CLI's sign-in state its check showed when the run blocked (signInChanged).
  | { code: 'no_engine'; agent: string; engines: Array<{ provider: string; state: string; signIn?: string }> }
  /** error: the subtask limit's own text (workItems.ts childLimit), which the agents read too. */
  | { code: 'plan_limit'; error: string }
  /** The agent could not write a usable structured block twice (orchestrator.ts retryBlock), and the run cannot go on without it. */
  | { code: 'block_unusable'; block: string; agent: string; problem: string }
  /** error: the CLI's error class (rate_limited, quota_exhausted, …). */
  | { code: 'lead_failed'; agent: string; error: string }
  /** unstarted: the CLI's process never started (the sandbox, the setup or the program refused). */
  | { code: 'execution_failed'; role: 'lead' | 'reviewer'; agent: string; error: string; unstarted?: boolean }
  /** The agent's run changed the task worktree's `.git` pointer; it was put back (worktrees.ts `restorePointer`). */
  | { code: 'git_pointer_changed'; role: 'lead' | 'reviewer'; agent: string }
  | { code: 'budget_used'; max: number }
  /** Fresh tokens of the task since a person last let it go on, or of the project in 24 hours, reached the Board limit (millions). */
  | { code: 'token_budget_used'; scope: 'task' | 'project'; used: number; max: number }
  /** No valid licence key (licence/service.ts): the run continues by itself once one is activated. */
  | { code: 'licence' }
  /** agent: null when the chosen lead no longer exists. */
  | { code: 'lead_unavailable'; agent: string | null }
  | { code: 'no_lead' }
  /** findings: the reviewers' reasons, as they wrote them. */
  | { code: 'review_rounds'; phase: string; rounds: number; alternative: boolean; findings: string[] }
  | { code: 'review_stagnation'; phase: string; findings: string[]; outside?: true }
  /** Dynamic: the named final reviewers whose approval of the current result is missing. */
  | { code: 'dynamic_reviews_missing'; names: string[] }
  /** Dynamic: no independent final reviewer can be seated. */
  | { code: 'dynamic_final_reviewer_missing' }
  /** findings: the blocking findings the reviewers reported again after a revision. */
  // outside: every finding is the machine's or an access only a person gives, so no revision of the work can answer it.
  | { code: 'review_repeated'; phase: string; findings: string[]; outside?: true }
  /** questions: the blocking decisions the reviewers asked for, which the lead cannot make in the work. */
  | { code: 'review_decision'; phase: string; questions: string[]; questionIds?: string[] }
  /**
   * A check could not run here: stopped at its time limit, or it could not start. Nothing failed: it is no code defect to
   * send back, and the project lead may let an independent review stand in for it (orchestrator.ts resume, standIn).
   */
  | { code: 'check_unavailable'; check: 'tests'; reason: 'timed_out' | 'not_started'; command: string; minutes?: number }
  /** The required observation failed or could not run; its artifact retains the diagnostics. This never grants a test stand-in. */
  | { code: 'verification_failed'; check: 'preview' | 'roadmap'; outcome: 'unavailable' | 'failed'; reason: string; artifactId: string }
  /** Verification cannot attest a dirty or incompletely observed source; repair precedes another check. */
  | { code: 'verification_source_changed' }
  /** The host replay fence stopped verification before dispatch; another diagnosis is not new evidence. */
  | { code: 'verification_replay_blocked' }
  | { code: 'completion_verification_missing'; title: string; fault: CompletionVerificationFault }
  /**
   * The lead's CLI ended its own goal loop as blocked (ExecutionResult.goalEnd): by its own account the step cannot be
   * finished as it stands. obstacle: the lead's last answer, which says why; the recovery decides the next step from it.
   */
  | { code: 'goal_blocked'; phase: string; agent: string; obstacle: string }
  /** The lead stopped to ask a teammate (workflow/leadQuestion.ts); the answer resumes the run as a note. */
  | { code: 'lead_question'; agent: string; question: string; questionId?: string; class?: 'technical'|'owner'; ownerField?: OwnerField; role?: 'draft'|'spec'|'opinion'|'unblock'; contextLevel?: 'question'|'goals'|'run'; context?: string; matters?: string; choices?: PersonChoice[] }
  /** The lead needs project keys the person has not stored (workflow/keyRequest.ts); saving them resumes the run. */
  | { code: 'missing_project_key'; names: string[]; reason: string }
  | { code: 'exchange_limit'; phase: string; rounds: number; findings: string[] }
  /** The suite resets the one database its configuration names; a person may approve that database for the tests (boardSettings.ts), and the run goes on. */
  | { code: 'tests_database'; command: string; connection: string; database: string }
  /** The protection refused a browser the window services it needs, and the project does not allow desktop apps: the person's setting. */
  | { code: 'tests_desktop_apps'; command: string; refused: string[] }
  | { code: 'tests_no_phase' }
  /** blocked: what the secure isolation refused the failing suite, "kind path"; the failure may be the machine's. */
  /** tries: test failures over all the item's runs; failing: what the check's output names as failing (failingLines). */
  | { code: 'tests_rounds'; rounds: number; blocked?: string[]; tries?: number; failing?: string[]; ownFailure?: true }
  /** The Preview phase's try-out (tryout.ts) still found the change's own failure after the rounds. */
  | { code: 'tryout_rounds'; rounds: number }
  /** criteria: the acceptance criteria nothing proved after the rounds (workflow/evidence.ts); rounds 0 when the run had no code step to go back to. */
  | { code: 'evidence_missing'; rounds: number; criteria: string[] }
  /** Bounded execution classifiers explain the hold without exposing raw output. */
  | { code: 'recovery_required'; phase: string; executions: Array<{ state: string; errorClass: string | null }> }
  /** error: the exception's own message. */
  | { code: 'internal'; error: string };

/** Persist only bounded classifier metadata, never CLI output or exception messages. */
export function recoveryBlockDetail(phase: string, rows: readonly { state: string; error_class: string | null }[]): Extract<BlockDetail, { code: 'recovery_required' }> {
  const classes = new Set(['rate_limited', 'quota_exhausted', 'auth', 'model_unsupported', 'permission_denied', 'isolation_unavailable', 'not_installed', 'timeout', 'turn_timeout', 'network', 'invalid_output', 'licence', 'unknown']);
  const states = new Set(['interrupted', 'cancelled', 'failed', 'running']);
  const executions: Array<{ state: string; errorClass: string | null }> = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const state = states.has(row.state) ? row.state : 'unknown';
    const errorClass = row.error_class === null ? null : classes.has(row.error_class) ? row.error_class : 'unknown';
    const key = `${state}:${errorClass}`;
    if (seen.has(key)) continue;
    seen.add(key);
    executions.push({ state, errorClass });
    if (executions.length === 5) break;
  }
  return { code: 'recovery_required', phase, executions };
}

/** The quality gate a block belongs to when its rounds ran out with the work in hand; null for every other stop. */
export type OpenGate = 'review' | 'tests' | 'proof' | 'obstacle';
export function openGate(detail: BlockDetail | null | undefined): OpenGate | null {
  switch (detail?.code) {
    case 'review_rounds': case 'review_stagnation': case 'review_repeated': case 'exchange_limit': return 'review';
    case 'tests_rounds': return 'tests';
    case 'evidence_missing': return 'proof';
    // The lead's own stop on something outside its reach, and a host check cut off again after it was reconciled
    // (orchestrator.ts openPointFor holds the conditions).
    case 'goal_blocked': case 'recovery_required': return 'obstacle';
    default: return null;
  }
}

/** What stayed open on such a block, in the words the gate recorded: the findings, the refused commands or the criteria. */
export function openPointLines(detail: BlockDetail): string[] {
  switch (detail.code) {
    case 'review_rounds': case 'review_stagnation': case 'review_repeated': case 'exchange_limit': return detail.findings;
    case 'tests_rounds': return detail.blocked ?? [];
    case 'evidence_missing': return detail.criteria;
    case 'goal_blocked': return [detail.obstacle.split('\n').find((line) => line.trim())?.trim().slice(0, 300) ?? ''].filter(Boolean);
    default: return [];
  }
}

/**
 * Whether an independent review can stand in on this block: only for a check that could not run here, for named criteria
 * and with a way to verify them. The recovery, the card's ways forward and the resume all ask here, so a card never offers
 * a step the resume would refuse.
 */
export function canStandIn(detail: BlockDetail | null | undefined, standIn: { criteria?: number[]; verification?: string; cause?: 'protection' }): boolean {
  if (!standIn.criteria?.length || !standIn.verification?.trim()) return false;
  // Failed tests: only where the host saw the protection refuse them and the lead puts the failure down to it
  // (tests that probe the operating system or a sandbox themselves); every other failure is the code's.
  return detail?.code === 'check_unavailable' || (detail?.code === 'tests_rounds' && Boolean(detail.blocked?.length) && standIn.cause === 'protection');
}

export const phaseTitle = (id: string) => PHASES[id as PhaseId]?.title ?? id;

/** The reason in English, as runs.blocked_reason keeps it. */
export function blockReason(detail: BlockDetail): string {
  switch (detail.code) {
    case 'scheduled_followup':
      return m.task_block_scheduled_followup({ until: detail.until, reason: detail.reason }, { locale: 'en' });
    case 'worktree_missing':
      return 'The task worktree is missing; reconcile or recreate it';
    case 'browser_wait_timed_out':
      return 'The agent waited 30 minutes for you in the browser. Finish the step in its tab, then retry.';
    case 'needs_brief':
      return `${phaseTitle(detail.phase)} needs to know what to build, and this work item has only a title. Add a description or acceptance criteria, then retry.`;
    case 'waiting_providers':
      return `Waiting for providers — ${detail.providers.map((p) => (p.paused
        ? m.task_block_provider_paused({ provider: p.provider }, { locale: 'en' }) : p.checkFailed
        ? m.task_block_provider_check_waiting({ provider: p.provider }, { locale: 'en' }) : p.hold
        ? `${p.provider}: ${p.hold}, until ${p.until}`
        : `${p.provider}: its output stopped parsing, retried after ${p.until ?? 'a while'}`)).join('; ')}`;
    case 'recovery_changed':
      return m.srv_chat_recovery_changed({}, { locale: 'en' });
    case 'no_engine':
      return `No CLI can run ${detail.agent} now — ${detail.engines.map((e) => `${e.provider}: ${e.state}`).join('; ')}`;
    case 'plan_limit':
      return `The plan cannot be applied: ${detail.error}`;
    case 'block_unusable':
      return `${detail.agent} could not write a usable ${detail.block} block twice (${detail.problem}), and the run cannot go on without it. Retry, or change the lead.`;
    case 'lead_failed':
      return `The lead chosen for this work item (${detail.agent}) failed: ${detail.error}`;
    case 'goal_blocked':
      return m.task_block_goal_blocked({ agent: detail.agent, phase: phaseTitle(detail.phase), obstacle: detail.obstacle }, { locale: 'en' });
    case 'check_unavailable':
      return detail.reason === 'timed_out'
        ? m.execution_policy_tests_timed_out({ command: detail.command, minutes: detail.minutes ?? 15 }, { locale: 'en' })
        : m.execution_policy_tests_unavailable({ command: detail.command }, { locale: 'en' });
    case 'verification_failed':
      return m.execution_policy_verification_unavailable({ reason: detail.reason }, { locale: 'en' });
    case 'verification_replay_blocked':
      return m.execution_policy_verification_repeat_effect({}, { locale: 'en' });
    case 'verification_source_changed':
      return m.execution_policy_verification_source_changed({}, { locale: 'en' });
    case 'completion_verification_missing':
      return m.srv_chat_completion_evidence({ title: detail.title }, { locale: 'en' });
    case 'execution_failed':
      return `${detail.role} execution failed (${detail.error}) for ${detail.agent}`;
    case 'git_pointer_changed':
      return `${detail.agent} changed the task worktree's .git file in its run. Orqestria put it back; check the worktree's changes before you retry`;
    case 'budget_used':
      return `Execution budget of ${detail.max} agent runs is used up`;
    case 'token_budget_used':
      return tokenBudgetText(detail, { locale: 'en' });
    case 'licence':
      return 'Waiting for a licence key';
    case 'lead_unavailable':
      return `The lead chosen for this work item (${detail.agent ?? 'unknown'}) is not available; activate the agent or change the assignment`;
    case 'no_lead':
      return 'No available agent can lead this phase';
    case 'review_rounds':
      return `${phaseTitle(detail.phase)} still has blocking review findings after ${detail.rounds} revision rounds${detail.alternative ? ' and an alternative lead' : ''}: ${detail.findings.join('; ')}`;
    case 'dynamic_reviews_missing':
      return m.srv_dynamic_core_named_reviews_missing({ names: detail.names.join(', ') }, { locale: 'en' });
    case 'dynamic_final_reviewer_missing':
      return m.srv_dynamic_core_final_reviewer_missing({}, { locale: 'en' });
    case 'review_stagnation':
      return `${phaseTitle(detail.phase)} produced the same result and blocking findings after a revision: ${detail.findings.join('; ')}. Inspect the cause or change the instructions before retrying.`;
    case 'review_repeated':
      return `${phaseTitle(detail.phase)} still has the same blocking review findings after a revision: ${detail.findings.join('; ')}. Decide how it goes on: change the instructions or the criteria before retrying.`;
    case 'review_decision':
      return `${phaseTitle(detail.phase)} waits for a decision the lead cannot make in the work. The reviewers ask: ${detail.questions.join('; ')}`;
    case 'lead_question':
      return `The lead asks ${detail.agent}: ${detail.question}`;
    case 'missing_project_key':
      return `The agent needs project keys to go on: ${detail.names.join(', ')}.${detail.reason ? ` ${detail.reason}` : ''}`;
    case 'exchange_limit':
      return `The agents went back and forth ${detail.rounds} rounds without a decision from a person (Board settings: agent exchange rounds). ${phaseTitle(detail.phase)} still has blocking review findings: ${detail.findings.join('; ')}`;
    case 'tests_database':
      return `Tests were not run because ${detail.command} resets the ${detail.connection} database ${detail.database}. A person can approve this database for the tests on the task; without that approval it is not touched.`;
    case 'tests_desktop_apps':
      return `The tests could not start a browser: the protection refused it ${detail.refused.join(', ')}, because the project does not allow desktop apps. A person can allow them for the project; until then the tests are not run again.`;
    case 'tests_no_phase':
      return 'Tests failed and there is no implementation phase to return to';
    case 'tests_rounds':
      return testsRoundsText(detail, blockedList, { locale: 'en' });
    case 'tryout_rounds':
      return `The try-out still fails after ${detail.rounds} fix rounds`;
    case 'evidence_missing':
      return `Nothing proves these acceptance criteria after ${detail.rounds} rounds: ${detail.criteria.join('; ')}`;
    case 'recovery_required':
      return m.task_block_recovery_required({ phase: phaseTitle(detail.phase), diagnostics: detail.executions.map(e => `${e.state}: ${e.errorClass ?? 'unknown'}`).join('; ') || 'unknown' }, { locale: 'en' });
    case 'internal':
      return `internal error: ${detail.error}`;
  }
}

/** Why a CLI that was skipped can come back by itself: installed or signed in on the machine, not a refused model. */
const MACHINE_SKIPS: ReadonlySet<string> = new Set(['not_installed', 'signed_out', 'auth', 'check_failed']);

/**
 * A CLI that refused a run's sign-in can take the run again: an `auth` engine only once its sign-in check shows a
 * state other than the one recorded at the block (the person signed in, or out and in). A block that recorded none,
 * and every other machine skip, goes on as cliMissing says.
 */
export function signInChanged(detail: BlockDetail | null | undefined, now: (provider: string) => string | undefined, provider?: string): boolean {
  if (detail?.code !== 'no_engine') return true;
  return detail.engines.some((e) => (!provider || e.provider === provider) && MACHINE_SKIPS.has(e.state)
    && (e.state !== 'auth' || e.signIn === undefined || now(e.provider) !== e.signIn));
}

/** No CLI could run the work because one of its chain (provider: that one) was missing or signed out on the machine. */
export function cliMissing(detail: BlockDetail | null | undefined, provider?: string): boolean {
  return detail?.code === 'no_engine' && detail.engines.some((e) => (!provider || e.provider === provider) && MACHINE_SKIPS.has(e.state));
}

/**
 * What a stuck work item needs from the person, read from its code: a step on the machine (setup), an answer only
 * they can give (decision), or nothing but a choice of how the team goes on after it could not (technical).
 */
export type StuckNeed = 'setup' | 'decision' | 'technical';

const SETUP_CODES: ReadonlySet<BlockDetail['code']> = new Set(['no_engine', 'licence', 'missing_project_key', 'browser_wait_timed_out']);
const DECISION_CODES: ReadonlySet<BlockDetail['code']> = new Set(['lead_question', 'review_decision', 'needs_brief', 'tests_database', 'tests_desktop_apps', 'budget_used']);

export function stuckNeed(detail: BlockDetail | null | undefined): StuckNeed {
  if (!detail) return 'technical';
  if (SETUP_CODES.has(detail.code)) return 'setup';
  return DECISION_CODES.has(detail.code) ? 'decision' : 'technical';
}

/** The run goes on by itself once the machine is set up (orchestrator resumeWaiting): a CLI installed or signed in, a licence entered. */
export function resumesBySetup(detail: BlockDetail | null | undefined): boolean {
  return detail?.code === 'licence' || cliMissing(detail);
}

export interface RecoveryChoice {
  label: string;
  hint: string;
  instruction: string;
}

/**
 * Localized, clickable recovery choices for a blocked work item when the runtime has not provided
 * task-specific choices (or alongside the free-text instruction input).
 */
export function defaultRecoveryChoices(detail: BlockDetail | null | undefined): RecoveryChoice[] {
  switch (detail?.code) {
    case 'verification_replay_blocked': return [];
    case 'review_repeated':
    case 'review_rounds':
    case 'review_stagnation':
    case 'exchange_limit':
    case 'evidence_missing':
      return [
        { label: m.task_recovery_choice_fix_findings(), hint: m.task_recovery_choice_fix_findings_hint(), instruction: m.task_recovery_choice_fix_findings_instruction() },
        { label: m.task_recovery_choice_accept_current(), hint: m.task_recovery_choice_accept_current_hint(), instruction: m.task_recovery_choice_accept_current_instruction() },
        { label: m.task_recovery_choice_simpler(), hint: m.task_recovery_choice_simpler_hint(), instruction: m.task_recovery_choice_simpler_instruction() },
      ];
    case 'review_decision':
    case 'lead_question':
    case 'needs_brief':
      return [
        { label: m.task_recovery_choice_team_decide(), hint: m.task_recovery_choice_team_decide_hint(), instruction: m.task_recovery_choice_team_decide_instruction() },
        { label: m.task_recovery_choice_minimal_scope(), hint: m.task_recovery_choice_minimal_scope_hint(), instruction: m.task_recovery_choice_minimal_scope_instruction() },
        { label: m.task_recovery_choice_accept_current(), hint: m.task_recovery_choice_accept_current_hint(), instruction: m.task_recovery_choice_accept_current_instruction() },
      ];
    case 'tests_rounds':
    case 'tryout_rounds':
    case 'tests_no_phase':
    case 'check_unavailable':
    case 'verification_failed':
    case 'verification_source_changed':
    case 'lead_failed':
    case 'execution_failed':
    case 'block_unusable':
      return [
        { label: m.task_recovery_choice_fix_checks(), hint: m.task_recovery_choice_fix_checks_hint(), instruction: m.task_recovery_choice_fix_checks_instruction() },
        { label: m.task_recovery_choice_simpler(), hint: m.task_recovery_choice_simpler_hint(), instruction: m.task_recovery_choice_simpler_instruction() },
        { label: m.task_recovery_choice_retry_step(), hint: m.task_recovery_choice_retry_step_hint(), instruction: '' },
      ];
    // The machine is what stops the run (no CLI can run, no licence): a way that changes the task fixes nothing.
    // The person sets the machine up (the work goes on by itself then), or tries it again as it is.
    case 'no_engine':
    case 'licence':
      return [{ label: m.task_recovery_choice_retry_step(), hint: m.task_recovery_choice_retry_step_hint(), instruction: '' }];
    // A token limit is the person's cost decision: going on grants the task another limit's worth, and the button says so.
    case 'token_budget_used':
      if (detail.scope === 'task') return [{ label: m.task_recovery_choice_more_tokens({ max: detail.max }), hint: m.task_recovery_choice_more_tokens_hint(), instruction: '' }];
      return [{ label: m.task_recovery_choice_retry_step(), hint: m.task_recovery_choice_retry_step_hint(), instruction: '' }];
    default:
      return [
        { label: m.task_recovery_choice_team_decide(), hint: m.task_recovery_choice_team_decide_hint(), instruction: m.task_recovery_choice_team_decide_instruction() },
        { label: m.task_recovery_choice_simpler(), hint: m.task_recovery_choice_simpler_hint(), instruction: m.task_recovery_choice_simpler_instruction() },
        { label: m.task_recovery_choice_retry_step(), hint: m.task_recovery_choice_retry_step_hint(), instruction: '' },
      ];
  }
}

// Read here, not in runRecovery.ts: workItems.ts needs them, and runRecovery.ts loads modules that load workItems.ts.
/** The open points of a run, or of a work item's latest run; none for a run that met every gate. */
export function openPoints(db: Db, runId: string | null | undefined): OpenPoint[] {
  if (!runId) return [];
  const row = db.prepare('SELECT recovery_state FROM runs WHERE id = ?').get(runId) as { recovery_state: string | null } | undefined;
  const state = row?.recovery_state ? JSON.parse(row.recovery_state) as { schemaVersion?: number; openPoints?: OpenPoint[] } : null;
  return state?.schemaVersion === 1 && Array.isArray(state.openPoints) ? state.openPoints : [];
}
export function itemOpenPoints(db: Db, workItemId: string): OpenPoint[] {
  const row = db.prepare('SELECT id FROM runs WHERE work_item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(workItemId) as { id: string } | undefined;
  return openPoints(db, row?.id);
}

/**
 * The lines of a failing check's output that name what fails, at most three: a test runner's failed test, a
 * compiler's error. Machine text only; an output that names nothing gives none, and the card says only the count.
 */
export function failingLines(output: string): string[] {
  const all = outputLines(output);
  // An output that marks nothing: its last line is the nearest to a reason.
  const lines = markedFailures(output);
  return [...new Set(lines.length ? lines : all.slice(-1))].slice(0, 3).map((line) => (line.length > 200 ? `${line.slice(0, 200)}…` : line));
}

/** The card's words for tests that kept failing: tries over all runs when there were more than this run's (rounds + its first), what fails, then what the protection refused. */
export function testsRoundsText(detail: Extract<BlockDetail, { code: 'tests_rounds' }>, list: (blocked: string[]) => string, options?: { locale: 'en' }): string {
  const parts = [(detail.tries ?? 0) > detail.rounds + 1 ? m.task_block_tests_tries({ tries: detail.tries! }, options) : m.task_block_tests_rounds({ rounds: detail.rounds }, options)];
  if (detail.failing?.length) parts.push(m.task_block_tests_failing({ lines: detail.failing.join('; ') }, options));
  // The base was asked and does not fail this way: said, so neither the person nor a lead takes it for the default branch's.
  if (detail.ownFailure) parts.push(m.task_block_tests_own({}, options));
  if (detail.blocked?.length) parts.push(m.task_block_tests_isolation({ list: list(detail.blocked) }, options));
  return parts.join('. ');
}

/** The output's lines without terminal colour codes, trimmed, empty ones left out. */
function outputLines(output: string): string[] {
  // keyword-ok: removing terminal colour codes from machine text
  return output.replace(/\u001b\[[0-9;]*m/g, '').split('\n').map((line) => line.trim()).filter(Boolean);
}

/** Every line a test runner or compiler marks as failing (vitest/jest ×✕✗, pytest FAILED, tsc error TS, go --- FAIL, TAP not ok, Rust panicked). */
export function markedFailures(output: string): string[] {
  // keyword-ok: machine text, the output of a test or build command
  const marker = /(^|\s)(×|✕|✗|FAIL(ED)?\b|--- FAIL|not ok\b|error( TS\d+)?:|[A-Za-z]*Error:|panicked at)/;
  return outputLines(output).filter((line) => marker.test(line));
}

/** What the last command of a check report printed: the text after its last header ("$ cmd", "exit N in M ms"), which this runtime writes. */
export function checkOutput(report: string): string {
  // keyword-ok: the report's header is machine text the orchestrator writes
  const parts = report.split(/\nexit -?\d+[^\n]*\n\n/);
  return parts.length > 1 ? parts.at(-1)! : '';
}

/** The person's words for a task or project at its token limit. */
export function tokenBudgetText(detail: Extract<BlockDetail, { code: 'token_budget_used' }>, options?: { locale: 'en' }): string {
  return detail.scope === 'task' ? m.task_block_token_budget_task({ used: detail.used, max: detail.max }, options)
    : m.task_block_token_budget_project({ used: detail.used, max: detail.max }, options);
}
