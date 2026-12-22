/**
 * The Agent Hub's prepared ideas: per project, team agent and language a pool of product ideas,
 * made ahead of time so an agent's start screen has them when it opens, and the project overview
 * those ideas are grounded in.
 *
 * - **Two kinds of job.** A scan reads the repository once, read-only, and writes the "Project
 *   overview" Knowledge Base document. A batch asks the CLI's balanced model, in an empty folder of its
 *   own, for up to 4 ideas for each of up to 6 agents at once, or none; everything it needs is in the prompt.
 * - **One worker per project.** Jobs a person asked for (an open, a refresh, a saved goal) run before
 *   queued background work; the same job is never queued twice.
 * - **The opened agent first, alone.** An open or a saved goal queues a batch for that agent only,
 *   taking it out of a queued background batch. When it is over, and when a scan stored the overview,
 *   the rest of the team is prefetched: every other agent whose pool needs filling, in background
 *   batches of up to 6. A background batch that is over prefetches nothing, and nothing is
 *   prefetched while `hub.suggestions` is off.
 * - **No wait for the first scan.** On a repository with code but no overview yet, an opened agent's
 *   batch runs before the scan while the scan is still queued, on a glance of the repository
 *   (`repoGlance`) instead of the overview. The overview the scan stores makes every pool made
 *   without it due, the opened agents' too.
 * - **Slots.** A job a person asked for waits for a slot like a hub reply. Background work (the
 *   30-minute tick, the prefetch) never queues: it starts only while `hub.suggestions` is on, a slot
 *   is free at once with another left free (a provider with one slot, as without a fresh quota
 *   reading, only while nothing runs on it), nobody waits, the machine is not busy and the provider
 *   is below its soft quota limit, and is dropped otherwise, which is no failure. Once real work has
 *   to wait for its provider, it stops at once, also no failure, and a later tick takes it up again.
 *   A background batch leaves out the agents whose pools were filled since it was queued, and does
 *   not run without one.
 * - **Which CLI.** Only one whose MCP servers can all be off (chooseCli): Claude Code, else Codex,
 *   else Antigravity in an isolated home. A batch retries a failed CLI on the next usable provider, each at most once,
 *   and asks it for the agents an answer left without readable ideas;
 *   cancellation and the application licence gate stop it. Without one nothing runs or backs off, and the Hub reports the provider as
 *   unavailable. For a few minutes after a batch found none, opens and ticks queue nothing.
 * - **When a pool needs filling** is `poolDue`: when the product or the agent changed, or its ideas were
 *   all taken up; never for its count or age alone. Background work makes a pool at most once a day. A failed batch keeps the pool as it was and backs
 *   off 1 h, then 6 h, then 24 h. An open skips the back-off once per failure streak; a run that
 *   skipped it (an open or a refresh) leaves the back-off as it was when it fails too. A job that
 *   throws is logged and backs off the same way, so it is not paid for again at every open. A run
 *   that ends without storing what it was asked for is logged in one line of metadata (how it ended,
 *   how long, how much it answered), never its prompt or answer; a stop and a scan held back by a
 *   person's edit are no failure and not logged.
 * - **The open hub is told** (`hub.suggestions_ready`) whenever a batch is over, whatever came of
 *   it, so it shows the new ideas or drops its "Preparing ideas…" line. Its reload only reads
 *   (`fill: false`): a failed or dropped batch is not run again on demand by the news of its end.
 * - **Language.** A pool belongs to one locale; background work for a project uses the locale of its
 *   last open, and the overview is written in it.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { m, type Locale } from '@orqestria/i18n';
import { listMcp, type ProviderId } from '@orqestria/providers';
import { levelModel } from './engines.ts';
import type { Agent, AgentRegistry } from './agents.ts';
import { cortexAgent } from './chat.ts';
import { isUniqueViolation, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import { repositoryUnreadable } from './git.ts';
import type { EventStore } from './events.ts';
import type { ExecutionBackend } from './execution/backend.ts';
import { commitsSince, repoFacts, repoGlance, type RepoFacts } from './hubRepo.ts';
import { agentSuggestionContext, projectSuggestionContext, type SuggestionAgentContext, type SuggestionProjectContext, type SuggestionRoadmap, type SuggestionRoadmapEvidence } from './hubSuggestionContext.ts';
import { IDEAS_PROMPT_VERSION, ideasPrompt, overviewFrom, parseIdeas, scanPrompt, type IdeaAgent, type IdeasInput } from './hubSuggestionPrompts.ts';
import { HubSuggestionStore, TITLE_WINDOW_MS, isProviderSuggestionError, type HubIdea, type PoolKey, type PoolState, type SuggestionError } from './hubSuggestionStore.ts';
import { BRIEF_KEY, OVERVIEW_CHARS, OVERVIEW_KEY, type DocumentText, type KnowledgeStore } from './knowledge.ts';
import { withBaseLocale } from './locale.ts';
import { chooseCli, inFreshFolder, type Cli } from './mcpReadme.ts';
import type { Project, ProjectRegistry } from './projects.ts';
import type { ProviderHealthService } from './providerHealth.ts';
import type { ProviderMonitor } from './providerMonitor.ts';
import { briefOpening } from './roadmap/snapshot.ts';
import type { SettingsStore } from './settings.ts';
import type { SkillRegistry } from './skills.ts';
import type { WorkItemStore } from './workItems.ts';
import { withWebRule } from './workflow/prompts.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The ideas an agent's start screen shows. */
export const IDEAS_SHOWN = 4;
/** Agents asked for in one batch run. */
const AGENTS_PER_BATCH = 6;
/** Background work leaves a pool made within this alone; an open does not. */
const POOL_REST_MS = DAY;
/** A pool is out of date after this many commits. */
const POOL_MAX_COMMITS = 10;
/** The overview is out of date after this many commits, or after this long with at least one commit. */
const OVERVIEW_MAX_COMMITS = 20;
const OVERVIEW_MAX_AGE_MS = 7 * DAY;
/** Waits after the 1st, 2nd and 3rd (and every later) failure in a row. */
const BACKOFF_MS = [HOUR, 6 * HOUR, DAY] as const;
const TICK_MS = 30 * MINUTE;
/** The tick looks at projects whose hub was opened within this. */
const OPENED_WITHIN_MS = 7 * DAY;
/** Work one tick queues across all projects. */
const SCANS_PER_TICK = 1;
const BATCHES_PER_TICK = 4;
const SCAN_TIMEOUT_MS = 10 * MINUTE;
const BATCH_TIMEOUT_MS = 6 * MINUTE;
/** What a batch prompt carries at most. */
const BOARD_ITEMS = 40;
const COMMIT_LINES = 20;
const EARLIER_TITLES = 60;
const TEAM_IDEAS = 60;
/** The overview as stored, cut at a line; it is read up to OVERVIEW_CHARS. */
const OVERVIEW_STORED_CHARS = 16_000;
/** The empty folders the batch runs start in, under the data folder. */
const RUNS_FOLDER = 'hub-runs';
/** The provenance source of a scan's revisions and proposals. */
const SCAN_SOURCE = 'hub_scan';
const READY_EVENT = 'hub.suggestions_ready';
const ACTOR = 'system';
/** After a batch found no CLI it could confine (chooseCli), opens and ticks queue nothing for this long. */
const NO_CLI_MS = 5 * MINUTE;
/** Why a run's signal was aborted. */
const STOPPED = 'stopped';
const TIMED_OUT = 'timeout';

export interface HubSuggestionsView {
  ideas: HubIdea[]; reserve: HubIdea[]; preparing: boolean; emptyRepo: boolean; needsGoal: boolean;
  status: 'ready' | 'preparing' | 'failed' | 'unavailable' | 'empty';
  error: SuggestionError | null;
  retryAt: string | null;
}

/** What a pool is checked against: the state of the project and the agent now. */
export interface PoolInputs { usedUp: boolean; commitsSincePool: number; overviewVersion: number | null; briefVersion: number | null; fingerprint: string }

/** No ideas and nothing on the way. The UI presents an explicit empty state. */
const EMPTY: HubSuggestionsView = { ideas: [], reserve: [], preparing: false, emptyRepo: false, needsGoal: false, status: 'empty', error: null, retryAt: null };

/** Whether a pool needs a new batch: none yet, out of date, used up, or made from older inputs. */
export function poolDue(pool: PoolState | null, inputs: PoolInputs): boolean {
  if (!pool || pool.madeAt === null) return true;
  if (inputs.usedUp) return true;
  if (inputs.commitsSincePool >= POOL_MAX_COMMITS) return true;
  if ((inputs.overviewVersion ?? 0) > (pool.overviewVersion ?? 0)) return true;
  if ((inputs.briefVersion ?? 0) > (pool.briefVersion ?? 0)) return true;
  return inputs.fingerprint !== pool.fingerprint;
}

/**
 * The agent as its ideas see it: role, the five persona fields and the skills on for it, with the
 * version of the ideas prompt's rules (a new version makes every pool due once), in a sha256.
 */
export function agentFingerprint(agent: Agent, skillIds: string[], promptVersion = IDEAS_PROMPT_VERSION): string {
  const p = agent.persona;
  const fields = [promptVersion, agent.role, p.expertise ?? '', p.primaryObjective ?? '', p.successCriteria ?? '', p.mustDo ?? '', p.mustNotDo ?? '', [...skillIds].sort()];
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

interface Job {
  kind: 'scan' | 'batch';
  projectId: string;
  locale: Locale;
  /** A batch's agents; empty for a scan. An open takes its agent out of a queued background batch (claim). */
  agentIds: string[];
  /** Asked for by a person: it waits for a slot, and runs before background work. */
  onDemand: boolean;
  /** A person asked for other ideas than the ones shown, so those are not brought again (refresh). */
  other?: boolean;
  /** Kind, language and agent set: one job per key is queued or running. */
  key: string;
  /** Who waits for the job (scanNow): told whether it stored an overview. */
  waiters?: Array<(stored: boolean) => void>;
}

interface ProjectQueue {
  queued: Job[];
  running: { job: Job; controller: AbortController } | null;
  worker: Promise<void> | null;
}

/** A project's state at one moment, for the due checks and a batch's inputs. */
interface Snapshot {
  project: Project;
  facts: RepoFacts;
  overview: DocumentText | null;
  overviewVersion: number;
  brief: DocumentText | null;
  context: SuggestionProjectContext;
  agents: Map<string, SuggestionAgentContext>;
  board: string[];
  closedBoard: string[];
  /** Every main item's title and whether it is over, without its running state. */
  boardOutline: string[];
  /** Commits on the head since `sha`: 0 at the head itself, Infinity when `sha` is not behind it (a reset, a new history). */
  commits(sha: string | null): Promise<number>;
}

/** What a run that was not cancelled tells about itself, for the log line of one that stored nothing. */
interface RunFacts { model: string | null; seconds: number; answerChars: number; exitCode: number | null }

/** A failed run's `why` names how it failed (a timeout, the error class), never what the CLI said. */
type Outcome = ({ kind: 'answer'; answer: string } & RunFacts) | ({ kind: 'failed'; why: string; error: SuggestionError } & RunFacts) | { kind: 'cancelled' };

const jobKey = (kind: Job['kind'], locale: Locale, agentIds: string[]) => `${kind} ${locale} ${[...agentIds].sort().join(',')}`;
const isGitError = repositoryUnreadable;

/** The text cut to `max` characters at the last line break before it. */
function cutAtLine(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const at = head.lastIndexOf('\n');
  return (at > 0 ? head.slice(0, at) : head).trimEnd();
}

export class HubSuggestionService {
  private readonly d: {
    db: Db; events: EventStore; projects: ProjectRegistry; agents: AgentRegistry; workItems: WorkItemStore;
    skills: SkillRegistry; knowledge: KnowledgeStore; settings: SettingsStore; monitor: ProviderMonitor;
    providers: ProviderHealthService; backend: ExecutionBackend; home: string;
    /** The model levels of the System page: a batch runs on Balanced (engines.ts levelModel). */
    levels?: () => Record<ProviderId, { balanced: string }>;
    /** The Roadmap, whose empty goal the goal field fills too (Roadmap design C24). */
    roadmap?: SuggestionRoadmap;
    roadmapEvidence?: SuggestionRoadmapEvidence;
  };
  private readonly store: HubSuggestionStore;
  private readonly list: typeof listMcp;
  private readonly mcpHome: string;
  private readonly now: () => number;
  private readonly scanTimeoutMs: number;
  private readonly batchTimeoutMs: number;
  private readonly queues = new Map<string, ProjectQueue>();
  /** Fills a saved goal started, until they have queued their jobs. */
  private readonly pending = new Set<Promise<void>>();
  /** Until when there is no CLI to run a batch on, as the last batch's chooseCli answered. */
  private noCliUntil = 0;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(d: {
    db: Db; events: EventStore; projects: ProjectRegistry; agents: AgentRegistry; workItems: WorkItemStore;
    skills: SkillRegistry; knowledge: KnowledgeStore; settings: SettingsStore; monitor: ProviderMonitor;
    providers: ProviderHealthService; backend: ExecutionBackend;
    levels?: () => Record<ProviderId, { balanced: string }>;
    roadmap?: SuggestionRoadmap;
    roadmapEvidence?: SuggestionRoadmapEvidence;
    /** The data folder: the batch runs' empty folders are made under it. */
    home: string;
    mcpList?: typeof listMcp;
    /** Whose Codex plugin files tell which plugin brings which MCP server (chooseCli); the person's home by default. */
    mcpHome?: string;
    now?: () => number; scanTimeoutMs?: number; batchTimeoutMs?: number;
  }) {
    this.d = d;
    this.now = d.now ?? Date.now;
    this.store = new HubSuggestionStore(d.db, this.now);
    this.list = d.mcpList ?? listMcp;
    this.mcpHome = d.mcpHome ?? homedir();
    this.scanTimeoutMs = d.scanTimeoutMs ?? SCAN_TIMEOUT_MS;
    this.batchTimeoutMs = d.batchTimeoutMs ?? BATCH_TIMEOUT_MS;
  }

  // ------------------------------------------------------------------ requests

  /**
   * The agent's ideas to show (up to 4), up to 4 ready replacements, and whether a fill is on its way.
   * An open whose pool needs filling queues a batch for this agent alone, and the scan after it when
   * the repository has code but no overview yet; an agent in a queued background batch is taken out
   * of it and filled so. A repository that cannot be read, an archived project and an agent that is
   * not an active member of the team get no ideas. With `fill: false` (the hub's reload after an
   * event) it only reads: nothing is queued or taken out, the back-off's bypass is not spent and the
   * open is not recorded.
   */
  async view(projectId: string, agentId: string, locale: Locale, options: { fill?: boolean } = {}): Promise<HubSuggestionsView> {
    const fill = options.fill ?? true;
    const project = this.d.projects.get(projectId);
    if (project.status === 'archived') return { ...EMPTY };
    if (fill) this.store.opened(projectId, locale);
    let snap: Snapshot;
    try {
      snap = await this.snapshot(project);
    } catch (error) {
      if (isGitError(error)) return { ...EMPTY, status: 'unavailable', error: 'repository_unavailable' };
      throw error;
    }
    const emptyRepo = snap.facts.empty;
    const needsGoal = emptyRepo && !snap.brief && !snap.context.hasGoal;
    const agent = this.teamAgent(agentId, projectId);
    if (!agent) return { ...EMPTY, emptyRepo, needsGoal };
    const key: PoolKey = { projectId, agentId, locale };
    // A queued background batch does not count: the fill takes the agent out of it (claim).
    if (fill && !this.covered(key, false, true) && !this.noCli() && (await this.due(snap, agent, locale))) {
      const pool = this.store.pool(key);
      const waiting = this.waiting(pool?.retryAt ?? null);
      // In back-off an open skips it, once per failure streak.
      if (!waiting || !pool?.bypassed) {
        if (waiting) this.store.setBypassed(key);
        await this.fill(snap, agent, locale);
      }
    }
    const pool = this.store.pool(key);
    // Keep old ideas through a refresh failure only while their source still describes this project.
    // A completed task or changed decision must not return as a current recommendation.
    const current = pool?.fingerprint === this.fingerprint(snap, agent)
      && (pool.overviewVersion ?? 0) === (snap.overview?.version ?? 0)
      && (pool.briefVersion ?? 0) === (snap.brief?.version ?? 0);
    const ready = current ? this.store.ready(key, IDEAS_SHOWN * 2) : [];
    const ideas = ready.slice(0, IDEAS_SHOWN);
    const reserve = ready.slice(IDEAS_SHOWN);
    const preparing = this.covered(key);
    const error = preparing ? null : this.noCli() ? (isProviderSuggestionError(pool?.error) ? pool.error : 'provider_unavailable') : pool?.error ?? (pool?.failures ? 'generation_failed' : null);
    const status = preparing ? 'preparing' : isProviderSuggestionError(error) || error === 'provider_unavailable' || error === 'repository_unavailable' ? 'unavailable' : error ? 'failed' : ideas.length ? 'ready' : 'empty';
    return { ideas, reserve, preparing, emptyRepo, needsGoal, status, error, retryAt: preparing ? null : this.noCli() ? new Date(this.noCliUntil).toISOString() : pool?.retryAt ?? null };
  }

  /** Marks one of the project's ready ideas used; false when it was not ready (used twice, say). */
  use(projectId: string, suggestionId: string): { used: boolean } {
    return { used: this.store.use(projectId, suggestionId) };
  }

  /**
   * New ideas for one agent: a batch for it alone, which ignores the back-off. Its ready ideas stay
   * until the new ones are stored (a failed refresh keeps them), and only then are the titles shown so
   * far in the prompt as earlier ideas, so other ones are proposed. It looks for a CLI itself, so it also runs
   * right after a sign-in.
   */
  refresh(projectId: string, agentId: string, locale: Locale): void {
    this.d.projects.get(projectId);
    if (!this.teamAgent(agentId, projectId)) throw new DomainError('not_found', m.srv_chat_hub_agent_unknown(), { agentId });
    this.enqueue({ ...this.job('batch', projectId, locale, [agentId], true), other: true });
  }

  /**
   * The project's overview now, without waiting for a Hub open: an on-demand scan, or the one already
   * queued or running. True when it stored an overview; false when none was due (one is current, a
   * person's edit waits on a proposal), no CLI could run it or it failed.
   */
  scanNow(projectId: string, locale: Locale): Promise<boolean> {
    this.d.projects.get(projectId);
    return new Promise<boolean>((resolve) => {
      const queue = this.queues.get(projectId);
      const current = queue?.running?.job.kind === 'scan' ? queue.running.job : queue?.queued.find((job) => job.kind === 'scan');
      if (current) {
        (current.waiters ??= []).push(resolve);
        if (queue && !current.onDemand && queue.queued.includes(current)) this.promote(queue, current);
        return;
      }
      const job = { ...this.job('scan', projectId, locale, [], true), waiters: [resolve] };
      if (!this.enqueue(job)) resolve(false);
    });
  }

  /**
   * The person's goal for an empty project, written as the project brief the setup assistant writes.
   * Every pool of the project is then out of date: the opened agent's is filled first and alone, and
   * the rest of the team is prefetched after it.
   */
  saveGoal(projectId: string, input: { text: string; agentId: string | null }, actor: string, locale: Locale): { documentId: string } {
    const project = this.d.projects.get(projectId);
    const exists = () => new DomainError('conflict', m.srv_chat_hub_goal_exists());
    let documentId: string;
    try {
      // Checked and written in one transaction, so two quick saves cannot both find no brief.
      documentId = transaction(this.d.db, () => {
        if (this.d.knowledge.brief(projectId)) throw exists();
        const doc = { projectId, docType: 'spec' as const, title: m.srv_setup_brief_title({}, { locale }), content: input.text.trim(), canonicalKey: BRIEF_KEY };
        const id = this.d.knowledge.createDocument(doc, actor).document.id;
        // The Roadmap's goal is the brief's opening while the person has written none there.
        const plan = this.d.roadmap?.plan(projectId);
        const opening = briefOpening(input.text);
        if (plan && !plan.goal && opening) this.d.roadmap!.updatePlan(projectId, { goal: opening, expectedVersion: plan.version }, actor);
        return id;
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw exists();
      throw error;
    }
    this.store.markProjectOutOfDate(projectId);
    const leader = input.agentId ? this.teamAgent(input.agentId, projectId) : null;
    if (leader && !this.stopped) {
      const beforeGoal = this.queues.get(projectId)?.running?.job ?? null;
      const fill = withBaseLocale(async () => {
        if (!this.noCli()) await this.fill(await this.snapshot(project), leader, locale, { beforeGoal });
      }).catch((error: unknown) => {
        // A repository that cannot be read gets no fill; the next open shows why.
        if (!isGitError(error)) console.error('hub ideas after a saved goal failed', error); // i18n-ignore: log line
      }).finally(() => this.pending.delete(fill));
      this.pending.add(fill);
    }
    return { documentId };
  }

  // ------------------------------------------------------------------ background

  /**
   * One round of background work over the projects opened in the last 7 days, each in the locale of
   * its last open: at most one scan and four batches in all. A project with code but no overview yet
   * gets its scan only, so its pools are not made twice (the overview it stores prefetches them); one
   * whose repository cannot be read backs off.
   */
  async tick(): Promise<void> {
    if (this.stopped || !this.d.settings.get('runtime.enabled') || !this.d.settings.get('hub.suggestions') || this.noCli()) return;
    const budget = { scans: SCANS_PER_TICK, batches: BATCHES_PER_TICK };
    for (const { projectId, locale } of this.store.recentlyOpened(new Date(this.now() - OPENED_WITHIN_MS).toISOString())) {
      if (this.stopped || (budget.scans === 0 && budget.batches === 0)) return;
      try {
        await this.tickProject(projectId, locale, budget);
      } catch (error) {
        // One project's trouble does not hold up the others. Nothing ran for it, so nothing backs off.
        console.error('hub ideas tick failed for a project', error); // i18n-ignore: log line
      }
    }
  }

  start(intervalMs = TICK_MS): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.tick().catch((error: unknown) => console.error('hub ideas tick failed', error)), intervalMs); // i18n-ignore: log line
    this.timer.unref();
  }

  /** For good: queued jobs are dropped and running ones stopped, which is no failure for the back-off. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const queue of this.queues.values()) {
      for (const job of queue.queued) for (const resolve of job.waiters ?? []) resolve(false);
      queue.queued.length = 0;
      queue.running?.controller.abort(STOPPED);
    }
  }

  /** Resolves when every queued job has finished (tests). */
  async idle(): Promise<void> {
    for (;;) {
      const busy = [...this.pending, ...[...this.queues.values()].flatMap((queue) => (queue.worker ? [queue.worker] : []))];
      if (!busy.length) return;
      await Promise.allSettled(busy);
    }
  }

  private async tickProject(projectId: string, locale: Locale, budget: { scans: number; batches: number }): Promise<void> {
    const project = this.existing(projectId);
    if (!project || project.status === 'archived') return;
    let snap: Snapshot;
    try {
      snap = await this.snapshot(project);
    } catch (error) {
      if (!isGitError(error)) throw error;
      const state = this.store.project(projectId);
      if (!this.waiting(state.scanRetryAt)) this.store.scanFailed(projectId, this.retryAt(state.scanFailures + 1));
      return;
    }
    if (budget.scans > 0 && (await this.scanDue(snap)) && !this.hasScan(projectId) && this.enqueue(this.job('scan', projectId, locale, [], false))) budget.scans -= 1;
    // The pools wait for the first overview, unless its scan is backing off: then they are made without.
    if (!snap.facts.empty && !snap.overview && !this.waiting(this.store.project(projectId).scanRetryAt)) return;
    while (budget.batches > 0 && !this.stopped) {
      const agents = await this.dueAgents(snap, locale, new Set(), AGENTS_PER_BATCH);
      if (!agents.length || !this.enqueue(this.job('batch', projectId, locale, agents.map((a) => a.id), false))) return;
      budget.batches -= 1;
    }
  }

  // ------------------------------------------------------------------ what is due

  /** The project now: its repository (throws a git error when it cannot be read), overview, brief and skills. */
  private async snapshot(project: Project): Promise<Snapshot> {
    const facts = await repoFacts(project.repoPath);
    const counted = new Map<string, Promise<number>>();
    const commits = (sha: string | null): Promise<number> => {
      if (sha === facts.headSha) return Promise.resolve(0);
      let count = counted.get(sha ?? '');
      if (!count) {
        // 0 for a sha other than the head: that commit is not behind the head (a reset), so it counts as far away.
        count = commitsSince(project.repoPath, sha).then((n) => (n === 0 ? Infinity : n));
        counted.set(sha ?? '', count);
      }
      return count;
    };
    let overview = this.d.knowledge.overview(project.id);
    const overviewVersion = overview?.version ?? 0;
    // Demo replies are not repository evidence after switching to the real backend. Keep the
    // document intact and preserve anything a person has edited or explicitly protected.
    if (this.d.backend.name === 'cli' && overview && !overview.document.humanProtected && this.d.db.prepare(`
      SELECT 1 FROM knowledge_revisions WHERE document_id = ? AND version = ?
        AND json_extract(provenance, '$.source') = 'hub_scan' AND json_extract(provenance, '$.model') = 'scripted'
    `).get(overview.document.id, overview.version)) overview = null;
    return {
      project,
      facts,
      overview,
      overviewVersion,
      brief: this.d.knowledge.brief(project.id),
      context: { excludedDocumentIds: !overview && overviewVersion ? [this.d.knowledge.overview(project.id)!.document.id] : [], ...projectSuggestionContext({ db: this.d.db, projectId: project.id, knowledge: this.d.knowledge, roadmap: this.d.roadmap, roadmapEvidence: this.d.roadmapEvidence }) },
      agents: new Map(),
      board: this.d.workItems.list(project.id).filter((item) => item.state !== 'done' && item.state !== 'cancelled').slice(-BOARD_ITEMS)
        .map((item) => `- [${item.state}] ${item.type}: ${item.title}`), // i18n-ignore: model input
      closedBoard: this.d.workItems.list(project.id).filter((item) => item.state === 'done' || item.state === 'cancelled').slice(-BOARD_ITEMS)
        .map((item) => `- [${item.state}] ${item.type}: ${item.title}`), // i18n-ignore: model input
      boardOutline: this.d.workItems.list(project.id).filter((item) => !item.parentId).map((item) => `${item.state === 'done' || item.state === 'cancelled'} ${item.title}`).sort(), // i18n-ignore: fingerprint
      commits,
    };
  }

  /** Share the exact selected knowledge and skill content between the due check and the batch prompt. */
  private agentContext(snap: Snapshot, agent: Agent): SuggestionAgentContext {
    let context = snap.agents.get(agent.id);
    if (!context) {
      context = agentSuggestionContext({ projectId: snap.project.id, agent, context: snap.context, skills: this.d.skills, knowledge: this.d.knowledge, projectText: [snap.project.name, snap.brief?.content ?? '', snap.overview?.content ?? ''].join('\n') });
      snap.agents.set(agent.id, context);
    }
    return context;
  }

  /** Content revisions, proof and board state invalidate a pool even when Git did not change. */
  private fingerprint(snap: Snapshot, agent: Agent): string {
    return createHash('sha256').update(JSON.stringify([
      agentFingerprint(agent, []), this.agentContext(snap, agent).fingerprint, snap.project.name,
      // An item that starts, waits or goes to review changes nothing about what the product lacks; a new or finished one does.
      snap.boardOutline,
      snap.overview ? [snap.overview.document.id, snap.overview.version] : null,
    ])).digest('hex');
  }

  private async due(snap: Snapshot, agent: Agent, locale: Locale, background = false): Promise<boolean> {
    const key: PoolKey = { projectId: snap.project.id, agentId: agent.id, locale };
    const pool = this.store.pool(key);
    // Made today: it rests, unless it was made before there was an overview to build on.
    if (background && pool?.madeAt && this.now() - Date.parse(pool.madeAt) < POOL_REST_MS && (pool.overviewVersion !== null || !snap.overview)) return false;
    return poolDue(pool, {
      usedUp: this.store.usedUp(key),
      commitsSincePool: pool?.madeAt ? await snap.commits(pool.headSha) : 0,
      overviewVersion: snap.overview?.version ?? null,
      briefVersion: snap.brief?.version ?? null,
      fingerprint: this.fingerprint(snap, agent),
    });
  }

  /**
   * Up to `limit` team agents whose pools need filling and are neither backing off nor on their way
   * (`queuedOnly`: a batch that is running does not count as on its way).
   */
  private async dueAgents(snap: Snapshot, locale: Locale, skip: Set<string>, limit: number, queuedOnly = false): Promise<Agent[]> {
    const found: Agent[] = [];
    for (const agent of this.d.agents.listForProject(snap.project.id)) {
      if (found.length >= limit) break;
      const key: PoolKey = { projectId: snap.project.id, agentId: agent.id, locale };
      if (!agent.active || skip.has(agent.id) || this.covered(key, queuedOnly) || this.waiting(this.store.pool(key)?.retryAt ?? null)) continue;
      if (await this.due(snap, agent, locale, true)) found.push(agent);
      // Checking one agent selects its skills and knowledge in one go. A turn of the loop after each lets the runtime
      // answer in between: without it a team of a hundred agents held its only thread for the whole round.
      await nextTurn();
    }
    return found;
  }

  /**
   * Whether the overview needs a scan: the repository has code, the scan is not backing off, no
   * scan proposal waits on a person's overview, and there is no overview yet, 20 commits landed
   * since the last scan, or 7 days passed with at least one.
   */
  private async scanDue(snap: Snapshot): Promise<boolean> {
    const state = this.store.project(snap.project.id);
    if (snap.facts.empty || this.waiting(state.scanRetryAt) || this.overviewBlocked(snap.project.id)) return false;
    if (!snap.overview) return true;
    const commits = await snap.commits(state.scannedSha);
    if (commits >= OVERVIEW_MAX_COMMITS) return true;
    return commits >= 1 && (!state.scannedAt || this.now() - Date.parse(state.scannedAt) >= OVERVIEW_MAX_AGE_MS);
  }

  /** A person edited the overview and a scan's proposal for it still waits: another scan would only be thrown away. */
  private overviewBlocked(projectId: string): boolean {
    const overview = this.d.knowledge.overview(projectId);
    if (!overview?.document.humanProtected) return false;
    return this.d.knowledge.proposals(overview.document.id, 'pending').some((p) => p.provenance.source === SCAN_SOURCE);
  }

  private waiting(retryAt: string | null): boolean {
    return retryAt !== null && Date.parse(retryAt) > this.now();
  }

  private retryAt(failures: number): string {
    return new Date(this.now() + BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)]!).toISOString();
  }

  /** An active member of the team (not Cortex), or null. */
  private teamAgent(agentId: string, projectId?: string): Agent | null {
    try {
      const agent = this.d.agents.get(agentId);
      if (!agent.active || agent.system) return null;
      if (projectId && this.d.agents.inactiveInProject(projectId).has(agent.id)) return null;
      return agent;
    } catch {
      return null;
    }
  }

  /** The project, or null when it went away. */
  private existing(projectId: string): Project | null {
    try {
      return this.d.projects.get(projectId);
    } catch (error) {
      if (error instanceof DomainError && error.code === 'not_found') return null;
      throw error;
    }
  }

  /**
   * The last batch found no CLI it could confine (chooseCli: none installed and signed in and not
   * held, or Codex cannot have every server off), a few minutes ago at most. Opens and ticks queue
   * nothing meanwhile, and the start screen reports the provider as unavailable.
   */
  private noCli(): boolean {
    return this.noCliUntil > this.now();
  }

  /**
   * Tells the open hub that a batch for these agents is over, whatever came of it: it reloads their
   * ideas, and "Preparing ideas…" goes. The listeners run now; one that throws is logged, so the
   * project's worker goes on.
   */
  private settled(projectId: string, locale: Locale, agentIds: string[]): void {
    try {
      this.d.events.publishEphemeral({ projectId, type: READY_EVENT, payload: { locale, agentIds } });
    } catch (error) {
      console.error('hub ideas ready event failed', error); // i18n-ignore: log line
    }
  }

  // ------------------------------------------------------------------ the queue

  private job(kind: Job['kind'], projectId: string, locale: Locale, agentIds: string[], onDemand: boolean): Job {
    return { kind, projectId, locale, agentIds, onDemand, key: jobKey(kind, locale, agentIds) };
  }

  /**
   * On demand: a batch for `agent` alone, then a scan when the repository has code but no overview
   * yet, so the first ideas do not wait for it (the batch takes a glance of the repository instead).
   * While there is no overview the batch also goes ahead of a scan that is queued, not of one that
   * runs. The rest of the team is prefetched when the batch is over. A saved goal ignores only the
   * job that was running at the save, which may have older inputs. A concurrent view's new batch,
   * or a pool it already filled from the goal, fulfills the same request.
   */
  private async fill(snap: Snapshot, agent: Agent, locale: Locale, goal?: { beforeGoal: Job | null }): Promise<void> {
    const projectId = snap.project.id;
    const scan = !snap.facts.empty && !snap.overview && (await this.scanDue(snap));
    // Nothing waits from here on. Another open may have queued the same meanwhile.
    const key: PoolKey = { projectId, agentId: agent.id, locale };
    if (goal && snap.brief) {
      const pool = this.store.pool(key);
      if (pool?.madeAt && (pool.briefVersion ?? 0) >= snap.brief.version) return;
    }
    const changed = !!goal?.beforeGoal && this.queues.get(projectId)?.running?.job === goal.beforeGoal;
    if (this.claim(key, changed)) return;
    this.enqueue(this.job('batch', projectId, locale, [agent.id], true), { behindRunning: changed, aheadOfScan: !snap.facts.empty && !snap.overview });
    if (scan && !this.hasScan(projectId)) this.enqueue(this.job('scan', projectId, locale, [], true));
  }

  /**
   * The rest of the team, after an on-demand batch is over or a scan stored the overview: background
   * batches of up to 6 for every agent whose pool needs filling, outside back-off and not in a queued
   * batch (a batch's own agents are left out). They start by the background rules, so one that finds
   * no free slot is dropped, and the next open or tick picks its agents up.
   */
  private async prefetch(job: Job): Promise<void> {
    if (this.stopped || !this.d.settings.get('runtime.enabled') || !this.d.settings.get('hub.suggestions') || this.noCli()) return;
    const project = this.existing(job.projectId);
    if (!project || project.status === 'archived') return;
    let snap: Snapshot;
    try {
      snap = await this.snapshot(project);
    } catch (error) {
      // A repository that cannot be read gets nothing; the next open or tick shows or backs off.
      if (isGitError(error)) return;
      throw error;
    }
    if (this.stopped) return;
    const agents = await this.dueAgents(snap, job.locale, new Set(job.kind === 'batch' ? job.agentIds : []), Infinity, true);
    for (let at = 0; at < agents.length; at += AGENTS_PER_BATCH) {
      this.enqueue(this.job('batch', project.id, job.locale, agents.slice(at, at + AGENTS_PER_BATCH).map((a) => a.id), false));
    }
  }

  /**
   * Queues the job unless the same one is queued or running (a queued background one is moved up when
   * asked for); `behindRunning`: the same job that is running does not count, it runs after it;
   * `aheadOfScan`: it goes before a queued scan too. True when queued.
   */
  private enqueue(job: Job, options: { behindRunning?: boolean; aheadOfScan?: boolean } = {}): boolean {
    const { behindRunning = false, aheadOfScan = false } = options;
    if (this.stopped) return false;
    let queue = this.queues.get(job.projectId);
    if (!queue) {
      queue = { queued: [], running: null, worker: null };
      this.queues.set(job.projectId, queue);
    }
    if (!behindRunning && queue.running?.job.key === job.key) return false;
    const same = queue.queued.find((other) => other.key === job.key);
    if (same) {
      if (job.other) same.other = true;
      if (job.onDemand && !same.onDemand) this.promote(queue, same);
      return false;
    }
    this.insert(queue, job, aheadOfScan);
    // What a job writes is stored and read in any language, so it does not run in the language of the request that queued it.
    queue.worker ??= withBaseLocale(() => this.work(job.projectId, queue)).catch((error: unknown) => {
      // Not expected (a job's own trouble is caught in work), but a worker that broke must not stay in the way of the next.
      console.error('hub ideas worker failed', error); // i18n-ignore: log line
      queue.worker = null;
    });
    return true;
  }

  /** On-demand jobs go after the other on-demand ones and before background work; `aheadOfScan`: before a queued scan too. */
  private insert(queue: ProjectQueue, job: Job, aheadOfScan = false): void {
    let at = job.onDemand ? queue.queued.findIndex((other) => !other.onDemand) : -1;
    const scan = aheadOfScan ? queue.queued.findIndex((other) => other.kind === 'scan') : -1;
    if (scan !== -1 && (at === -1 || scan < at)) at = scan;
    if (at === -1) queue.queued.push(job);
    else queue.queued.splice(at, 0, job);
  }

  private promote(queue: ProjectQueue, job: Job): void {
    queue.queued.splice(queue.queued.indexOf(job), 1);
    job.onDemand = true;
    this.insert(queue, job);
  }

  /**
   * A batch for the pool is queued or running (`queuedOnly`: or queued, which is built from the inputs
   * at its start; `askedFor`: a queued one counts only when a person asked for it).
   */
  private covered(key: PoolKey, queuedOnly = false, askedFor = false): boolean {
    const queue = this.queues.get(key.projectId);
    if (!queue) return false;
    const fills = (job: Job) => job.kind === 'batch' && job.locale === key.locale && job.agentIds.includes(key.agentId);
    return (!queuedOnly && queue.running !== null && fills(queue.running.job)) || queue.queued.some((job) => fills(job) && (!askedFor || job.onDemand));
  }

  /**
   * As `covered`, but a queued background batch no longer covers the pool: the agent is taken out of
   * it (the batch goes on without it, or goes when it had no one else), so an open fills it alone
   * instead of waiting for a batch of six.
   */
  private claim(key: PoolKey, queuedOnly = false): boolean {
    const queue = this.queues.get(key.projectId);
    const background = queue?.queued.find((job) => !job.onDemand && job.kind === 'batch' && job.locale === key.locale && job.agentIds.includes(key.agentId));
    if (queue && background) this.withdraw(queue, background, key.agentId);
    return this.covered(key, queuedOnly);
  }

  /** Takes the agent out of a queued batch; the batch goes when no one is left or the same one is queued already. */
  private withdraw(queue: ProjectQueue, job: Job, agentId: string): void {
    job.agentIds = job.agentIds.filter((id) => id !== agentId);
    job.key = jobKey(job.kind, job.locale, job.agentIds);
    if (!job.agentIds.length || queue.queued.some((other) => other !== job && other.key === job.key)) queue.queued.splice(queue.queued.indexOf(job), 1);
  }

  private hasScan(projectId: string): boolean {
    const queue = this.queues.get(projectId);
    return !!queue && (queue.running?.job.kind === 'scan' || queue.queued.some((job) => job.kind === 'scan'));
  }

  /**
   * The project's one worker: its jobs in turn until none is left. After an on-demand batch, whatever
   * came of it, and after a scan that stored the overview, it prefetches the rest of the team before
   * it takes the next job.
   */
  private async work(projectId: string, queue: ProjectQueue): Promise<void> {
    for (let job = queue.queued.shift(); job; job = this.stopped ? undefined : queue.queued.shift()) {
      const controller = new AbortController();
      queue.running = { job, controller };
      let stored = false;
      try {
        stored = await this.run(job, controller.signal);
      } catch (error) {
        // Stopped while it waited for a slot: no failure. Anything else is one, so it is not run again at once.
        if (!controller.signal.aborted) this.jobFailed(job, error);
      } finally {
        queue.running = null;
        if (job.kind === 'batch' && !this.stopped) this.settled(job.projectId, job.locale, job.agentIds);
        for (const resolve of job.waiters ?? []) resolve(stored);
      }
      // Unless stopped: after an on-demand batch, whatever came of it, and after a scan that stored the overview.
      if (!controller.signal.aborted && (job.kind === 'batch' ? job.onDemand : stored)) {
        try {
          await this.prefetch(job);
        } catch (error) {
          // Only a look at the pools: the jobs queued so far run, and the next open or tick looks again.
          console.error('hub ideas prefetch failed', error); // i18n-ignore: log line
        }
      }
    }
    queue.worker = null;
    if (this.queues.get(projectId) === queue && !queue.queued.length) this.queues.delete(projectId);
  }

  /** A job that threw: logged, and its scan or its agents' pools back off as after a failed run. */
  private jobFailed(job: Job, error: unknown): void {
    console.error(`hub ideas ${job.kind} failed`, error); // i18n-ignore: log line
    try {
      if (job.kind === 'scan') this.scanFailed(job.projectId);
      else for (const agentId of job.agentIds) if (this.teamAgent(agentId)) this.poolFailed({ projectId: job.projectId, agentId, locale: job.locale });
    } catch (recordError) {
      console.error('hub ideas back-off could not be recorded', recordError); // i18n-ignore: log line
    }
  }

  // ------------------------------------------------------------------ the runs

  /** True when a scan stored a new overview. */
  private async run(job: Job, signal: AbortSignal): Promise<boolean> {
    const project = this.existing(job.projectId);
    if (!project || project.status === 'archived') return false;
    if (job.kind === 'scan') return this.scan(job, project, signal);
    await inFreshFolder(join(this.d.home, RUNS_FOLDER), (cwd) => this.batch(job, project, cwd, signal));
    return false;
  }

  /**
   * A slot for the run: on demand it waits for one; background work takes one at once with another
   * left free, or none, and none at all once `hub.suggestions` was switched off after it was queued.
   * Background work gives its slot up (its job is stopped) as soon as real work has to wait for it.
   */
  private async slot(job: Job, provider: ProviderId, signal: AbortSignal): Promise<(() => void) | null> {
    if (job.onDemand) return this.d.monitor.acquire(provider, signal);
    if (!this.d.settings.get('hub.suggestions') || this.d.monitor.softLimited(provider)) return null;
    const running = this.queues.get(job.projectId)?.running;
    return this.d.monitor.tryAcquire(provider, { leaveFree: 1, onYield: () => { if (running?.job === job) running.controller.abort(); } });
  }

  /** True when it stored a new overview (a proposal for a person's overview is none). */
  private async scan(job: Job, project: Project, signal: AbortSignal): Promise<boolean> {
    // Codex's servers are listed where the scan runs.
    const cli = await chooseCli({ providers: this.d.providers, list: this.list, cwd: project.repoPath, home: this.mcpHome }, (p) => this.d.monitor.isAvailable(p));
    if (!cli || this.stopped) return false;
    const release = await this.slot(job, cli.provider, signal);
    if (!release) return false;
    try {
      let snap: Snapshot;
      try {
        snap = await this.snapshot(project);
      } catch (error) {
        if (!isGitError(error)) throw error;
        this.scanFailed(project.id);
        return false;
      }
      // Due when it was queued; an overview may have come meanwhile, or a person's edit may wait on a proposal.
      if (!(await this.scanDue(snap))) return false;
      const sourceCommit = this.d.knowledge.currentState(project.id).commit;
      const outcome = await this.ask(cli, { cwd: project.repoPath, model: null, prompt: scanPrompt({ projectName: project.name, locale: job.locale }) + `\nCaptured source: ${sourceCommit ?? 'unavailable'}. Read only committed blobs at this commit using git show and git ls-tree. Working-tree and other-branch state are not evidence of the default branch.`, timeoutMs: this.scanTimeoutMs }, signal);
      if (outcome.kind === 'cancelled') return false;
      const content = outcome.kind === 'answer' ? overviewFrom(outcome.answer) : null;
      if (!content) {
        this.notStored('scan', project.id, cli, outcome, outcome.kind === 'answer' ? 'the answer is a stub, too short for an overview' : null); // i18n-ignore: log line
        this.scanFailed(project.id);
        return false;
      }
      let stored = false;
      if (!this.overviewBlocked(project.id)) {
        stored = this.d.knowledge.writeRevision({
          projectId: project.id,
          canonicalKey: OVERVIEW_KEY,
          docType: 'architecture',
          title: m.srv_chat_hub_overview_title({}, { locale: job.locale }),
          content: cutAtLine(content, OVERVIEW_STORED_CHARS),
          provenance: { source: SCAN_SOURCE, headSha: sourceCommit, provider: cli.provider, model: outcome.kind === 'answer' ? outcome.model : null },
          expectedVersion: snap.overviewVersion,
          metadata: { purpose: 'reference', sources: sourceCommit ? [{ kind: 'repository', commit: sourceCommit }] : [] },
          actor: ACTOR,
        }).changed;
      }
      this.store.scanned(project.id, snap.facts.headSha);
      return stored;
    } finally {
      release();
    }
  }

  private scanFailed(projectId: string): void {
    this.store.scanFailed(projectId, this.retryAt(this.store.project(projectId).scanFailures + 1));
  }

  private async batch(job: Job, project: Project, cwd: string, signal: AbortSignal): Promise<void> {
    const attempted = new Set<ProviderId>();
    /** The agents still without ideas: all of the job's, then the ones an answer left out. */
    let wanted = job.agentIds;
    let lastFailure: { error: SuggestionError; agentIds: string[] } | null = null;
    while (!this.stopped && !signal.aborted) {
      const cli = await chooseCli(
        { providers: this.d.providers, list: this.list, cwd, home: this.mcpHome },
        (provider) => !attempted.has(provider) && this.d.monitor.isAvailable(provider),
      );
      if (this.stopped || signal.aborted) return;
      if (!cli) {
        // No initial candidate is different from exhausting providers after real failures.
        if (!attempted.size) this.noCliUntil = this.now() + NO_CLI_MS;
        break;
      }
      this.noCliUntil = 0;
      attempted.add(cli.provider);
      const release = await this.slot(job, cli.provider, signal);
      if (!release) break;
      try {
        let agents = wanted.map((id) => this.teamAgent(id)).filter((agent): agent is Agent => agent !== null);
        if (!agents.length) return;
        const keyOf = (agentId: string): PoolKey => ({ projectId: project.id, agentId, locale: job.locale });
        let snap: Snapshot;
        let glance: string | null;
        try {
          snap = await this.snapshot(project);
          if (!job.onDemand) {
            // Background: an open's or a refresh's batch may have filled some of its agents since it was queued.
            const due = await Promise.all(agents.map((agent) => this.due(snap, agent, job.locale, true)));
            agents = agents.filter((_, i) => due[i]);
            if (!agents.length) return;
          }
          // Without an overview yet, code is seen at a glance: the README's head, the folders and the manifests.
          glance = !snap.overview && !snap.facts.empty ? await repoGlance(project.repoPath) : null;
        } catch (error) {
          if (!isGitError(error)) throw error;
          console.error(`hub ideas batch stored nothing: project ${project.id}, repository not readable, ${error.message.split('\n')[0]}`); // i18n-ignore: log line
          for (const agent of agents) this.poolFailed(keyOf(agent.id), 'repository_unavailable');
          return;
        }
        const fingerprints = new Map(agents.map((agent) => [agent.id, this.fingerprint(snap, agent)]));
        const input = this.ideasInput(snap, agents, job.locale, glance, job.other === true);
        const outcome = await this.ask(cli, { cwd, model: await levelModel(this.d, cli.provider, 'balanced'), prompt: ideasPrompt(input), timeoutMs: this.batchTimeoutMs }, signal);
        if (outcome.kind === 'cancelled') return;
        if (outcome.kind === 'failed') {
          this.notStored('batch', project.id, cli, outcome, `ideas parsed for 0 of ${agents.length} agents`); // i18n-ignore: log line
          lastFailure = { error: outcome.error, agentIds: agents.map((agent) => agent.id) };
          // This gate belongs to Orqestria, so another provider cannot resolve it.
          if (outcome.error === 'licence') break;
          continue;
        }
        const ideas = parseIdeas(outcome.answer, input.agents);
        // The agents the loop below gives a failure; an agent switched off meanwhile is none of them.
        if (agents.some((agent) => this.teamAgent(agent.id) && !ideas.has(agent.id))) {
          this.notStored('batch', project.id, cli, outcome, `ideas parsed for ${ideas.size} of ${agents.length} agents`); // i18n-ignore: log line
        }
        const left: string[] = [];
        for (const agent of agents) {
          // An agent switched off or removed meanwhile gets nothing, not even a failure.
          if (!this.teamAgent(agent.id)) continue;
          const found = ideas.get(agent.id);
          if (!found) {
            left.push(agent.id);
            continue;
          }
          this.store.storeBatch(keyOf(agent.id), found, {
            headSha: snap.facts.headSha,
            overviewVersion: snap.overview?.version ?? null,
            briefVersion: snap.brief?.version ?? null,
            fingerprint: fingerprints.get(agent.id)!,
          });
        }
        if (!left.length) return;
        // The next provider is asked for the agents this answer left without ideas, and only for them.
        wanted = left;
        lastFailure = { error: 'invalid_output', agentIds: left };
      } finally {
        release();
      }
    }
    // One failed job, not one failure per provider. A cancelled job never changes the back-off.
    if (lastFailure && !this.stopped && !signal.aborted) {
      for (const agentId of lastFailure.agentIds) {
        if (this.teamAgent(agentId)) this.poolFailed({ projectId: project.id, agentId, locale: job.locale }, lastFailure.error);
      }
    }
  }

  /**
   * One log line for a run that stored nothing it was asked for: where, how it ended, how long it ran
   * and how much it answered. Never the prompt or the answer, which may hold the repository's text.
   */
  private notStored(kind: Job['kind'], projectId: string, cli: Cli, outcome: Exclude<Outcome, { kind: 'cancelled' }>, note: string | null): void {
    const how = outcome.kind === 'answer' ? 'answered' : outcome.why;
    const parts = [`project ${projectId}`, `${cli.provider} ${outcome.model ?? 'default model'}`, `${outcome.seconds.toFixed(1)} s`, how, `exit ${outcome.exitCode ?? 'none'}`, `answer ${outcome.answerChars} characters`]; // i18n-ignore: log line
    console.error(`hub ideas ${kind} stored nothing: ${[...parts, ...(note ? [note] : [])].join(', ')}`); // i18n-ignore: log line
  }

  /**
   * One more failure of the pool, to be retried after its back-off. A run that skipped the back-off
   * (an open, a refresh) and failed leaves it as it was: the streak and the next retry stay.
   */
  private poolFailed(key: PoolKey, error: SuggestionError = 'generation_failed'): void {
    const pool = this.store.pool(key);
    if (this.waiting(pool?.retryAt ?? null)) {
      this.store.setError(key, error);
      return;
    }
    this.store.poolFailed(key, this.retryAt((pool?.failures ?? 0) + 1), error);
  }

  /** What one batch prompt is made of; every input is bounded (the glance by repoGlance). */
  private ideasInput(snap: Snapshot, agents: Agent[], locale: Locale, glance: string | null, other: boolean): IdeasInput {
    const since = new Date(this.now() - TITLE_WINDOW_MS).toISOString();
    const ideaAgents: IdeaAgent[] = agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      role: agent.role,
      persona: agent.persona,
      skills: this.agentContext(snap, agent).skills,
      knowledge: this.agentContext(snap, agent).knowledge,
      // An idea nobody took up may come again while it is still the best one; forbidding every old title left only details.
      previousTitles: this.store.recentTitles(snap.project.id, agent.id, since, !other).slice(-EARLIER_TITLES),
    }));
    return {
      projectName: snap.project.name,
      locale,
      overview: snap.overview ? this.d.knowledge.contextDocument(snap.overview.document.id, snap.overview.version, OVERVIEW_CHARS).content : null,
      glance,
      brief: snap.brief ? this.d.knowledge.contextDocument(snap.brief.document.id,snap.brief.version,OVERVIEW_CHARS).content : null,
      emptyRepo: snap.facts.empty,
      roadmap: snap.context.roadmap,
      board: snap.board,
      closedBoard: snap.closedBoard,
      commits: snap.facts.recentCommits.slice(0, COMMIT_LINES).map((c) => `- ${c.date.slice(0, 10)} ${c.subject}`), // i18n-ignore: model input
      teamIdeas: this.store.teamReady(snap.project.id, TEAM_IDEAS).filter((idea) => !agents.some((agent) => agent.id === idea.agentId)).map((idea) => idea.title),
      agents: ideaAgents,
    };
  }

  /**
   * One read-only run on the confined CLI, stopped at `timeoutMs`. The wait ends when the run is
   * stopped or times out, in case a backend does not obey its signal. Quota and outcome are recorded
   * as for a hub reply; nothing is recorded once the service is stopped (the database may be closing).
   */
  private async ask(cli: Cli, run: { cwd: string; model: string | null; prompt: string; timeoutMs: number }, signal: AbortSignal): Promise<Outcome> {
    if (signal.aborted) return { kind: 'cancelled' };
    const started = this.now();
    const controller = new AbortController();
    const stop = () => controller.abort(STOPPED);
    signal.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(() => controller.abort(TIMED_OUT), run.timeoutMs);
    const ended = new Promise<null>((resolve) => controller.signal.addEventListener('abort', () => resolve(null), { once: true }));
    try {
      // run.model is already the Balanced level as the CLI lists it now, or null for the CLI's default (levelModel).
      const request = {
        agent: cortexAgent(cli.provider), model: run.model, mode: 'read_only' as const, cwd: run.cwd, prompt: withWebRule(run.prompt, cli.provider, false),
        role: 'lead' as const, phase: 'chat' as const, signal: controller.signal, timeoutMs: run.timeoutMs, turnTimeoutSec: Math.ceil(run.timeoutMs / 1000),
        // Claude: no MCP option at all (safe mode). Codex and Antigravity: every server it has, off, and its web search too.
        ...(cli.provider === 'claude-code' ? {} : { mcp: cli.mcp }),
        webSearch: false,
      };
      const result = await Promise.race([this.d.backend.run(request).catch(() => null), ended]);
      if (this.stopped || controller.signal.reason === STOPPED) return { kind: 'cancelled' };
      if (result) this.d.monitor.recordQuota(result.quota, null);
      const cancelled = !result || result.cancelled || controller.signal.aborted;
      this.d.monitor.recordOutcome(cli.provider, { ok: !!result?.ok && !cancelled, cancelled, errorClass: result?.errorClass }, ACTOR);
      const facts: RunFacts = { model: result?.model ?? request.model, seconds: (this.now() - started) / 1000, answerChars: result?.answer?.length ?? 0, exitCode: result?.exitCode ?? null };
      // An abort that was not a stop is the timeout; a result that never came is a backend that threw.
      if (!result || controller.signal.aborted) return { kind: 'failed', why: controller.signal.aborted ? 'timed out' : 'backend error', error: controller.signal.aborted ? 'timeout' : 'generation_failed', ...facts }; // i18n-ignore: log line
      if (result.cancelled) return { kind: 'cancelled' };
      if (result.ok && result.answer?.trim()) return { kind: 'answer', answer: result.answer, ...facts };
      const error: SuggestionError = result.timedOut || result.errorClass === 'timeout' ? 'timeout'
        : result.ok || result.errorClass === 'invalid_output' ? 'invalid_output'
        : isProviderSuggestionError(result.errorClass) ? result.errorClass : 'generation_failed';
      return { kind: 'failed', why: `${result.ok ? 'empty answer' : 'cli failed'}, error class ${result.errorClass ?? 'none'}`, error, ...facts }; // i18n-ignore: log line
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
  }
}
