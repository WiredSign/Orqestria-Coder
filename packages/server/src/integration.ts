/**
 * Integration of a finished task branch into the project's default branch (MASTER-PRD "Parallel
 * execution and handoff": integration serialized, conflict handling and combined regression tests
 * mandatory).
 *
 * Safety model:
 * - Integration is never started by an agent: a person starts it, or the runtime after a completed
 *   run (`automatic`). An automatic merge that no check verifies goes ahead only when it combines
 *   no code the task never saw with code of its own; otherwise it is left to a person.
 * - The merge happens in a separate integration worktree (detached at the default branch tip),
 *   never in the user's checkout. Conflicts abort there and are reported.
 * - The project's test command runs on the merge result before anything else changes.
 * - The default branch is then moved forward only when it is safe:
 *   - if no worktree has it checked out: a compare-and-swap ref update;
 *   - if the user's checkout has it checked out: a fast-forward in that checkout, only when its
 *     tracked files are clean and it still points at the commit the merge was built on;
 *   - otherwise nothing changes, and the merge result is kept on a branch for the user.
 * - Repository hooks are disabled for runtime-made merges. Nothing is force-pushed or deleted.
 * - A completed integration writes the development log into the Knowledge Base (devlog.ts). The
 *   log never fails or undoes the integration: a failed write is a `knowledge.devlog_failed` event.
 */
import { createHash, randomUUID } from 'node:crypto';
import { lstat, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { runProcess, samePath } from '@orqestria/providers';
import type { RuntimeConfig } from './config.ts';
import { roadmapTaskFingerprint } from './roadmap/agentMcp.ts';
import { now, transaction, type Db } from './db.ts';
import type { DevelopmentLog } from './devlog.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import { ProviderProbeRunner } from './execution/providerProbe.ts';
import { git, gitText, noHooksConfig, parseStatus, parseWorktreeList, safeCommitConfig } from './git.ts';
import { containsDatabase } from './launch/workspace.ts';
import type { KeyedMutex } from './locks.ts';
import type { ProjectRegistry } from './projects.ts';
import type { BranchMove } from './runGuard.ts';
import type { testDatabaseAccess } from './launch/programs.ts';
import { boardOptions } from './boardSettings.ts';
import { applyItemRefSteps } from './refSteps.ts';
import { projectBrowserTestRoute, type ProjectBrowserTestRoute } from './workflow/browserTestRoute.ts';
import { CHECK_TIME_LIMIT_MS, commandLine, proseOnly, selectTestCommand, testEnv, withoutTestDatabase, withTestDatabase, type TestDatabase, type TestsResult } from './testCommand.ts';
import { placePackages, placeProvenOutputs } from './testPackages.ts';
import { BASE_REPAIR_MARKER, BaseChecks } from './baseCheck.ts';
import { markedFailures } from './blockReasons.ts';
import type { WorkItemStore } from './workItems.ts';
import { commitIdentity } from './commitIdentity.ts';
import type { WorktreeManager } from './worktrees.ts';

export type IntegrationState = 'completed' | 'conflict' | 'tests_failed' | 'checkout_dirty' | 'nothing_to_integrate';

export interface Integration {
  id: string;
  projectId: string;
  workItemId: string;
  state: IntegrationState;
  targetBranch: string;
  baseSha: string;
  branchSha: string;
  mergeSha: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export class IntegrationService {
  private readonly runProgram: ProviderProbeRunner['runProgram'];
  private readonly baseChecks: BaseChecks;
  private readonly d: {
    enabled?: () => boolean;
    db: Db;
    events: EventStore;
    config: RuntimeConfig;
    projects: ProjectRegistry;
    workItems: WorkItemStore;
    worktrees: WorktreeManager;
    locks: KeyedMutex;
    testTimeoutMs?: number;
    runProgram?: ProviderProbeRunner['runProgram'];
    /** What a test run is started with to reach the database a person approved for the tests (launch/programs.ts `testDatabaseAccess`); null when it cannot be given that. Absent: such a suite is not run. */
    testDatabaseAccess?: (projectId: string, database: TestDatabase) => ReturnType<typeof testDatabaseAccess>;
    /** Writes the development log of a completed integration; none, no log. */
    devlog?: Pick<DevelopmentLog, 'write'>;
    /** Told of a completed merge, after it (the Roadmap reruns the task's checks on the merged code). */
    afterMerge?: (integration: Integration) => void | Promise<void>;
    /**
     * Told before the runtime moves a branch, so the run guard (runGuard.ts) does not count
     * Orqestria's own move; the function it returns is told whether the move happened.
     */
    announceMove?: (move: BranchMove) => (moved: boolean) => void;
  };

  constructor(deps: IntegrationService['d']) {
    this.d = deps;
    this.runProgram = deps.runProgram ?? new ProviderProbeRunner({ ...deps.config, runtimePort: deps.config.port }).runProgram;
    this.baseChecks = new BaseChecks({ worktreeRoot: deps.config.worktreeRoot, home: deps.config.home, timeoutMs: deps.testTimeoutMs ?? CHECK_TIME_LIMIT_MS,
      runProgram: (binary, args, options) => this.runProgram(binary, args, options) });
  }

  /** The latest run of the work item had an independent review stand in for its test check (runRecovery.ts RecoveryState.standIn). */
  private stoodIn(workItemId: string): boolean {
    const row = this.d.db.prepare("SELECT json_extract(recovery_state, '$.standIn') AS standIn FROM runs WHERE work_item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(workItemId) as { standIn: string | null } | undefined;
    return Boolean(row?.standIn);
  }

  list(workItemId: string): Integration[] {
    return (this.d.db.prepare('SELECT * FROM integrations WHERE work_item_id = ? ORDER BY created_at, rowid').all(workItemId) as unknown as IntegrationRow[]).map(toIntegration);
  }

  /** Audit by default; opt-in enforcement uses only durable host evidence, never agent prose. */
  private sourceVerification(projectId: string, workItemId: string, sourceCommit: string, actor: string) {
    const item = this.d.workItems.get(workItemId);
    const taskFingerprint = roadmapTaskFingerprint(item);
    const run = this.d.db.prepare('SELECT id, state FROM runs WHERE work_item_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(workItemId) as { id: string; state: string } | undefined;
    const artifact = run && this.d.db.prepare(`SELECT a.id, a.commit_sha, a.content_hash, p.id AS attempt_id, p.state, p.lead_agent_id, p.selection
      FROM artifacts a JOIN phase_attempts p ON p.artifact_id=a.id WHERE a.run_id=? AND a.kind='change'
      ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1`).get(run.id) as {
        id: string; commit_sha: string; content_hash: string; attempt_id: string; state: string; lead_agent_id: string; selection: string;
      } | undefined;
    const selection = artifact ? JSON.parse(artifact.selection) as { requiredReviewers?: number; roadmapTaskFingerprint?: string } : undefined;
    const required = selection?.requiredReviewers;
    const reviews = artifact ? this.d.db.prepare("SELECT id FROM reviews WHERE attempt_id=? AND artifact_hash=? AND verdict='approved' AND reviewer_agent_id<>? ORDER BY id")
      .all(artifact.attempt_id, artifact.content_hash, artifact.lead_agent_id) as Array<{ id: string }> : [];
    const reason = item.state !== 'done' || !run || run.state !== 'completed' || !artifact || !['approved', 'complete'].includes(artifact.state) || typeof required !== 'number'
      ? 'missing_evidence' : artifact.commit_sha !== sourceCommit ? 'source_changed'
        : selection?.roadmapTaskFingerprint !== taskFingerprint ? 'scope_changed' : reviews.length < required ? 'review_missing' : null;
    const verification = { version: 1, sourceCommit, runId: run?.id ?? null, attemptId: artifact?.attempt_id ?? null,
      artifactId: artifact?.id ?? null, artifactHash: artifact?.content_hash ?? null, taskFingerprint, reviewIds: reviews.map(r => r.id), requiredReviewers: required ?? null, reason };
    const enforce = this.d.projects.get(projectId).settings.integrationVerification === 'enforce';
    this.d.events.append({ projectId, type: 'integration.source_audited', actor, payload: { workItemId, mode: enforce ? 'enforce' : 'audit', ...verification } });
    if (reason && enforce) throw new DomainError('conflict', m.srv_core_integration_source_unverified(), { reason: 'integration_source_unverified', verification });
    return verification;
  }

  /** Resume settled verification: promote its exact merge, or check a genuinely new target once. */
  async resumeVerified(workItemId: string, integrationId: string, actor: string, options: {
    targetBranch: string; testScope?: 'all' | 'affected'; current: () => boolean;
  }): Promise<Integration | null> {
    const item = this.d.workItems.get(workItemId);
    let changedTarget: string | undefined;
    const resumed = await this.d.locks.run(item.projectId, async () => {
      const current = () => this.d.enabled?.() !== false && options.current()
        && this.list(workItemId).at(-1)?.id === integrationId;
      if (!current()) return null;
      const receipt = this.list(workItemId).at(-1)!;
      if (!['tests_failed', 'checkout_dirty'].includes(receipt.state) || receipt.targetBranch !== options.targetBranch || !receipt.mergeSha) return null;
      const tests = receipt.details.tests as { result?: string; command?: string[]; scope?: 'all' | 'affected'; fallback?: boolean; database?: TestDatabase } | undefined;
      if (tests?.result !== 'passed' || !Array.isArray(tests.command) || !tests.command.length
        || receipt.details.timedOut === true || receipt.details.cancelled === true) return null;
      const project = this.d.projects.get(item.projectId);
      const worktree = this.d.worktrees.forWorkItem(workItemId);
      const run = this.d.db.prepare('SELECT id, state, updated_at FROM runs WHERE work_item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
        .get(workItemId) as { id: string; state: string; updated_at: string } | undefined;
      const artifact = run && this.d.db.prepare("SELECT commit_sha FROM artifacts WHERE run_id = ? AND kind = 'change' AND commit_sha IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1")
        .get(run.id) as { commit_sha: string } | undefined;
      if (this.d.workItems.get(workItemId).state !== 'done' || !run || run.state !== 'completed' || run.updated_at > receipt.createdAt
        || artifact?.commit_sha !== receipt.branchSha || !worktree || worktree.status !== 'active') return null;
      this.d.workItems.requireNamedReviews(this.d.workItems.get(workItemId));
      const status = await this.d.worktrees.status(worktree.id);
      if (!status.exists || status.changes.length || status.head !== receipt.branchSha) return null;
      const target = await gitText(project.repoPath, ['rev-parse', '--verify', `refs/heads/${receipt.targetBranch}^{commit}`]);
      const ancestor = async (from: string, to: string) => (await git(project.repoPath, ['merge-base', '--is-ancestor', from, to], { allowFailure: true })).exitCode === 0;
      const claimId = typeof receipt.details.resumesIntegrationId === 'string' ? receipt.details.resumesIntegrationId : receipt.id;
      const claimed = this.d.events.matching(project.id, 'integration.promotion_requested', 'integrationId', claimId).length > 0;
      // The accepted branch may already be contained in another leaf's verified merge.
      // This is the same no-program bookkeeping as integrate's unmerged===0 branch.
      if (await ancestor(receipt.branchSha, target)) {
        if (!current()) return null;
        if (claimed && await ancestor(receipt.mergeSha, target)) {
          if (!current()) return null;
          return this.completeVerified(project.id, item.id, receipt.targetBranch, receipt.baseSha, receipt.branchSha, receipt.mergeSha,
            { ...receipt.details, resumesIntegrationId: claimId, method: 'reconciled verified promotion' }, tests.command, actor);
        }
        return this.record(project.id, item.id, 'nothing_to_integrate', receipt.targetBranch, target, receipt.branchSha, null, { resumesIntegrationId: integrationId }, actor);
      }
      if (!await ancestor(receipt.baseSha, receipt.mergeSha) || !await ancestor(receipt.branchSha, receipt.mergeSha)) return null;
      const selected = selectTestCommand(project.settings, worktree.path, options.testScope);
      if (selected.resolution.kind !== 'command' || JSON.stringify(selected.resolution.argv) !== JSON.stringify(tests.command)
        || selected.scope !== tests.scope || selected.fallback !== tests.fallback
        || JSON.stringify(selected.resolution.database ?? null) !== JSON.stringify(tests.database ?? null)) return null;
      if (target !== receipt.baseSha) {
        // A newer target is a different combination. Its old passing receipt permits
        // ordinary checked integration once, never promotion with the obsolete proof.
        const latestCheck = this.d.events.matching(project.id, 'integration.check_requested', 'workItemId', item.id).at(-1);
        const settled = typeof receipt.details.checkEventId === 'number' && latestCheck?.id === receipt.details.checkEventId
          && Boolean(this.d.db.prepare(`SELECT 1 FROM events WHERE type = 'integration.check_finished'
            AND json_extract(payload, '$.checkEventId') = ? AND json_extract(payload, '$.exitCode') = 0
            AND json_extract(payload, '$.result') = 'passed' AND COALESCE(json_extract(payload, '$.timedOut'), 0) = 0
            AND COALESCE(json_extract(payload, '$.cancelled'), 0) = 0`).get(latestCheck.id));
        // Older integrations refused an existing fixed workspace before any project
        // program. Its exact owned receipt is the only legacy proof of that boundary.
        const legacyPath = join(this.d.config.worktreeRoot, project.id, `_integration-${item.id}`);
        const legacyBarrier = !latestCheck && receipt.details.path === legacyPath
          && await lstat(legacyPath).then(info => info.isDirectory(), () => false);
        if (!settled && !legacyBarrier) return null;
        if (legacyBarrier) await this.preserveWorkspace(project.id, project.repoPath, item.id, legacyPath, actor, receipt.mergeSha);
        if (!await ancestor(receipt.baseSha, target) || !current()
          || this.d.events.matching(project.id, 'integration.continuation_requested', 'integrationId', receipt.id).length) return null;
        this.d.events.append({ projectId: project.id, type: 'integration.continuation_requested', actor,
          idempotencyKey: `integration-continuation:${receipt.id}`, payload: { integrationId: receipt.id, workItemId,
            targetBranch: receipt.targetBranch, baseSha: target, branchSha: receipt.branchSha, tests } });
        changedTarget = target;
        return null;
      }
      // A dirty checkout is a readiness wait, not an attempted promotion. Do not consume
      // the durable claim until the existing CAS/fast-forward path can actually be tried.
      const checkout = parseWorktreeList(await gitText(project.repoPath, ['worktree', 'list', '--porcelain'])).find(entry => entry.branch === receipt.targetBranch);
      if (checkout) {
        const tracked = await git(checkout.path, ['status', '--porcelain=v1', '-z', '--untracked-files=no']);
        if (tracked.truncated || parseStatus(tracked.stdout).length) return null;
      }
      if (claimed) return null;
      const preserved = typeof receipt.details.path === 'string' ? receipt.details.path
        : typeof receipt.details.preservedWorkspace === 'string' ? receipt.details.preservedWorkspace : undefined;
      if (preserved) {
        if (!current()) return null;
        await this.preserveWorkspace(project.id, project.repoPath, item.id, preserved, actor, receipt.mergeSha);
        const changed = await git(preserved, ['diff', '--name-only', '-z', receipt.mergeSha, '--']);
        if (changed.stdout || changed.truncated) return null;
      }
      if (!current()) return null;
      this.d.events.append({ projectId: project.id, type: 'integration.promotion_requested', actor,
        idempotencyKey: `integration-promotion:${claimId}`, payload: { integrationId: claimId, workItemId, targetBranch: receipt.targetBranch,
          baseSha: receipt.baseSha, branchSha: receipt.branchSha, mergeSha: receipt.mergeSha } });
      return this.promoteVerified(project.id, project.repoPath, item.id, receipt.targetBranch, receipt.baseSha, receipt.branchSha,
        receipt.mergeSha, { tests, resumesIntegrationId: claimId,
          ...(typeof receipt.details.checkEventId === 'number' ? { checkEventId: receipt.details.checkEventId } : {}),
          ...(preserved ? { preservedWorkspace: preserved } : {}) }, tests.command, actor, current);
    });
    if (!changedTarget) return resumed;
    return this.integrate(workItemId, actor, { targetBranch: options.targetBranch, automatic: true, testScope: options.testScope,
      expectedTargetSha: changedTarget, current: () => options.current() && this.list(workItemId).at(-1)?.id === integrationId });
  }

  /**
   * `targetBranch`: where to merge (Agent Hub task settings); the project's default branch when absent.
   * `automatic`: the runtime merges on its own, with no person deciding this merge.
   */
  async integrate(workItemId: string, actor: string, options: { targetBranch?: string; testScope?: 'all' | 'affected'; automatic?: boolean;
    expectedTargetSha?: string; current?: () => boolean;
    /** Internal: the task already stopped tracking the check's products once (below); a second rewrite stops the merge. */
    productsUntracked?: boolean } = {}): Promise<Integration> {
    const requireCurrent = () => {
      if (this.d.enabled?.() === false || options.current && !options.current()) throw new DomainError('conflict', m.srv_core_power_blocked());
    };
    requireCurrent();
    const item = this.d.workItems.get(workItemId);
    if (options.targetBranch !== undefined && !isBranchName(options.targetBranch)) throw new DomainError('validation_error', m.srv_core_invalid_branch_name(), { branch: options.targetBranch });
    if (item.state !== 'done') throw new DomainError('conflict', m.srv_core_integrate_done_only(), { state: item.state });
    const project = this.d.projects.get(item.projectId);
    const recorded = this.d.worktrees.forWorkItem(workItemId);
    if (!recorded || recorded.status !== 'active') throw new DomainError('conflict', m.srv_core_no_active_worktree());
    // A folder that vanished is rebuilt from its branch: the checks below read it.
    const worktree = await this.d.worktrees.ensure(recorded.id, actor);

    const result = await this.d.locks.run(project.id, async (): Promise<Integration | null> => {
      requireCurrent();
      this.d.workItems.requireNamedReviews(this.d.workItems.get(workItemId));
      const status = await this.d.worktrees.status(worktree.id);
      // What a check run left behind (caches, reports) is not the work (worktrees.untrackedLeftovers).
      // Anything else uncommitted still stops the merge.
      const leftovers = new Set(this.d.worktrees.untrackedLeftovers(worktree, status.changes));
      const uncommitted = status.changes.filter((change) => !leftovers.has(change.path));
      if (uncommitted.length) {
        throw new DomainError('conflict', m.srv_core_worktree_uncommitted(), { changes: uncommitted.length });
      }
      const target = options.targetBranch ?? project.defaultBranch;
      const found = await git(project.repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${target}^{commit}`], { allowFailure: true });
      if (found.exitCode !== 0) throw new DomainError('not_found', m.srv_core_target_branch_missing({ branch: target }), { branch: target });
      const baseSha = found.stdout.trim();
      if (options.expectedTargetSha && options.expectedTargetSha !== baseSha) throw new DomainError('conflict', m.srv_work_merge_resolution_stale());
      const branchSha = await gitText(project.repoPath, ['rev-parse', '--verify', `refs/heads/${worktree.branch}^{commit}`]);
      requireCurrent();
      const verification = this.sourceVerification(project.id, item.id, branchSha, actor);
      const legacyPath = join(this.d.config.worktreeRoot, project.id, `_integration-${item.id}`);
      const existing = await lstat(legacyPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (existing) {
        const retained = this.list(item.id).reverse().find(entry => entry.details.reason === 'integration_database_retained' && entry.details.path === legacyPath);
        const preserved = this.d.events.matching(project.id, 'integration.workspace_preserved', 'workItemId', item.id)
          .find(event => event.payload.source === legacyPath)?.payload;
        const head = typeof preserved?.head === 'string' ? preserved.head : retained?.mergeSha;
        if (!head) throw new DomainError('conflict', m.execution_policy_integration_existing({ path: legacyPath }), { path: legacyPath });
        await this.preserveWorkspace(project.id, project.repoPath, item.id, legacyPath, actor, head);
      }
      const unmerged = Number(await gitText(project.repoPath, ['rev-list', '--count', `${baseSha}..${branchSha}`]));
      if (unmerged === 0) {
        const recorded = this.record(project.id, item.id, 'nothing_to_integrate', target, baseSha, branchSha, null, {}, actor);
        await this.applyRefSteps(project.id, item.id, actor);
        return recorded;
      }
      // Each verification owns its workspace. Retained data never occupies the next attempt's path.
      const integrationPath = join(this.d.config.worktreeRoot, project.id, `_integration-${item.id}-${randomUUID()}`);
      // Hooks off: `worktree add` runs post-checkout, and repository code must not run from Orqestria's own git.
      await git(project.repoPath, [...noHooksConfig(this.d.config.home), 'worktree', 'add', '--detach', '--quiet', integrationPath, baseSha]);
      let preservationAttempted = false;
      let checkEventId: number | undefined;
      try {
        // --no-log: the trailers stay the message's last lines, where the Git page reads them (merge.log would add commits after them).
        const merge = await git(integrationPath, [...commitIdentity(this.d.db), ...safeCommitConfig(this.d.config.home), 'merge', '--no-ff', '--no-log', '--no-edit', '-m', `Integrate: ${item.title}\n\nOrqestria-Work-Item: ${item.id}\nOrqestria-Actor: ${actor}`, branchSha], { allowFailure: true });
        if (merge.exitCode !== 0) {
          const files = parseStatus((await git(integrationPath, ['status', '--porcelain=v1', '-z'])).stdout)
            .filter((c) => c.status.includes('U') || c.status === 'AA' || c.status === 'DD')
            .map((c) => c.path);
          await git(integrationPath, [...noHooksConfig(this.d.config.home), 'merge', '--abort'], { allowFailure: true });
          return this.record(project.id, item.id, 'conflict', target, baseSha, branchSha, null, { files }, actor);
        }
        const mergeSha = await gitText(integrationPath, ['rev-parse', 'HEAD']);

        // Verify the combined merge, using the same scope selection as the task's Testing step.
        const chosen = selectTestCommand(project.settings, integrationPath, options.testScope);
        // A suite on a database a person approved: the run is given that database alone, or it is not run.
        const database = chosen.resolution.kind === 'command' ? chosen.resolution.database : undefined;
        const access = database ? this.d.testDatabaseAccess?.(project.id, database) ?? null : undefined;
        const selected = access === null ? withoutTestDatabase(chosen) : chosen;
        const found = selected.resolution;
        const tests: { result: TestsResult; command: string[] | null; scope: 'all' | 'affected'; fallback: boolean; reason?: string; database?: TestDatabase; unreached?: string[];
          base?: { verdict: 'same' | 'fewer' | 'beyond' | 'other' | 'passed' | 'unchecked'; failing?: string[] } } = {
          result: found.kind === 'command' ? 'not_started' : found.kind,
          command: found.kind === 'command' || found.kind === 'unsafe' ? found.argv : null,
          scope: selected.scope,
          fallback: selected.fallback,
          ...(database ? { database } : {}),
        };
        let tested: string[] | null = null;
        if (found.kind === 'unsafe') {
          tests.reason = found.reason;
          return this.record(project.id, item.id, 'tests_failed', target, baseSha, branchSha, mergeSha, {
            tests, command: found.argv, reason: found.reason,
            output: m.execution_policy_tests_unsafe({ command: commandLine(found.argv) }),
          }, actor);
        }
        if (options.automatic && (found.kind === 'none' || found.kind === 'off') && await unverifiedCombination(project.repoPath, baseSha, branchSha, mergeSha, this.d.config.home)) {
          throw new DomainError('conflict', m.execution_policy_integration_unverified({ target }), { reason: 'unverified_merge', targetBranch: target, tests });
        }
        // The task's own check could not run here, and an independent review stood in for it (orchestrator.ts resume,
        // standIn): the same suite cannot verify the merge either. As without tests, an automatic merge goes on only when
        // the combination is the reviewed branch itself; a target that moved since needs the person.
        const stoodIn = found.kind === 'command' && this.stoodIn(item.id);
        if (stoodIn) {
          tests.result = 'stood_in';
          if (options.automatic && await unverifiedCombination(project.repoPath, baseSha, branchSha, mergeSha, this.d.config.home)) {
            throw new DomainError('conflict', m.execution_policy_integration_unverified({ target }), { reason: 'unverified_merge', targetBranch: target, tests });
          }
        }
        if (found.kind === 'command' && !stoodIn) {
          const argv = found.argv;
          requireCurrent();
          const checkKey = createHash('sha256').update(JSON.stringify({ workItemId, target, baseSha, branchSha,
            argv, scope: selected.scope, fallback: selected.fallback, database: database ?? null })).digest('hex');
          const requests = this.d.events.matching(project.id, 'integration.check_requested', 'workItemId', item.id);
          const lastRequest = requests.at(-1);
          const finished = lastRequest && this.d.db.prepare("SELECT payload FROM events WHERE type = 'integration.check_finished' AND json_extract(payload, '$.checkEventId') = ? ORDER BY id DESC LIMIT 1")
            .get(lastRequest.id) as { payload: string } | undefined;
          const outcome = finished ? JSON.parse(finished.payload) as { result: string; exitCode: number | null; timedOut?: boolean; cancelled?: boolean } : undefined;
          const previous = this.list(item.id).at(-1);
          const unsettled = lastRequest ? !outcome || outcome.exitCode === null || outcome.timedOut === true || outcome.cancelled === true
            : previous && (previous.details.timedOut === true || previous.details.cancelled === true
              || previous.details.exitCode === null && (previous.details.tests as { result?: string } | undefined)?.result !== 'passed');
          if (options.automatic && (unsettled || requests.some(event => event.payload.checkKey === checkKey))) {
            throw new DomainError('conflict', m.srv_chat_recovery_unavailable(), { reason: 'integration_check_already_requested', checkKey });
          }
          checkEventId = this.d.events.append({ projectId: project.id, type: 'integration.check_requested', actor,
            payload: { workItemId, checkKey, baseSha, branchSha, mergeSha, tests, verification } }).id;
          let preparationUncertain = false;
          const uncertainPreparation = () => new DomainError('conflict', m.srv_chat_recovery_unavailable(), { reason: 'integration_preparation_uncertain', checkEventId });
          await placePackages(project.repoPath, integrationPath, { run: async (...args) => {
            requireCurrent();
            if (preparationUncertain) throw uncertainPreparation();
            try {
              const result = await this.runProgram(...args);
              if (result.exitCode === null || result.timedOut || result.cancelled) preparationUncertain = true;
              return result;
            } catch (error) { preparationUncertain = true; throw error; }
          } });
          // Package preparation intentionally reports errors instead of throwing. Its
          // uncertain process must not be hidden by a later passing test command.
          if (preparationUncertain) throw uncertainPreparation();
          await placeProvenOutputs(worktree.path, integrationPath);
          // A command the person configured: on Windows it may be a batch file (gradlew.bat, mvn.cmd), run through cmd.exe escaped.
          // On a database a person approved for the tests: pinned to it, after any task run that uses it (testCommand.ts).
          let browserTestRoute: ProjectBrowserTestRoute | undefined;
          const result = await withTestDatabase(access ? database : undefined, () => {
            requireCurrent();
            const allowed = boardOptions(this.d.db, project.id).desktopApps;
            browserTestRoute = projectBrowserTestRoute(allowed);
            return this.runProgram(argv[0]!, argv.slice(1), { cwd: integrationPath, env: testEnv(integrationPath, argv), ...(access ?? {}), timeoutMs: this.d.testTimeoutMs ?? CHECK_TIME_LIMIT_MS, allowBatch: true, reachesOwnServers: true, ...(allowed ? { desktopApps: true } : {}) });
          });
          // A check that did not start supplies no verification and must never advance main.
          const started = result.pgid !== undefined || result.exitCode !== null;
          tests.result = !started ? 'not_started' : result.exitCode === 0 && !result.timedOut && !result.cancelled ? 'passed' : 'failed';
          this.d.events.append({ projectId: project.id, type: 'integration.check_finished', actor,
            payload: { workItemId, checkEventId, checkKey, result: tests.result,
              exitCode: result.exitCode, timedOut: result.timedOut, cancelled: result.cancelled,
              ...(browserTestRoute ? { browserTestRoute } : {}) } });
          // The target fails this check the same way without the task: the merge adds no failure, and the
          // default branch's own repair is a task of its own (orchestrator.ts ensureBaseRepair).
          // The repair of that failure goes in once it removed some of it and added none: what is left is the
          // default branch's (a check this machine cannot pass, say), and holding the repair back keeps all of it.
          const ownFailure = tests.result === 'failed' && result.pgid !== undefined && !result.timedOut && !result.cancelled && !access;
          const verdict = ownFailure ? await this.baseChecks.compare({ projectId: project.id, repoPath: project.repoPath, baseSha, argv,
            taskDir: integrationPath, output: `${result.stdout}\n${result.stderr}` }) : null;
          const repair = item.description.includes(BASE_REPAIR_MARKER);
          // What the default branch said goes with the merge's check, so a later look can tell why it was or was not its failure.
          if (ownFailure) tests.base = !verdict ? { verdict: 'unchecked' } : !verdict.run.failed ? { verdict: 'passed' }
            : { verdict: verdict.fewer ? 'fewer' : verdict.same ? 'same' : verdict.beyond ? 'beyond' : 'other',
              failing: (markedFailures(verdict.run.output).length ? markedFailures(verdict.run.output) : verdict.run.output.trim().split('\n')).slice(0, 20) };
          if (verdict && (repair ? verdict.fewer : verdict.same)) tests.result = 'inherited';
          // A repair that got the check past where the default branch stopped: what fails further on, the default branch
          // never ran, so it is recorded as unchecked there instead of being taken for the repair's.
          else if (verdict && repair && verdict.beyond) { tests.result = 'inherited'; tests.unreached = verdict.beyond; }
          if (tests.result !== 'passed' && tests.result !== 'inherited') {
            const tail = `${result.stdout}\n${result.stderr}`.trim().split('\n').slice(-40).join('\n');
            return this.record(project.id, item.id, 'tests_failed', target, baseSha, branchSha, mergeSha, {
              tests, command: argv, exitCode: result.exitCode, timedOut: result.timedOut, cancelled: result.cancelled, checkEventId,
              ...(browserTestRoute ? { browserTestRoute } : {}),
              output: started ? tail : `${m.execution_policy_tests_unavailable({ command: commandLine(argv) })}\n${tail}`.trim(),
            }, actor);
          }
          if (tests.result === 'passed') tested = argv;
        }

        // A passing command must have checked the same tracked tree we are about to integrate.
        // Code generation or test hooks may otherwise fix the working tree while mergeSha still
        // contains the unchecked source. Compare against the recorded merge, including staged edits.
        const changed = await git(integrationPath, [...noHooksConfig(this.d.config.home), 'diff', '--name-only', '-z', mergeSha, '--']);
        if (changed.stdout || changed.truncated) {
          const paths = changed.stdout.split('\0').filter(Boolean);
          // A binary file this task added that the check writes anew in another folder is the check's product (bytecode,
          // caches that record where they were built), committed by an agent that ran the check itself. It is not the
          // work: the task stops tracking it, it counts as a check leftover from now on, and the merge is checked again.
          // Text the check rewrites is source, and still stops the merge.
          if (!changed.truncated && !options.productsUntracked && await this.binaryAddedByBranch(project.repoPath, baseSha, branchSha, paths)) {
            await git(worktree.path, [...noHooksConfig(this.d.config.home), 'rm', '--cached', '--quiet', '--', ...paths]);
            await git(worktree.path, [...commitIdentity(this.d.db), ...safeCommitConfig(this.d.config.home), 'commit', '--quiet', '-m',
              `Stop tracking files the check regenerates\n\nOrqestria-Work-Item: ${item.id}\nOrqestria-Actor: ${actor}`]);
            this.d.events.append({ projectId: project.id, type: 'tests.leftovers', actor, payload: { workItemId: item.id, leftovers: paths, source: 'integration' } });
            return null;
          }
          tests.result = 'failed';
          return this.record(project.id, item.id, 'tests_failed', target, baseSha, branchSha, mergeSha, {
            tests, command: tests.command, reason: 'test_modified_tracked_files', paths: changed.stdout.split('\0').filter(Boolean), ...(checkEventId ? { checkEventId } : {}),
          }, actor);
        }
        // Keeping test data is independent of test success. Preserve the complete workspace,
        // in place, including its Git registration, before advancing the verified target; never delete it.
        let preservedWorkspace: string | undefined;
        if (await containsDatabase(integrationPath)) {
          preservationAttempted = true;
          preservedWorkspace = await this.preserveWorkspace(project.id, project.repoPath, item.id, integrationPath, actor, mergeSha);
        }

        return await this.promoteVerified(project.id, project.repoPath, item.id, target, baseSha, branchSha, mergeSha,
          { tests, verification, ...(checkEventId ? { checkEventId } : {}), ...(preservedWorkspace ? { preservedWorkspace } : {}) }, tested, actor, options.current);
      } finally {
        if (!preservationAttempted) {
          // Failed checks keep their real result even if preserving their workspace fails.
          // The original files remain; a later integration uses a different workspace.
          try {
            if (await containsDatabase(integrationPath)) {
              await this.preserveWorkspace(project.id, project.repoPath, item.id, integrationPath, actor);
            } else {
              await git(project.repoPath, ['worktree', 'remove', '--force', integrationPath], { allowFailure: true });
              await rm(integrationPath, { recursive: true, force: true });
            }
          } catch (error) {
            try {
              this.d.events.append({ projectId: project.id, type: 'integration.cleanup_blocked', payload: {
                workItemId: item.id, path: integrationPath, reason: error instanceof Error ? error.message : String(error),
              }, actor });
            } catch {
              // An unavailable audit store must not replace the already recorded test outcome.
            }
          }
        }
      }
    });
    return result ?? this.integrate(workItemId, actor, { ...options, productsUntracked: true });
  }

  /** One promotion/completion path for new checks and their exact verified continuation. */
  private async promoteVerified(projectId: string, repo: string, workItemId: string, target: string, baseSha: string, branchSha: string,
    mergeSha: string, details: Record<string, unknown>, tested: string[] | null, actor: string, current?: () => boolean): Promise<Integration> {
    if (this.d.enabled?.() === false || current && !current()) throw new DomainError('conflict', m.srv_core_power_blocked());
    // Both ordinary integration and verified continuation reach this point under the project lock.
    const verification = this.sourceVerification(projectId, workItemId, branchSha, actor);
    if (this.d.projects.get(projectId).settings.integrationVerification === 'enforce') {
      const tree = this.d.worktrees.forWorkItem(workItemId);
      const currentSource = tree && await gitText(repo, ['rev-parse', '--verify', `refs/heads/${tree.branch}^{commit}`]);
      const check = typeof details.checkEventId === 'number' ? this.d.db.prepare("SELECT payload FROM events WHERE id=? AND project_id=? AND type='integration.check_requested'")
        .get(details.checkEventId, projectId) as { payload: string } | undefined : undefined;
      const proof = check ? JSON.parse(check.payload) : null;
      const finished = check && this.d.db.prepare("SELECT 1 FROM events WHERE project_id=? AND type='integration.check_finished' AND json_extract(payload,'$.checkEventId')=? AND json_extract(payload,'$.result')='passed' AND json_extract(payload,'$.exitCode')=0 AND COALESCE(json_extract(payload,'$.timedOut'),0)=0 AND COALESCE(json_extract(payload,'$.cancelled'),0)=0")
        .get(projectId, details.checkEventId as number);
      if (currentSource !== branchSha || !finished || proof?.workItemId !== workItemId || proof?.branchSha !== branchSha || proof?.baseSha !== baseSha || proof?.mergeSha !== mergeSha
        || JSON.stringify(proof?.verification) !== JSON.stringify(verification)) {
        throw new DomainError('conflict', m.srv_core_integration_source_unverified(), { reason: 'integration_verification_stale', checkEventId: details.checkEventId });
      }
    }
    details = { ...details, verification };
    const advanced = await this.advanceTarget(projectId, repo, target, baseSha, mergeSha, current);
    if (!advanced.ok) {
      const keep = `cai/integrated/${workItemId.slice(0, 8)}`;
      await git(repo, [...noHooksConfig(this.d.config.home), 'branch', '-f', keep, mergeSha]);
      return this.record(projectId, workItemId, 'checkout_dirty', target, baseSha, branchSha, mergeSha,
        { ...details, reason: advanced.reason, keptOnBranch: keep }, actor);
    }
    return this.completeVerified(projectId, workItemId, target, baseSha, branchSha, mergeSha, { ...details, method: advanced.method }, tested, actor);
  }

  private async completeVerified(projectId: string, workItemId: string, target: string, baseSha: string, branchSha: string,
    mergeSha: string, details: Record<string, unknown>, tested: string[] | null, actor: string): Promise<Integration> {
    const completed = this.record(projectId, workItemId, 'completed', target, baseSha, branchSha, mergeSha, details, actor);
    await this.writeLog(completed, tested, actor);
    await this.applyRefSteps(projectId, workItemId, actor);
    try { await this.d.afterMerge?.(completed); }
    catch (error) { console.error('integration: what follows a merge failed', error); }
    return completed;
  }

  /** The tags and branch deletions the item's lead named (refSteps.ts): after its integration, never losing a commit. */
  private async applyRefSteps(projectId: string, workItemId: string, actor: string): Promise<void> {
    const project = this.d.projects.get(projectId);
    try { await applyItemRefSteps({ db: this.d.db, events: this.d.events, home: this.d.config.home }, projectId, workItemId, project.repoPath, project.defaultBranch, actor); }
    catch (error) { console.error('integration: applying the named ref steps failed', error); }
  }

  /** Keeps the registered detached workspace at its original path, with a durable owner and reason. */
  private async preserveWorkspace(projectId: string, repo: string, workItemId: string, source: string, actor: string, expectedHead?: string): Promise<string> {
    const refuse = () => new DomainError('conflict', m.execution_policy_integration_existing({ path: source }), { path: source });
    const listing = await git(repo, ['worktree', 'list', '--porcelain']);
    const entry = parseWorktreeList(listing.stdout).find(wt => samePath(wt.path, source));
    const info = await lstat(source);
    if (listing.truncated || !info.isDirectory() || !entry?.detached || !entry.head || expectedHead && entry.head !== expectedHead) throw refuse();
    const common = await realpath(await gitText(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
    if (!samePath(await realpath(await gitText(source, ['rev-parse', '--path-format=absolute', '--git-common-dir'])), common)) throw refuse();
    this.d.events.append({ projectId, type: 'integration.workspace_preserved',
      payload: { workItemId, source, destination: source, head: entry.head, reason: 'database_retained' }, actor,
      idempotencyKey: `integration-preserved:${projectId}:${workItemId}:${source}:${entry.head}` });
    return source;
  }

  /**
   * The development log of a completed integration. The integration stands whatever happens here:
   * a failure is recorded as an event and the call returns normally.
   */
  private async writeLog(integration: Integration, testCommand: string[] | null, actor: string): Promise<void> {
    if (!this.d.devlog) return;
    try {
      await this.d.devlog.write(integration, { testCommand, actor });
    } catch (error) {
      try {
        this.d.events.append({
          projectId: integration.projectId,
          type: 'knowledge.devlog_failed',
          payload: { integrationId: integration.id, workItemId: integration.workItemId, reason: error instanceof Error ? error.message : String(error) },
          actor,
        });
      } catch {
        // Not even the event could be stored; the integration is recorded all the same.
      }
    }
  }

  /** Whether the branch added every one of `paths` since it left the target, each as a file Git counts as binary. */
  private async binaryAddedByBranch(repoPath: string, baseSha: string, branchSha: string, paths: string[]): Promise<boolean> {
    // --numstat -z: "added<TAB>deleted<TAB>path" per NUL-ended record; Git writes "-" for both counts of a binary file.
    const records = (await git(repoPath, ['diff', '--numstat', '-z', '--no-renames', '--diff-filter=A', `${baseSha}...${branchSha}`, '--'])).stdout.split('\0');
    const binary = new Set(records.filter((record) => record.startsWith('-\t-\t')).map((record) => record.slice(4)));
    return paths.length > 0 && paths.every((path) => binary.has(path));
  }

  /** Moves the default branch from `from` to `to` without touching uncommitted user work; the run guard knows of the move. */
  private async advanceTarget(projectId: string, repoPath: string, branch: string, from: string, to: string, current?: () => boolean): Promise<{ ok: true; method: string } | { ok: false; reason: string }> {
    const moved = this.d.announceMove?.({ projectId, ref: `refs/heads/${branch}`, from, to });
    try {
      const advanced = await this.moveBranch(repoPath, branch, from, to, current);
      moved?.(advanced.ok);
      return advanced;
    } catch (error) {
      moved?.(false);
      throw error;
    }
  }

  private async moveBranch(repoPath: string, branch: string, from: string, to: string, current?: () => boolean): Promise<{ ok: true; method: string } | { ok: false; reason: string }> {
    const entries = parseWorktreeList(await gitText(repoPath, ['worktree', 'list', '--porcelain']));
    const checkout = entries.find((e) => e.branch === branch);
    if (!checkout) {
      if (this.d.enabled?.() === false || current && !current()) throw new DomainError('conflict', m.srv_core_power_blocked());
      const update = await git(repoPath, [...noHooksConfig(this.d.config.home), 'update-ref', '-m', 'Orqestria integrate', `refs/heads/${branch}`, to, from], { allowFailure: true });
      return update.exitCode === 0 ? { ok: true, method: 'ref update' } : { ok: false, reason: `${branch} moved while integrating` };
    }
    const head = await gitText(checkout.path, ['rev-parse', 'HEAD']);
    if (head !== from) return { ok: false, reason: `${branch} moved while integrating` };
    // A person's uncommitted changes stay theirs: the merge waits only when it would change one of those files.
    // Changes to other files do not hold it (git's fast-forward keeps them as they are, and refuses itself otherwise).
    const status = (await git(checkout.path, ['status', '--porcelain=v1', '-z', '--untracked-files=no'])).stdout;
    const tracked = parseStatus(status);
    if (tracked.length) {
      const merged = new Set((await gitText(checkout.path, ['diff', '--name-only', '-z', from, to])).split('\0').filter(Boolean));
      // Every path the status names, a rename's source included (porcelain -z puts it after the entry).
      const parts = status.split('\0').filter(Boolean), paths: string[] = [];
      for (let i = 0; i < parts.length; i++) {
        paths.push(parts[i]!.slice(3));
        if (parts[i]!.startsWith('R') || parts[i]!.startsWith('C')) paths.push(parts[++i] ?? ''); // keyword-ok: git status codes
      }
      const touched = paths.filter((path) => merged.has(path));
      if (touched.length) return { ok: false, reason: `the checkout at ${checkout.path} has ${touched.length} uncommitted change(s) on ${branch} to files this merge changes` };
    }
    if (this.d.enabled?.() === false || current && !current()) throw new DomainError('conflict', m.srv_core_power_blocked());
    const ff = await git(checkout.path, [...commitIdentity(this.d.db), ...safeCommitConfig(this.d.config.home), 'merge', '--ff-only', '--quiet', to], { allowFailure: true });
    if (ff.exitCode !== 0) return { ok: false, reason: `fast-forward refused: ${ff.stderr.trim().split('\n').at(-1) ?? ''}` };
    return { ok: true, method: 'fast-forward of the checked-out branch' };
  }

  private record(projectId: string, workItemId: string, state: IntegrationState, target: string, baseSha: string, branchSha: string, mergeSha: string | null, details: Record<string, unknown>, actor: string): Integration {
    const id = randomUUID();
    transaction(this.d.db, () => {
      this.d.db.prepare(`
        INSERT INTO integrations (id, project_id, work_item_id, state, target_branch, base_sha, branch_sha, merge_sha, details, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, projectId, workItemId, state, target, baseSha, branchSha, mergeSha, JSON.stringify(details), now());
      this.d.events.append({ projectId, type: `integration.${state}`, payload: { integrationId: id, workItemId, targetBranch: target, mergeSha, ...details }, actor });
    });
    return toIntegration(this.d.db.prepare('SELECT * FROM integrations WHERE id = ?').get(id) as unknown as IntegrationRow);
  }
}

/**
 * The merge puts together code from the target that the task never saw (merge against branch) and code
 * of the task's own (merge against target): a combination its review and checks never covered.
 */
async function unverifiedCombination(repoPath: string, targetSha: string, branchSha: string, mergeSha: string, dataDir: string): Promise<boolean> {
  const touchesCode = async (from: string) => {
    const diff = await git(repoPath, [...noHooksConfig(dataDir), 'diff', '--name-only', '-z', from, mergeSha, '--']);
    return diff.truncated || !proseOnly(diff.stdout.split('\0').filter(Boolean));
  };
  return await touchesCode(branchSha) && await touchesCode(targetSha);
}

interface IntegrationRow {
  id: string;
  project_id: string;
  work_item_id: string;
  state: IntegrationState;
  target_branch: string;
  base_sha: string;
  branch_sha: string;
  merge_sha: string | null;
  details: string;
  created_at: string;
}

function toIntegration(row: IntegrationRow): Integration {
  return {
    id: row.id,
    projectId: row.project_id,
    workItemId: row.work_item_id,
    state: row.state,
    targetBranch: row.target_branch,
    baseSha: row.base_sha,
    branchSha: row.branch_sha,
    mergeSha: row.merge_sha,
    details: JSON.parse(row.details) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}

/** A local branch name git accepts and that cannot read as an option or a revision range. */
export function isBranchName(name: string): boolean {
  return /^[\w][\w./-]{0,199}$/.test(name) && !name.includes('..') && !name.endsWith('.lock') && !name.endsWith('/') && !name.includes('//');
}
