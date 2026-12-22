/**
 * A loop that pushes one number (after Karpathy's autoresearch): a command prints the number, the direction says which
 * way is better. The host measures a baseline, then the lead makes one change per turn; the host measures again and
 * keeps the change only when it beats the best so far by more than the baseline's own noise, otherwise it reverts it.
 * The judge (the metric command's files, its tests and data) is never changed: a try that touches it is reverted
 * unmeasured. The loop always ends with what it reached: at its try or time limit, when the run's allowance runs low,
 * or after a few tries in a row that did not help.
 */
import { m } from '@orqestria/i18n';
import { z } from 'zod';

export const metricGoalSchema = z.object({
  /** The argv run in the task's worktree; it prints the number. */
  command: z.array(z.string().min(1).max(500)).min(1).max(40),
  /** The output line that holds the number; absent: the last number printed. */
  label: z.string().trim().min(1).max(100).optional(),
  direction: z.enum(['lower', 'higher']),
  /** Repository paths (files or folders) the work may not change: the metric script, its tests and data. */
  judge: z.array(z.string().trim().min(1).max(300)).max(30).default([]),
  maxTries: z.number().int().min(1).max(30).default(8),
  minutes: z.number().int().min(5).max(600).default(60),
}).strict();
export type MetricGoal = z.infer<typeof metricGoalSchema>;
/** A goal as stored on a work item: limits it leaves out take their defaults when it runs. */
export type MetricGoalInput = z.input<typeof metricGoalSchema>;

export type MetricTryStatus = 'keep' | 'discard' | 'crash' | 'judge' | 'no_change';
export interface MetricTry { n: number; status: MetricTryStatus; value: number | null; idea: string }
export type MetricStop = 'baseline_failed' | 'max_tries' | 'time' | 'allowance' | 'no_progress';
export interface MetricOutcome { baseline: number | null; best: number | null; tries: MetricTry[]; stop: MetricStop; lastAnswer: string | null; tail?: string }

export interface MetricLoopIo {
  measure(): Promise<{ value: number | null; tail: string }>;
  /** One turn of the lead with this addendum; `first` is the turn that also gets the step's prompt. */
  turn(addendum: string, first: boolean): Promise<{ answer: string }>;
  changedFiles(): Promise<string[]>;
  keep(message: string): Promise<void>;
  discard(): Promise<void>;
  now(): number;
  executionsLeft(): number;
  onTry(row: MetricTry): void;
}

/** Tries in a row without a keep before the loop stops. */
const PATIENCE = 3;
/** The run's executions a try leaves for the review and checks after the loop. */
const RESERVE = 3;
const BASELINE_READINGS = 3;

/** The number in machine output: the last one on the last line holding `label`, else the last one printed. */
export function readMetric(output: string, label?: string): number | null {
  const lines = output.split('\n').filter((line) => !label || line.includes(label));
  for (const line of lines.reverse()) {
    const numbers = [...line.matchAll(/-?\d[\d,]*(?:\.\d+)?(?:e[+-]?\d+)?/gi)].map(([n]) => Number(n.replaceAll(',', ''))); // keyword-ok: numbers in command output
    const last = numbers.filter(Number.isFinite).at(-1);
    if (last !== undefined) return last;
  }
  return null;
}

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

/** Whether `candidate` beats `best` by more than `margin` in the goal's direction. */
function beats(goal: MetricGoal, candidate: number, best: number, margin: number): boolean {
  return goal.direction === 'lower' ? candidate < best - margin : candidate > best + margin;
}

function judged(goal: MetricGoal, files: string[]): boolean {
  const judge = goal.judge.map((p) => p.replace(/^\.\//, '').replace(/\/+$/, ''));
  return files.some((file) => judge.some((p) => file === p || file.startsWith(`${p}/`)));
}

function ruleText(goal: MetricGoal, baseline: number, spread: number): string {
  return [
    `This task pushes one number. The host runs \`${goal.command.join(' ')}\`${goal.label ? ` and reads the number on the line containing "${goal.label}"` : ' and reads the last number it prints'}; ${goal.direction} is better. Baseline: ${baseline} (noise ±${spread}).`,
    'After each of your turns the host measures again: it keeps your change only when the number improves beyond the noise, and reverts it otherwise. Each turn: make ONE change for ONE idea within the task\'s scope, start your answer with one line `Idea: …`, and end the turn. Do not run long benchmarks yourself.',
    `Never change ${goal.judge.length ? goal.judge.map((p) => `\`${p}\``).join(', ') : 'the metric command\'s files'}, the tests that score it or their data: such a change is reverted unmeasured. Do not add dependencies or call new network services.`,
  ].join('\n');
}

function resultsText(goal: MetricGoal, tries: MetricTry[], best: number): string {
  const rows = tries.map((t) => `${t.n} | ${t.status} | ${t.value ?? '-'} | ${t.idea}`);
  return [`Results so far (try | status | value | idea):`, ...rows, `Best kept: ${best} (${goal.direction} is better).`,
    'Try a different idea next: combine near misses, or make a bolder change. Same rules as before.'].join('\n');
}

function ideaOf(answer: string): string {
  const line = answer.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  return line.replace(/^idea:\s*/i, '').slice(0, 160); // keyword-ok: strips the label the prompt asked for, display only
}

export async function runMetricLoop(io: MetricLoopIo, goal: MetricGoal): Promise<MetricOutcome> {
  const readings: number[] = [];
  for (let i = 0; i < BASELINE_READINGS; i++) {
    const { value, tail } = await io.measure();
    if (value === null) return { baseline: null, best: null, tries: [], stop: 'baseline_failed', lastAnswer: null, tail };
    readings.push(value);
  }
  const baseline = median(readings);
  // The noise is measured again at each kept value: a big gain moves the scale the next gains are judged at.
  let margin = Math.max(...readings) - Math.min(...readings);
  let best = baseline;
  const tries: MetricTry[] = [];
  const started = io.now();
  let stale = 0;
  let lastAnswer: string | null = null;
  let stop: MetricStop = 'max_tries';
  while (true) {
    if (tries.length >= goal.maxTries) { stop = 'max_tries'; break; }
    if (stale >= PATIENCE) { stop = 'no_progress'; break; }
    if (io.now() - started >= goal.minutes * 60_000) { stop = 'time'; break; }
    if (io.executionsLeft() < RESERVE) { stop = 'allowance'; break; }
    const first = tries.length === 0;
    const { answer } = await io.turn(first ? ruleText(goal, baseline, margin) : `${resultsText(goal, tries, best)}\n\n${ruleText(goal, baseline, margin)}`, first);
    lastAnswer = answer;
    const files = await io.changedFiles();
    const row: MetricTry = { n: tries.length + 1, status: 'discard', value: null, idea: ideaOf(answer) };
    if (!files.length) row.status = 'no_change';
    else if (judged(goal, files)) row.status = 'judge';
    else {
      const once = await io.measure();
      row.value = once.value;
      if (once.value === null) row.status = 'crash';
      else if (beats(goal, once.value, best, margin)) {
        const confirm = [once.value];
        for (let i = 1; i < BASELINE_READINGS; i++) confirm.push((await io.measure()).value ?? Number.NaN);
        const steady = confirm.every(Number.isFinite) ? median(confirm) : null;
        row.value = steady ?? once.value;
        if (steady !== null && beats(goal, steady, best, margin)) {
          row.status = 'keep';
          margin = Math.max(...confirm) - Math.min(...confirm);
        }
      }
    }
    if (row.status === 'keep') {
      best = row.value!;
      stale = 0;
      await io.keep(`Metric ${goal.direction === 'lower' ? '↓' : '↑'} ${best}: ${row.idea}`);
    } else {
      stale++;
      if (row.status !== 'no_change') await io.discard();
    }
    tries.push(row);
    io.onTry(row);
  }
  return { baseline, best, tries, stop, lastAnswer };
}

/** The loop's outcome for the person and the reviewers, in the person's language. */
export function metricReport(goal: MetricGoal, outcome: MetricOutcome): string {
  const command = goal.command.join(' ');
  if (outcome.baseline === null || outcome.best === null) return m.srv_metric_report_baseline_failed({ command });
  const kept = outcome.tries.filter((t) => t.status === 'keep').length;
  const status: Record<MetricTryStatus, string> = {
    keep: m.srv_metric_status_keep(), discard: m.srv_metric_status_discard(), crash: m.srv_metric_status_crash(),
    judge: m.srv_metric_status_judge(), no_change: m.srv_metric_status_no_change(),
  };
  const stop: Record<MetricStop, string> = {
    baseline_failed: '', max_tries: m.srv_metric_stop_max_tries(), time: m.srv_metric_stop_time(),
    allowance: m.srv_metric_stop_allowance(), no_progress: m.srv_metric_stop_no_progress(),
  };
  return [
    m.srv_metric_report_summary({ command, baseline: String(outcome.baseline), best: String(outcome.best), kept: String(kept), tries: String(outcome.tries.length), stop: stop[outcome.stop] }),
    ...outcome.tries.map((t) => `${t.n}. ${status[t.status]} · ${t.value ?? '–'} · ${t.idea}`),
  ].join('\n');
}
