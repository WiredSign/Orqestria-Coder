/**
 * The rules of recovery after a restart (design §5.4) and of the decisions a person makes about a
 * step, as pure functions: what to do with a run a stopped process left unfinished, which decision a
 * step is open to, and whether a recorded operation id is the current attempt's. PublishEngine
 * (engine.ts) carries them out.
 */
import type { DeployAdapter } from './adapters/contract.ts';
import type { DeploymentStep, Json, RunState, StepState } from './types.ts';

/** What a provider says about an operation (DeployAdapter.inspectOperation). */
export type OperationAnswer = Awaited<ReturnType<DeployAdapter['inspectOperation']>>;
export const OPERATION_ANSWERS: ReadonlySet<string> = new Set<OperationAnswer>(['succeeded', 'failed', 'running', 'unknown']);

/** The run states a loop runs steps in. */
export const DRIVEN: ReadonlySet<RunState> = new Set<RunState>(['running', 'verifying', 'rolling_back']);
/** The run states recovery picks up (design §5.4): a loop drove them, or was stopping, when the process stopped. */
export const RECOVERABLE: readonly RunState[] = ['running', 'verifying', 'cancel_requested', 'rolling_back'];

/**
 * What recovery does with a run, by its first step that has not succeeded (design §5.4). A step
 * that was `running` is in flight; so is one that `failed` transiently while its run still ran (a
 * retry, or a question to the provider, was due). A permanent failure is never retried.
 * - `drive`: go on as the loop would. A pending step runs; a `safe` step in flight runs again as a
 *   new attempt, while the step's attempt budget lasts (it counts the attempts before the restart).
 * - `poll`: a `waiting_provider` step: ask the provider again, and go on from its answer.
 * - `ask`: a `reconcile` step in flight: ask the provider about the attempt before anything else,
 *   by the attempt's own operation id, else by its idempotency key.
 * - `unknown`: a `never` step in flight: `outcome_unknown`, and it is never called again.
 * - `conclude`: nothing to drive. Every step is done, a step waits for the person, an outcome is
 *   unknown already, or a step failed permanently (its failure stands): the run ends, or waits, as
 *   the loop would leave it.
 */
export type Recovery = 'drive' | 'poll' | 'ask' | 'unknown' | 'conclude';

export function recoveryOf(step: DeploymentStep | undefined): Recovery {
  if (!step) return 'conclude';
  if (step.state === 'pending') return 'drive';
  if (step.state === 'waiting_provider') return 'poll';
  const inFlight = step.state === 'running' || (step.state === 'failed' && step.error?.transient === true);
  if (!inFlight) return 'conclude';
  if (step.retry === 'safe') return 'drive';
  return step.retry === 'reconcile' ? 'ask' : 'unknown';
}

/** What a person may decide about a step (PublishEngine.decide). */
export type StepDecision = 'check_again' | 'treat_failed' | 'treat_done' | 'continue';

/**
 * Whether the step waits for the decision: `continue` is for a step waiting for the person in a run
 * that goes on, the others for an unknown outcome in a run that waits for a decision.
 */
export function decisionFits(decision: StepDecision, run: RunState, step: StepState): boolean {
  if (decision === 'continue') return step === 'waiting_user' && DRIVEN.has(run);
  return step === 'outcome_unknown' && run === 'needs_decision';
}

/** Whether the step's operation id was recorded by its current attempt. */
export function ownsOperation(step: DeploymentStep): boolean {
  return step.providerOperationId !== null && step.operationAttempt === step.attempt;
}

/**
 * The step as its current attempt knows it: with the operation id only when the attempt recorded
 * it. The adapter then collects instead of starting (applyStep), and the provider is asked by that
 * id, else by the attempt's idempotency key (inspectOperation, design §5.4).
 */
export function asAttempt(step: DeploymentStep): DeploymentStep {
  return ownsOperation(step) ? step : { ...step, providerOperationId: null };
}

/** A plain JSON object, as a step's checkpoint must be (contract.ts, StepContext.checkpoint). */
export function isJsonObject(value: unknown): value is { [key: string]: Json } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
