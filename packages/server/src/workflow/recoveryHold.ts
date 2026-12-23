/**
 * An interrupted write execution is held for reconciliation (recovery_required): its CLI may have
 * completed an external operation before it died. Which hold needs a person is decided here: an
 * execution the attempt recorded as local-only (no external MCP tool, Orchestrator.executeAgent)
 * only touched its worktree and its log, which the project lead's diagnosis reads; one without that
 * marker, or with external tools, needs the person. Unknown stays closed.
 */

import type { ExecutionResult } from '../execution/backend.ts';

/** The actor of changes the runtime makes on its own (seating a reviewer, accepting a local-only interruption). */
export const RUNTIME_ACTOR = 'orqestria:runtime';

export function externalEffectPossible(selection: Record<string, unknown>, executionIds: readonly string[]): boolean {
  if (!executionIds.length) return true;
  const local = Array.isArray(selection.localOnlyExecutions) ? new Set(selection.localOnlyExecutions as string[]) : new Set<string>();
  return executionIds.some((id) => !local.has(id));
}

/** A reconciliation flag nobody has accepted yet. */
export function openUncertainty(selection: Record<string, unknown>): boolean {
  return selection.recoveryRequired === true && !selection.recoveryAccepted;
}

/** An open flag whose interrupted executions the runtime cannot prove local: the person reconciles. */
export function uncertaintyNeedsPerson(selection: Record<string, unknown>): boolean {
  if (!openUncertainty(selection)) return false;
  const ids = Array.isArray(selection.interruptedExecutionIds) ? selection.interruptedExecutionIds as string[] : [];
  return externalEffectPossible(selection, ids);
}

/** How often the runtime lets one attempt go on by itself after it was cut off; cut off again after that, it is held. */
export const MAX_CONTINUATIONS = 3;

/** An execution the runtime stopped under, as its CLI's own session file tells it (execution/sessionTranscript.ts). */
export interface CutOffExecution {
  state: string;
  /** Its CLI's own session file was found and read: everything it did is known. */
  read?: boolean | undefined;
  /** The session it ran in, when that CLI can go on in a session and the session was told apart. */
  sessionId?: string | null | undefined;
  /** A tool-server call it made never got a result. */
  serverCallOpen?: boolean | undefined;
}

/**
 * A run the runtime stopped under (killed, or shut down while the run worked) goes on by itself when the agent that goes on
 * knows everything the run did: every cut-off execution's session file was found and read, and no tool-server call was
 * left without a result. It goes on in that session where its CLI can resume one, otherwise in a fresh run told by the
 * continuation note (agy runs in a disposable home, so it never resumes). A command of its own that was still running is the
 * agent's to check, in the session that started it. Everything else stays held as before: a CLI that failed by itself,
 * a session that cannot be told apart, an open tool-server call, or an attempt already continued MAX_CONTINUATIONS times.
 */
export function continuesInSession(cutOff: readonly CutOffExecution[], earlier: number): boolean {
  if (!cutOff.length || earlier >= MAX_CONTINUATIONS) return false;
  return cutOff.every((e) => (e.state === 'interrupted' || e.state === 'cancelled') && (e.read === true || Boolean(e.sessionId)) && e.serverCallOpen === false);
}

/**
 * A run whose CLI failed by itself (out of quota, signed out, timed out) goes on with the step's next run, on the same or the
 * next engine, when its own session file was read and no tool-server call in it was left without a result: everything else
 * it did is in that file, which the next run is told about (continuationNote). Within the same MAX_CONTINUATIONS.
 */
export function failsOver(session: { serverCallOpen: boolean }, earlier: number): boolean {
  return earlier < MAX_CONTINUATIONS && !session.serverCallOpen;
}

/** Why the host ended a run before its time was up, for the agent that goes on (model input, not translated). */
export function stoppedEarly(result: Pick<ExecutionResult, 'looped'>): string {
  return result.looped
    ? `its last ${result.looped.calls} tool calls repeated the same calls with the same results (last: ${result.looped.tool}). Go on another way than that one`
    : 'it wrote nothing for a long time, as when a command waits for input or never ends. Do not start that command the same way again';
}

/** What the agent is told when it goes on after the runtime cut its run off, `why` when the run itself was the cause (model input, not translated). */
export function continuationNote(open: readonly string[], sameSession: boolean, why?: string): string {
  const cause = (work: string, cli: string) => (why ? `: ${why}.` // i18n-ignore: model input
    : ` (Orqestria's runtime restarted, or ${cli} CLI stopped: a limit, a sign-in, a timeout). ${work} work did not cause it and it is not a finding.`); // i18n-ignore: model input
  return [
    'CONTINUE AFTER AN INTERRUPTION',
    sameSession
      ? `Your earlier run in this session was cut off before it finished${cause('Your', 'the')} You are back in the same session and the same folder: your changes are still there.`
      : `An earlier run of this step was cut off before it finished${cause('That', 'its')} Its changes are still in this folder: inspect them (git status, git diff) and build on them instead of starting over.`,
    open.length
      ? 'These calls had no recorded result and may or may not have run. Check the effect of each before you repeat it, and never repeat one that acts outside this machine (a push, deploy, upload, payment or message) without first verifying that it did not already happen:\n' + open.map((line) => `- ${line}`).join('\n')
      : 'Every call the run made had its result recorded; nothing was left half done.',
    'Then go on from where the work stopped and finish the task as originally instructed.',
  ].join('\n');
}

