/**
 * A lead's build beside a challenger on another provider, in its own worktree (Orchestrator): the challenger chosen, both run, the winner decided by the gates or a blind judge and adopted.
 */
import type { ProviderId } from '@orqestria/providers';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Agent } from '../agents.ts';
import { boardOptions } from '../boardSettings.ts';
import type { ExecutionResult } from '../execution/backend.ts';
import { git, gitText, noHooksConfig, pinWorktree } from '../git.ts';
import type { ContextEntry } from '../knowledge.ts';
import { stopLeftoverProcesses } from '../leftoverProcesses.ts';
import { AbortedError, type Attempt, changesCode, materializeWorktreeKnowledge, type Orchestrator, type Run } from '../orchestrator.ts';
import type { Project } from '../projects.ts';
import { roadmapTaskFingerprint } from '../roadmap/agentMcp.ts';
import { destructiveDatabaseCommand, selectTestCommand, testEnv } from '../testCommand.ts';
import { placePackages } from '../testPackages.ts';
import { sensitivePatterns } from '../workflow/riskSignals.ts';
import { areTournamentCandidatesTiedOnGates, buildBlindArenaJudgePrompt, compareTournamentCandidates, parseBlindArenaJudgeVerdict, shouldRunSpeculativeTournament, type TournamentCandidateMetrics } from '../workflow/speculativeTournament.ts';
import type { ResolvedStep } from '../workflow/steps.ts';
import { adoptSpeculativeWorktree as adoptTournamentWorktree, measureTournamentWorktree as scoreTournamentWorktree } from '../workflow/tournamentRunner.ts';
import type { WorkItem } from '../workItems.ts';
import type { Worktree } from '../worktrees.ts';
import { metricGoalSchema } from '../workflow/metricLoop.ts';
import { directionsDue, executeLeadWithDirections, keepRecordedLook, lookRecordDue, RECORD_LOOK } from './directionRound.ts';
import { executeAgent, executeWithFallback } from './execution.ts';
import { executeLeadWithMetricLoop } from './metricLoop.ts';

type LeadPrompt = (runsAs: Agent, assignedServers?: readonly string[]) => Promise<string>;

export async function executeLeadWithOptionalTournament(o: Orchestrator, run: Run, attempt: Attempt, phase: ResolvedStep, project: Project, item: WorkItem, lead: Agent,
  prompt: LeadPrompt, context: ContextEntry[], worktree: Worktree, signal: AbortSignal, warmPrompt?: LeadPrompt,
): Promise<{ result: ExecutionResult; agent: Agent }> {
  // Work that settles an unchosen look without a direction round records it, and the record is kept as the working design (directionRound.ts).
  if (!(phase.mode === 'workspace_write' && changesCode(phase.id) && await lookRecordDue(o, run, item))) return executeLeadTurn(o, run, attempt, phase, project, item, lead, prompt, context, worktree, signal, warmPrompt);
  const asking = (inner: LeadPrompt): LeadPrompt => async (runsAs, servers) => `${await inner(runsAs, servers)}\n\n${RECORD_LOOK}`;
  const done = await executeLeadTurn(o, run, attempt, phase, project, item, lead, asking(prompt), context, worktree, signal, warmPrompt && asking(warmPrompt));
  keepRecordedLook(o, run, attempt, item, done.agent, done.result.answer ?? '', worktree.path);
  return done;
}

async function executeLeadTurn(o: Orchestrator, 
  run: Run,
  attempt: Attempt,
  phase: ResolvedStep,
  project: Project,
  item: WorkItem,
  lead: Agent,
  prompt: LeadPrompt,
  context: ContextEntry[],
  worktree: Worktree,
  signal: AbortSignal,
  warmPrompt?: LeadPrompt,
): Promise<{ result: ExecutionResult; agent: Agent }> {
  const taskFp = roadmapTaskFingerprint(item);
  // A goal that pushes one number runs its first build of a code step as the metric loop; revisions run as usual.
  const metric = item.runPolicy.metric === undefined ? null : metricGoalSchema.safeParse(item.runPolicy.metric);
  if (metric?.success && attempt.attempt === 1 && phase.mode === 'workspace_write' && changesCode(phase.id)) {
    return executeLeadWithMetricLoop(o, run, attempt, phase, project, item, lead, prompt, worktree, metric.data, signal, taskFp);
  }
  // What is judged by looking at it is chosen among rendered directions before it is built.
  if (phase.mode === 'workspace_write' && changesCode(phase.id) && directionsDue(o, run, attempt, item)) {
    return executeLeadWithDirections(o, run, attempt, phase, item, lead, prompt, worktree, signal, taskFp);
  }
  const challenger = tournamentChallenger(o, run, attempt, phase, item, lead);
  const speculative = challenger && await speculativeWorktree(o, project, worktree, signal);
  if (!challenger || !speculative) {
    return executeWithFallback(o, run, attempt, phase, lead, 'lead', prompt, worktree.path, signal, taskFp, undefined, undefined, warmPrompt);
  }
  const { dir: speculativeDir, startSha } = speculative;
  const cleanupSpecDocs = materializeWorktreeKnowledge(speculativeDir, o.d.knowledge, context.map((c) => c.ref));
  try {
    const [primarySettled, challengerSettled] = await Promise.allSettled([
      executeWithFallback(o, run, attempt, phase, lead, 'lead', prompt, worktree.path, signal, taskFp, undefined, undefined, warmPrompt),
      executeAgent(o, run, attempt, phase, challenger, 'lead', prompt, speculativeDir, signal, taskFp, 'speculative_challenger'),
    ]);
    cleanupSpecDocs();
    if (signal.aborted) throw new AbortedError();
    if (primarySettled.status === 'rejected') {
      if (challengerSettled.status === 'fulfilled' && challengerSettled.value.ok && challengerSettled.value.result) {
        const applied = await adoptSpeculativeWorktree(o, speculativeDir, worktree.path, challenger.name);
        if (applied) {
          const winningChallenger = challengerSettled.value.runsAs ?? challenger;
          o.setAttempt(attempt.id, { lead_agent_id: winningChallenger.id });
          o.emit(run.id, 'run.speculative_tournament_completed', { attemptId: attempt.id, winner: 'challenger', challengerAgentId: challenger.id, primaryFailed: true });
          return { result: challengerSettled.value.result, agent: winningChallenger };
        }
      }
      throw primarySettled.reason;
    }

    const primary = primarySettled.value;
    if (challengerSettled.status !== 'fulfilled') {
      return primary;
    }
    const challengerWalk = challengerSettled.value;
    if (!challengerWalk.ok || !challengerWalk.result) {
      return primary;
    }
    const challengerResult: ExecutionResult = challengerWalk.result;
    const { winner, blindJudgeAgentId, cleanPrimaryMetrics, cleanChallengerMetrics } = await tournamentWinner(o, 
      run, attempt, phase, project, item, worktree, speculativeDir, startSha, signal, taskFp, primary, challenger, challengerResult);
    if (winner === 'challenger') {
      const adopted = await adoptSpeculativeWorktree(o, speculativeDir, worktree.path, challenger.name);
      if (adopted) {
        const winningChallenger = challengerWalk.runsAs ?? challenger;
        o.setAttempt(attempt.id, { lead_agent_id: winningChallenger.id });
        o.emit(run.id, 'run.speculative_tournament_completed', {
          attemptId: attempt.id,
          winner: 'challenger',
          primaryAgentId: primary.agent.id,
          challengerAgentId: challenger.id,
          ...(blindJudgeAgentId ? { blindJudgeAgentId } : {}),
          primaryMetrics: cleanPrimaryMetrics,
          challengerMetrics: cleanChallengerMetrics,
        });
        return { result: challengerResult, agent: winningChallenger };
      }
    }
    o.emit(run.id, 'run.speculative_tournament_completed', {
      attemptId: attempt.id,
      winner: 'primary',
      primaryAgentId: primary.agent.id,
      challengerAgentId: challenger.id,
      ...(blindJudgeAgentId ? { blindJudgeAgentId } : {}),
      primaryMetrics: cleanPrimaryMetrics,
      challengerMetrics: cleanChallengerMetrics,
    });
    return primary;
  } finally {
    cleanupSpecDocs();
    await stopLeftoverProcesses(speculativeDir, { since: new Date(worktree.createdAt) }).catch(() => undefined);
    try { rmSync(speculativeDir, { recursive: true, force: true }); } catch { /* ignore */ }
    await git(project.repoPath, ['worktree', 'prune'], { allowFailure: true }).catch(() => undefined);
  }
}

function tournamentChallenger(o: Orchestrator, run: Run, attempt: Attempt, phase: ResolvedStep, item: WorkItem, lead: Agent): Agent | null {
  if (item.runPolicy.arena !== true) return null;
  const leadProvider = o.leadProviderOf(attempt.id, lead, item);
  const providerHealthy = (p: ProviderId): boolean =>
    (o.d.monitor?.isAvailable(p) ?? true)
    && !(o.d.monitor?.softLimited(p) ?? false)
    && !o.d.monitor?.hold(p)
    && !o.d.monitor?.degraded(p);

  const currentRun = o.getRun(run.id);
  if (!shouldRunSpeculativeTournament({
    phaseKind: phase.kind,
    phaseId: phase.id,
    allocationMode: item.allocationMode,
    arenaMode: item.runPolicy.arena,
    remainingBudget: currentRun.budget.maxExecutions - currentRun.executionCount,
    primaryProviderHealthy: providerHealthy(leadProvider),
  })) return null;

  // The second seat is for someone who has not led this step yet: a lead whose own round was sent back or
  // failed does not return beside its replacement. With nobody else to seat, the lead runs alone.
  const ledBefore = o.attempts(run.id).filter(
    a => a.phase === phase.id && a.id !== attempt.id && ['failed', 'revision_requested'].includes(a.state),
  ).flatMap(a => a.leadAgentId ? [a.leadAgentId] : []);
  const challenger = o.trySelectLead(phase, item, run, [...new Set([lead.id, ...ledBefore])], undefined, { avoidProvider: leadProvider, requireCrossProvider: true });
  if (!challenger) return null;
  const provider = o.leadProviderOf(attempt.id, challenger, item);
  return provider !== leadProvider && providerHealthy(provider) ? challenger : null;
}

/** A detached worktree at the task's live HEAD for the challenger; null when it could not be made (the lead runs alone). */
async function speculativeWorktree(o: Orchestrator, project: Project, worktree: Worktree, signal: AbortSignal): Promise<{ dir: string; startSha: string } | null> {
  const speculativeDir = join(o.d.config.worktreeRoot, project.id, `_speculative-${randomUUID().slice(0, 8)}`);
  let speculativeReady = false;
  const startSha = (await gitText(worktree.path, ['rev-parse', 'HEAD'])).trim() || worktree.baseSha; // live HEAD keeps earlier rounds when the challenger is adopted
  try {
    await git(project.repoPath, ['worktree', 'prune'], { allowFailure: true });
    const added = await git(
      project.repoPath,
      [...noHooksConfig(o.d.config.home), 'worktree', 'add', '--detach', '--quiet', speculativeDir, startSha],
      { allowFailure: true },
    );
    if (added.exitCode === 0 && !signal.aborted) {
      pinWorktree(speculativeDir, project.repoPath);
      await placePackages(project.repoPath, speculativeDir, { signal }).catch(() => undefined);
      speculativeReady = !signal.aborted;
    }
  } catch {
    speculativeReady = false;
  }

  if (!speculativeReady) {
    rmSync(speculativeDir, { recursive: true, force: true });
    return null;
  }
  return { dir: speculativeDir, startSha };
}

/** The tournament's winner: an arena tie on the gates goes to a blind judge, otherwise the metrics decide. */
async function tournamentWinner(o: Orchestrator, 
  run: Run, attempt: Attempt, phase: ResolvedStep, project: Project, item: WorkItem, worktree: Worktree, speculativeDir: string, startSha: string,
  signal: AbortSignal, taskFp: string, primary: { result: ExecutionResult; agent: Agent }, challenger: Agent, challengerResult: ExecutionResult,
): Promise<{ winner: 'primary' | 'challenger'; blindJudgeAgentId: string | null; cleanPrimaryMetrics: Omit<TournamentCandidateMetrics, 'patch'>; cleanChallengerMetrics: Omit<TournamentCandidateMetrics, 'patch'> }> {
  const sensitive = sensitivePatterns(project.settings.sensitivePaths);
  const [primaryMetrics, challengerMetrics] = await Promise.all([
    measureTournamentWorktree(o, project, worktree.path, startSha, primary.result.ok, sensitive, signal),
    measureTournamentWorktree(o, project, speculativeDir, startSha, challengerResult.ok, sensitive, signal),
  ]);

  let winner: 'primary' | 'challenger' | null = null;
  let blindJudgeAgentId: string | null = null;
  if (
    areTournamentCandidatesTiedOnGates(challengerMetrics, primaryMetrics)
    && primaryMetrics.patch
    && challengerMetrics.patch
    && primaryMetrics.patch !== challengerMetrics.patch
  ) {
    const judge = o.d.agents
      .listForProject(project.id)
      .find((a) => a.active && a.id !== primary.agent.id && a.id !== challenger.id);
    if (judge) {
      const judgeWalk = await executeAgent(o, 
        run,
        attempt,
        { ...phase, mode: 'read_only' },
        judge,
        'reviewer',
        async () =>
          buildBlindArenaJudgePrompt({
            title: item.title,
            description: item.description,
            acceptance: item.acceptance,
            patchA: primaryMetrics.patch ?? '',
            patchB: challengerMetrics.patch ?? '',
          }),
        worktree.path,
        signal,
        taskFp,
        'blind_judge',
      );
      if (judgeWalk.ok && judgeWalk.result?.answer) {
        const verdict = parseBlindArenaJudgeVerdict(judgeWalk.result.answer);
        if (verdict === 'B') {
          winner = 'challenger';
          blindJudgeAgentId = judge.id;
        } else if (verdict === 'A') {
          winner = 'primary';
          blindJudgeAgentId = judge.id;
        }
      }
    }
  }
  if (!winner) {
    const comparison = compareTournamentCandidates(challengerMetrics, primaryMetrics);
    winner = comparison < 0 ? 'challenger' : 'primary';
  }
  const stripPatch = ({ patch: _patch, ...rest }: TournamentCandidateMetrics) => rest;
  const cleanPrimaryMetrics = stripPatch(primaryMetrics);
  const cleanChallengerMetrics = stripPatch(challengerMetrics);
  return { winner, blindJudgeAgentId, cleanPrimaryMetrics, cleanChallengerMetrics };
}

async function runTournamentTestCheck(o: Orchestrator, project: Project, cwd: string, signal: AbortSignal): Promise<boolean | null> {
  const { resolution } = selectTestCommand(project.settings, cwd);
  // Speculative candidates run side by side: never on the one database a person approved for the tests.
  if (resolution.kind !== 'command' || resolution.database || destructiveDatabaseCommand(resolution.argv)) return null;
  const env = testEnv(cwd, resolution.argv);
  const res = await o.runProgram(resolution.argv[0]!, resolution.argv.slice(1), {
    cwd,
    env,
    reachesOwnServers: true,
    ...(boardOptions(o.d.db, project.id).desktopApps ? { desktopApps: true } : {}),
    projectKeys: o.d.projectKeys?.environment(project.id) ?? {},
    timeoutMs: 60_000,
    signal,
    allowBatch: true,
  });
  if (res.cancelled) return null;
  return !res.timedOut && res.exitCode === 0;
}

async function measureTournamentWorktree(o: Orchestrator, 
  project: Project,
  dir: string,
  baseSha: string,
  ok: boolean,
  sensitive: readonly string[],
  signal: AbortSignal,
): Promise<TournamentCandidateMetrics> {
  return scoreTournamentWorktree({
    dir,
    baseSha,
    ok,
    sensitive,
    configHome: o.d.config.home,
    runTestCheck: (candidateDir) => runTournamentTestCheck(o, project, candidateDir, signal),
  });
}

async function adoptSpeculativeWorktree(o: Orchestrator, speculativeDir: string, liveWorktreePath: string, actorName: string): Promise<boolean> {
  return adoptTournamentWorktree({ speculativeDir, liveWorktreePath, actorName, configHome: o.d.config.home });
}
