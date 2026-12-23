/**
 * The lead step of a work item that pushes one number (workflow/metricLoop.ts): the host measures in the task's own
 * worktree, commits a try it keeps and resets the worktree to the last kept commit for one it reverts.
 */
import type { Agent } from '../agents.ts';
import { boardOptions } from '../boardSettings.ts';
import type { ExecutionResult } from '../execution/backend.ts';
import { git, gitText, noHooksConfig, parseStatus, safeCommitConfig } from '../git.ts';
import { AbortedError, type Attempt, type Orchestrator, type Run } from '../orchestrator.ts';
import type { Project } from '../projects.ts';
import { CHECK_TIME_LIMIT_MS, destructiveDatabaseCommand, testEnv } from '../testCommand.ts';
import { type MetricGoal, metricReport, readMetric, runMetricLoop } from '../workflow/metricLoop.ts';
import type { ResolvedStep } from '../workflow/steps.ts';
import type { WorkItem } from '../workItems.ts';
import { commitIdentity } from '../commitIdentity.ts';
import type { Worktree } from '../worktrees.ts';
import { executeWithFallback } from './execution.ts';

/**
 * Loop turns number their runs from here, apart from the retries a missing answer block gets (attempt.ts retryLead). A
 * numbered run also gets no CLI goal loop (execution.ts), so each turn stays one idea.
 */
const TURN_BASE = 1000;

export async function executeLeadWithMetricLoop(o: Orchestrator,
  run: Run, attempt: Attempt, phase: ResolvedStep, project: Project, item: WorkItem, lead: Agent,
  prompt: (runsAs: Agent, assignedServers?: readonly string[]) => Promise<string>,
  worktree: Worktree, goal: MetricGoal, signal: AbortSignal, taskFp: string,
): Promise<{ result: ExecutionResult; agent: Agent }> {
  const dir = worktree.path;
  const home = o.d.config.home;
  // The run's own files (.orqestria: the knowledge laid out for the lead) are never committed, as in a checkpoint.
  const commit = async (actor: string, message: string): Promise<void> => {
    await git(dir, [...noHooksConfig(home), 'add', '--all', '--', '.', ':(exclude).orqestria']);
    await git(dir, [...commitIdentity(o.d.db), ...safeCommitConfig(home), 'commit', '--quiet', '--no-verify', '-m', message,
      '-m', `Orqestria-Work-Item: ${item.id}\nOrqestria-Actor: ${actor}`]); // a failed commit throws: a later revert must not lose a kept try
  };
  const changed = async (): Promise<string[]> => {
    const status = await git(dir, [...noHooksConfig(home), 'status', '--porcelain=v1', '-z', '-uall'], { allowFailure: true });
    return parseStatus(status.stdout ?? '').map((c) => c.path).filter((p) => !p.startsWith('.orqestria/'));
  };
  // Work already in the worktree is committed first, so a revert never reaches it.
  if ((await changed()).length) await commit(lead.name, `${phase.title}: before the metric loop`);
  let kept = (await gitText(dir, ['rev-parse', 'HEAD'])).trim();
  let agent = lead;
  let last: ExecutionResult | null = null;
  let turns = 0;

  const outcome = await runMetricLoop({
    measure: async () => {
      if (destructiveDatabaseCommand(goal.command)) return { value: null, tail: 'refused: the command changes a database' };
      const res = await o.runProgram(goal.command[0]!, goal.command.slice(1), {
        cwd: dir, env: testEnv(dir, goal.command), reachesOwnServers: true, timeoutMs: CHECK_TIME_LIMIT_MS, signal, allowBatch: true,
        projectKeys: o.d.projectKeys?.environment(project.id) ?? {},
        ...(boardOptions(o.d.db, project.id).desktopApps ? { desktopApps: true } : {}),
      });
      if (signal.aborted) throw new AbortedError();
      const output = `${res.stdout}\n${res.stderr}`;
      const value = res.exitCode === 0 && !res.timedOut ? readMetric(output, goal.label) : null;
      return { value, tail: output.trim().split('\n').slice(-20).join('\n') };
    },
    turn: async (addendum, first) => {
      const done = await executeWithFallback(o, run, attempt, phase, agent, 'lead', async (runsAs) => (
        !first && o.hasAttemptSession(attempt.id, 'lead', runsAs) ? addendum : `${await prompt(runsAs)}\n\n${addendum}`
      ), dir, signal, taskFp, undefined, TURN_BASE + turns++);
      if (signal.aborted) throw new AbortedError();
      agent = done.agent;
      last = done.result;
      return { answer: done.result.answer ?? '' };
    },
    changedFiles: changed,
    keep: async (message) => {
      await commit(agent.name, message);
      kept = (await gitText(dir, ['rev-parse', 'HEAD'])).trim();
    },
    discard: async () => {
      await git(dir, [...noHooksConfig(home), 'reset', '--hard', '--quiet', kept]);
      await git(dir, [...noHooksConfig(home), 'clean', '-fdq', '-e', 'node_modules', '-e', 'vendor', '-e', '.orqestria'], { allowFailure: true });
    },
    now: () => Date.now(),
    executionsLeft: () => { const fresh = o.getRun(run.id); return fresh.budget.maxExecutions - fresh.executionCount; },
    onTry: (row) => o.emit(run.id, 'run.metric_try', { attemptId: attempt.id, workItemId: item.id, ...row }),
  }, goal);

  o.emit(run.id, 'run.metric_loop_completed', { attemptId: attempt.id, workItemId: item.id, baseline: outcome.baseline, best: outcome.best, stop: outcome.stop, tries: outcome.tries.length });
  const report = metricReport(goal, outcome);
  const final = last as ExecutionResult | null;
  if (!final) {
    // No baseline: the task is still built, once, as an ordinary step.
    const plain = await executeWithFallback(o, run, attempt, phase, lead, 'lead', async (runsAs) => (
      `${await prompt(runsAs)}\n\nThe metric command \`${goal.command.join(' ')}\` printed no number before any change (last output below), so this step runs once without the metric loop. Do not change the metric command's files to make it pass.\n\n${outcome.tail ?? ''}`
    ), dir, signal, taskFp);
    return { result: { ...plain.result, answer: `${report}\n\n${plain.result.answer ?? ''}` }, agent: plain.agent };
  }
  return { result: { ...final, answer: `${report}\n\n${final.answer ?? ''}` }, agent };
}
