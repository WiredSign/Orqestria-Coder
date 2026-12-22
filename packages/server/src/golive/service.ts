/**
 * GoLiveService: merged work goes to Test, then Live, on its own, by the project's rules (go-live
 * design §3.1, §5, §6). Publish does every publish (createPlan → whyNotCovered → startRun → settled);
 * this service only decides when, and records what came of it.
 *
 * - **The switch** (`turnOn`, `turnOff`, design §3.1): asked once after the first Live publish. On, it
 *   makes the rules document, a standing rule on Live and one on Test (no cost increase; on Live, Test
 *   first when Test can be checked), and turns the board's Live column on. The rules are the ceiling in
 *   code; the document is the policy the decision follows within them. Off, it revokes those rules.
 * - **The job**, one at a time per project, after a quiet moment: a trigger while one runs makes one more
 *   run after it, so merges that come together share one publish. It waits for any publish run that holds
 *   a target of the project, takes what the branch's tip would carry (range.ts), and then:
 *   - with an open grant (the person's "merge and publish"), publishes it without asking the rules;
 *   - with work held or waiting in the range, adds the new items to the wait: publishing would ship the
 *     held work too (§5.1a);
 *   - otherwise asks the rules (decision.ts); anything but `publish` waits.
 *   A publish goes to Test first (when the project has one), then Live; a plan no rule covers, or a run
 *   that fails, waits with its reason. What went live is recorded when the run settles (Task 7).
 * - **Grants** are the person's "merge and publish" for named work. One waits until that work is merged
 *   (nothing goes out with it before), is used by the publish that then carries it, and is dropped when a
 *   merge of its work fails. It lives 24 hours. With the switch off, it makes temporary rules (the switch's
 *   values, Test not required first) that are revoked once it is used or dropped.
 * - **Held work** holds the target: work the person merged only, the rules held, or the person rolled
 *   back. Waits that pass (no decision, no standing rule covered the plan, a failed or blocked publish) do
 *   not: the next merge decides and plans again, with them in it.
 * - With the Board Deploy column off, an existing production workflow follows the same rules-based
 *   path after a merge. Its standing rules are revoked when the column is enabled again.
 * - A job runs only after a merge or a grant, never at startup by itself: a restart publishes nothing.
 * - Nothing here throws into the event stream: a job that fails is logged, and the items wait with the reason.
 */
import { m, type Locale } from '@orqestria/i18n';
import { boardOptions, type BoardSettingsService } from '../boardSettings.ts';
import type { Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { EventStore, StoredEvent } from '../events.ts';
import type { KnowledgeStore } from '../knowledge.ts';
import type { NoticeService } from '../notices.ts';
import type { ProjectRegistry } from '../projects.ts';
import type { AgentPassDeps } from '../publish/analysis/agent.ts';
import type { PublishService } from '../publish/service.ts';
import type { DeploymentRun, DeploymentTarget, RunState } from '../publish/types.ts';
import { decidePublish, type RangeItem } from './decision.ts';
import { branchTip, changeOf, contains, mergeShaOf, unpublished } from './range.ts';
import { ensureRulesDocument, rulesText } from './rules.ts';
import { GoLiveStore, type Grant, type WaitReason } from './store.ts';

export const GOLIVE_ACTOR = 'orqestria:golive';
const BOARD_ACTOR = 'orqestria:board';
const GRANT_MS = 24 * 60 * 60 * 1000;
const QUIET_MS = 3000;
const SWITCH_COST = { amount: 0, currency: 'USD', period: 'month' } as const;
const SETTING_KEY = 'goLive';
/** The merges that did not complete: a grant for their work goes. */
const MERGE_FAILED: ReadonlySet<string> = new Set(['integration.conflict', 'integration.tests_failed', 'integration.checkout_dirty']);
/**
 * Waits that hold the target (§5.1a): publishing anything would ship this work too. Other waits pass: a
 * plan no rule covered is checked again, in code, at the next merge (a rule switched on, a value set since).
 */
const HOLDING: ReadonlySet<string> = new Set(['merge_only', 'rules', 'rolled_back', 'behind']);
/** The run states after which a publish has nothing more to do. */
const SETTLED: ReadonlySet<RunState> = new Set<RunState>(['succeeded', 'partially_succeeded', 'failed']);

/** project.settings.goLive: whether automatic go-live is on, and the standing rules the switch made. */
export interface GoLiveSetting { state: 'on' | 'off'; ruleIds: string[]; at: string; by: string }
export interface GoLiveStatus {
  /** unavailable: the project has no Live release yet; unanswered: the switch was never set. */
  state: 'on' | 'off' | 'unanswered' | 'unavailable';
  documentId: string | null;
  /** Turning it on also lets the Test publish create Vercel's access key for automatic checks (§3.1). */
  testAccessKey: boolean;
}

/** What the Hub is told of go-live, for the tasks that hold the work (Task 8). */
export type GoLiveNote =
  | { kind: 'published'; environment: 'test' | 'live'; url: string | null; sha: string; subject: string | null; by: 'rules' | 'person' }
  | { kind: 'publish_waiting'; reason: WaitReason }
  | { kind: 'publish_failed'; environment: 'test' | 'live' }
  | { kind: 'publish_other_branch'; branch: string };
export interface GoLiveChat { noteGoLive(workItemIds: string[], note: GoLiveNote): void }

export interface GoLiveDeps {
  enabled?: () => boolean;
  db: Db;
  events: EventStore;
  projects: ProjectRegistry;
  knowledge: KnowledgeStore;
  publish: PublishService;
  boardSettings: BoardSettingsService;
  /** The read-only decision run (decision.ts), as Publish's agent passes run. */
  agent: AgentPassDeps;
  /** The language decisions answer in: the page the person last opened. */
  locale: () => Locale;
  /** Toasts and the Notification Center (notices.ts); none in tests that do not look. */
  notices?: Pick<NoticeService, 'notify'>;
  /** The Agent Hub, late-bound: it is built before this service. */
  chat?: () => GoLiveChat | null;
  now?: () => Date;
  quietMs?: number;
}

type Outcome = { ok: true } | { ok: false; reason: WaitReason };

export class GoLiveService {
  readonly store: GoLiveStore;
  private readonly d: GoLiveDeps;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly jobs = new Map<string, { running: Promise<void>; again: boolean }>();
  /** The decision's rule line by the Live plan it allowed, for the entry when that run settles. */
  private readonly quotes = new Map<string, string>();
  /** The plans a grant started: the person's publish, though a standing rule started it. */
  private readonly granted = new Set<string>();
  /** What a settled run left to record, by run: the job waits for it before it goes on. */
  private readonly recording = new Map<string, Promise<void>>();
  private unsubscribe: (() => void) | null = null;
  private stopped = false;

  constructor(deps: GoLiveDeps) {
    this.d = deps;
    this.store = new GoLiveStore(deps.db);
  }

  // ------------------------------------------------------------ the switch

  status(projectId: string): GoLiveStatus {
    const project = this.d.projects.get(projectId);
    const setting = settingOf(project.settings);
    const live = this.liveTarget(projectId);
    const doc = rulesText(this.d.knowledge, projectId);
    const state = setting ? setting.state : live ? 'unanswered' : 'unavailable';
    return { state, documentId: doc?.documentId ?? null, testAccessKey: this.testAccessKey(projectId, live) };
  }

  turnOn(projectId: string, actor: string): GoLiveStatus {
    const project = this.d.projects.get(projectId);
    if (settingOf(project.settings)?.state === 'on') return this.status(projectId);
    const live = this.liveTarget(projectId);
    if (!live) throw new DomainError('conflict', m.srv_publish_golive_unavailable(), { reason: 'no_live_release' });
    ensureRulesDocument(this.d.knowledge, projectId, actor);
    const test = this.testTarget(live);
    const ruleIds = [
      this.d.publish.createRule({ targetId: live.id, costLimit: { ...SWITCH_COST }, requireTestFirst: test !== null && checkable(test), expiresAt: null }, actor).id,
      ...(test ? [this.d.publish.createRule({ targetId: test.id, costLimit: { ...SWITCH_COST }, requireTestFirst: false, expiresAt: null }, actor).id] : []),
    ];
    this.saveSetting(projectId, { state: 'on', ruleIds, at: this.now().toISOString(), by: actor }, actor);
    this.d.boardSettings.save(projectId, { deployColumn: true }, actor);
    return this.status(projectId);
  }

  turnOff(projectId: string, actor: string): GoLiveStatus {
    const setting = settingOf(this.d.projects.get(projectId).settings);
    for (const id of setting?.ruleIds ?? []) this.revoke(id, actor);
    this.saveSetting(projectId, { state: 'off', ruleIds: [], at: this.now().toISOString(), by: actor }, actor);
    return this.status(projectId);
  }

  // ------------------------------------------------------------ the person's clicks

  /**
   * "Merge and publish" (design §5.3) for these work items: once they are merged, the publish that
   * carries them goes without a decision by the rules, within 24 hours, and only as far as a standing
   * rule could cover it. With the switch off, rules are made for it (Test not required first).
   */
  grant(projectId: string, workItemIds: string[], actor: string): Grant {
    const project = this.d.projects.get(projectId);
    const expiresAt = new Date(this.now().getTime() + GRANT_MS).toISOString();
    const ruleIds: string[] = [];
    if (settingOf(project.settings)?.state !== 'on') {
      const live = this.liveTarget(projectId);
      const test = live ? this.testTarget(live) : null;
      for (const target of [live, test]) {
        if (target) ruleIds.push(this.d.publish.createRule({ targetId: target.id, costLimit: { ...SWITCH_COST }, requireTestFirst: false, expiresAt }, actor).id);
      }
    }
    const grant = this.store.addGrant({ projectId, actor, workItemIds: [...new Set(workItemIds)], ruleIds, expiresAt });
    this.d.events.append({ projectId, type: 'golive.granted', payload: { grantId: grant.id }, actor });
    this.schedule(projectId);
    return grant;
  }

  /** "Merge only": the work is merged and waits for the person to publish it (§5.1a). Set before the merge. */
  hold(workItemIds: string[], actor: string): void {
    for (const id of workItemIds) {
      const item = this.d.db.prepare('SELECT project_id FROM work_items WHERE id = ?').get(id) as { project_id: string } | undefined;
      if (!item) continue;
      this.store.setItem({ workItemId: id, projectId: item.project_id, state: 'held', reason: { code: 'merge_only' }, releaseId: null });
      this.d.events.append({ projectId: item.project_id, type: 'golive.held', payload: { workItemId: id }, actor });
    }
  }

  // ------------------------------------------------------------ the runtime

  /**
   * Listens to merges and settled publish runs. A project with a grant open gets a job now (its merge
   * may have landed while Orqestria was stopping); no other job runs without a merge.
   */
  start(): void {
    if (this.unsubscribe || this.stopped) return;
    this.unsubscribe = this.d.events.subscribe((event) => this.onEvent(event));
    for (const project of this.d.projects.list()) {
      if (this.store.openGrant(project.id, this.now())) this.schedule(project.id);
    }
    this.resumePower();
  }

  /** The jobs owed when Orqestria stopped or was turned off run now. */
  resumePower(): void {
    for (const projectId of this.store.pendingProjects()) this.schedule(projectId);
  }

  suspendPower(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const job of this.jobs.values()) job.again = false;
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  /** Resolves once no job is waiting or running (tests). */
  async idle(): Promise<void> {
    for (;;) {
      if (this.timers.size) {
        await new Promise((resolve) => setTimeout(resolve, (this.d.quietMs ?? QUIET_MS) + 5));
        continue;
      }
      const running = [...this.jobs.values()].map((job) => job.running).concat([...this.recording.values()]);
      if (!running.length) return;
      await Promise.all(running);
    }
  }

  private onEvent(event: StoredEvent): void {
    try {
      if (event.type === 'project.board_settings_changed' && event.projectId && boardOptions(this.d.db, event.projectId).deployColumn) {
        for (const target of this.d.publish.store.targetsOf(event.projectId)) {
          for (const rule of this.d.publish.store.rulesFor(target.id)) {
            if (rule.createdBy === BOARD_ACTOR && rule.revokedAt === null) this.revoke(rule.id, event.actor);
          }
        }
      }
      if (event.type === 'integration.completed' && event.projectId) this.merged(event.projectId, event.payload);
      if (MERGE_FAILED.has(event.type) && event.projectId && typeof event.payload['workItemId'] === 'string') this.mergeFailed(event.projectId, event.payload['workItemId']);
      if (event.type === 'publish.run_state_changed' && SETTLED.has(event.payload['state'] as RunState)) this.record(String(event.payload['runId']));
    } catch (error) {
      console.error('golive: a merge could not be followed', error); // i18n-ignore: a log line for the developer
    }
  }

  private merged(projectId: string, payload: Record<string, unknown>): void {
    const project = this.d.projects.get(projectId);
    const on = settingOf(project.settings)?.state === 'on';
    if (payload['targetBranch'] !== project.defaultBranch) {
      const workItemId = payload['workItemId'];
      if (on && typeof workItemId === 'string' && typeof payload['targetBranch'] === 'string') {
        this.store.addEntry({ projectId, workItemId, kind: 'other_branch', payload: { branch: payload['targetBranch'] } });
        this.d.chat?.()?.noteGoLive([workItemId], { kind: 'publish_other_branch', branch: payload['targetBranch'] });
      }
      return;
    }
    if (on || !boardOptions(this.d.db, projectId).deployColumn || this.store.openGrant(projectId, this.now())) this.schedule(projectId);
  }

  /** A merge of granted work did not complete: the grant goes, and the rules made for it with it. */
  private mergeFailed(projectId: string, workItemId: string): void {
    for (const grant of this.store.openGrants(projectId, this.now())) {
      if (grant.workItemIds.includes(workItemId)) this.dropGrant(grant);
    }
  }

  private dropGrant(grant: Grant): void {
    this.store.useGrant(grant.id, this.now());
    for (const id of grant.ruleIds) this.revoke(id, grant.actor);
  }

  private schedule(projectId: string): void {
    if (this.stopped) return;
    // A project run never publishes (autonomous project run design §4): its merges wait for the owner after it.
    if ((this.d.projects.get(projectId).settings.projectRun as { status?: string } | undefined)?.status === 'active') return;
    this.store.markPending(projectId, this.now());
    if (this.d.enabled?.() === false) return;
    const earlier = this.timers.get(projectId);
    if (earlier) clearTimeout(earlier);
    this.timers.set(projectId, setTimeout(() => {
      this.timers.delete(projectId);
      this.run(projectId);
    }, this.d.quietMs ?? QUIET_MS));
  }

  private run(projectId: string): void {
    if (this.d.enabled?.() === false) return;
    const current = this.jobs.get(projectId);
    if (current) {
      current.again = true;
      return;
    }
    const job = { running: Promise.resolve(), again: false };
    job.running = (async () => {
      do {
        job.again = false;
        try {
          await this.job(projectId);
        } catch (error) {
          console.error(`golive: the publish of project ${projectId} stopped`, error); // i18n-ignore: a log line for the developer
        }
      } while (job.again && !this.stopped && this.d.enabled?.() !== false);
      this.jobs.delete(projectId);
      // Owed no longer, unless another merge is already waiting for its turn or the power went off first.
      if (!job.again && !this.timers.has(projectId) && this.d.enabled?.() !== false) this.store.clearPending(projectId);
    })();
    this.jobs.set(projectId, job);
  }

  // ------------------------------------------------------------ the job

  private async job(projectId: string): Promise<void> {
    const project = this.d.projects.get(projectId);
    const free = await this.waitForRuns(projectId);
    const live = this.liveTarget(projectId);
    if (!live) return;
    const tip = await branchTip(project.repoPath, project.defaultBranch).catch(() => null);
    if (tip === null) return;
    const liveSha = this.d.publish.store.liveRelease(live.id)?.revision || null;
    const range = await unpublished({ db: this.d.db, repoPath: project.repoPath, branch: project.defaultBranch }, projectId, liveSha, tip);
    if (!range.length) return;
    const ids = range.map((entry) => entry.workItemId);
    let grant = this.store.openGrant(projectId, this.now());
    if (grant) {
      // A grant is for its own work: until all of it is merged, nothing goes out (with it or by the rules).
      const wentLive = this.store.liveIds(projectId);
      if (grant.workItemIds.some((id) => !ids.includes(id) && !wentLive.has(id))) return;
      // All of it went live some other way: the grant has nothing left to do.
      if (!grant.workItemIds.some((id) => ids.includes(id))) {
        this.dropGrant(grant);
        grant = null;
      }
    }
    const boardAutomatic = !grant && settingOf(project.settings)?.state !== 'on';
    if (boardAutomatic) {
      if (boardOptions(this.d.db, projectId).deployColumn) return;
      // The board authorizes automatic delivery while Deploy is off. Keep the separate
      // Go Live switch unchanged so turning Deploy back on restores its manual gate.
      ensureRulesDocument(this.d.knowledge, projectId, BOARD_ACTOR);
      const test = this.testTarget(live);
      for (const target of [live, test]) {
        if (!target) continue;
        const existing = this.d.publish.store.rulesFor(target.id).some(rule => rule.createdBy === BOARD_ACTOR
          && rule.revokedAt === null && (rule.expiresAt === null || Date.parse(rule.expiresAt) > this.now().getTime()));
        if (!existing) this.d.publish.createRule({ targetId: target.id, costLimit: { ...SWITCH_COST },
          requireTestFirst: target.id === live.id && test !== null && checkable(test), expiresAt: null }, BOARD_ACTOR);
      }
    }
    // A publish that waits for the person's decision holds a target: nothing can start now.
    if (!free) return this.wait(projectId, ids, { code: 'busy' });

    let quote: string | null = null;
    if (!grant) {
      const held = this.store.heldIn(projectId, ids).filter((item) => item.state === 'held' || HOLDING.has(item.reason?.code ?? ''));
      if (held.length) {
        const known = new Set(held.map((item) => item.workItemId));
        this.wait(projectId, ids.filter((id) => !known.has(id)), { code: 'behind', title: this.titleOf(held[0]!.workItemId) });
        return;
      }
      const rules = rulesText(this.d.knowledge, projectId)?.text ?? '';
      if (!rules.trim()) return this.wait(projectId, ids, { code: 'no_decision' });
      const items = await Promise.all(range.map((entry) => this.rangeItem(project.repoPath, entry)));
      const decision = await decidePublish(this.d.agent, {
        rules, items, now: this.now(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, locale: this.d.locale(),
      });
      if (decision.action === 'none') return this.wait(projectId, ids, { code: 'no_decision' });
      if (decision.action === 'wait_for_person') return this.wait(projectId, ids, { code: 'rules', reason: decision.reason, quote: decision.quote });
      quote = decision.quote;
    }

    // The grant is spent once a run of it starts; a publish that could not start keeps it for the next merge.
    // Its rules stand until the job is over: Live comes after Test.
    let spent = false;
    const started = () => {
      if (grant && !spent) this.store.useGrant(grant.id, this.now());
      spent = true;
    };
    const mayStart = () => !boardAutomatic || !boardOptions(this.d.db, projectId).deployColumn;
    try {
      if (!mayStart()) return;
      const test = this.ruledTest(live);
      if (test) {
        const tested = await this.publishTo(test, tip, null, grant !== null, started, mayStart);
        if (!tested.ok) return this.wait(projectId, ids, tested.reason);
      }
      if (!mayStart()) return;
      const published = await this.publishTo(live, tip, quote, grant !== null, started, mayStart);
      if (!published.ok) return this.wait(projectId, ids, published.reason);
    } catch (error) {
      console.error(`golive: the publish of project ${projectId} could not start`, error); // i18n-ignore: a log line for the developer
      return this.wait(projectId, ids, isRunActive(error) ? { code: 'busy' } : { code: 'publish_error' });
    } finally {
      if (grant && spent) for (const id of grant.ruleIds) this.revoke(id, grant.actor);
    }
  }

  /** One publish of `sha` to the target, started by its standing rule, and its end. */
  private async publishTo(target: DeploymentTarget, sha: string, quote: string | null, byPerson: boolean, started: () => void, mayStart: () => boolean): Promise<Outcome> {
    const plan = await this.d.publish.createPlan(target.id, 'publish', GOLIVE_ACTOR, sha);
    if (!mayStart()) return { ok: false, reason: { code: 'merge_only' } };
    const refusal = this.d.publish.whyNotCovered(plan.id);
    if (refusal !== null) return { ok: false, reason: { code: 'not_covered', refusal } };
    if (quote !== null && target.environment === 'live') this.quotes.set(plan.id, quote);
    if (byPerson) this.granted.add(plan.id);
    const run = this.d.publish.startRun(plan.id, plan.planHash, GOLIVE_ACTOR);
    started();
    const done = await this.d.publish.engine.settled(run.id);
    await this.recording.get(run.id);
    if (done.state === 'succeeded' || done.state === 'partially_succeeded') return { ok: true };
    return { ok: false, reason: { code: target.environment === 'test' ? 'test_failed' : 'live_failed', runId: run.id } };
  }

  /** The items wait for the person, each with an entry, and the Hub is told. */
  private wait(projectId: string, all: string[], reason: WaitReason): void {
    // An item that already waits for the same reason gets no second entry or note.
    const same = JSON.stringify(reason);
    const workItemIds = all.filter((id) => {
      const item = this.store.item(id);
      return !(item?.state === 'waiting' && JSON.stringify(item.reason) === same);
    });
    if (!workItemIds.length) return;
    for (const workItemId of workItemIds) {
      this.store.setItem({ workItemId, projectId, state: 'waiting', reason, releaseId: null });
      this.store.addEntry({ projectId, workItemId, kind: 'waiting', payload: { reason: reason as never } });
    }
    this.d.events.append({ projectId, type: 'golive.waiting', payload: { workItemIds, code: reason.code }, actor: GOLIVE_ACTOR });
    this.d.chat?.()?.noteGoLive(workItemIds, { kind: 'publish_waiting', reason });
    this.notify(projectId, 'waiting', null, null);
  }

  // ------------------------------------------------------------ what went live

  /** Records what a settled publish run did, whoever started it; the job waits for it (`recording`). */
  private record(runId: string): void {
    const done = this.recorded(runId)
      .catch((error: unknown) => console.error(`golive: what run ${runId} did could not be recorded`, error)) // i18n-ignore: a log line for the developer
      .finally(() => this.recording.delete(runId));
    this.recording.set(runId, done);
  }

  /**
   * A publish that went up marks the work it carried: on Live, every item merged since the release
   * before it is live, with an entry, a Hub note and a notice; on Test, an entry only. A publish that
   * failed gives the work it would have carried an entry and a notice.
   */
  private async recorded(runId: string): Promise<void> {
    const store = this.d.publish.store;
    const run = store.run(runId);
    const plan = run ? store.plan(run.planId) : null;
    const target = run ? store.target(run.targetId) : null;
    if (!run || !plan || !target) return;
    const project = this.d.projects.get(target.projectId);
    const rangeDeps = { db: this.d.db, repoPath: project.repoPath, branch: project.defaultBranch };
    if (plan.kind === 'rollback') return this.rolledBack(run, target, rangeDeps);
    if (plan.kind !== 'publish') return;
    const environment = target.environment;
    if (run.state === 'failed') {
      const base = this.liveRevision(target);
      const ids = (await unpublished(rangeDeps, project.id, base, plan.sourceRevision.sha)).map((entry) => entry.workItemId);
      for (const workItemId of ids) this.store.addEntry({ projectId: project.id, workItemId, kind: 'failed', payload: { environment, runId } });
      if (ids.length) this.d.chat?.()?.noteGoLive(ids, { kind: 'publish_failed', environment });
      this.notify(project.id, 'failed', null, runId);
      return;
    }
    const release = run.releaseId ? store.release(run.releaseId) : null;
    if (!release) return;
    const before = environment === 'live'
      ? (run.previousReleaseId ? store.release(run.previousReleaseId)?.revision || null : null)
      : this.liveRevision(target);
    const ids = (await unpublished(rangeDeps, project.id, before, release.revision)).map((entry) => entry.workItemId);
    const by = this.byOf(run, plan.id);
    const quote = environment === 'live' ? this.quotes.get(plan.id) : undefined;
    this.quotes.delete(plan.id);
    this.granted.delete(plan.id);
    const payload = {
      environment, sha: release.revision, subject: plan.sourceRevision.sha === release.revision ? plan.sourceRevision.subject : null,
      url: release.url, by, runId, ...(quote && by === 'rules' ? { quote } : {}),
    };
    for (const workItemId of ids) {
      if (environment === 'live') this.store.setItem({ workItemId, projectId: project.id, state: 'live', reason: null, releaseId: release.id });
      this.store.addEntry({ projectId: project.id, workItemId, kind: 'published', payload });
    }
    if (environment !== 'live') return;
    if (ids.length) {
      this.d.chat?.()?.noteGoLive(ids, { kind: 'published', environment, url: release.url, sha: release.revision, subject: payload.subject, by });
      this.d.events.append({ projectId: project.id, type: 'golive.published', payload: { workItemIds: ids, runId, releaseId: release.id }, actor: GOLIVE_ACTOR });
    }
    this.notify(project.id, 'published', release.url, runId);
  }

  /**
   * A rollback of Live that went up takes the work its version does not contain back out of Live: it
   * waits, held, until the person publishes it again (design §10). An earlier version Orqestria did not
   * make (no commit known) is left alone: which work it holds cannot be told.
   */
  private async rolledBack(run: DeploymentRun, target: DeploymentTarget, d: { db: Db; repoPath: string; branch: string }): Promise<void> {
    if (target.environment !== 'live' || run.state === 'failed') return;
    const release = run.releaseId ? this.d.publish.store.release(run.releaseId) : null;
    if (!release?.revision) return;
    const gone: string[] = [];
    for (const workItemId of this.store.liveIds(target.projectId)) {
      const merge = mergeShaOf(d.db, workItemId, d.branch);
      if (merge && !(await contains(d.repoPath, merge, release.revision))) gone.push(workItemId);
    }
    for (const workItemId of gone) {
      this.store.setItem({ workItemId, projectId: target.projectId, state: 'waiting', reason: { code: 'rolled_back' }, releaseId: null });
      this.store.addEntry({ projectId: target.projectId, workItemId, kind: 'waiting', payload: { reason: { code: 'rolled_back' } } });
    }
    if (gone.length) this.d.events.append({ projectId: target.projectId, type: 'golive.rolled_back', payload: { workItemIds: gone, runId: run.id }, actor: GOLIVE_ACTOR });
  }

  /** Whether the run went by the rules, or by the person: a click, a grant, or a rule of their own on the Publish page. */
  private byOf(run: DeploymentRun, planId: string): 'rules' | 'person' {
    const approval = this.d.publish.store.approvalsFor(run.planId).at(-1);
    return approval?.scope === 'rule' && approval.actor === GOLIVE_ACTOR && !this.granted.has(planId) ? 'rules' : 'person';
  }

  /** The commit that is live on the target's environment pair: Live's own release. */
  private liveRevision(target: DeploymentTarget): string | null {
    const live = target.environment === 'live' ? target : this.liveTarget(target.projectId);
    return live ? this.d.publish.store.liveRelease(live.id)?.revision || null : null;
  }

  private notify(projectId: string, what: 'published' | 'waiting' | 'failed', url: string | null, runId: string | null): void {
    const title = this.d.projects.get(projectId).name;
    this.d.notices?.notify({ type: 'golive', what, title, url, subject: { kind: 'publish', projectId, title, runId } });
  }

  /**
   * Waits for every publish run that holds a target of the project; false when one still holds it after
   * that (a run waiting for the person's decision ends only when they decide).
   */
  private async waitForRuns(projectId: string): Promise<boolean> {
    for (let round = 0; round < 10; round++) {
      const active = this.d.publish.store.targetsOf(projectId).map((target) => this.d.publish.store.activeRunFor(target.id)).filter((run) => run !== null);
      if (!active.length) return true;
      await Promise.all(active.map((run) => this.d.publish.engine.settled(run!.id).catch(() => undefined)));
    }
    return false;
  }

  private titleOf(workItemId: string): string {
    return (this.d.db.prepare('SELECT title FROM work_items WHERE id = ?').get(workItemId) as { title: string } | undefined)?.title ?? '';
  }

  private async rangeItem(repoPath: string, entry: { workItemId: string; mergeSha: string }): Promise<RangeItem> {
    const row = this.d.db.prepare('SELECT title, description FROM work_items WHERE id = ?').get(entry.workItemId) as { title: string; description: string | null } | undefined;
    const change = await changeOf(repoPath, `${entry.mergeSha}^1`, entry.mergeSha).catch(() => changeOf(repoPath, null, entry.mergeSha));
    return { workItemId: entry.workItemId, title: row?.title ?? '', description: row?.description ?? '', ...change };
  }

  // ------------------------------------------------------------ lookups

  /** The Live target that has a release (the `app` component's when there are several). */
  liveTarget(projectId: string): DeploymentTarget | null {
    const lives = this.d.publish.store.targetsOf(projectId)
      .filter((target) => target.environment === 'live' && target.state !== 'archived' && this.d.publish.store.releases(target.id).length > 0);
    return lives.find((target) => target.component === 'app') ?? lives[0] ?? null;
  }

  /**
   * The Test target the automatic path goes through: set up, with a standing rule that stands. A Test set
   * up after the switch has none, so it is left out until the person sets the switch again.
   */
  private ruledTest(live: DeploymentTarget): DeploymentTarget | null {
    const test = this.testTarget(live);
    const at = this.now().getTime();
    const ruled = test && this.d.publish.store.rulesFor(test.id).some((rule) => rule.revokedAt === null && (rule.expiresAt === null || at < Date.parse(rule.expiresAt)));
    return ruled ? test : null;
  }

  /** The Test target of the same component that is set up, if any. */
  testTarget(live: DeploymentTarget): DeploymentTarget | null {
    return this.d.publish.store.targetsOf(live.projectId)
      .find((target) => target.environment === 'test' && target.component === live.component && target.state === 'ready') ?? null;
  }

  private testAccessKey(projectId: string, live: DeploymentTarget | null): boolean {
    const test = live ? this.testTarget(live) : this.d.publish.store.targetsOf(projectId).find((target) => target.environment === 'test' && target.state === 'ready') ?? null;
    if (!test || test.provider !== 'vercel' || !checkable(test)) return false;
    return !this.d.publish.store.releases(test.id).some((release) => this.d.publish.store.run(release.runId)?.state === 'succeeded');
  }

  private saveSetting(projectId: string, setting: GoLiveSetting, actor: string): void {
    const project = this.d.projects.get(projectId);
    this.d.projects.update(projectId, { settings: { ...project.settings, [SETTING_KEY]: setting } }, actor);
    this.d.events.append({ projectId, type: 'golive.switched', payload: { state: setting.state }, actor });
  }

  private revoke(ruleId: string, actor: string): void {
    try {
      if (this.d.publish.store.rule(ruleId)?.revokedAt === null) this.d.publish.revokeRule(ruleId, actor);
    } catch (error) {
      console.error(`golive: rule ${ruleId} could not be revoked`, error); // i18n-ignore: a log line for the developer
    }
  }

  private now(): Date {
    return this.d.now?.() ?? new Date();
  }
}

/** The setting as stored, or null when the switch was never set. */
export function settingOf(settings: Record<string, unknown>): GoLiveSetting | null {
  const value = settings[SETTING_KEY];
  if (!value || typeof value !== 'object') return null;
  const state = (value as Record<string, unknown>)['state'];
  return state === 'on' || state === 'off' ? value as GoLiveSetting : null;
}

/** A Test the app check can open: not one the person declined Vercel's access key for. */
function checkable(test: DeploymentTarget): boolean {
  const configuration = test.configuration;
  return !(configuration && typeof configuration === 'object' && !Array.isArray(configuration) && configuration['automationBypass'] === false);
}

/** Publish refused the start because another run holds the target. */
function isRunActive(error: unknown): boolean {
  return error instanceof DomainError && (error.details as { reason?: unknown } | undefined)?.reason === 'run_active';
}
