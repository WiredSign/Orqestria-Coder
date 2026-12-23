/**
 * The project review: after enough change the project lead steps back, measures the whole project against its goal and
 * grades the team's ideas (docs/superpowers/specs/2026-12-20-project-review-design.hu.md). When one is due is decided
 * without a model; a review is one read-only turn of the lead, plus one that corrects failed journeys.
 *
 * What it may do with the result depends on the lead's level. On Autonomous the certain fixes become Hub tasks one at a
 * time, and the parts and ideas it decided to build become committed Roadmap parts, which the lead builds in order. On
 * every other level, and for whatever it is not sure of or is the person's to decide, it reports and waits.
 */
import { isLocale, m, type Locale } from '@orqestria/i18n';
import { boardOptions } from '../boardSettings.ts';
import type { ChatService } from '../chat.ts';
import { now, transaction } from '../db.ts';
import { engineChain, levelModel, type EngineGate, type WalkDeps } from '../engines.ts';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import type { ExecutionBackend } from '../execution/backend.ts';
import { gitSync } from '../git.ts';
import { HubSuggestionStore } from '../hubSuggestionStore.ts';
import { backgroundTurn } from '../learning/backgroundTurn.ts';
import { withLocale } from '../locale.ts';
import type { NoticeService } from '../notices.ts';
import type { ProjectLeadService } from '../projectLead.ts';
import type { StepHold } from '../projectFlow.ts';
import { projectPause, type Project } from '../projects.ts';
import type { ProviderMonitor } from '../providerMonitor.ts';
import type { RoadmapVerifier } from '../roadmap/verifier.ts';
import { ROADMAP_MAX_DEPTH, ROADMAP_TITLE_MAX } from '../roadmap/types.ts';
import { blockRetryPrompt } from '../workflow/blockRetry.ts';
import { ownerReason } from '../workflow/levels.ts';
import type { ModelLevels } from '../workflow/store.ts';
import { data } from '../workflow/prompts.ts';
import { journeyFindings, runJourneys } from './journeys.ts';
import { MAX_BUILDS, parseReview, REVIEW_BLOCK, reviewPrompt, type ReviewAnswer } from './prompt.ts';
import { ideasBlock, measurable, offeredIdeas, reviewSnapshot, validEvidence, type OfferedIdea, type SnapshotDeps } from './snapshot.ts';
import { ProjectReviewStore } from './store.ts';
import type { GradedIdea, NewFinding, NewGradedIdea, ProjectReview, ReviewFinding } from './types.ts';

const DONE_ITEMS = 5;
const DAY_MS = 24 * 60 * 60_000;
const DUE_DAYS = 7;
const TURN_TIMEOUT_MS = 10 * 60_000;
const TICK_MS = 30 * 60_000;
const LANGUAGE: Record<Locale, string> = { en: 'English', hu: 'Hungarian', de: 'German' }; // i18n-ignore: model input
const ENDED = ['done', 'failed', 'cancelled'];

export type NotDue = 'power_off' | 'inactive' | 'paused' | 'off' | 'no_lead' | 'nothing_to_measure' | 'no_code' | 'unchanged' | 'too_little_change' | 'tried_recently';

export interface ReviewView {
  enabled: boolean;
  /** The lead acts on the result itself (Autonomous, and free to start work). */
  acts: boolean;
  review: ProjectReview | null;
  lastDone: ProjectReview | null;
  findings: ReviewFinding[];
  resolvedCount: number;
  ideas: GradedIdea[];
  notDue: NotDue | null;
  /** Why the lead starts nothing by itself although it may. */
  hold: StepHold | null;
}

export interface ProjectReviewDeps extends Omit<SnapshotDeps, 'store'> {
  events: EventStore;
  projectLead: ProjectLeadService;
  monitor: ProviderMonitor;
  engines: EngineGate;
  providers: WalkDeps['providers'];
  levels: () => ModelLevels;
  backend: ExecutionBackend;
  notices: NoticeService;
  verifier: Pick<RoadmapVerifier, 'runChecks'>;
  chat: Pick<ChatService, 'startIntakeTask' | 'startRoadmapTask' | 'freeForNextStep' | 'nextStepHold'>;
  enabled: () => boolean;
}

class ReviewFailed extends Error {}

export class ProjectReviewService {
  private readonly d: ProjectReviewDeps & SnapshotDeps;
  private readonly store: ProjectReviewStore;
  private readonly runs = new Set<AbortController>();
  private readonly jobs = new Set<Promise<void>>();
  private readonly unsubscribe: () => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(deps: ProjectReviewDeps) {
    this.store = new ProjectReviewStore(deps.db);
    this.d = { ...deps, store: this.store };
    this.store.failInterrupted();
    // A fix that ended without a result is open again; one that was finished stays until a review finds it gone.
    this.unsubscribe = deps.events.subscribe((event) => {
      if (event.type !== 'chat.task_updated' || (event.payload.status !== 'failed' && event.payload.status !== 'cancelled')) return;
      const finding = this.store.findingOfTask(String(event.payload.taskId));
      if (finding?.state !== 'in_work') return;
      this.store.update(finding.id, { state: 'open' });
      this.changed(finding.projectId);
    });
  }

  // ------------------------------------------------------------------ when

  /** Whether a review may run now, and on which commit. A person's own start skips the waiting, never a missing condition. */
  private due(projectId: string, manual: boolean): { commit: string; tree: string } | { reason: NotDue } {
    const { db } = this.d;
    const project = this.d.projects.get(projectId);
    if (!this.d.enabled()) return { reason: 'power_off' };
    if (project.status !== 'active') return { reason: 'inactive' };
    if (projectPause(project)) return { reason: 'paused' };
    if (!manual && !this.on(project)) return { reason: 'off' };
    if (!this.d.projectLead.get(projectId).available) return { reason: 'no_lead' };
    if (!measurable(this.d, projectId)) return { reason: 'nothing_to_measure' };
    const commit = gitSync(project.repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${project.defaultBranch}^{commit}`])?.trim();
    const tree = commit && gitSync(project.repoPath, ['rev-parse', '--verify', '--quiet', `${commit}^{tree}`])?.trim();
    if (!commit || !tree) return { reason: 'no_code' };
    if (manual) return { commit, tree };
    const last = this.store.lastDone(projectId), tried = this.store.latest(projectId);
    if (last?.tree === tree) return { reason: 'unchanged' };
    if (tried && Date.now() - Date.parse(tried.startedAt) < DAY_MS) return { reason: 'tried_recently' };
    const since = last?.startedAt ?? project.createdAt;
    const { n } = db.prepare("SELECT count(DISTINCT json_extract(payload, '$.workItemId')) AS n FROM events WHERE project_id = ? AND type = 'work_item.state_changed' AND json_extract(payload, '$.to') = 'done' AND created_at > ?").get(projectId, since) as { n: number };
    if (n < DONE_ITEMS && Date.now() - Date.parse(since) < DUE_DAYS * DAY_MS) return { reason: 'too_little_change' };
    return { commit, tree };
  }

  private on(project: Project): boolean {
    return (project.settings.projectReview as { enabled?: boolean } | undefined)?.enabled !== false;
  }

  start(intervalMs = TICK_MS): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.tick().catch((error: unknown) => console.error('project review tick failed', error)), intervalMs); // i18n-ignore: log line
    this.timer.unref();
  }

  /** The due projects, one after the other: a review is a long turn of a strong model. */
  async tick(): Promise<void> {
    for (const project of this.d.projects.list()) {
      if (this.stopped || !this.d.enabled()) return;
      try {
        const due = this.due(project.id, false);
        if ('reason' in due) continue;
        const agent = this.leadAgent(project.id);
        if (!agent || this.d.monitor.softLimited(agent.provider)) continue;
        this.begin(project, due, 'system');
        await this.idle();
      } catch (error) {
        console.error('project review failed for a project', error); // i18n-ignore: log line
      }
    }
  }

  // ------------------------------------------------------------------ running one

  reviewNow(projectId: string, actor: string): ProjectReview {
    const due = this.due(projectId, true);
    if ('reason' in due) throw new DomainError('conflict', refusal(due.reason), { reason: due.reason });
    if (!this.leadAgent(projectId)) throw new DomainError('conflict', m.srv_project_review_no_cli());
    return this.begin(this.d.projects.get(projectId), due, actor);
  }

  private begin(project: Project, at: { commit: string; tree: string }, actor: string): ProjectReview {
    const { review, started } = this.store.begin(project.id, at, actor);
    if (!started) return review;
    this.d.events.append({ projectId: project.id, type: 'project_review.started', payload: { reviewId: review.id }, actor });
    const locale = this.locale(project.id);
    const job: Promise<void> = withLocale(locale, () => this.run(project, review, locale)).catch((error: unknown) => {
      if (!this.d.db.isOpen) return;
      if (!(error instanceof ReviewFailed)) console.error('project review failed', error); // i18n-ignore: log line
      this.store.fail(review.id, error instanceof ReviewFailed ? error.message : withLocale(locale, () => m.srv_project_review_failed_run()));
    }).finally(() => {
      this.jobs.delete(job);
      if (this.d.db.isOpen) this.d.events.append({ projectId: project.id, type: 'project_review.finished', payload: { reviewId: review.id }, actor: 'system' });
    });
    this.jobs.add(job);
    return review;
  }

  /** The lead on the first of its CLIs that can run now. */
  private leadAgent(projectId: string) {
    const { policy, available } = this.d.projectLead.get(projectId);
    const own = available && policy.agentId ? this.d.agents.get(policy.agentId) : null;
    if (!own) return null;
    const agent = this.d.engines.onMachine(own);
    const engine = this.d.engines.usable(engineChain(agent))[0];
    return engine ? { ...agent, provider: engine.provider } : null;
  }

  private async run(project: Project, review: ProjectReview, locale: Locale): Promise<void> {
    const turn = async (prompt: string): Promise<string> => {
      // Chosen for each turn: the CLI of the first may have reached its limit since.
      const agent = this.leadAgent(project.id);
      if (!agent) throw new ReviewFailed(m.srv_project_review_no_cli());
      const model = await levelModel({ providers: this.d.providers, levels: this.d.levels }, agent.provider, this.d.engines.frugal(agent.provider) ? 'balanced' : 'strong');
      const result = await backgroundTurn(this.d, { agent, model, cwd: project.repoPath, prompt, timeoutMs: TURN_TIMEOUT_MS, runs: this.runs });
      if (this.stopped || !this.d.db.isOpen) throw new ReviewFailed(m.srv_project_review_interrupted());
      if (result.answer !== null) return result.answer;
      throw new ReviewFailed(result.skip === 'stopped' ? m.srv_project_review_interrupted() : result.skip === 'timeout' ? m.srv_project_review_timeout()
        : result.skip === 'failed' ? m.srv_project_review_failed_run() : m.srv_project_review_no_cli());
    };
    const offered = offeredIdeas(this.d, project.id);
    const prompt = reviewPrompt({ project: project.name, language: LANGUAGE[locale], ideas: ideasBlock(this.d, offered),
      snapshot: await reviewSnapshot(this.d, project, this.store.lastDone(project.id)?.startedAt ?? null) });
    const answer = await this.ask(turn, prompt, offered);
    const journeys = await runJourneys({ verifier: this.d.verifier, turn, runs: this.runs }, project, review.commit, answer.journeys);
    if (this.stopped || !this.d.db.isOpen || journeys.stopped) throw new ReviewFailed(m.srv_project_review_interrupted());
    const result = this.weigh(project, review.commit, answer, journeys.results);
    const ideas = this.grade(project.id, answer.ideas, offered);
    const asked = new Set(ideas.filter((idea) => this.store.lastGrade(idea.suggestionId)?.decision === 'ask').map((idea) => idea.suggestionId));
    const { fresh } = this.store.finish(review.id, { verdict: answer.verdict, summary: answer.summary, journeys: journeys.results, ...result, ideas });
    const hub = new HubSuggestionStore(this.d.db);
    for (const idea of ideas) if (idea.decision === 'reject') hub.reject(project.id, idea.suggestionId);
    this.settleWork(project.id);
    this.actOn(project.id);
    const asks = fresh.filter(needsAnswer).length + this.store.ideas(review.id).filter((idea) => idea.decision === 'ask' && !asked.has(idea.suggestionId)).length;
    const blocking = fresh.filter((f) => f.impact === 'blocks_goal' && !needsAnswer(f)).length;
    if (asks || blocking) this.d.notices.notify({ type: 'project_review', blocking, asks, subject: { kind: 'project_review', projectId: project.id, reviewId: review.id, title: project.name } });
  }

  /** The answer; asked for once more when it is unusable or left an idea ungraded. What is still ungraded then stays as it was. */
  private async ask(turn: (prompt: string) => Promise<string>, prompt: string, offered: OfferedIdea[]): Promise<ReviewAnswer> {
    const first = await turn(prompt);
    const parsed = parseReview(first);
    const missing = 'value' in parsed ? offered.filter((idea) => !parsed.value.ideas.some((grade) => grade.id === idea.id)) : [];
    if ('value' in parsed && !missing.length) return parsed.value;
    const problem = 'value' in parsed ? `it did not grade these ideas: ${missing.map((idea) => idea.id).join(', ')}` : parsed.problem; // i18n-ignore: model input
    const again = parseReview(await turn([prompt, blockRetryPrompt(REVIEW_BLOCK, problem, { what: 'the review', previous: first })].join('\n\n'))); // i18n-ignore: model input
    if ('value' in again) return again.value;
    if ('value' in parsed) return parsed.value;
    throw new ReviewFailed(m.srv_project_review_unusable());
  }

  /** The findings worth keeping: with evidence that exists, not dismissed on the same evidence, not refuted by a journey. */
  private weigh(project: Project, commit: string, answer: ReviewAnswer, journeys: ProjectReview['journeys']): { findings: NewFinding[]; resolved: string[] } {
    const known = this.store.findings(project.id, ['open', 'in_work', 'dismissed', 'resolved']);
    const items = new Set(this.d.roadmap.items(project.id).map((item) => item.id));
    const walked = new Map(journeys.map((journey) => [journey.title, journey.result]));
    const findings: NewFinding[] = [];
    const unchanged = (f: ReviewFinding) => validEvidence(this.d, project, commit, f.evidence).hash === f.evidenceHash;
    // The finding it was before, in other words or under the same title or journey: the one still open, else the newest.
    const add = (finding: NewFinding, sameAs: string | null) => {
      const before = known.filter((k) => k.id === sameAs || k.title.toLowerCase() === finding.title.toLowerCase() || (finding.journey !== null && k.journey === finding.journey));
      const live = before.find((k) => k.state === 'open' || k.state === 'in_work'), last = live ?? before.at(-1);
      if (last?.state === 'dismissed' && unchanged(last)) return;
      if (live && findings.some((f) => f.id === live.id)) return;
      findings.push(live ? { ...finding, id: live.id } : { ...finding, autoTried: last?.autoTried ?? false });
    };
    for (const f of answer.findings) {
      const { valid, hash } = validEvidence(this.d, project, commit, f.evidence);
      const result = f.journey ? walked.get(f.journey) : undefined;
      if (!valid.length || (f.kind === 'unusable' && result === 'passed')) continue;
      const { sameAs, ...content } = f;
      add({ ...content, evidence: valid, evidenceHash: hash, roadmapItemId: f.roadmapItemId && items.has(f.roadmapItemId) ? f.roadmapItemId : null,
        journey: result === 'failed' ? f.journey : null, proven: f.kind !== 'unusable' || result === 'failed' }, sameAs);
    }
    const told = new Set(findings.map((f) => f.journey));
    for (const finding of journeyFindings(journeys.filter((journey) => !told.has(journey.title)))) add({ ...finding, evidenceHash: validEvidence(this.d, project, commit, []).hash }, null);
    const kept = new Set(findings.map((f) => f.id));
    const resolved = known.filter((f) => (f.state === 'open' || f.state === 'in_work') && !kept.has(f.id) && (f.journey
      ? walked.get(f.journey) === 'passed'
      : answer.previous.some((p) => p.findingId === f.id && p.state === 'resolved' && validEvidence(this.d, project, commit, p.evidence).valid.length)));
    return { findings, resolved: resolved.map((f) => f.id) };
  }

  /** What was worked on and is not proven gone is open again; the lead does not try it a second time by itself. */
  private settleWork(projectId: string): void {
    for (const f of this.store.findings(projectId, ['in_work'])) {
      if (f.taskId ? this.taskEnded(f.taskId) : this.partEnded(projectId, f.ideaId)) this.store.update(f.id, { state: 'open' });
    }
  }

  /** The Roadmap part (or the proposal of one) a finding became was built, archived or turned down. */
  private partEnded(projectId: string, id: string | null): boolean {
    if (!id || this.d.roadmap.proposals(projectId).some((proposal) => proposal.id === id)) return !id;
    const accepted = this.d.db.prepare('SELECT applied_item_id AS item FROM roadmap_proposals WHERE id = ?').get(id) as { item: string | null } | undefined;
    const itemId = accepted ? accepted.item : id;
    if (!itemId || !this.d.roadmap.items(projectId).some((item) => item.id === itemId)) return true;
    const tasks = this.d.db.prepare('SELECT status FROM chat_tasks WHERE roadmap_item_id = ?').all(itemId) as Array<{ status: string }>;
    return tasks.some((task) => task.status === 'done') && tasks.every((task) => ENDED.includes(task.status));
  }

  private taskEnded(taskId: string): boolean {
    const row = this.d.db.prepare('SELECT status FROM chat_tasks WHERE id = ?').get(taskId) as { status: string } | undefined;
    return !row || ENDED.includes(row.status);
  }

  /** The lead's grades as decisions: "build" only for a valuable, sure and free choice, and for at most MAX_BUILDS. */
  private grade(projectId: string, grades: ReviewAnswer['ideas'], offered: OfferedIdea[]): NewGradedIdea[] {
    const byId = new Map(offered.map((idea) => [idea.id, idea]));
    const ideas = grades.flatMap((grade): NewGradedIdea[] => {
      const idea = byId.get(grade.id);
      if (!idea || !byId.delete(grade.id)) return [];
      const owners = grade.ownerField !== 'none' || ownerReason('autonomous', `${idea.title}. ${idea.why}. ${idea.prompt}`, { declared: 'none' }) !== null;
      const decision = grade.decision !== 'build' ? grade.decision : owners ? 'ask' : grade.value >= 4 && grade.confidence !== 'low' ? 'build' : 'later';
      return [{ suggestionId: idea.id, agentId: idea.agentId, agent: idea.agent, kind: idea.kind, feature: idea.feature, title: idea.title, why: idea.why, prompt: idea.prompt,
        decision, value: grade.value, effort: grade.effort, confidence: grade.confidence, reason: grade.reason, against: grade.against }];
    }).sort((a, b) => b.value - a.value);
    let builds = 0;
    return ideas.map((idea) => idea.decision === 'build' && ++builds > MAX_BUILDS ? { ...idea, decision: 'later' } : idea);
  }

  // ------------------------------------------------------------------ acting by itself

  /** Every project whose lead may act on its last review (called with each supervision round). */
  act(): void {
    const rows = this.d.db.prepare("SELECT DISTINCT r.project_id AS id FROM project_reviews r JOIN projects p ON p.id = r.project_id WHERE p.status = 'active' AND r.status = 'done'").all() as Array<{ id: string }>;
    for (const { id } of rows) {
      try { this.actOn(id, true); } catch (error) { console.error('a review finding could not be started', error); } // i18n-ignore: log line
    }
  }

  private mayAct(projectId: string): boolean {
    const project = this.d.projects.get(projectId);
    const lead = this.d.projectLead.get(projectId);
    return this.d.enabled() && this.on(project) && project.status === 'active' && !projectPause(project) && lead.configured && lead.available && lead.policy.autonomy === 'autonomous'
      && boardOptions(this.d.db, projectId).autoPullBacklog && (project.settings.projectRun as { status?: string } | undefined)?.status !== 'active';
  }

  /** Parts and ideas to build go on the Roadmap, which the lead builds in order; with `fixes` the next certain fix starts, when nothing else moves (projectFlow.ts). */
  private actOn(projectId: string, fixes = false): void {
    const review = this.store.lastDone(projectId);
    if (!review || !this.mayAct(projectId)) return;
    const ideas = this.store.ideas(review.id);
    const open = this.store.findings(projectId, ['open', 'in_work']);
    let free = MAX_BUILDS - ideas.filter((idea) => idea.state === 'building').length - open.filter((f) => f.reviewId === review.id && f.state === 'in_work' && f.next === 'add_part' && f.autoTried).length;
    const parts = [...open.filter((f) => f.state === 'open' && f.next === 'add_part' && this.mayStart(f)).map((f) => () => this.commitPart(f)),
      ...ideas.filter((idea) => idea.decision === 'build' && idea.state === 'open').map((idea) => () => void this.commitIdea(projectId, idea, 'system'))];
    try {
      for (const commit of parts) if (free-- > 0) transaction(this.d.db, commit);
    } catch (error) {
      // A full Roadmap takes no more parts: they stay for the person, and the fixes go on.
      if (!(error instanceof DomainError)) throw error;
    }
    if (!fixes || !this.d.chat.freeForNextStep(projectId)) return;
    const next = this.store.findings(projectId, ['open']).find((finding) => finding.next === 'fix' && this.mayStart(finding) && !this.partHasOpenWork(finding));
    if (!next) return;
    transaction(this.d.db, () => {
      this.startWork(next, null, 'system');
    });
  }

  /** The lead may start this one itself: it is sure, it is proven, it was not tried, and nothing in it is the person's to decide. */
  private mayStart(f: ReviewFinding): boolean {
    return !needsAnswer(f) && f.proven && !f.autoTried && f.ownerField === 'none'
      && ownerReason('autonomous', `${f.title}. ${f.what}. ${f.consequence}`, { declared: 'none' }) === null;
  }

  /** The part the finding is about has open work of its own: a fix beside it would collide with it. */
  private partHasOpenWork(f: ReviewFinding): boolean {
    return f.roadmapItemId !== null && (this.d.roadmap.links(f.projectId).some((l) => l.itemId === f.roadmapItemId && l.state !== 'done' && l.state !== 'cancelled')
      || Boolean(this.d.db.prepare("SELECT 1 FROM chat_tasks WHERE roadmap_item_id = ? AND status NOT IN ('done', 'failed', 'cancelled')").get(f.roadmapItemId)));
  }

  /** The certain fixes a slice of a running project run takes over as its own work; the same ones each time it asks. Null without any. */
  runBlock(projectId: string, slice: { id: string; conversationId: string }): string | null {
    const mine = this.store.findings(projectId, ['in_work']).filter((f) => f.taskId === slice.id);
    const fixes = mine.length || !this.on(this.d.projects.get(projectId)) ? mine : this.store.findings(projectId, ['open']).filter((f) => f.next === 'fix' && this.mayStart(f));
    if (!fixes.length) return null;
    if (!mine.length) {
      for (const f of fixes) this.store.update(f.id, { state: 'in_work', autoTried: true, taskId: slice.id, conversationId: slice.conversationId });
      this.changed(projectId);
    }
    return `${data('FINDINGS OF THE PROJECT REVIEW', fixes.map((f) => `- ${f.impact} | ${f.title}: ${f.what} ${f.consequence}`).join('\n'))}\nStart this slice with these, the ones that block the goal first: they are certain and stand between the product and its goal.`; // i18n-ignore: model input
  }

  // ------------------------------------------------------------------ the person's decisions

  fix(projectId: string, id: string, actor: string): { conversationId: string; taskId: string } {
    const finding = this.store.finding(projectId, id);
    if (needsAnswer(finding)) throw new DomainError('conflict', m.srv_project_review_needs_answer());
    return this.startWork(finding, null, actor);
  }

  /** The person's answer to a question: work starts with it, or the finding closes when it leaves the product as it is. */
  answer(projectId: string, id: string, option: number, actor: string): { conversationId: string | null; taskId: string | null } {
    const finding = this.store.finding(projectId, id);
    const choice = finding.options[option];
    if (!finding.question || choice === undefined) throw new DomainError('validation_error', m.srv_project_review_option_unknown());
    if (option !== finding.asIs) return this.startWork(finding, choice, actor);
    if (finding.state !== 'open') throw new DomainError('conflict', m.srv_project_review_closed());
    this.dismiss(projectId, id, choice, actor);
    return { conversationId: null, taskId: null };
  }

  private startWork(finding: ReviewFinding, choice: string | null, actor: string): { conversationId: string; taskId: string } {
    if (finding.taskId && finding.conversationId && !this.taskEnded(finding.taskId)) return { conversationId: finding.conversationId, taskId: finding.taskId };
    if (finding.state !== 'open') throw new DomainError('conflict', m.srv_project_review_closed());
    const { projectId } = finding;
    const locale = this.locale(projectId);
    const body = withLocale(locale, () => [
      m.srv_project_review_task_opening({ title: finding.title }), finding.what, m.srv_project_review_task_consequence({ text: finding.consequence }),
      finding.question && choice ? m.srv_project_review_task_decision({ question: finding.question, choice }) : '',
      finding.evidence.length ? [m.srv_project_review_task_evidence(), ...finding.evidence.map((e) => `- ${this.evidenceText(projectId, e)}`)].join('\n') : '',
      finding.journey ? m.srv_project_review_task_done_journey({ title: finding.journey }) : m.srv_project_review_task_done(),
    ].filter(Boolean).join('\n\n'));
    return transaction(this.d.db, () => {
      const started = this.d.chat.startIntakeTask(projectId, { title: finding.title, body, consult: [], start: true, locale }, actor);
      this.store.update(finding.id, { state: 'in_work', autoTried: true, ...started });
      this.changed(projectId);
      return started;
    });
  }

  private evidenceText(projectId: string, e: ReviewFinding['evidence'][number]): string {
    if (e.type === 'file') return e.path;
    const sql = { criterion: 'SELECT text AS t FROM roadmap_criteria WHERE id = ? AND project_id = ?', work_item: 'SELECT title AS t FROM work_items WHERE id = ? AND project_id = ?', document: 'SELECT title AS t FROM knowledge_documents WHERE id = ? AND project_id = ?' }[e.type];
    return (this.d.db.prepare(sql).get(e.id, projectId) as { t: string } | undefined)?.t ?? e.id;
  }

  /** A missing part becomes a Roadmap idea the person accepts there. */
  toRoadmap(projectId: string, id: string, actor: string): void {
    const finding = this.store.finding(projectId, id);
    if (finding.ideaId) return;
    if (finding.state !== 'open') throw new DomainError('conflict', m.srv_project_review_closed());
    transaction(this.d.db, () => {
      const [idea] = this.d.roadmap.proposeIdeas(projectId, [{ title: finding.title, anchorItemId: finding.roadmapItemId, description: finding.what, reason: finding.consequence }], { chatMessageId: null, actor });
      this.store.update(id, { state: 'in_work', ideaId: idea!.id });
      this.changed(projectId);
    });
  }

  private commitPart(finding: ReviewFinding): void {
    const item = this.d.roadmap.createItem({ projectId: finding.projectId, parentId: this.livePart(finding.projectId, finding.roadmapItemId), title: finding.title.slice(0, ROADMAP_TITLE_MAX), description: `${finding.what}\n\n${finding.consequence}`, committed: true, origin: 'agent' }, 'system');
    this.store.update(finding.id, { state: 'in_work', ideaId: item.id, autoTried: true });
    this.changed(finding.projectId);
  }

  /** The part a new one goes under: null (the top) when it is gone or already at the deepest level. */
  private livePart(projectId: string, id: string | null): string | null {
    const parents = new Map(this.d.roadmap.items(projectId).map((item) => [item.id, item.parentId]));
    if (!id || !parents.has(id)) return null;
    let depth = 1;
    for (let up = parents.get(id); up; up = parents.get(up)) depth++;
    return depth < ROADMAP_MAX_DEPTH ? id : null;
  }

  dismiss(projectId: string, id: string, reason: string | null, actor: string): void {
    const finding = this.store.finding(projectId, id);
    this.store.update(finding.id, { state: 'dismissed', dismissReason: reason?.trim() || null });
    this.changed(projectId, actor);
  }

  /** The person wants this idea built, whatever the lead decided about it. */
  buildIdea(projectId: string, id: string, actor: string): void {
    const idea = this.store.idea(projectId, id);
    const card = this.d.db.prepare('SELECT state FROM hub_suggestions WHERE id = ?').get(idea.suggestionId) as { state: string } | undefined;
    if (!idea.roadmapItemId && card?.state === 'used') throw new DomainError('conflict', m.srv_project_review_closed());
    const itemId = idea.roadmapItemId ?? transaction(this.d.db, () => this.commitIdea(projectId, idea, actor));
    if (!this.d.db.prepare('SELECT 1 FROM chat_tasks WHERE roadmap_item_id = ?').get(itemId)) this.d.chat.startRoadmapTask(projectId, itemId, {}, actor);
  }

  dismissIdea(projectId: string, id: string, actor: string): void {
    const idea = this.store.idea(projectId, id);
    if (idea.state !== 'open') throw new DomainError('conflict', m.srv_project_review_closed());
    this.store.updateIdea(id, 'dismissed', null);
    new HubSuggestionStore(this.d.db).reject(projectId, idea.suggestionId);
    this.changed(projectId, actor);
  }

  private commitIdea(projectId: string, idea: GradedIdea, actor: string): string {
    const item = this.d.roadmap.createItem({ projectId, parentId: null, title: idea.title.slice(0, ROADMAP_TITLE_MAX), description: `${idea.why}\n\n${idea.prompt}`, committed: true, origin: 'agent' }, actor);
    this.store.updateIdea(idea.id, 'building', item.id);
    new HubSuggestionStore(this.d.db).use(projectId, idea.suggestionId);
    this.changed(projectId, actor);
    return item.id;
  }

  setEnabled(projectId: string, on: boolean, actor: string): void {
    this.d.db.prepare("UPDATE projects SET settings = json_set(settings, '$.projectReview', json(?)), updated_at = ? WHERE id = ?").run(JSON.stringify({ enabled: on }), now(), projectId);
    this.changed(projectId, actor);
  }

  // ------------------------------------------------------------------ reading

  view(projectId: string): ReviewView {
    const due = this.due(projectId, false);
    const lastDone = this.store.lastDone(projectId);
    return {
      enabled: this.on(this.d.projects.get(projectId)), acts: this.mayAct(projectId),
      review: this.store.latest(projectId), lastDone,
      findings: this.store.findings(projectId, ['open', 'in_work']), resolvedCount: this.store.findings(projectId, ['resolved']).length,
      ideas: lastDone ? this.store.ideas(lastDone.id) : [],
      notDue: 'reason' in due ? due.reason : null, hold: this.d.chat.nextStepHold(projectId),
    };
  }

  private changed(projectId: string, actor = 'system'): void {
    this.d.events.append({ projectId, type: 'project_review.changed', payload: {}, actor });
  }

  /** The language the project's people read: its Hub's, where its ideas are written too. */
  private locale(projectId: string): Locale {
    const row = this.d.db.prepare('SELECT locale FROM hub_projects WHERE project_id = ?').get(projectId) as { locale: string | null } | undefined;
    return isLocale(row?.locale) ? row.locale : this.d.notices.locale();
  }

  // ------------------------------------------------------------------ stopping

  /** The power was turned off: a running review ends as interrupted. */
  pause(): void { for (const run of this.runs) run.abort('person'); }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.unsubscribe();
    for (const run of this.runs) run.abort('shutdown');
  }

  async idle(): Promise<void> { while (this.jobs.size) await Promise.allSettled([...this.jobs]); }
}

/** Only the person can move it on. */
export const needsAnswer = (f: Pick<ReviewFinding, 'certainty' | 'next'>): boolean => f.certainty === 'unsure' || f.next === 'ask_owner';

function refusal(reason: NotDue) {
  if (reason === 'power_off') return m.srv_project_review_power_off();
  if (reason === 'paused') return m.srv_project_review_paused();
  if (reason === 'no_lead') return m.srv_project_review_no_lead();
  if (reason === 'nothing_to_measure') return m.srv_project_review_no_goal();
  if (reason === 'no_code') return m.srv_project_review_no_code();
  return m.srv_chat_project_archived();
}
