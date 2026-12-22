/**
 * The analysis of a commit for the wizard (design §7), run off the request. One run:
 *
 * 1. resolve the commit (the tip of the default branch unless one is named);
 * 2. export it into `<home>/agent-work/analysis-<id>`, owner-only (not under `<home>/publish`: the agent pass reads it);
 * 3. `detectProduction`, for the package the person chose when they chose one (Ruling: `root` is
 *    exactly the package string `analysis.packages` lists, or the wizard waits on the analysis);
 * 4. `fillUnknowns` (it skips itself while a monorepo's package is not chosen), and `describeParts`
 *    (it runs only then: one plain sentence per part, in the language the analysis was started in,
 *    the language of the request that started it, captured at the start);
 * 5. save it, and delete the export.
 *
 * The sentences of a commit's parts stay with that commit: the analysis of the package the person
 * chose keeps the ones the analysis before it found (`keepPartNames`), so the package question says
 * the same when the person goes Back to it.
 *
 * The wizard's targets of the project (draft, analyzing, needs_input) point at the analysis and are
 * `analyzing` while it runs, `needs_input` once it ended; each gets `publish.analysis_finished`. A
 * start that is refused (no commit) is kept as a failed analysis with its reason (refused()), and
 * only the person starts a failed one again (POST …/analysis). A
 * target that is set up (`ready`) keeps its analysis. A done analysis of the same commit (and package)
 * is reused, except a monorepo's stored before packages were told apart or before its parts were named
 * (`outdated`): that one is made again, so the package question can say what each package is. Analyses of one project run one after the other. A run in progress never overwrites a
 * done result with `running`: the old result stays until the new one is saved (an analysis again for a
 * chosen package of the same commit).
 *
 * **A plan of another commit** (`forPlan`, Rulings 71, 76): a publish plan is always made from the
 * analysis of the commit it publishes. When that is not the commit the target's analysis covers, the
 * stored analysis of that commit (for the same package) is used, or the commit is analysed now, in
 * the request, by the detector alone: the agent pass (up to two minutes) runs only in the wizard's
 * background analysis, and a field the detector leaves unknown keeps the previous analysis's agent
 * guess (source `agent`, certainty `guess`). The target then follows that analysis, and the
 * generated values it adds are made.
 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { baseLocale, getLocale } from '@orqestria/i18n';
import { transaction } from '../../db.ts';
import { DomainError } from '../../errors.ts';
import { describeParts, fillUnknowns } from '../analysis/agent.ts';
import { detectProduction, isPublishable } from '../analysis/detect.ts';
import type { Field, ProjectAnalysis } from '../analysis/types.ts';
import { exportRevision, resolveRevision } from '../source.ts';
import type { AnalysisRecord } from '../store.ts';
import type { DeploymentTarget, Json, SourceRevision, TargetState } from '../types.ts';
import { analysisOf, ensureGenerated, isObject, PUBLISH_ACTOR, notFound, targetChanged, type PublishCore } from './core.ts';

/** The target states of a wizard that has not finished: they follow the project's latest analysis. */
const WIZARD_STATES: ReadonlySet<TargetState> = new Set<TargetState>(['draft', 'analyzing', 'needs_input']);

const isField = (value: unknown): value is Field<unknown> =>
  typeof value === 'object' && value !== null && 'certainty' in value && 'source' in value && 'evidence' in value;

/**
 * The detector's analysis of a newer commit with the agent's guesses of the analysis before it,
 * for the fields the detector leaves unknown: still the agent's, and only a guess.
 */
function carryGuesses(detected: ProjectAnalysis, previous: ProjectAnalysis | null): ProjectAnalysis {
  if (previous === null) return detected;
  const merged: Record<string, unknown> = { ...detected };
  for (const [key, before] of Object.entries(previous)) {
    const now = (detected as unknown as Record<string, unknown>)[key];
    if (isField(before) && before.source === 'agent' && isField(now) && now.certainty === 'unknown') merged[key] = { ...before, certainty: 'guess' };
  }
  return merged as unknown as ProjectAnalysis;
}

/**
 * The analysis with the agent's sentences on the parts of the same commit that the analysis before it had (`previous`, the stored
 * result it replaces), when it has none of its own: an analysis of the chosen package runs no naming pass, and its package
 * question would lose them. Only for the same commit and the same packages.
 */
function keepPartNames(made: ProjectAnalysis, previous: ProjectAnalysis | null): ProjectAnalysis {
  if (made.partNames !== undefined || !previous?.partNames || previous.commitSha !== made.commitSha) return made;
  const samePackages = previous.packages.length === made.packages.length && previous.packages.every((pkg, index) => made.packages[index] === pkg);
  return samePackages ? { ...made, partNames: previous.partNames } : made;
}

/** The package an analysis was made for: its root as the analysis says it. */
function rootOf(record: AnalysisRecord): string | null {
  const result = record.result as unknown as ProjectAnalysis | null;
  return result?.root.value ?? null;
}

/**
 * A monorepo's analysis stored before packages were told apart: it does not say what each package is. Or one stored before the
 * parts were named, while the person still has to choose among two or more publishable parts: it has neither the names the
 * parts give themselves (`partTitles`, which the detector now always writes for a workspace, empty or not) nor the agent's
 * sentences (`partNames`). Either is made again for the same commit. One made now always has `partTitles`, so this never loops.
 */
function outdated(record: AnalysisRecord): boolean {
  const result = record.result as unknown as ProjectAnalysis | null;
  if (record.state !== 'done' || result === null || result.packages.length === 0) return false;
  const kinds = result.packageKinds;
  if (kinds === undefined) return true;
  const choosing = result.root.certainty === 'unknown' && result.packages.filter((pkg) => isPublishable(kinds[pkg])).length >= 2;
  return choosing && result.partTitles === undefined && result.partNames === undefined;
}

export class Analyses {
  private readonly core: PublishCore;
  /** The runs queued or going in this process, by `projectId:sha:root`. */
  private readonly jobs = new Map<string, Promise<void>>();
  /** The analyses being worked on: their stored state may still say `done` (the result before). */
  private readonly working = new Set<string>();
  /** Projects whose wizard asked for an analysis that has not been queued yet. */
  private readonly asking = new Set<string>();
  private stopped = false;

  constructor(core: PublishCore) {
    this.core = core;
  }

  /** Whether an analysis of the project is queued or running in this process. */
  busy(projectId: string): boolean {
    return this.asking.has(projectId) || [...this.jobs.keys()].some((key) => key.startsWith(`${projectId}:`));
  }

  /**
   * Starts (or reuses) the analysis of a commit of the project, and returns its record: `running`
   * while it is worked on. Resolving the commit happens before this returns (an unknown commit is
   * refused at once); the rest runs in the background.
   */
  async start(projectId: string, options: { sha?: string; root?: string } = {}): Promise<AnalysisRecord> {
    // The language of the request that starts it: the parts are named in it (describeParts).
    const locale = getLocale();
    const project = this.core.projects.get(projectId);
    let revision: SourceRevision;
    try {
      revision = await resolveRevision(project.repoPath, project.defaultBranch, options.sha);
    } catch (error) {
      if (error instanceof DomainError) this.refused(projectId, error);
      throw error;
    }
    // A package the person chose already stays chosen for a new commit.
    const root = options.root ?? this.chosenRoot(projectId);
    const existing = this.core.store.analysisFor(projectId, revision.sha);
    const key = `${projectId}:${revision.sha}:${root ?? ''}`;
    if (existing?.state === 'done' && !this.working.has(existing.id) && !outdated(existing) && (root === undefined || rootOf(existing) === root)) {
      this.adopt(projectId, existing);
      return existing;
    }
    if (existing && this.jobs.has(key)) return this.view(existing);
    const record = existing?.state === 'done'
      ? existing
      : this.core.store.saveAnalysis({ projectId, commitSha: revision.sha, state: 'running', result: null });
    this.working.add(record.id);
    this.point(projectId, record.id);
    const job = this.core.locks
      .run(`publish-analysis:${projectId}`, () => this.run(projectId, project.repoPath, revision, record.id, root, locale))
      .finally(() => this.jobs.delete(key));
    this.jobs.set(key, job);
    return this.view(record);
  }

  /**
   * The analysis of the tip a release to an Orqestria server is made from: started when there is
   * none (or an outdated one), and a failed one is left as it is, for the person to start again.
   */
  async forRelease(projectId: string): Promise<AnalysisRecord> {
    const project = this.core.projects.get(projectId);
    const revision = await resolveRevision(project.repoPath, project.defaultBranch);
    const existing = this.core.store.analysisFor(projectId, revision.sha);
    if (existing?.state === 'failed' && !this.working.has(existing.id) && !this.busy(projectId)) return existing;
    return this.start(projectId, { sha: revision.sha });
  }

  /**
   * What the wizard of `target` needs before it can go on: an analysis when it has none (or one a
   * stopped process left `running`, or an `outdated` one), and one for the package the person chose
   * when the one it has is for another. A failed analysis is started again only by the person (POST …/analysis).
   */
  ensure(target: DeploymentTarget, chosen: string | undefined): void {
    if (this.stopped || this.busy(target.projectId)) return;
    const record = target.analysisId === null ? null : this.core.store.analysis(target.analysisId);
    let options: { sha?: string; root?: string } | null = null;
    if (record === null || record.state === 'running' || outdated(record)) options = { ...(record ? { sha: record.commitSha } : {}), ...(chosen === undefined ? {} : { root: chosen }) };
    else if (record.state === 'done' && chosen !== undefined && rootOf(record) !== chosen) options = { sha: record.commitSha, root: chosen };
    if (options === null) return;
    this.asking.add(target.projectId);
    void this.start(target.projectId, options)
      .catch((error: unknown) => console.error('publish: the analysis could not start', error)) // i18n-ignore: a log line for the developer
      .finally(() => this.asking.delete(target.projectId));
  }

  /** A stored analysis of the project, as the page sees it (`running` while it is worked on). */
  get(projectId: string, analysisId: string): AnalysisRecord {
    const record = this.core.store.analysis(analysisId);
    if (!record || record.projectId !== projectId) throw notFound({ analysisId });
    return this.view(record);
  }

  /**
   * The analysis failed and nothing works on it now: `{ reason }` when it was refused before it ran
   * (`no_commit`, `unknown_commit`), `{}` when it failed while it ran; null when it did not fail.
   */
  failure(target: DeploymentTarget): { reason?: string } | null {
    const record = target.analysisId === null ? null : this.core.store.analysis(target.analysisId);
    if (record?.state !== 'failed' || this.busy(target.projectId)) return null;
    const reason = isObject(record.result) ? record.result['reason'] : undefined;
    return typeof reason === 'string' ? { reason } : {};
  }

  /**
   * A start refused before anything ran (the default branch has no commit, a commit that is not there):
   * kept as the project's failed analysis with its reason, with no commit of its own, and the wizards
   * that wait follow it, so they say why and offer Try Again instead of waiting for ever (Ruling 99, M1).
   * Nothing starts it again by itself (ensure() leaves a failed analysis alone).
   */
  private refused(projectId: string, error: DomainError): void {
    if (this.stopped) return;
    const reason = typeof error.details?.['reason'] === 'string' ? error.details['reason'] : 'unknown';
    transaction(this.core.db, () => {
      const record = this.core.store.saveAnalysis({ projectId, commitSha: '', state: 'failed', result: { reason } });
      for (const target of this.core.store.targetsOf(projectId)) {
        if (!WIZARD_STATES.has(target.state) || (target.analysisId === record.id && target.state === 'needs_input')) continue;
        this.core.store.updateTarget(target.id, { state: 'needs_input', analysisId: record.id });
        targetChanged(this.core, target, { state: 'needs_input', change: 'analysis', analysisId: record.id }, PUBLISH_ACTOR);
      }
    });
  }

  /** Resolves once no analysis of this process is queued or running (tests, after close()). */
  async idle(): Promise<void> {
    while (this.jobs.size > 0 || this.asking.size > 0) {
      await Promise.allSettled([...this.jobs.values()]);
      if (this.asking.size > 0) await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** For the shutdown: nothing more is written; a run left `running` is started again by the next wizard that opens. */
  stop(): void {
    this.stopped = true;
  }

  /** The package a wizard of the project chose (Live's first: Test follows it), if any. */
  private chosenRoot(projectId: string): string | undefined {
    const targets = this.core.store.targetsOf(projectId).filter((target) => target.state !== 'archived');
    targets.sort((a, b) => Number(b.environment === 'live') - Number(a.environment === 'live'));
    for (const target of targets) {
      const chosen = target.wizard.answers['project.component'];
      if (typeof chosen === 'string') return chosen;
    }
    return undefined;
  }

  private view(record: AnalysisRecord): AnalysisRecord {
    return this.working.has(record.id) ? { ...record, state: 'running' } : record;
  }

  /**
   * The analysis a plan of `revision` is made from (see the header): the target's own when it covers
   * that commit, else the stored one of the commit for the same package, else one made now. The
   * target follows it from then on, with the generated values it adds.
   */
  async forPlan(target: DeploymentTarget, revision: SourceRevision): Promise<ProjectAnalysis> {
    const current = analysisOf(this.core, target);
    if (current !== null && current.commitSha === revision.sha) return current;
    // The package the target was set up for stays the package.
    const root = current?.root.source === 'user' && current.root.value !== null ? current.root.value : this.chosenRoot(target.projectId);
    const project = this.core.projects.get(target.projectId);
    const { record, analysis } = await this.core.locks.run(`publish-analysis:${target.projectId}`, async () => {
      const stored = this.core.store.analysisFor(target.projectId, revision.sha);
      if (stored?.state === 'done' && stored.result !== null && (root === undefined || rootOf(stored) === root)) {
        return { record: stored, analysis: stored.result as unknown as ProjectAnalysis };
      }
      const running = stored ?? this.core.store.saveAnalysis({ projectId: target.projectId, commitSha: revision.sha, state: 'running', result: null });
      const made = carryGuesses(await this.analyse(project.repoPath, revision, running.id, root, { agent: false }), current);
      return { record: this.core.store.saveAnalysis({ projectId: target.projectId, commitSha: revision.sha, state: 'done', result: made as unknown as Json }), analysis: made };
    });
    const following = transaction(this.core.db, () => {
      const updated = this.core.store.updateTarget(target.id, { analysisId: record.id });
      targetChanged(this.core, target, { change: 'analysis', analysisId: record.id }, PUBLISH_ACTOR);
      return updated;
    });
    ensureGenerated(this.core, following, analysis, PUBLISH_ACTOR);
    return analysis;
  }

  /**
   * Exports the commit, analyses it (for `root` when a package is chosen; the agent passes unless `agent` is false, with the parts
   * named in `locale`, the server's default when none is given), and deletes the export.
   */
  private async analyse(repoPath: string, revision: SourceRevision, analysisId: string, root: string | undefined, options: { agent: boolean; locale?: string } = { agent: true }): Promise<ProjectAnalysis> {
    const dir = join(this.core.exportRoot, `analysis-${analysisId}`);
    try {
      await exportRevision(repoPath, revision.sha, dir);
      const detected = detectProduction(dir, revision, root === undefined ? {} : { root });
      if (!options.agent) return detected;
      const filled = await fillUnknowns(this.core.agent, detected, dir);
      return await describeParts(this.core.agent, filled, dir, options.locale ?? baseLocale);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  private async run(projectId: string, repoPath: string, revision: SourceRevision, analysisId: string, root: string | undefined, locale: string): Promise<void> {
    let state: 'done' | 'failed' = 'failed';
    let result: Json | null = null;
    try {
      if (this.stopped) return;
      // The result this run replaces (an analysis again for a chosen package of the same commit), until it is saved.
      const before = this.core.store.analysis(analysisId);
      const previous = before?.state === 'done' ? (before.result as unknown as ProjectAnalysis | null) : null;
      const made = await this.analyse(repoPath, revision, analysisId, root, { agent: true, locale });
      result = keepPartNames(made, previous) as unknown as Json;
      state = 'done';
    } catch (error) {
      console.error(`publish: the analysis of ${revision.sha} failed`, error); // i18n-ignore: a log line for the developer
    } finally {
      this.working.delete(analysisId);
    }
    if (this.stopped) return;
    try {
      this.finish(projectId, revision.sha, analysisId, state, result);
    } catch (error) {
      console.error(`publish: the analysis of ${revision.sha} could not be saved`, error); // i18n-ignore: a log line for the developer
    }
  }

  /** The analysis is saved; the targets that waited for it go on, each with its event. */
  private finish(projectId: string, commitSha: string, analysisId: string, state: 'done' | 'failed', result: Json | null): void {
    transaction(this.core.db, () => {
      this.core.store.saveAnalysis({ projectId, commitSha, state, result });
      const waiting = this.core.store.targetsOf(projectId).filter((target) => target.analysisId === analysisId && target.state === 'analyzing');
      for (const target of waiting) {
        this.core.store.updateTarget(target.id, { state: 'needs_input' });
        this.core.events.append({ projectId, type: 'publish.analysis_finished', payload: { targetId: target.id, analysisId, state }, actor: PUBLISH_ACTOR });
      }
      if (waiting.length === 0) {
        this.core.events.append({ projectId, type: 'publish.analysis_finished', payload: { targetId: null, analysisId, state }, actor: PUBLISH_ACTOR });
      }
    });
  }

  /** The wizards of the project follow the analysis that starts now: they show it running. */
  private point(projectId: string, analysisId: string): void {
    transaction(this.core.db, () => {
      for (const target of this.core.store.targetsOf(projectId)) {
        if (!WIZARD_STATES.has(target.state) || (target.state === 'analyzing' && target.analysisId === analysisId)) continue;
        this.core.store.updateTarget(target.id, { state: 'analyzing', analysisId });
        targetChanged(this.core, target, { state: 'analyzing' }, PUBLISH_ACTOR);
      }
    });
  }

  /** A done analysis is reused: a wizard that had none, or another, takes it and goes on. */
  private adopt(projectId: string, record: AnalysisRecord): void {
    transaction(this.core.db, () => {
      for (const target of this.core.store.targetsOf(projectId)) {
        if (!WIZARD_STATES.has(target.state) || (target.analysisId === record.id && target.state === 'needs_input')) continue;
        this.core.store.updateTarget(target.id, { state: 'needs_input', analysisId: record.id });
        targetChanged(this.core, target, { state: 'needs_input' }, PUBLISH_ACTOR);
      }
    });
  }
}
