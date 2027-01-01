/**
 * A change's checks (Orchestrator): the project's tests, a broken base branch's repair, and the try-out preview with its screens and evidence. executeTestCheck, prepareVerificationRevision and recordLaunchTry stay on the class: tests and the runtime reach them there.
 */
import { m } from '@orqestria/i18n';
import { desktopAppRefusals, serviceRefusal } from '@orqestria/providers';
import { createHash, randomUUID } from 'node:crypto';
import { BASE_REPAIR_MARKER } from '../baseCheck.ts';
import { type BlockDetail, blockReason, checkOutput, failingLines, markedFailures, openPoints } from '../blockReasons.ts';
import { boardOptions, boardThreshold } from '../boardSettings.ts';
import { now, transaction } from '../db.ts';
import { git, gitText, noHooksConfig } from '../git.ts';
import { RECIPE_FILE } from '../launch/recipe.ts';
import { AbortedError, ACTOR, type Artifact, type Attempt, changesCode, OPEN_POINT_LINES, type Orchestrator, type PreverifiedTestRun, previewChecksInFlight, previewOutcome, type Run, SAME_RESULT_NOTE, sameResultSignature, type TakenPreview, TEST_OUTCOMES, TEST_TIMEOUT_MS, testFailureTarget, uncertainOpen } from '../orchestrator.ts';
import { defaultScreens, isAbort, parseScreens, previewReport, type Screen, type Shot } from '../preview.ts';
import type { Project } from '../projects.ts';
import { completedProjectCheck, needsApp, repeatableCheck } from '../roadmap/checks.ts';
import { checkDesignFidelity, deviationFinding } from './designFidelity.ts';
import { comparedBeforeReview, takeLook } from './earlyLook.ts';
import { servedParts } from '../roadmap/runPrompt.ts';
import type { CheckDef } from '../roadmap/types.ts';
import { commandLine, selectPreReviewCommands } from '../testCommand.ts';
import type { CheckResult, TryoutVerdict } from '../tryout.ts';
import { DYNAMIC_TEST_FIX_ROUNDS, DYNAMIC_TEST_OUTPUT_CHARS, fewerFailing, isDynamicRun } from '../workflow/dynamic.ts';
import { previewCompletionSatisfied } from '../workflow/evidence.ts';
import type { Finding } from '../workflow/reviews.ts';
import { latestCodeStep, type ResolvedStep } from '../workflow/steps.ts';
import type { PhaseId } from '../workflow/templates.ts';
import { verificationContext } from '../workflow/verificationContext.ts';
import type { WorkItem } from '../workItems.ts';
import type { Worktree } from '../worktrees.ts';

function takePreverifiedTests(o: Orchestrator, runId: string, phaseId: PhaseId): PreverifiedTestRun | undefined {
  const key = `${runId}:${phaseId}`;
  const cached = o.preverifiedTests.get(key);
  if (cached) o.preverifiedTests.delete(key);
  return cached;
}

/**
 * Whether a failing check fails the same way on the commit the work started from, or else on the default branch as it
 * is now (baseCheck.ts). The task that repairs the default branch is never excused: that failure is its work.
 */
export async function inheritedFailure(o: Orchestrator, run: Run, project: Project, worktree: Worktree, argv: string[], output: string,
  keys: Record<string, string>, signal: AbortSignal): Promise<{ baseSha: string; same: boolean; basePassed: boolean; baseFailing: string[] } | null> {
  if (o.d.workItems.get(run.workItemId).description.includes(BASE_REPAIR_MARKER)) return null;
  const base = await git(worktree.path, ['merge-base', 'HEAD', `refs/heads/${project.defaultBranch}`], { allowFailure: true });
  const baseSha = base.exitCode === 0 ? base.stdout.trim() : '';
  if (!baseSha || signal.aborted) return null;
  const verdict = await o.baseChecks.compare({ projectId: project.id, repoPath: project.repoPath, baseSha, argv,
    taskDir: worktree.path, output, projectKeys: keys, signal });
  // A start commit that fails otherwise may have stopped before this check (an earlier step the default branch has
  // fixed since). The default branch as it is now is where the work lands: a failure it has too is not the work's.
  if (verdict && !verdict.same && verdict.run.failed && !signal.aborted) {
    const tip = await git(project.repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${project.defaultBranch}^{commit}`], { allowFailure: true });
    const tipSha = tip.exitCode === 0 ? tip.stdout.trim() : '';
    if (tipSha && tipSha !== baseSha) {
      const now = await o.baseChecks.compare({ projectId: project.id, repoPath: project.repoPath, baseSha: tipSha, argv,
        taskDir: worktree.path, output, projectKeys: keys, signal });
      if (now?.same) return { baseSha: tipSha, same: true, basePassed: false, baseFailing: [] };
    }
  }
  return verdict ? { baseSha, same: verdict.same, basePassed: !verdict.run.failed, baseFailing: verdict.run.failed ? failingLines(verdict.run.output) : [] } : null;
}

/** One open task repairs the check the default branch fails; every task it held up names it. */
function ensureBaseRepair(o: Orchestrator, projectId: string, inherited: NonNullable<PreverifiedTestRun['inherited']>): void {
  const open = openBaseRepair(o, projectId);
  if (open) { o.queueObstacleTask(open); return; }
  const command = commandLine(inherited.argv);
  const fence = '```';
  // The description is the agent's brief: model input, not translated.
  o.queueObstacleTask(o.d.workItems.create({ projectId, type: 'task', title: m.srv_work_base_repair_title({ command }),
    description: `The default branch fails \`${command}\` (checked at ${inherited.baseSha}), so every task's check fails the same way. Make it pass on the default branch; change nothing else.\n\nOutput:\n\n${fence}\n${inherited.output}\n${fence}\n\n${BASE_REPAIR_MARKER}`,
    acceptance: [`\`${command}\` passes on the default branch`], priority: 'high', source: 'agent' }, ACTOR));
}

function openBaseRepair(o: Orchestrator, projectId: string): WorkItem | undefined {
  return o.d.workItems.list(projectId).find((item) => item.state !== 'done' && item.state !== 'cancelled' && item.description.includes(BASE_REPAIR_MARKER));
}

/** What the reviewers found on the default branch too becomes its repair task, unless one is already open. */
export function ensureBaseRepairOf(o: Orchestrator, projectId: string, found: Finding[]): void {
  const open = openBaseRepair(o, projectId);
  if (open) { o.queueObstacleTask(open); return; }
  // The description is the agent's brief: model input, not translated.
  const list = found.map((f, i) => `${i + 1}. ${f.location}\n   ${f.evidence}${f.fix ? `\n   Fix: ${f.fix}` : ''}`).join('\n');
  o.queueObstacleTask(o.d.workItems.create({ projectId, type: 'task', title: m.srv_work_base_repair_findings_title(),
    description: `Reviewers found these on the default branch too: they hold up other tasks without being theirs. Repair them on the default branch; change nothing else. Where one needs something only a person can give (a machine, an approval), say so as a decision.\n\n${list}\n\n${BASE_REPAIR_MARKER}`,
    acceptance: found.map((f) => `${f.location}: resolved on the default branch`.slice(0, 500)), priority: 'high', source: 'agent' }, ACTOR));
}

/** The untracked paths of the task's folder, as the worktree status lists them. */
export async function untrackedPaths(o: Orchestrator, worktree: Worktree): Promise<Set<string>> {
  return new Set((await o.d.worktrees.status(worktree.id)).changes.filter((change) => change.status === '??').map((change) => change.path));
}

export async function runTests(o: Orchestrator, run: Run, attempt: Attempt, phase: ResolvedStep, project: Project, worktree: Worktree, signal: AbortSignal): Promise<void> {
  o.setAttempt(attempt.id, { state: 'executing' });
  const tests = phase.step.tests;
  const cached = takePreverifiedTests(o, run.id, phase.id);
  const reuseCached = cached && (
    cached.sourceChanged || !cached.passed
      ? true
      : await (async () => {
          const currentHead = await gitText(worktree.path, ['rev-parse', 'HEAD']);
          if (currentHead !== cached.checkedCommit) return false;
          const current = selectPreReviewCommands(project.settings, worktree.path, tests?.scope);
          if (JSON.stringify(current.test) !== JSON.stringify(cached.selected) || JSON.stringify(current.typecheck) !== JSON.stringify(cached.typecheck)) return false;
          const diff = await git(worktree.path, [...noHooksConfig(o.d.config.home), 'diff', '--no-ext-diff', '--no-textconv', '--binary', cached.checkedCommit, '--']);
          return !diff.truncated && diff.stdout === '';
        })()
  );
  const { revision, checkedCommit, sourceChanged, selected, argv, report, passed, result, qualityFailure, origin, browserTestRoute, processResult, blocked, inherited, ownFailure, base, machineLimit } = reuseCached
    ? cached
    : await o.executeTestCheck(run, attempt, tests?.scope, project, worktree, signal);
  const found = selected.resolution;
  const testContext = { ...(browserTestRoute ? { browserTestRoute } : {}), ...(processResult ? { processResult } : {}), ...(base ? { base } : {}) };
  // A check that hit its time limit while the machine was busy may only have been slowed by the load: it runs once
  // more, as a person reruns a test alone. On an idle machine the suite itself is too slow, and it stops below.
  if (result === 'timed_out' && !sourceChanged && !attempt.selection.timeoutRetried && o.d.machineBusy?.()) {
    o.mergeSelection(attempt.id, (selection) => ({ ...selection, timeoutRetried: true }));
    o.emit(run.id, 'tests.finished', { attemptId: attempt.id, workItemId: run.workItemId, phase: phase.id, passed: false, skipped: false, result, command: argv, scope: selected.scope, fallback: selected.fallback, retrying: true, ...testContext });
    // Retry the same kind of check. A recovered author check remains only fast feedback: the next call still
    // compares its receipt with the project's selection and runs final verification when they differ.
    const retried = await o.executeTestCheck(run, o.getAttempt(attempt.id), tests?.scope, project, worktree, signal, origin === 'author');
    o.preverifiedTests.set(`${run.id}:${phase.id}`, retried);
    return runTests(o, run, o.getAttempt(attempt.id), phase, project, worktree, signal);
  }
  if (sourceChanged) {
    transaction(o.d.db, () => {
      o.d.workItems.invalidateRunEvidence(run.workItemId, run.id, attempt.id, ACTOR);
      o.setAttempt(attempt.id, { state: 'failed', outcome: m.execution_policy_verification_source_changed() });
      o.block(run.id, { code: 'verification_source_changed' });
    });
    return;
  }
  if (inherited) ensureBaseRepair(o, project.id, inherited);
  const hash = createHash('sha256').update(report).digest('hex');
  const artifactId = randomUUID();
  const command = argv ?? (found.kind === 'unsafe' ? found.argv : null);
  transaction(o.d.db, () => {
    o.d.db.prepare('INSERT INTO artifacts (id, project_id, run_id, phase, kind, content, content_hash, commit_sha, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(artifactId, run.projectId, run.id, phase.id, 'test_report', report, hash, checkedCommit, now());
    o.mergeSelection(attempt.id, selection => ({ ...selection, checkedRevision: revision }));
    o.setAttempt(attempt.id, { artifact_id: artifactId });
    o.emit(run.id, 'tests.finished', { attemptId: attempt.id, workItemId: run.workItemId, phase: phase.id, passed, skipped: !argv, result, command, scope: selected.scope, fallback: selected.fallback, artifactId, ...testContext });
    // A test run that ran and passed proves every criterion (workflow/evidence.ts); no tests, tests switched off or tests that could not start prove nothing.
    if (result === 'passed') o.d.workItems.addEvidence(run.workItemId, [{ kind: 'test', criterion: null, ref: artifactId, runId: run.id, by: ACTOR }], ACTOR);
    // A failure the default branch has too goes on like a project without tests: reviews prove the criteria.
    if (passed || result === 'inherited') {
      // A failure the project left open as this machine's before: this run keeps it open too, so its ending names it.
      const causes = (blocked ?? []).filter((line) => !serviceRefusal(line));
      if (machineLimit && causes.length && !openPoints(o.d.db, run.id).some((point) => point.phase === phase.id && point.gate === 'tests')) {
        o.keepOpenPoint(run, { phase: phase.id, gate: 'tests', lines: causes.slice(0, OPEN_POINT_LINES), at: now() });
      }
      // A workflow that ends with its tests (the small one) holds the Review column's look here.
      if (o.finalReview(run, phase, project)) {
        o.requestApproval(run, attempt, phase, o.d.workItems.get(run.workItemId), o.artifact(artifactId), `Review before Done. Testing: ${TEST_OUTCOMES[result]}.`, { finalReview: true });
        return;
      }
      o.setAttempt(attempt.id, { state: 'complete', outcome: TEST_OUTCOMES[result] });
      o.advance(run.id, ACTOR);
      return;
    }
    // The lead owns ordinary prerequisite repair too: keep the command and original check,
    // and hand the actual host evidence back through the same bounded repair path as assertions.
    if (result === 'not_started') {
      o.setAttempt(attempt.id, { state: 'failed', outcome: TEST_OUTCOMES[result] });
      const detail: BlockDetail = { code: 'check_unavailable', check: 'tests', reason: 'not_started', command: commandLine(command!) };
      const changeIndex = testFailureTarget(run, tests?.onFail);
      if (changeIndex === undefined) o.block(run.id, detail);
      else {
        const context = verificationContext({ check: 'tests', outcome: result, runId: run.id, attemptId: attempt.id,
          artifactId, contentHash: hash, report, project, dir: worktree.path });
        backToCode(o, run, changeIndex, { finding: { severity: 'major', location: 'tests', evidence: context.evidence, fix: context.prompt },
          reason: 'test prerequisites unavailable', fixAttempts: isDynamicRun(run) ? DYNAMIC_TEST_FIX_ROUNDS : tests?.fixAttempts, exhausted: () => detail,
          selection: { reopenedByTests: true } });
      }
      return;
    }
    // A check stopped at its time limit failed nothing: there is no failing test for a developer to fix, and running
    // it again would only take the same time. It stops once with what happened, like a check that could not start.
    if (result === 'timed_out') {
      o.setAttempt(attempt.id, { state: 'failed', outcome: TEST_OUTCOMES[result] });
      o.block(run.id, { code: 'check_unavailable', check: 'tests', reason: 'timed_out', command: commandLine(command!), minutes: Math.max(1, Math.round((o.d.testTimeoutMs ?? TEST_TIMEOUT_MS) / 60_000)) });
      return;
    }
    const changeIndex = testFailureTarget(run, tests?.onFail);
    // An unsafe command is an execution configuration gap, not a failing assertion.
    // Preserve the project's coverage and stop once, rather than commissioning suite rewrites.
    if (result === 'unsafe') {
      o.setAttempt(attempt.id, { state: 'failed', outcome: TEST_OUTCOMES[result] });
      // One named database: the person can approve it on the task (resumeForTestDatabase). Anything else keeps the plain reason.
      o.block(run.id, found.kind === 'unsafe' && found.database
        ? { code: 'tests_database', command: commandLine(command!), connection: found.database.connection, database: found.database.database }
        : m.execution_policy_tests_unsafe({ command: commandLine(command!) }));
      return;
    }
    // Failing tests block: go back to a code step with the failure as a finding.
    o.setAttempt(attempt.id, { state: 'failed', outcome: 'tests failed' });
    // A browser the protection would not let start is no fix for the developer: the project's setting is the person's, asked once.
    const browserRefused = blocked?.length && !boardOptions(o.d.db, project.id).desktopApps ? desktopAppRefusals(blocked) : [];
    if (browserRefused.length) {
      o.block(run.id, { code: 'tests_desktop_apps', command: commandLine(argv!), refused: browserRefused });
      return;
    }
    if (changeIndex === undefined) {
      o.block(run.id, { code: 'tests_no_phase' });
      return;
    }
    backToCode(o, run, changeIndex, {
      finding: { severity: 'major', location: 'tests', evidence: report.slice(isDynamicRun(run) ? -DYNAMIC_TEST_OUTPUT_CHARS : -3000), fix: 'Make the test suite pass' },
      reason: 'tests failed',
      fixAttempts: isDynamicRun(run) ? DYNAMIC_TEST_FIX_ROUNDS : tests?.fixAttempts,
      // Refusals of the protection go with the block: the recovery then sees the machine as a possible cause.
      exhausted: (rounds) => {
        // Only the tests' own output, not a typecheck that ran before them.
        const failing = failingLines(checkOutput(report)), tries = o.testFailures(run.workItemId);
        // A refused file or connection can be the cause; the system services every run is refused are not (serviceRefusal).
        const causes = (blocked ?? []).filter((line) => !serviceRefusal(line));
        return { code: 'tests_rounds', rounds, ...(tries > rounds + 1 ? { tries } : {}), ...(failing.length ? { failing } : {}), ...(causes.length ? { blocked: causes } : {}), ...(ownFailure ? { ownFailure } : {}) };
      },
      selection: { reopenedByTests: true, ...(isDynamicRun(run) ? { failingTests: new Set(markedFailures(checkOutput(report))).size } : {}), ...(qualityFailure ? { modelQualityFailure: true } : {}), ...(inherited ? { inheritedTold: true } : {}) },
    });
  });
}

/**
 * In the caller's transaction: the run goes back to the code step at `changeIndex` with the
 * failure as a finding, as a revision round. Past the rounds (the item's review rounds, else the
 * step's fix attempts, else the Board setting) the run blocks with `exhausted`, and a Hub task's
 * run is restarted later. Failing tests, a suite that would reset a database and a try-out that
 * certainly failed come back this way.
 */
export function backToCode(o: Orchestrator, run: Run, changeIndex: number, input: { finding: Finding; reason: string; fixAttempts?: number | null | undefined; exhausted: (rounds: number) => BlockDetail | string; selection: Record<string, unknown>; /** Not a round of its own: the reviewers have not seen the work yet (earlyLook.ts). */ free?: boolean }): void {
  const changePhase = run.phases[changeIndex]!;
  const finalVerification = o.latestAttempt(run.id, run.phases[run.currentPhaseIndex]!)?.selection.finalVerification === true;
  const previous = o.latestAttempt(run.id, changePhase);
  // A send-back that repeats its reason (the same tests, the same proof gap) is a round without progress.
  if (previous) o.recordProgress(run, previous, { openFindings: 1, repeat: Object.keys(input.selection).some((key) => previous.selection[key] === true), kind: 'sendback' });
  const nextNumber = o.nextAttemptNumber(run.id, changePhase);
  const base = Number((previous?.selection.revisionBase as number | undefined) ?? 0) + (input.free ? 1 : 0);
  // As for revision rounds: the item's own review rounds win over the step's, and the step's over the Board setting.
  const maxRevisions = o.d.workItems.get(run.workItemId).runPolicy.reviewRounds ?? input.fixAttempts ?? boardThreshold(o.d.db, run.projectId, 'maxReviewRounds');
  if (!input.free && nextNumber - base > maxRevisions + 1 && !fewerFailing(previous?.selection, input.selection)) {
    const detail = input.exhausted(maxRevisions);
    o.block(run.id, detail);
    // A reason given as text (a suite still unsafe) is not worth the same work again from a restart.
    if (typeof detail !== 'string') o.restartLater(run.id, run.workItemId, blockReason(detail));
    return;
  }
  // The check ended exactly as it did the round before: the last change did not touch what it sees. The developer is
  // told so once; a third identical result ends the rounds, since a fourth run of the same thing proves nothing more.
  const signature = sameResultSignature(input.finding);
  const same = previous?.selection.sendBackSignature === signature;
  if (!input.free && same && previous?.selection.sendBackRepeated === true) {
    const detail = input.exhausted(Math.max(1, nextNumber - base - 2));
    o.block(run.id, detail);
    if (typeof detail !== 'string') o.restartLater(run.id, run.workItemId, blockReason(detail));
    return;
  }
  const finding = same ? { ...input.finding, evidence: `${SAME_RESULT_NOTE}\n\n${input.finding.evidence}` } : input.finding;
  const carriedFindings = previous?.outcome === 'fast gate deferred to testing'
    ? previous.findings.filter((f) => f.location !== input.finding.location)
    : [];
  o.setRun(run.id, { current_phase_index: changeIndex }, 'run.phase_reopened', ACTOR, { phase: changePhase, reason: input.reason });
  o.createAttempt(run.id, changePhase, nextNumber, previous?.leadAgentId ?? null, [...carriedFindings, finding], { ...input.selection, ...(finalVerification ? { finalVerification: true } : {}), revisionBase: base, sendBackSignature: signature, ...(same ? { sendBackRepeated: true } : {}) });
  o.syncWorkItem(run.id, ACTOR);
}

/**
 * The Preview phase: the task's app tried out at the end of the work (tryout.ts, through Open
 * project) and photographed on the screens the lead named. What certainly comes from the change
 * (a start the branch broke, a named screen with a server error while the home page loads) goes
 * back to the code step like failing tests, with the screens it failed on checked again next time;
 * unavailable required verification is reported as a block.
 */
export async function runPreview(o: Orchestrator, run: Run, attempt: Attempt, phase: ResolvedStep, project: Project, item: WorkItem, worktree: Worktree, signal: AbortSignal): Promise<void> {
  if (previewChecksInFlight(o.getAttempt(attempt.id).selection)
    || o.attempts(run.id).some(prior => prior.phase === 'preview' && o.unresolvedPreviewChecks(prior.id))) {
    o.holdRecovery(run.id, attempt.id, []);
    return;
  }
  // Planned without a try-out, the step runs only the lead's checks that need no app (checksWithoutApp); its
  // browser and API checks stay as they were without this step: not kept, not run, blocking nothing.
  const written = o.leadChecks(run.id, project.id, item.id);
  const withoutApp = phase.step.checksWithoutApp === true;
  const lead = written && withoutApp ? { ...written, checks: written.checks.filter((def) => !needsApp(def)) } : written;
  if (withoutApp && !lead?.checks.length) {
    transaction(o.d.db, () => {
      // Nothing to run holds at every revision: the step is not reopened as stale (advance).
      const revision = o.verificationRevision(run.id);
      if (revision) o.mergeSelection(attempt.id, (selection) => ({ ...selection, checkedRevision: revision }));
      o.setAttempt(attempt.id, { state: 'complete', outcome: 'no Roadmap check that runs without the app' });
      o.advance(run.id, ACTOR);
    });
    return;
  }
  o.setAttempt(attempt.id, { state: 'executing' });
  const { revision, checkedCommit } = await o.prepareVerificationRevision(run, attempt, worktree);
  const sourceBefore = await git(worktree.path, [...noHooksConfig(o.d.config.home), 'diff', '--no-ext-diff', '--no-textconv', '--binary', checkedCommit, '--']);
  if (sourceBefore.truncated || sourceBefore.stdout !== '') {
    transaction(o.d.db, () => {
      o.d.workItems.invalidateRunEvidence(run.workItemId, run.id, attempt.id, ACTOR);
      o.setAttempt(attempt.id, { state: 'failed', outcome: m.execution_policy_verification_source_changed() });
      o.block(run.id, { code: 'verification_source_changed' });
    });
    return;
  }
  // The Roadmap checks the change wrote are kept with the task, so they run again after the merge.
  const saved = lead?.checks.length ? o.d.roadmapEvidence!.saveChecks(project.id, lead.checks, lead.by, item.id, { criterionVersions: lead.criterionVersions, runId: run.id, commit: await gitText(worktree.path, ['rev-parse', 'HEAD']) }) : [];
  if (signal.aborted) throw new AbortedError();
  // API writes, browser interactions/login and arbitrary named tests can change external state.
  // Mark them before dispatch, even though these checks do not have an executions row.
  const reused = o.reusablePreviewChecks(run, attempt, checkedCommit, saved);
  const pendingChecks = saved.filter(check => !reused.has(check.id));
  const mutating = pendingChecks.filter(({ definition }) => !repeatableCheck(definition) && (definition.kind !== 'api'
    || definition.login || definition.requests.some((request) => request.method.toUpperCase() !== 'GET')));
  if (o.wouldRepeatPreviewEffect(run, attempt, mutating.filter(check => !o.d.tryout?.usesProjectVerification(check.definition)).map(check => check.definition))) {
    // The fence stopped this attempt before any check ran: it is no prior effect for the next one to fear.
    o.mergeSelection(attempt.id, (selection) => ({ ...selection, notDispatched: true, roadmapChecksNotDispatched: true }));
    o.setAttempt(attempt.id, { state: 'failed', outcome: m.execution_policy_verification_repeat_effect() });
    o.block(run.id, { code: 'verification_replay_blocked' });
    return;
  }
  if (mutating.length) o.mergeSelection(attempt.id, (selection) => ({ ...selection, roadmapChecksInFlight: mutating.map((check) => check.id) }));
  try {
    const seen = takeLook(o, run.id, checkedCommit);
    const { taken, verdict } = seen && !pendingChecks.length ? seen : await capturePreview(o, project, worktree, item, leadScreens(o, run.id), signal, sentBackScreens(o, run.id), pendingChecks.map((check) => check.definition));
    if (reused.size && !taken.summary.skipped) {
      const fresh = new Map(pendingChecks.map((check, index) => [check.id, taken.checks[index]]));
      taken.checks = saved.flatMap(check => reused.get(check.id) ?? fresh.get(check.id) ?? []);
      taken.report += '\n\n' + [...new Set([...reused.values()].map(check => m.execution_policy_verification_reused({ artifact: check.reusedFrom!.artifactId })))].join('\n');
    }
    const sourceAfter = await git(worktree.path, [...noHooksConfig(o.d.config.home), 'diff', '--no-ext-diff', '--no-textconv', '--binary', checkedCommit, '--']);
    const sourceChanged = sourceBefore.truncated || sourceAfter.truncated || sourceBefore.stdout !== sourceAfter.stdout;
    const outcome = previewOutcome(taken.summary);
    const gate = item.approvalPhases.includes(phase.id) || ((project.settings.approvalPhases as string[] | undefined) ?? []).includes(phase.id);
    // Screens that loaded are held against the accepted design before anyone approves or builds on them.
    // The look before the reviews may have held these very screens against it already (earlyLook.ts).
    const fidelity = sourceChanged || (verdict && verdict.kind !== 'shown') ? null
      : comparedBeforeReview(o, run.id, checkedCommit) ?? await checkDesignFidelity(o, run, attempt, phase, item, worktree, taken.stored, signal);
    if (fidelity) taken.report += `\n\n${fidelity.report}`;
    transaction(o.d.db, () => {
      const artifact = recordPreview(o, run, attempt.id, item, taken, 'end', verdict);
      if (sourceChanged) o.d.workItems.invalidateRunEvidence(item.id, run.id, attempt.id, ACTOR);
      else o.mergeSelection(attempt.id, selection => ({ ...selection, checkedRevision: revision }));
      o.setAttempt(attempt.id, { artifact_id: artifact.id });
      const failedChecks = sourceChanged ? [] : recordChecks(o, project.id, item.id, artifact.id, taken.checks, saved);
      if (saved.length) {
        // A failed POST/click can be a lost response. A completed project-verification process,
        // however, carries the same known failure as the standard test phase and returns to its lead.
        const settled = saved.flatMap((check) => {
          // capturePreview's skipped result returns before dispatch (for example, Preview was
          // disabled after the run chose its phases). No check result is expected in that case.
          if (taken.summary.skipped) return [{ checkId: check.id, result: 'not_run', artifactId: artifact.id }];
          const result = taken.checks[saved.indexOf(check)];
          return result && JSON.stringify(result.def) === JSON.stringify(check.definition)
            && (result.outcome.result === 'passed' || result.outcome.result === 'not_run'
              || !mutating.includes(check)
              || (o.d.tryout?.usesProjectVerification(check.definition) && completedProjectCheck(result.outcome)))
            ? [{ checkId: check.id, result: result.outcome.result, artifactId: artifact.id,
              ...(result.outcome.execution ? { execution: result.outcome.execution } : {}), ...(result.reusedFrom ? { reusedFrom: result.reusedFrom } : {}) }] : [];
        });
        const pending = mutating.filter((check) => !settled.some((result) => result.checkId === check.id)).map((check) => check.id);
        // The evidence, pictures, settled marker and phase transition commit atomically.
        o.mergeSelection(attempt.id, (selection) => ({ ...selection, roadmapChecksInFlight: pending, roadmapCheckResults: settled }));
        if (pending.length) {
          o.holdRecovery(run.id, attempt.id, []);
          return;
        }
      }
      if (sourceChanged) {
        o.setAttempt(attempt.id, { state: 'failed', outcome: m.execution_policy_verification_source_changed() });
        o.block(run.id, { code: 'verification_source_changed' });
        return;
      }
      const unavailableCheck = saved.find((check, index) => {
        const result = taken.checks[index];
        return !result || JSON.stringify(result.def) !== JSON.stringify(check.definition) || result.outcome.result === 'not_run';
      });
      const completePreview = previewCompletionSatisfied({ screensRequired: taken.screensRequired ?? !withoutApp, runId: run.id, artifactId: artifact.id,
        summary: taken.summary, attachments: o.d.attachments?.forOwner('preview', artifact.id).length ?? 0, ...(verdict ? { verdict: verdict.kind } : {}),
        expectedCheckIds: saved.map(check => check.id),
        checks: saved.flatMap((check, index) => {
          const result = taken.checks[index];
          return result && JSON.stringify(result.def) === JSON.stringify(check.definition)
            ? [{ checkId: check.id, kind: check.definition.kind, sourceRunId: check.sourceRunId ?? null,
              artifactId: artifact.id, result: result.outcome.result, ...(result.outcome.execution ? { execution: result.outcome.execution } : {}) }] : [];
        }),
      });
      const unavailablePreview = verdict?.kind === 'not_started' ? verdict.reason
        : verdict?.kind === 'app_failing' ? verdict.detail
          : !taken.summary.skipped ? taken.summary.error || (taken.summary.failed > 0 && verdict?.kind !== 'sent_back' ? outcome : null)
            || (!completePreview && !failedChecks.length && verdict?.kind !== 'sent_back' && !unavailableCheck ? outcome : null)
            : item.acceptanceChecks?.some(checks => checks?.some(check => check.kind === 'preview')) ? outcome : null;
      if (unavailablePreview || unavailableCheck) {
        const reason = unavailablePreview || taken.checks[saved.indexOf(unavailableCheck!)]?.outcome.reason || outcome;
        o.setAttempt(attempt.id, { state: 'failed', outcome });
        const detail: BlockDetail = { code: 'verification_failed', check: unavailablePreview ? 'preview' : 'roadmap',
          outcome: verdict?.kind === 'app_failing' || taken.summary.failed > 0 ? 'failed' : 'unavailable', reason, artifactId: artifact.id };
        const changeIndex = latestCodeStep(run.phases, run.currentPhaseIndex);
        if (changeIndex === undefined) o.block(run.id, detail);
        else {
          const context = verificationContext({ check: detail.check, outcome: detail.outcome, runId: run.id, attemptId: attempt.id,
            artifactId: artifact.id, contentHash: artifact.contentHash, report: artifact.content, project, dir: worktree.path });
          backToCode(o, run, changeIndex, { finding: { severity: 'major', location: detail.check, evidence: context.evidence, fix: context.prompt },
            reason: 'required verification unavailable', exhausted: () => detail, selection: { reopenedByTryout: true } });
        }
        return;
      }
      const changeIndex = verdict?.kind === 'sent_back' || failedChecks.length ? latestCodeStep(run.phases, run.currentPhaseIndex) : undefined;
      if (verdict?.kind === 'sent_back' && changeIndex !== undefined) {
        // Nothing to approve: the work goes back, and the screens it failed on are checked again next time.
        o.setAttempt(attempt.id, {
          state: 'failed',
          outcome: verdict.cause === 'start' ? 'sent back: the app did not start' : verdict.layout ? 'sent back: a screen breaks its layout' : verdict.content ? 'sent back: a screen does not show what it should' : 'sent back: a screen answers with an error',
          selection: JSON.stringify({ ...o.getAttempt(attempt.id).selection, sentBackScreens: verdict.screens }),
        });
        backToCode(o, run, changeIndex, {
          finding: tryoutFinding(verdict),
          reason: 'try-out failed',
          exhausted: (rounds) => ({ code: 'tryout_rounds', rounds }),
          selection: { reopenedByTryout: true },
        });
        return;
      }
      if (failedChecks.length && changeIndex !== undefined) {
        // A Roadmap check of a criterion this change should meet failed on the running app: back to the developer.
        o.setAttempt(attempt.id, { state: 'failed', outcome: 'sent back: a Roadmap check failed' });
        backToCode(o, run, changeIndex, {
          finding: { severity: 'major', location: 'roadmap check', evidence: failedChecks.join('\n\n').slice(-3000), fix: 'Make the change meet these Roadmap criteria on the running app; if a check itself is wrong (a label or a path that is not on the page), correct the check' },
          reason: 'roadmap check failed',
          exhausted: (rounds) => ({ code: 'tryout_rounds', rounds }),
          selection: { reopenedByTryout: true },
        });
        return;
      }
      const fidelityIndex = fidelity?.deviations.length ? latestCodeStep(run.phases, run.currentPhaseIndex) : undefined;
      if (fidelity?.deviations.length && fidelityIndex !== undefined) {
        o.setAttempt(attempt.id, { state: 'failed', outcome: 'sent back: the screens differ from the accepted design' });
        backToCode(o, run, fidelityIndex, {
          finding: deviationFinding(fidelity.deviations),
          reason: 'design deviation',
          exhausted: (rounds) => ({ code: 'tryout_rounds', rounds }),
          selection: { reopenedByTryout: true },
        });
        return;
      }
      // An approval gate on Preview: the person looks at the pictures before the run goes on.
      if (gate && taken.summary.shots) {
        o.setAttempt(attempt.id, { outcome });
        o.requestApproval(run, attempt, phase, item, artifact, `Screenshots of the change: ${outcome}.`);
        return;
      }
      o.setAttempt(attempt.id, { state: 'complete', outcome });
      o.advance(run.id, ACTOR);
    });
  } catch (error) {
    // Keep the marker across abort, timeout, failed screenshot storage or failed persistence.
    // A pause/cancellation stays a pause/cancellation; recovery fences its later continuation.
    if (mutating.length) {
      if (!o.stopped && o.d.db.isOpen && previewChecksInFlight(o.getAttempt(attempt.id).selection)) {
        o.mergeSelection(attempt.id, (selection) => ({ ...selection, recoveryRequired: true, recoveryAccepted: undefined }));
        if (o.getRun(run.id).state === 'active') o.holdRecovery(run.id, attempt.id, []);
      }
      throw new AbortedError();
    }
    throw error;
  }
}

/** What a try-out that sent the work back gives the developer to fix. */
export function tryoutFinding(verdict: Extract<TryoutVerdict, { kind: 'sent_back' }>): Finding {
  return { severity: 'major', location: 'preview', evidence: verdict.evidence.slice(-3000), fix: verdict.cause === 'start' ? 'Make the app start with this change' : verdict.layout ? 'Fix the layout problems the try-out measured on these screens' : verdict.screens.length ? 'Make these screens load without a server error or an uncaught error' : 'Make these pages show the screens you named, or correct the screen list' };
}

/** Whether a run of the project gets the Preview phase: a try-out (tryout.ts), else today's runner. */
export function previewable(o: Orchestrator, project: Project, cwd = project.repoPath): boolean {
  return o.d.tryout ? o.d.tryout.planFor(project, cwd) !== null : Boolean(o.d.previews?.settingsFor(project));
}

/**
 * A project with no try-out still gets the Preview step for work that serves Roadmap criteria: there the
 * lead's checks that need no app (test, command) run in the worktree, so a CLI, a library or a data
 * pipeline can prove its criteria. Nothing is started or photographed.
 */
export function checksWithoutApp(o: Orchestrator, project: Project, workItemId: string): boolean {
  return Boolean(o.d.tryout && o.d.roadmap && o.d.roadmapEvidence) && servedParts(o.d.roadmap!, project.id, workItemId).length > 0;
}

/** Whether the run's Preview step tries the app out and photographs it, not only runs the checks that need no app. */
export function triesOut(o: Orchestrator, run: Run): boolean {
  return run.phases.includes('preview') && run.steps?.preview?.checksWithoutApp !== true;
}

/**
 * Tries the change out and photographs it. `named` null: the project's preview pages; `carried`:
 * screens an earlier try-out of the run sent back, checked again even when the lead no longer
 * names them. The verdict is null for today's runner without a try-out service.
 */
export async function capturePreview(o: Orchestrator, project: Project, worktree: Worktree, item: WorkItem, named: Screen[] | null, signal: AbortSignal, carried: Screen[] = [], checks: CheckDef[] = []): Promise<{ taken: TakenPreview; verdict: TryoutVerdict | null }> {
  const previews = o.d.previews;
  const summary = { shots: 0, failed: 0, error: null as string | null, skipped: true };
  const tryout = o.d.tryout;
  const plan = tryout?.planFor(project, worktree.path) ?? null;
  const settings = tryout ? null : previews?.settingsFor(project) ?? null;
  if (!previews || (!plan && !settings)) {
    // Nothing to start or photograph: the checks that need no app still run (runPreview passes only those).
    if (tryout && checks.length && !checks.some(needsApp)) {
      const ran = await tryout.runWithoutApp({ cwd: worktree.path, checks, signal, projectKeys: o.d.projectKeys?.environment(project.id) ?? {} });
      if (signal.aborted) throw new AbortedError();
      return { taken: { report: ran.report, stored: [], summary: { ...summary, skipped: false }, screensRequired: false, checks: await storeCheckPictures(o, project.id, ran.checks) }, verdict: null };
    }
    const off = !previews?.enabled() ? 'the System settings' : project.settings.preview === false || project.settings.preview === null ? "the project's settings" : null;
    const error = off ? `they are turned off in ${off}` : `no usable start command or ${RECIPE_FILE} was found`;
    const report = off ? `No screenshots were taken: they are turned off in ${off}. Only a person can turn them on.`
      : `No screenshots were taken: Orqestria found nothing to start in this task's folder (no usable start command and no valid ${RECIPE_FILE}). Screenshots are not turned off. To have them taken, add a ${RECIPE_FILE} that serves what this change built; pages without a server of their own need a service that serves their folder.`;
    return { taken: { report, stored: [], summary: { ...summary, error }, checks: [] }, verdict: null };
  }
  const asNamed = named !== null || carried.length > 0;
  const defaults = plan?.via === 'launch' ? plan.paths.map((path): Screen => ({ path, title: path === '/' ? 'Home page' : path, click: [], waitFor: null })) : defaultScreens(plan?.via === 'runner' ? plan.settings : settings!);
  const screens = asNamed ? screensToCheck(named ?? [], carried) : defaults;
  if (!screens.length && !(tryout && checks.length)) return { taken: { report: 'The lead named no screen this change shows on, so no screenshots were taken.', stored: [], summary, checks: [] }, verdict: null };
  let shots: Shot[];
  let report: string;
  let error: string | null = null;
  let verdict: TryoutVerdict | null = null;
  let ran: CheckResult[] = [];
  const keys = o.d.projectKeys?.environment(project.id) ?? {};
  const keyed = Object.keys(keys).length ? { projectKeys: keys } : {};
  try {
    if (tryout) {
      const result = await tryout.run({ project, workItemId: item.id, cwd: worktree.path, screens, named: asNamed, signal, ...(checks.length ? { checks } : {}), ...keyed });
      ran = result.checks ?? [];
      shots = result.shots;
      report = result.report;
      verdict = result.verdict;
      if (verdict.kind === 'not_started') error = verdict.reason;
    } else {
      const outcome = await previews.run({ settings: settings!, cwd: worktree.path, repoPath: project.repoPath, screens, signal, ...keyed });
      shots = outcome.shots;
      error = outcome.error;
      report = previewReport({ settings: settings!, outcome, screensFrom: asNamed ? 'lead' : 'defaults' });
    }
  } catch (caught) {
    if (isAbort(caught) || signal.aborted) throw new AbortedError();
    throw caught;
  }
  if (signal.aborted) throw new AbortedError();
  const stored = await previews.store(project.id, shots, ACTOR);
  const checked = await storeCheckPictures(o, project.id, ran);
  if (signal.aborted) throw new AbortedError();
  return { taken: { report, stored, screensRequired: screens.length > 0, summary: { shots: stored.length + checked.reduce((count, check) => count + check.pictures.length, 0), failed: shots.filter((s) => !s.png || s.error).length, error, skipped: false }, checks: checked }, verdict };
}

/** The pictures of the Roadmap checks as files (the Preview's report keeps them). */
async function storeCheckPictures(o: Orchestrator, projectId: string, results: CheckResult[]): Promise<TakenPreview['checks']> {
  const out: TakenPreview['checks'] = [];
  for (const [i, result] of results.entries()) {
    const pictures: string[] = [];
    for (const picture of result.outcome.pictures) {
      if (!o.d.attachments) break;
      const name = `Roadmap check ${i + 1} - ${picture.caption.replace(/[/\\]/g, '-').slice(0, 80)}.png`;
      pictures.push((await o.d.attachments.upload(projectId, { name, mime: 'image/png', bytes: picture.png }, ACTOR)).id);
    }
    out.push({ ...result, pictures });
  }
  return out;
}

/**
 * In the caller's transaction: each Roadmap check that ran becomes a verification of the task's
 * branch, waiting for the merge (design C22); its pictures go with the Preview's report. Returns a
 * paragraph per failed check, for the developer.
 */
function recordChecks(o: Orchestrator, projectId: string, workItemId: string, artifactId: string, checks: TakenPreview['checks'], saved: Array<{ id: string; criterionId: string; definition: CheckDef }>): string[] {
  const evidence = o.d.roadmapEvidence;
  if (!evidence || !checks.length) return [];
  const pictures = checks.flatMap((c) => c.pictures);
  if (pictures.length) o.d.attachments?.link(pictures, 'preview', artifactId);
  const texts = new Map((o.d.roadmap?.criteria(projectId) ?? []).map((c) => [c.id, c.text]));
  const failed: string[] = [];
  const remaining = [...saved];
  for (const { def, outcome, pictures: ids, reusedFrom } of checks) {
    const index = remaining.findIndex((check) => JSON.stringify(check.definition) === JSON.stringify(def));
    if (index < 0) continue;
    const [check] = remaining.splice(index, 1);
    if (outcome.result === 'not_run') continue;
    if (!check) continue;
    evidence.record(projectId, {
      criterionId: def.criterionId, checkId: check.id, kind: def.kind, result: outcome.result, stage: 'branch',
      evidence: { log: outcome.log, pictures: ids, failedStep: outcome.failedStep, reason: outcome.reason, commit: null, workItemId, ...(outcome.execution ? { execution: outcome.execution } : {}), ...(reusedFrom ? { reusedFrom } : {}) }, by: ACTOR,
    });
    if (outcome.result === 'failed') {
      failed.push([`Roadmap criterion "${texts.get(def.criterionId) ?? def.criterionId}" (${def.kind} check): step ${(outcome.failedStep ?? 0) + 1} failed: ${outcome.reason ?? ''}`, ...outcome.log.slice(-8)].join('\n'));
    }
  }
  return failed;
}

/**
 * Every screen the developer names now (a path may be named once for each state), and the sent-back ones it no longer
 * does. The newest declaration of a screen wins: the one that was sent back may be what was corrected.
 */
export function screensToCheck(named: Screen[], carried: Screen[]): Screen[] {
  const key = (screen: Screen) => `${screen.path} ${screen.state ?? 'success'}`;
  const now = new Set(named.map(key));
  return [...named, ...new Map(carried.filter((screen) => !now.has(key(screen))).map((screen) => [key(screen), screen])).values()];
}

/** The screens earlier try-outs of the run sent back. */
export function sentBackScreens(o: Orchestrator, runId: string): Screen[] {
  const rows = o.d.db.prepare("SELECT selection FROM phase_attempts WHERE run_id = ? ORDER BY rowid").all(runId) as Array<{ selection: string | null }>;
  return rows.flatMap((row) => {
    const screens = row.selection ? (JSON.parse(row.selection) as { sentBackScreens?: Screen[] }).sentBackScreens : undefined;
    return Array.isArray(screens) ? screens : [];
  });
}

export function recordPreview(o: Orchestrator, run: Run, attemptId: string, item: WorkItem, taken: TakenPreview, moment: 'end' | 'decision' | 'early', verdict: TryoutVerdict | null = null): Artifact {
  const artifact: Artifact = { id: randomUUID(), kind: 'test_report', content: taken.report, contentHash: createHash('sha256').update(taken.report).digest('hex'), commitSha: null };
  o.d.db.prepare('INSERT INTO artifacts (id, project_id, run_id, phase, kind, content, content_hash, commit_sha, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)')
    .run(artifact.id, run.projectId, run.id, 'preview', artifact.kind, artifact.content, artifact.contentHash, now());
  if (taken.stored.length) o.d.previews!.record({ artifactId: artifact.id, workItemId: item.id, stored: taken.stored }, ACTOR);
  // What the try-out found: the timeline's line and the Hub's note read it (a decision's pictures send nothing back).
  const found = verdict && moment !== 'decision' ? {
    verdict: verdict.kind,
    ...(verdict.kind === 'sent_back' ? { cause: verdict.cause, screen: verdict.screen ?? null, status: verdict.status ?? null, step: verdict.step ?? null, ...(verdict.layout ? { layout: true } : {}), ...(verdict.content ? { content: true } : {}) } : {}),
  } : {};
  o.emit(run.id, 'preview.finished', { attemptId, workItemId: run.workItemId, phase: 'preview', artifactId: artifact.id, moment, ...taken.summary,
    ...(taken.screensRequired !== undefined ? { screensRequired: taken.screensRequired } : {}), ...found });
  // Pictures of screens that loaded prove the work (workflow/evidence.ts); a try-out that found an error, sent the work back or took no picture proves nothing.
  const { summary } = taken;
  if (moment !== 'early' && !summary.skipped && !summary.error && summary.shots >= 1 && summary.failed === 0 && (!verdict || verdict.kind === 'shown')) {
    o.d.workItems.addEvidence(item.id, [{ kind: 'preview', criterion: null, ref: artifact.id, runId: run.id, by: ACTOR }], ACTOR);
  }
  return artifact;
}

/** Older verification failures retained the failed attempt and report but no typed block. Route
 * their repair by that exact observation, never by the wording of the block or a prior preview. */
export function legacyVerificationFailure(o: Orchestrator, run: Run): boolean {
  if (run.blockedDetail || run.phases[run.currentPhaseIndex] !== 'preview') return false;
  const attempt = o.latestAttempt(run.id, 'preview');
  if (!attempt || attempt.state !== 'failed' || !attempt.artifactId || uncertainOpen(attempt.selection) || o.unresolvedPreviewChecks(attempt.id)) return false;
  return o.d.events.matching(run.projectId, 'preview.finished', 'attemptId', attempt.id)
    .some(event => event.payload.workItemId === run.workItemId
      && event.payload.artifactId === attempt.artifactId && event.payload.moment === 'end');
}

/** The screens the run's latest change named, from its newest attempt that named any (null: none). */
export function leadScreens(o: Orchestrator, runId: string): Screen[] | null {
  const run = o.getRun(runId);
  const change = run.phases.slice(0, run.phases.indexOf('preview')).filter(changesCode).pop();
  if (!change) return null;
  const attempts = o.d.db.prepare('SELECT id FROM phase_attempts WHERE run_id = ? AND phase = ? ORDER BY attempt DESC').all(runId, change) as Array<{ id: string }>;
  for (const { id } of attempts) {
    const screens = parseScreens(o.leadAnswer(id) ?? '');
    if (screens) return screens;
  }
  return null;
}
