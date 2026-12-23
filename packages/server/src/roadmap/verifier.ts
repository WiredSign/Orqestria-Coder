/**
 * Roadmap checks on the default branch (Roadmap design §7.2 step 6, §7.3, C22): what counts is what
 * passes on the merged app. After a merge into the default branch the task's checks run again at the
 * current default tip; "Ellenőrizzük most" has a read-only agent write the checks a criterion lacks, from the
 * code, and runs them at the default branch's tip, with one chance for the agent to correct a check
 * whose element was not there. Each run happens in a temporary worktree, started by Open project with
 * a database copy. Only a pristine check worktree is removed; generated data and changed files stay
 * available at the path recorded in the event log. One run per project at a time. Nothing is ever sent
 * back to anyone: the results are the criteria's marks.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import type { AttachmentStore } from '../attachments.ts';
import type { RuntimeConfig } from '../config.ts';
import { now, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import { git, gitText } from '../git.ts';
import type { Integration } from '../integration.ts';
import type { PreviewStart } from '../launch/service.ts';
import { withBaseLocale } from '../locale.ts';
import type { ProjectRegistry, Project } from '../projects.ts';
import { placePackages } from '../testPackages.ts';
import { DEFAULT_CHECK_RUNNERS, rolesNamed, runCheckList, type CheckResult, type CheckRunners } from '../tryout.ts';
import type { CheckLogin } from './login.ts';
import type { WorkItemStore } from '../workItems.ts';
import { readOnlyPass, type AgentPassDeps } from './agentPass.ts';
import { CHECKS_FENCE, needsApp, parseChecks, type CheckOutcome } from './checks.ts';
import type { RoadmapEvidence } from './evidence.ts';
import { partsUnder, roadmapWorkBlock, type ServedPart } from './runPrompt.ts';
import type { RoadmapStore } from './store.ts';
import type { CheckDef, RoadmapCheck } from './types.ts';

/** What a check run needs of Open project. */
export interface CheckLaunch {
  startForCheck(projectId: string, keyWorkItemId: string, cwd: string, signal: AbortSignal, signIn?: Record<string, string>): Promise<PreviewStart>;
  release(environmentId: string): Promise<void>;
}

/** How the last check run of a project went, for the page. */
export interface CheckRunSummary { at: string; reason: 'merge' | 'now'; passed: number; failed: number; notRun: Array<{ criterionId: string; reason: string }> }

export interface RoadmapVerifierDeps {
  enabled?: () => boolean;
  db: Db;
  events: EventStore;
  config: Pick<RuntimeConfig, 'worktreeRoot'>;
  projects: ProjectRegistry;
  workItems: WorkItemStore;
  roadmap: RoadmapStore;
  evidence: RoadmapEvidence;
  attachments?: AttachmentStore;
  launch: () => CheckLaunch | null;
  agent: AgentPassDeps;
  checkRunners?: CheckRunners;
  /** Puts the project's packages in the temporary worktree before test checks (testPackages.ts). */
  prepareTests?: (repoPath: string, cwd: string) => Promise<void>;
  agentTimeoutMs?: number;
  /** Makes a test user for the checks that need one (roadmap/login.ts). */
  login?: Pick<CheckLogin, 'prepare'> & Partial<Pick<CheckLogin, 'beforeStart'>>;
  /** Told when the check run after a work item's merge ended (the Hub's hand-off card follows it). */
  onChecked?: (workItemId: string) => void;
}

const AGENT_TIMEOUT_MS = 5 * 60_000;
type MergedIntegration = Pick<Integration, 'id' | 'projectId' | 'workItemId' | 'state' | 'targetBranch' | 'branchSha' | 'mergeSha'>;

/** How many times the criteria still without a check are asked for in one run. */
const AUTHORING_PASSES = 3;
/** How many criteria one answer writes checks for. */
const CHECK_BATCH = 5;

const chunks = <T>(list: T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size));

/** The parts split so that each batch holds at most `size` criteria, in their order. */
function criterionBatches(parts: ServedPart[], size: number): ServedPart[][] {
  const batches: ServedPart[][] = [];
  let current: ServedPart[] = [], count = 0;
  for (const part of parts) {
    for (let at = 0; at < part.criteria.length;) {
      if (count === size) { batches.push(current); current = []; count = 0; }
      const take = part.criteria.slice(at, at + size - count);
      current.push({ ...part, criteria: take });
      count += take.length; at += take.length;
    }
  }
  if (current.length) batches.push(current);
  return batches;
}

export class RoadmapVerifier {
  private readonly d: RoadmapVerifierDeps;
  /** Per project: the parts a run checks (empty for a run after a merge), while it runs. */
  private readonly runningParts = new Map<string, string[]>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly last = new Map<string, CheckRunSummary>();
  private readonly jobs = new Set<Promise<void>>();
  private readonly controllers = new Set<AbortController>();
  private stopped = false;
  private readonly freshnessQueued = new Set<string>();

  constructor(d: RoadmapVerifierDeps) {
    this.d = d;
    d.evidence.freshness.onPending = (projectId) => this.queueFreshness(projectId);
  }

  /** The parts a running "Ellenőrizzük most" checks, and how the project's last run went. */
  status(projectId: string): { running: string[]; last: CheckRunSummary | null } {
    return { running: this.runningParts.get(projectId) ?? [], last: this.last.get(projectId) ?? null };
  }

  /** A completed merge into the default branch: the task's checks run again on the merged code (design C22). */
  afterMerge(integration: MergedIntegration): void {
    if (this.stopped || integration.state !== 'completed' || !integration.mergeSha) return;
    const project = this.d.projects.get(integration.projectId);
    if (integration.targetBranch !== project.defaultBranch) return;
    const checks = this.d.evidence.checksOfWorkItem(project.id, integration.workItemId).filter((k) => k.scope === 'branch');
    if (checks.length) this.queueMerge(project, integration, checks);
    this.refresh(project.id);
  }

  /** Observe changes made by another process before any stored proof can be presented. */
  refresh(projectId: string): void { this.d.evidence.freshness.observe(projectId); }

  /** A description, criterion or restored part needs fresh proof even at the same source commit. */
  invalidateParts(projectId: string, itemIds: string[]): void { this.d.evidence.freshness.invalidateParts(projectId, itemIds); }

  private queueFreshness(projectId: string): void {
    if (this.stopped || this.freshnessQueued.has(projectId) || this.d.projects.get(projectId).status !== 'active') return;
    this.freshnessQueued.add(projectId);
    this.queue(projectId, async (signal) => {
      let retry = false;
      let commit: string | null = null;
      let ids: string[] = [];
      let tokens: Record<string, string | null> = {};
      try {
        commit = this.d.evidence.freshness.observe(projectId);
        if (!commit || signal.aborted) return;
        ids = this.d.evidence.freshness.pending(projectId).map((row) => row.criterion_id);
        if (!ids.length) return;
        const project = this.d.projects.get(projectId);
        const checks = this.d.evidence.currentChecks(projectId, ids);
        tokens = this.d.evidence.freshness.tokens(projectId, ids);
        // Passive discovery never starts a paid authoring pass. Missing checks stay visibly stale;
        // the existing explicit check action can write them, or a task can supply its own checks.
        const results = await this.runAt(project, checks, commit, null, signal, { record: false, allowAuthoring: false });
        if (signal.aborted) return;
        if (this.d.evidence.freshness.observe(projectId) !== commit) { retry = true; return; }
        const recorded = this.record(projectId, results, commit, null, tokens);
        this.d.evidence.freshness.attempted(projectId, ids, commit, tokens);
        const missing = ids.filter((id) => !results.some((result) => result.check.criterionId === id));
        this.finish(projectId, 'now', recorded, [], missing);
      } catch (error) {
        if (commit && !signal.aborted) this.d.evidence.freshness.attempted(projectId, ids, commit, tokens);
        throw error;
      } finally {
        this.freshnessQueued.delete(projectId);
        if (!signal.aborted && (retry || this.d.evidence.freshness.pending(projectId).length)) this.refresh(projectId);
      }
    });
  }

  private queueMerge(project: Project, integration: MergedIntegration, checks: RoadmapCheck[]): void {
    this.queue(project.id, async (signal) => {
      if (!await this.mergedTip(project, integration)) return;
      const merged: string[] = [];
      for (const check of checks) {
        if (!check.sourceCommit || !/^[a-f0-9]{40,64}$/.test(check.sourceCommit)) continue;
        const ancestor = await git(project.repoPath, ['merge-base', '--is-ancestor', check.sourceCommit, integration.branchSha], { allowFailure: true });
        if (ancestor.exitCode === 0) merged.push(check.id);
      }
      const commit = await this.mergedTip(project, integration);
      if (signal.aborted || !commit) return;
      const promoted = this.d.evidence.promoteChecks(project.id, merged, integration.id);
      if (!promoted.length) return;
      const tokens = this.d.evidence.freshness.tokens(project.id, promoted.map((check) => check.criterionId));
      const results = await this.runAt(project, promoted, commit, integration.workItemId, signal, { record: false });
      if (signal.aborted) return;
      const current = await this.mergedTip(project, integration);
      if (!current) return;
      // Keep this task's proof pending when another merge overtakes its checks. Append the retry
      // after already queued jobs so the newer task runs too; superseded checks cannot be revived.
      if (current !== commit) {
        this.queueMerge(project, integration, promoted);
        return;
      }
      const recorded = this.record(project.id, results, commit, integration.workItemId, tokens);
      this.finish(project.id, 'merge', recorded, []);
      this.d.onChecked?.(integration.workItemId);
    });
  }

  /** The integration's code must still be included in the default branch, even after later merges. */
  private async mergedTip(project: Project, integration: MergedIntegration): Promise<string | null> {
    const saved = this.d.db.prepare("SELECT work_item_id, branch_sha, merge_sha FROM integrations WHERE id = ? AND project_id = ? AND target_branch = ? AND state = 'completed'")
      .get(integration.id, project.id, project.defaultBranch) as { work_item_id: string; branch_sha: string; merge_sha: string } | undefined;
    if (!saved || saved.work_item_id !== integration.workItemId || saved.branch_sha !== integration.branchSha || saved.merge_sha !== integration.mergeSha) return null;
    const tip = await gitText(project.repoPath, ['rev-parse', '--verify', `refs/heads/${project.defaultBranch}^{commit}`]);
    const included = await git(project.repoPath, ['merge-base', '--is-ancestor', saved.merge_sha, tip], { allowFailure: true });
    return included.exitCode === 0 ? tip : null;
  }

  /** "Ellenőrizzük most" for parts: refused when they have no committed criterion; one run per project at a time. */
  checkNow(projectId: string, itemIds: string[], actor: string): { started: boolean; itemIds: string[] } {
    const project = this.d.projects.get(projectId);
    this.refresh(projectId);
    const running = this.runningParts.get(project.id);
    if (running) return { started: false, itemIds: running };
    for (const id of itemIds) this.d.roadmap.item(project.id, id);
    const parts = partsUnder(this.d.roadmap, project.id, new Set(itemIds));
    if (!parts.length) throw new DomainError('validation_error', m.srv_roadmap_nothing_to_check());
    this.runningParts.set(project.id, itemIds);
    this.d.events.append({ projectId: project.id, type: 'roadmap.check_started', payload: { itemIds }, actor });
    this.queue(project.id, (signal) => this.runNow(project, itemIds, parts, signal));
    return { started: true, itemIds };
  }

  /** A reviewed, applied change set authorizes one missing-check authoring pass. Its durable state
   * prevents replaying an ambiguous paid invocation after a crash; ordinary reads never authorize it. */
  afterMaintenanceMerge(projectId: string, itemIds: string[], changesetId: string): void {
    this.queue(projectId, async (signal) => {
      const row = this.d.db.prepare("SELECT result FROM roadmap_changesets WHERE id = ? AND project_id = ? AND state = 'applied'").get(changesetId, projectId) as { result: string | null } | undefined;
      if (!row || (JSON.parse(row.result ?? '{}') as { verification?: string }).verification !== 'pending' || signal.aborted) return;
      const setState = (state: string) => this.d.db.prepare("UPDATE roadmap_changesets SET result = json_set(COALESCE(result, '{}'), '$.verification', ?) WHERE id = ? AND project_id = ? AND state = 'applied'").run(state, changesetId, projectId);
      const project = this.d.projects.get(projectId);
      if (project.status !== 'active') return;
      const savedItems = (JSON.parse(row.result ?? '{}') as { itemIds?: string[] }).itemIds ?? [];
      const live = new Set(this.d.roadmap.items(projectId).map((item) => item.id));
      const ids = savedItems.filter((id) => itemIds.includes(id) && live.has(id));
      const parts = partsUnder(this.d.roadmap, projectId, new Set(ids));
      const have = new Set(this.d.evidence.currentChecks(projectId).map((check) => check.criterionId));
      if (!parts.some((part) => part.criteria.some((criterion) => !have.has(criterion.id)))) { setState('finished'); return; }
      // Persist before the agent call. Cancellation/crash leaves 'started' for explicit recovery.
      setState('started');
      this.runningParts.set(projectId, ids);
      this.d.events.append({ projectId, type: 'roadmap.check_started', payload: { itemIds: ids, changesetId }, actor: 'runtime' });
      try {
        await this.runNow(project, ids, parts, signal);
        if (!signal.aborted) setState(this.last.get(projectId)?.notRun.length ? 'failed' : 'finished');
      } catch (error) {
        if (!signal.aborted) setState('failed');
        throw error;
      }
    });
  }

  resumeMaintenanceChecks(): void {
    const rows = this.d.db.prepare("SELECT id, project_id, result FROM roadmap_changesets WHERE state = 'applied' AND json_extract(result, '$.verification') IN ('pending', 'started')").all() as Array<{ id: string; project_id: string; result: string }>;
    for (const row of rows) {
      const result = JSON.parse(row.result) as { itemIds?: string[]; verification: string };
      if (result.verification === 'pending') this.afterMaintenanceMerge(row.project_id, result.itemIds ?? [], row.id);
      else {
        const summary: CheckRunSummary = { at: now(), reason: 'now', passed: 0, failed: 0, notRun: partsUnder(this.d.roadmap, row.project_id, new Set(result.itemIds ?? [])).flatMap((part) => part.criteria.map((criterion) => ({ criterionId: criterion.id, reason: m.srv_roadmap_freshness_interrupted() }))) };
        this.last.set(row.project_id, summary);
        const notified = this.d.db.prepare("SELECT 1 FROM events WHERE project_id = ? AND type = 'roadmap.check_interrupted' AND json_extract(payload, '$.changesetId') = ?").get(row.project_id, row.id);
        if (!notified) this.d.events.append({ projectId: row.project_id, type: 'roadmap.check_interrupted', payload: { changesetId: row.id, itemIds: result.itemIds ?? [], ...summary }, actor: 'runtime' });
      }
    }
  }

  private async runNow(project: Project, itemIds: string[], parts: ServedPart[], signal: AbortSignal): Promise<void> {
    try {
      const criterionIds = parts.flatMap((p) => p.criteria.map((c) => c.id));
      // An answer may cover only some criteria: the rest are asked for again, a bounded number of times.
      for (let pass = 0; pass < AUTHORING_PASSES && !signal.aborted; pass++) {
        const have = new Set(this.d.evidence.currentChecks(project.id, criterionIds).map((k) => k.criterionId));
        const lacking = parts.map((p) => ({ ...p, criteria: p.criteria.filter((c) => !have.has(c.id)) })).filter((p) => p.criteria.length);
        if (!lacking.length) break;
        // A few criteria an answer: a long one over many runs past the time limit and loses them all.
        for (const batch of criterionBatches(lacking, CHECK_BATCH)) {
          if (signal.aborted) break;
          await this.writeChecks(project, batch, null, signal, pass > 0);
        }
      }
      const checks = this.d.evidence.currentChecks(project.id, criterionIds);
      const sha = await gitText(project.repoPath, ['rev-parse', '--verify', `refs/heads/${project.defaultBranch}^{commit}`]);
      const tokens = this.d.evidence.freshness.tokens(project.id, criterionIds);
      let results = await this.runAt(project, checks, sha, null, signal, { record: false });
      // One correction round over the failed checks: a check may be its author's own mistake. A missing
      // target is backed by the runner's code; any other failure needs the author's stated reason.
      const failedChecks = results.filter((r) => r.outcome.result === 'failed');
      if (failedChecks.length && !signal.aborted) {
        const corrected: Array<{ checkId: string | null; check: RoadmapCheck }> = [];
        for (const batch of chunks(failedChecks, CHECK_BATCH)) {
          if (signal.aborted) break;
          const criteria = new Set(batch.map((failure) => failure.check.criterionId));
          const batchParts = parts.map((p) => ({ ...p, criteria: p.criteria.filter((c) => criteria.has(c.id)) })).filter((p) => p.criteria.length);
          corrected.push(...await this.writeChecks(project, batchParts, batch, signal));
        }
        if (corrected.length) {
          const again = await this.runAt(project, corrected.map(entry => entry.check), sha, null, signal, { record: false });
          const byCheck = new Map(corrected.map(entry => [entry.checkId, again.find(result => result.check.id === entry.check.id)]));
          results = results.map(result => byCheck.get(result.check.id) ?? result);
        }
      }
      const notWritten = criterionIds.filter((id) => !results.some((result) => result.check.criterionId === id));
      if (signal.aborted) return;
      if (await gitText(project.repoPath, ['rev-parse', '--verify', `refs/heads/${project.defaultBranch}^{commit}`]) !== sha) {
        this.finish(project.id, 'now', results.map((result) => ({ ...result, outcome: { ...result.outcome, result: 'not_run', reason: m.srv_roadmap_check_code_changed() } })), itemIds, notWritten);
        return;
      }
      const recorded = this.record(project.id, results, sha, null, tokens);
      this.completeMaintenanceRecovery(project.id, recorded.filter((result) => result.outcome.result !== 'not_run').map((result) => result.check.criterionId));
      this.finish(project.id, 'now', recorded, itemIds, notWritten);
    } finally {
      this.runningParts.delete(project.id);
    }
  }

  /** An explicit successful rerun resolves an interrupted authoring state without resending it. */
  private completeMaintenanceRecovery(projectId: string, verifiedCriterionIds: string[]): void {
    const verified = new Set(verifiedCriterionIds);
    const rows = this.d.db.prepare("SELECT id, result FROM roadmap_changesets WHERE project_id = ? AND state = 'applied' AND json_extract(result, '$.verification') IN ('started', 'failed')").all(projectId) as Array<{ id: string; result: string }>;
    for (const row of rows) {
      const result = JSON.parse(row.result) as { itemIds?: string[] };
      const criteria = partsUnder(this.d.roadmap, projectId, new Set(result.itemIds ?? [])).flatMap((part) => part.criteria);
      if (criteria.every((criterion) => verified.has(criterion.id))) this.d.db.prepare("UPDATE roadmap_changesets SET result = json_set(result, '$.verification', 'finished') WHERE id = ? AND project_id = ?").run(row.id, projectId);
    }
  }

  /** Checks that belong to no criterion (the project review's journeys), after the project's earlier runs; nothing is recorded. Empty when stopped. */
  async runChecks(project: Project, defs: CheckDef[], commit: string, signal: AbortSignal): Promise<Array<CheckResult & { pictures: string[] }>> {
    let results: Array<CheckResult & { pictures: string[] }> = [];
    const checks = defs.map((definition): RoadmapCheck => ({ id: definition.criterionId, projectId: project.id, criterionId: definition.criterionId, criterionVersion: 0, definition, writtenBy: 'agent', workItemId: null, scope: 'default', sourceRunId: null, sourceCommit: commit, createdAt: now() }));
    await this.queue(project.id, async (stop) => {
      const either = AbortSignal.any([stop, signal]);
      if (!either.aborted) results = await this.runAt(project, checks, commit, null, either, { record: false });
    });
    return results;
  }

  suspendPower(): void { for (const controller of this.controllers) controller.abort(); }

  stop(): void {
    this.stopped = true;
    for (const controller of this.controllers) controller.abort();
  }

  async idle(): Promise<void> {
    while (this.jobs.size) await Promise.allSettled([...this.jobs]);
  }

  /** Runs `job` after the project's earlier runs, in the base language (its texts are stored). */
  private queue(projectId: string, job: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.d.enabled?.() === false) return Promise.resolve();
    const controller = new AbortController();
    this.controllers.add(controller);
    const previous = this.queues.get(projectId) ?? Promise.resolve();
    const next = previous.then(() => (this.stopped || controller.signal.aborted || this.d.enabled?.() === false ? undefined : withBaseLocale(() => job(controller.signal)))).catch((error: unknown) => {
      if (!this.stopped) console.error('roadmap: a check run failed', error);
    }).finally(() => {
      this.controllers.delete(controller);
      if (this.queues.get(projectId) === next) this.queues.delete(projectId);
    });
    this.queues.set(projectId, next);
    const tracked = next.finally(() => this.jobs.delete(tracked));
    this.jobs.add(tracked);
    return tracked;
  }

  /** Has the read-only agent write checks for `parts` (or correct `failures`); stores what it wrote. */
  private async writeChecks(project: Project, parts: ServedPart[], failures: Array<CheckResult & { check: RoadmapCheck }> | null, signal: AbortSignal, again = false): Promise<Array<{ checkId: string | null; check: RoadmapCheck }>> {
    const ids = new Set(parts.flatMap((p) => p.criteria.map((c) => c.id)));
    const prompt = [
      `You are writing checks that prove criteria of the Roadmap of the software project "${project.name}". Read the repository in the current folder (read-only: change nothing) to find the pages, the labels on buttons and fields, the routes, the API paths and the commands the criteria need. The runtime runs browser and API checks on the app it starts from the default branch, test and command checks in the repository.`,
      roadmapWorkBlock(parts),
      ...(again ? ['An earlier answer left these criteria without a usable check (missing, or refused by the rules above). Write one valid check for each of them.'] : []),
      ...(failures ? [
        'These checks failed. Decide for each from the repository whether the check itself is wrong (a label, a path, a selector, a command or a runtime detail that does not match the project) or the app does not do what the criterion says. When the check is wrong, answer a corrected check of the same kind for its criterion, with its exact checkId, "fault": "check" and "reason": one sentence naming what in the check was wrong. Once per checkId; keep its criterionId unchanged. Correct only the listed checks. Never make a check weaker so that it passes: it still has to prove its criterion. When the app is wrong, leave that check out. Answer [] when none needs correcting.',
        failures.map((f) => `- checkId ${f.check.id}, criterion ${f.check.criterionId}: ${JSON.stringify(f.check.definition)}\n  failed${f.outcome.code ? ` (${f.outcome.code})` : ''}: ${f.outcome.reason ?? ''}\n  ${f.outcome.log.join('\n  ')}`).join('\n'),
      ] : []),
      `Answer with only the ${CHECKS_FENCE} block.`,
    ].join('\n\n');
    const pass = await readOnlyPass(this.d.agent, { cwd: project.repoPath, prompt, timeoutMs: this.d.agentTimeoutMs ?? AGENT_TIMEOUT_MS, controllers: this.controllers, signal });
    if ('error' in pass) return [];
    const authored = { criterionVersions: Object.fromEntries(parts.flatMap((p) => p.criteria.map((c) => [c.id, c.version]))) };
    if (failures) {
      // The envelope selects a requested check; its definition still uses the common validator.
      const block = new RegExp(`\`\`\`${CHECKS_FENCE}[^\\n]*\\n([\\s\\S]*?)\`\`\``).exec(pass.answer);
      let parsed: unknown;
      try { parsed = JSON.parse(block?.[1] ?? '[]'); } catch { return []; }
      if (!Array.isArray(parsed)) return [];
      const requested = new Map(failures.map(failure => [failure.check.id, failure]));
      const corrections: Array<{ checkId: string; definition: CheckDef }> = [];
      const reasons = new Map<string, string | null>();
      for (const raw of parsed.slice(0, 60)) {
        if (!raw || typeof raw !== 'object' || typeof raw.checkId !== 'string') continue;
        const failure = requested.get(raw.checkId);
        if (!failure || parsed.filter(entry => entry?.checkId === raw.checkId).length !== 1) continue;
        const previous = failure.check;
        // The author's own verdict, as fields: a missing target is backed by the runner's code, anything else needs a stated reason.
        const reason = raw.fault === 'check' && typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim().slice(0, 500) : null;
        if (failure.outcome.code !== 'target_missing' && !reason) continue;
        const { checks } = parseChecks(`\`\`\`${CHECKS_FENCE}\n${JSON.stringify([raw])}\n\`\`\``, new Set([previous.criterionId]));
        if (!checks[0] || checks[0].kind !== previous.definition.kind) continue;
        corrections.push({ checkId: previous.id, definition: checks[0] });
        reasons.set(previous.id, reason);
      }
      const replaced = this.d.evidence.replaceChecks(project.id, corrections, 'agent', authored);
      for (const { checkId, check } of replaced) {
        this.d.events.append({ projectId: project.id, type: 'roadmap.check_corrected', payload: { checkId, newCheckId: check.id, criterionId: check.criterionId, reason: reasons.get(checkId) ?? null }, actor: 'runtime' });
      }
      return replaced;
    }
    const { checks } = parseChecks(pass.answer, ids);
    return this.d.evidence.saveChecks(project.id, checks, 'agent', null, authored).map(check => ({ checkId: null, check }));
  }

  /**
   * Runs checks at `commit` in a temporary worktree: browser and API checks on the app Open project
   * starts there (a check that needs a signed-in user waits for the test user), test and command
   * checks in the folder. With `record` (the default) the results are kept as default-branch verifications.
   */
  private async runAt(project: Project, checks: RoadmapCheck[], commit: string, ownerWorkItemId: string | null, signal: AbortSignal, options: { record?: boolean; allowAuthoring?: boolean } = {}): Promise<Array<CheckResult & { check: RoadmapCheck; pictures: string[] }>> {
    if (!checks.length) return [];
    const tokens = this.d.evidence.freshness.tokens(project.id, checks.map((check) => check.criterionId));
    const path = join(this.d.config.worktreeRoot, project.id, `_roadmap-check-${randomUUID().slice(0, 8)}`);
    await git(project.repoPath, ['worktree', 'prune']);
    await git(project.repoPath, ['worktree', 'add', '--detach', '--quiet', path, commit]);
    const runners = this.d.checkRunners ?? DEFAULT_CHECK_RUNNERS;
    const results: Array<CheckResult & { check: RoadmapCheck; pictures: string[] }> = [];
    let environmentId: string | undefined;
    const launch = this.d.launch();
    try {
      let start: PreviewStart | null = null;
      const allowAuthoring = options.allowAuthoring !== false;
      // A sign-in the app keeps in its settings is made before it starts (roadmap/login.ts).
      const early = launch && this.d.login?.beforeStart && checks.some((k) => k.definition.login && needsApp(k.definition))
        ? await this.d.login.beforeStart(project, { cwd: path, signal, allowAuthoring }) : null;
      if (checks.some((k) => needsApp(k.definition)) && launch) {
        start = await launch.startForCheck(project.id, this.keyWorkItem(project.id), path, signal, early && Object.keys(early.env).length > 0 ? early.env : undefined).catch((error: unknown) => ({ state: 'not_started' as const, reason: error instanceof Error ? error.message : String(error) }));
        environmentId = 'environmentId' in start ? start.environmentId : undefined;
      }
      if (checks.some((k) => !needsApp(k.definition))) await (this.d.prepareTests ?? ((repo, cwd) => placePackages(repo, cwd, { signal })))(project.repoPath, path).catch(() => undefined);
      const appReason = !launch ? m.srv_roadmap_check_launch_unavailable() : start?.state === 'failed' ? m.srv_roadmap_check_app_start_failed({ reason: start.report.split('\n')[0] ?? '' }) : start?.state === 'not_started' ? start.reason : m.srv_roadmap_check_app_not_started();
      const baseUrl = start?.state === 'running' ? start.url : null;
      const needsLogin = baseUrl !== null && checks.some((k) => k.definition.login && needsApp(k.definition));
      const login = !needsLogin ? null : early ? early.login
        : this.d.login ? await this.d.login.prepare(project, { cwd: path, throwaway: true, dbCopy: start?.state === 'running' && start.dbCopy, env: start?.state === 'running' ? start.env : {}, signal, allowAuthoring, roles: rolesNamed([], checks.map((k) => k.definition).filter(needsApp)) }) : { reason: m.srv_roadmap_login_unavailable() };
      const ran = await runCheckList(checks.map((k) => k.definition), runners, { baseUrl, cwd: path, signal, notStarted: appReason, login });
      for (const [i, result] of ran.entries()) {
        const check = checks[i]!;
        results.push({ ...result, check, pictures: await this.storePictures(project.id, result.outcome, ownerWorkItemId ?? this.keyWorkItem(project.id)) });
      }
    } finally {
      if (environmentId && launch) await launch.release(environmentId).catch((error: unknown) => console.error('roadmap: could not give the check environment back', error));
      // Check runners can create databases, reports and other recovery evidence. Their location or
      // ignored status is not permission to delete them. Keep the whole workspace when anything
      // remains; a failed/incomplete inventory also must never authorize forced removal.
      const remaining = await git(path, ['status', '--porcelain', '-z', '--untracked-files=normal', '--ignored=matching']);
      if (remaining.stdout || remaining.truncated) {
        this.d.events.append({ projectId: project.id, type: 'roadmap.check_workspace_retained',
          payload: { path, commit, workItemId: ownerWorkItemId }, actor: 'runtime' });
      } else {
        await git(project.repoPath, ['worktree', 'remove', path]);
      }
    }
    if (options.record !== false) return this.record(project.id, results, commit, ownerWorkItemId, tokens);
    return results;
  }

  private record(projectId: string, results: Array<CheckResult & { check: RoadmapCheck; pictures: string[] }>, commit: string, workItemId: string | null, tokens: Record<string, string | null>): Array<CheckResult & { check: RoadmapCheck; pictures: string[] }> {
    this.refresh(projectId);
    const receipts = this.d.evidence.recordBatch(projectId, results.flatMap(({ check, outcome, pictures }) => outcome.result === 'not_run' ? [] : [{
        criterionId: check.criterionId, checkId: check.id, kind: check.definition.kind, result: outcome.result, stage: 'default' as const,
        evidence: { log: outcome.log, pictures, failedStep: outcome.failedStep, reason: outcome.reason, commit, workItemId, ...(outcome.execution ? { execution: outcome.execution } : {}) }, by: 'runtime',
    }]), tokens);
    const accepted = new Set(receipts.flatMap(receipt => receipt ? [receipt.checkId] : []));
    return results.map(result => result.outcome.result === 'not_run' || accepted.has(result.check.id) ? result
      : { ...result, outcome: { ...result.outcome, result: 'not_run', reason: m.srv_roadmap_check_code_changed() } });
  }

  private finish(projectId: string, reason: 'merge' | 'now', results: Array<CheckResult & { check: RoadmapCheck }>, itemIds: string[], notWritten: string[] = []): void {
    const summary: CheckRunSummary = {
      at: now(), reason,
      passed: results.filter((r) => r.outcome.result === 'passed').length,
      failed: results.filter((r) => r.outcome.result === 'failed').length,
      notRun: [
        ...results.filter((r) => r.outcome.result === 'not_run').map((r) => ({ criterionId: r.check.criterionId, reason: r.outcome.reason ?? '' })),
        ...notWritten.map((criterionId) => ({ criterionId, reason: m.srv_roadmap_check_not_written() })),
      ],
    };
    this.last.set(projectId, summary);
    this.d.events.append({ projectId, type: 'roadmap.check_finished', payload: { itemIds, ...summary }, actor: 'runtime' });
  }

  /** The pictures of a check as files of the work item they prove (or of the project's check item). */
  private async storePictures(projectId: string, outcome: CheckOutcome, ownerWorkItemId: string): Promise<string[]> {
    if (!this.d.attachments || !outcome.pictures.length) return [];
    const ids: string[] = [];
    for (const picture of outcome.pictures) {
      const name = `Roadmap check - ${picture.caption.replace(/[/\\]/g, '-').slice(0, 80)}.png`;
      ids.push((await this.d.attachments.upload(projectId, { name, mime: 'image/png', bytes: picture.png }, 'runtime')).id);
    }
    this.d.attachments.link(ids, 'work_item', ownerWorkItemId);
    return ids;
  }

  /**
   * The project's "Roadmap checks" work item: Open project keeps an environment per work item, so a
   * check run on the default branch needs one. Made on first use and archived at once.
   */
  private keyWorkItem(projectId: string): string {
    const row = this.d.db.prepare('SELECT check_work_item_id FROM roadmap_plans WHERE project_id = ?').get(projectId) as { check_work_item_id: string | null } | undefined;
    const id = row?.check_work_item_id;
    if (id && this.d.db.prepare('SELECT 1 FROM work_items WHERE id = ? AND deleted_at IS NULL').get(id)) return id;
    const item = this.d.workItems.create({ projectId, type: 'task', title: m.srv_roadmap_check_item_title(), description: m.srv_roadmap_check_item_description() }, 'runtime');
    this.d.workItems.archive(item.id, 'runtime');
    this.d.db.prepare(`
      INSERT INTO roadmap_plans (project_id, version, updated_at, check_work_item_id) VALUES (?, 0, ?, ?)
      ON CONFLICT (project_id) DO UPDATE SET check_work_item_id = excluded.check_work_item_id
    `).run(projectId, now(), item.id);
    return item.id;
  }
}

