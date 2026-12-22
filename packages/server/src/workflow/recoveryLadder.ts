/**
 * Recovery history is scoped by cause lineage, not a fixed number of steps or strategy classes.
 * The run owns the actual execution allowance and repeated-failure checks; this history adds only
 * a 90-minute bound on active recovery/repair time since the last verified progress. Provider,
 * dependency and human waits do not consume that clock. Class history informs the model's next
 * approach without forcing a teammate, handoff or method change for bookkeeping alone.
 */
import { createHash } from 'node:crypto';
import type { BlockDetail } from '../blockReasons.ts';
import { isSubstantiated, sameFinding, type Finding } from './reviews.ts';
import type { ReviewStrictness } from '../workItems.ts';

export type LadderClass = 'repair' | 'teammate' | 'reassign' | 'method' | 'replan';
export interface LadderStep {
  class: LadderClass; at: string; decisionEventId: number | null;
  /** What the block this step answered looked like (blockOutcome): the next block's outcome tells whether the step changed anything. */
  outcome?: string;
}
export interface LadderState {
  causes: Record<string, LadderStep[]>;
  /** The first autonomous step on the run; the clock without progress runs from it or from `progressAt`. */
  startedAt?: string;
  /** The run last moved forward (a phase step, fewer open findings), as recordProgress saw it. */
  progressAt?: string;
}

export const LADDER_NO_PROGRESS_MS = 90 * 60_000;

/**
 * Ways forward on one cause after which its block came back exactly as it was. From this many on, another attempt
 * inside the task is refused: the obstacle lies where the task cannot reach, and it goes to a task that owns it.
 */
export const NO_EFFECT_LIMIT = 3;

/** What a strategy changes: the work itself, who helps, who leads, or how it is done. */
export function classOf(kind: string | undefined, lead?: string): LadderClass {
  if (kind === 'replan_milestone' || kind === 'replan') return 'replan';
  if (lead) return 'reassign';
  switch (kind) {
    case 'consult_existing': return 'teammate';
    case 'reassign_allowed': return 'reassign';
    case 'change_method': case 'decompose_within_scope': case 'drop_obligation': case 'review_stands_in': case 'revise_criterion': return 'method';
    default: return 'repair';
  }
}

/** An attempt with the findings its reviews reported on it. */
export interface LineageAttempt { id: string; phase: string; attempt: number; reported: Finding[] }

/** The findings the revision prompt numbers ("F1", "F2"): the substantiated ones of every review, in review order. */
export function reportedFindings(reviews: ReadonlyArray<{ findings: Finding[] }>, strictness: ReviewStrictness = 'balanced'): Finding[] {
  return reviews.flatMap((review) => review.findings.filter((finding) => isSubstantiated(finding, strictness)));
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);

export function causeKey(run: { blockedDetail: BlockDetail | null; blockedReason: string | null }, attempts: readonly LineageAttempt[]): string {
  const detail = run.blockedDetail;
  if (!detail) return `none:${sha(run.blockedReason ?? '')}`;
  switch (detail.code) {
    // The same findings are one cause whichever limit stopped them (revision rounds or agent exchanges).
    case 'review_repeated': case 'review_stagnation': case 'review_rounds': case 'exchange_limit': {
      const phase = attempts.filter((a) => a.phase === detail.phase).sort((a, b) => a.attempt - b.attempt);
      const latest = phase.at(-1);
      let current = latest?.reported[0];
      if (!latest || !current) return `${detail.code}:${sha(run.blockedReason ?? '')}`;
      let root = latest;
      let index = 0;
      // Walk the lineage back: `repeats` ("F1") names the previous round's finding, else the same point by its words.
      for (let i = phase.length - 2; i >= 0; i--) {
        const previous = phase[i]!;
        const named: number = Number(/^F(\d+)$/i.exec(current.repeats ?? '')?.[1] ?? 0);
        const here: Finding = current;
        const parent: number = named > 0 && previous.reported[named - 1] ? named - 1 : previous.reported.findIndex((g) => sameFinding(g, here));
        if (parent < 0) break;
        root = previous;
        index = parent;
        current = previous.reported[parent]!;
      }
      return `review:${detail.phase}:${root.id}#${index}`;
    }
    case 'lead_question': return `question:${detail.questionId ?? sha(detail.question)}`;
    case 'recovery_required': {
      const latest = [...attempts].sort((a, b) => a.attempt - b.attempt).at(-1);
      return `interrupted:${latest?.id ?? ''}`;
    }
    case 'no_engine': case 'lead_unavailable': case 'waiting_providers': return `provider:${detail.agent ?? ''}`;
    // Numbers aside: a count in the words ("after 19 attempts") must not make the same failure a new cause.
    // keyword-ok: machine text, the block record
    default: return `${detail.code}:${sha((run.blockedReason ?? '').replace(/\d+/g, '#'))}`;
  }
}

/** Rounds without progress (Run.progress.stall) from which a plain retry is refused: the person decides. */
export const STALL_ROUNDS = 2;
/** Rounds without progress from which a Dynamic run gets no other approach either. */
export const DYNAMIC_STALL_LIMIT = STALL_ROUNDS + 2;

/**
 * Whether a recovery step is refused because the work stopped moving. The engine decides, not the speaker: once a run
 * made no verifiable progress for STALL_ROUNDS rounds, retrying the same way is refused. A Dynamic run may still change
 * its approach (another method, lead or plan) until DYNAMIC_STALL_LIMIT; then the person decides.
 */
export function stalledRecovery(input: { stall: number; cls: LadderClass; dynamic: boolean }): boolean {
  if (input.stall < STALL_ROUNDS) return false;
  return !input.dynamic || input.cls === 'repair' || input.stall >= DYNAMIC_STALL_LIMIT;
}

/**
 * `activeMs`: recovery and repair execution time since the last progress (`progressAt`, else the
 * first step): a wait for a provider, a dependency or the person adds nothing to the clock.
 */
export function ladderVerdict(state: LadderState, _key: string, _cls: LadderClass, activeMs: number, _legacySteps: number): 'go' | 'change_class' | 'person' {
  if (state.startedAt && activeMs >= LADDER_NO_PROGRESS_MS) return 'person';
  return 'go';
}

/**
 * Where the no-progress clock of `key` starts: its own first step, or the last progress if later. A cause with no step
 * yet has no clock: the work got past the cause before it, which is progress, so a new stop starts from nothing.
 */
export function clockStart(state: LadderState, key: string): string | undefined {
  const first = state.causes[key]?.[0]?.at;
  if (!first) return undefined;
  return state.progressAt && state.progressAt > first ? state.progressAt : first;
}

/** The state after one more autonomous step on `key`. */
export function ladderStepped(state: LadderState, key: string, step: LadderStep): LadderState {
  return { ...state, startedAt: state.startedAt ?? step.at, causes: { ...state.causes, [key]: [...(state.causes[key] ?? []), step] } };
}

/**
 * A block as its outcome: what the checks and reviewers said about the work (the failing output, the findings), with
 * numbers (timings, counts, line positions) set aside, so the same failure at another speed is the same outcome, and
 * the same findings stopped by another limit are too. Only a block with neither is its own record.
 */
export function blockOutcome(run: { blockedDetail: BlockDetail | null; blockedReason: string | null }, evidence: { output?: string; findings?: readonly Finding[] } = {}): string {
  const said = [evidence.output ?? '', ...(evidence.findings ?? []).map((f) => `${f.location}: ${f.evidence}`)].join('\n').trim();
  const text = said || `${run.blockedReason ?? ''}\n${JSON.stringify(run.blockedDetail ?? null)}`;
  // keyword-ok: machine text, a check's output and the block record
  return sha(text.replace(/\d+/g, '#'));
}

/** The latest steps on `key` after which the block came back as `outcome`: steps that changed nothing. */
export function unchangedSteps(state: LadderState | undefined, key: string, outcome: string): number {
  const steps = state?.causes[key] ?? [];
  let count = 0;
  for (let i = steps.length - 1; i >= 0 && steps[i]!.outcome === outcome; i--) count++;
  return count;
}

/** The classes already tried on `key`, and how many of the latest left the outcome as it was, for the decision prompt. */
export function ladderHint(state: LadderState | undefined, key: string, outcome?: string): { tried: LadderClass[]; unchanged?: number } {
  const tried = (state?.causes[key] ?? []).map((step) => step.class);
  const unchanged = outcome ? unchangedSteps(state, key, outcome) : 0;
  return { tried, ...(unchanged ? { unchanged } : {}) };
}

/**
 * Executes an atomic ladder transition for milestone replanning.
 * Returns the updated LadderState and the resulting verdict.
 */
export function executeReplanningTransition(
  ladder: LadderState,
  causeKey: string,
  nowMs: number = Date.now(),
  cls: LadderClass = 'replan',
): { newState: LadderState; verdict: 'go' | 'change_class' | 'person' } {
  const verdict = ladderVerdict(ladder, causeKey, cls, 0, 0);
  if (verdict === 'go') {
    const nextState = ladderStepped(ladder, causeKey, {
      class: cls,
      at: new Date(nowMs).toISOString(),
      decisionEventId: null,
    });
    return { newState: nextState, verdict };
  }
  return { newState: ladder, verdict };
}
