/**
 * Where a run stands on its steps, for the work item modal's step list and the board card's step
 * dots: each step is done, the current one (in the run's state), or still ahead. Built from the
 * runtime's fields (run.phases, currentPhaseIndex, RunState in packages/server/src/orchestrator.ts),
 * so every workflow, built-in or a person's own, reads the same way.
 */
import { getLocale } from '@orqestria/i18n';

/** A step's place in the run: the current step carries the run's state. */
export type StepStatus = 'done' | 'active' | 'waiting' | 'paused' | 'blocked' | 'stopped' | 'pending' | 'passed' | 'not_run' | 'failed' | 'unverified';

/** The current step's status from the run's state; an unknown state reads as paused (no motion, no alarm). */
export function currentStepStatus(runState: string | null | undefined): StepStatus {
  switch (runState) {
    case 'active': return 'active';
    case 'waiting_approval': return 'waiting';
    case 'blocked':
    case 'failed': return 'blocked';
    case 'cancelled': return 'stopped';
    case 'completed': return 'done';
    default: return 'paused';
  }
}

/**
 * The status of each of `total` steps when the run is at `current` (0-based; the runtime's
 * currentPhaseIndex, or the steps done so far). A completed run has every step done.
 */
export function stepStatuses(total: number, current: number, runState: string | null | undefined): StepStatus[] {
  const count = Math.max(0, Math.floor(total));
  if (runState === 'completed') return Array.from({ length: count }, () => 'done');
  const at = Math.max(0, Math.min(count - 1, Math.floor(current)));
  const here = currentStepStatus(runState);
  return Array.from({ length: count }, (_, i) => (i < at ? 'done' : i === at ? here : 'pending'));
}

/** A host check receipt is distinct from the lifecycle of the enclosing workflow. */
export interface StepAttempt {
  phase: string;
  attempt: number;
  checkResult?: { result: string; retrying: boolean };
}

/** Latest attempt only: an older failure or pass must not describe a replacement attempt. */
export function phaseStepStatuses(phases: readonly string[], current: number, runState: string, attempts: readonly StepAttempt[]): StepStatus[] {
  const statuses = stepStatuses(phases.length, current, runState);
  return phases.map((phase, index) => {
    const latest = attempts.filter(a => a.phase === phase).reduce<StepAttempt | undefined>((found, a) => !found || a.attempt >= found.attempt ? a : found, undefined);
    const check = latest?.checkResult;
    if (!check) return statuses[index]!;
    if (check.retrying) return runState === 'active' && index === current ? 'active' : runState === 'completed' ? 'unverified' : statuses[index]!;
    switch (check.result) {
      case 'passed': return 'passed';
      case 'none':
      case 'off':
      case 'unsafe':
      case 'not_run':
      case 'not_started': return 'not_run';
      case 'failed':
      case 'timed_out': return 'failed';
      default: return 'unverified';
    }
  });
}

/** Time since `fromIso`, in its two largest units in the page's language ("11m 15s", "1h 4m"); null for a bad or future time. */
export function elapsedText(fromIso: string | null | undefined, now: number = Date.now()): string | null {
  if (!fromIso) return null;
  const ms = now - Date.parse(fromIso);
  if (!Number.isFinite(ms) || ms < 0) return null;
  const total = Math.floor(ms / 1000);
  const parts: Array<[number, 'hour' | 'minute' | 'second']> = [[Math.floor(total / 3600), 'hour'], [Math.floor((total % 3600) / 60), 'minute'], [total % 60, 'second']];
  const first = parts.findIndex(([value]) => value > 0);
  const shown = first === -1 ? [parts[2]!] : parts.slice(first, first + 2).filter(([value], i) => i === 0 || value > 0);
  const locale = getLocale();
  return shown.map(([value, unit]) => new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'narrow' }).format(value)).join(' ');
}
