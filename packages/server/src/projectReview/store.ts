/** The project review's two memories: what it found and what became of it, and how it graded the team's ideas. */
import { randomUUID } from 'node:crypto';
import { m } from '@orqestria/i18n';
import { now, transaction, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { FindingState, GradedIdea, JourneyResult, NewFinding, NewGradedIdea, ProjectReview, ReviewFinding } from './types.ts';

type Row = Record<string, string | number | null>;
const json = <T>(value: unknown): T => JSON.parse(String(value)) as T;

const toReview = (r: Row): ProjectReview => ({
  id: r.id as string, projectId: r.project_id as string, status: r.status as ProjectReview['status'], commit: r.commit_sha as string, tree: r.tree as string,
  verdict: r.verdict as ProjectReview['verdict'], summary: r.summary as string, error: r.error as string | null, journeys: json<JourneyResult[]>(r.journeys),
  startedBy: r.started_by as string, startedAt: r.started_at as string, finishedAt: r.finished_at as string | null,
});
const toFinding = (r: Row): ReviewFinding => ({
  id: r.id as string, projectId: r.project_id as string, reviewId: r.review_id as string, kind: r.kind as ReviewFinding['kind'], impact: r.impact as ReviewFinding['impact'],
  certainty: r.certainty as ReviewFinding['certainty'], next: r.next as ReviewFinding['next'], ownerField: r.owner_field as ReviewFinding['ownerField'],
  title: r.title as string, what: r.what as string, consequence: r.consequence as string, evidence: json(r.evidence), evidenceHash: r.evidence_hash as string,
  roadmapItemId: r.roadmap_item_id as string | null, question: r.question as string | null, options: json(r.options), asIs: r.as_is as number | null, journey: r.journey as string | null, proven: r.proven === 1,
  state: r.state as FindingState, dismissReason: r.dismiss_reason as string | null, taskId: r.task_id as string | null, conversationId: r.conversation_id as string | null,
  ideaId: r.idea_id as string | null, autoTried: r.auto_tried === 1,
});
const toIdea = (r: Row): GradedIdea => ({
  id: r.id as string, suggestionId: r.suggestion_id as string, agentId: r.agent_id as string, agent: r.agent as string, kind: r.kind as GradedIdea['kind'], feature: r.feature as string | null,
  title: r.title as string, why: r.why as string, prompt: r.prompt as string, decision: r.decision as GradedIdea['decision'], value: r.value as number,
  effort: r.effort as GradedIdea['effort'], confidence: r.confidence as GradedIdea['confidence'], reason: r.reason as string, against: r.against as string,
  state: r.state as GradedIdea['state'], roadmapItemId: r.roadmap_item_id as string | null,
});

export class ProjectReviewStore {
  private readonly db: Db;
  constructor(db: Db) { this.db = db; }

  /** Starts a review, or returns the one that runs. */
  begin(projectId: string, at: { commit: string; tree: string }, actor: string): { review: ProjectReview; started: boolean } {
    return transaction(this.db, () => {
      const running = this.db.prepare("SELECT * FROM project_reviews WHERE project_id = ? AND status = 'running'").get(projectId) as Row | undefined;
      if (running) return { review: toReview(running), started: false };
      const id = randomUUID();
      this.db.prepare("INSERT INTO project_reviews (id, project_id, status, commit_sha, tree, started_by, started_at) VALUES (?, ?, 'running', ?, ?, ?, ?)")
        .run(id, projectId, at.commit, at.tree, actor, now());
      return { review: this.review(id), started: true };
    });
  }

  private review(id: string): ProjectReview {
    return toReview(this.db.prepare('SELECT * FROM project_reviews WHERE id = ?').get(id) as Row);
  }

  /** Stores the whole result at once; returns the findings that are new to the person. */
  finish(id: string, result: { verdict: ProjectReview['verdict']; summary: string; journeys: JourneyResult[]; findings: NewFinding[]; resolved: string[]; ideas: NewGradedIdea[] }): { fresh: ReviewFinding[] } {
    return transaction(this.db, () => {
      const at = now();
      const { projectId } = this.review(id);
      this.db.prepare("UPDATE project_reviews SET status = 'done', verdict = ?, summary = ?, journeys = ?, finished_at = ? WHERE id = ?")
        .run(result.verdict, result.summary, JSON.stringify(result.journeys), at, id);
      for (const finding of result.resolved) this.db.prepare("UPDATE project_review_findings SET state = 'resolved', updated_at = ? WHERE id = ? AND project_id = ?").run(at, finding, projectId);
      const fresh: string[] = [];
      for (const f of result.findings) {
        const values = [id, f.kind, f.impact, f.certainty, f.next, f.ownerField, f.title, f.what, f.consequence, JSON.stringify(f.evidence), f.evidenceHash, f.roadmapItemId, f.question, JSON.stringify(f.options), f.asIs, f.journey, f.proven ? 1 : 0, at];
        if (f.id) {
          this.db.prepare(`UPDATE project_review_findings SET review_id = ?, kind = ?, impact = ?, certainty = ?, next = ?, owner_field = ?, title = ?, what = ?, consequence = ?, evidence = ?, evidence_hash = ?,
            roadmap_item_id = ?, question = ?, options = ?, as_is = ?, journey = ?, proven = ?, updated_at = ? WHERE id = ? AND project_id = ?`).run(...values, f.id, projectId);
        } else {
          const findingId = randomUUID();
          this.db.prepare(`INSERT INTO project_review_findings (review_id, kind, impact, certainty, next, owner_field, title, what, consequence, evidence, evidence_hash,
            roadmap_item_id, question, options, as_is, journey, proven, updated_at, created_at, state, auto_tried, id, project_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'open',?,?,?)`).run(...values, at, f.autoTried ? 1 : 0, findingId, projectId);
          fresh.push(findingId);
        }
      }
      for (const i of result.ideas) {
        this.db.prepare(`INSERT INTO project_review_ideas (id, project_id, review_id, suggestion_id, agent_id, agent, kind, feature, title, why, prompt, decision, value, effort, confidence, reason, against, state, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'open',?)`).run(randomUUID(), projectId, id, i.suggestionId, i.agentId, i.agent, i.kind, i.feature, i.title, i.why, i.prompt, i.decision, i.value, i.effort, i.confidence, i.reason, i.against, at);
      }
      return { fresh: fresh.map((finding) => this.finding(projectId, finding)) };
    });
  }

  fail(id: string, error: string): void {
    this.db.prepare("UPDATE project_reviews SET status = 'failed', error = ?, finished_at = ? WHERE id = ? AND status = 'running'").run(error, now(), id);
  }

  /** At start: a review the last process left running gave no result. */
  failInterrupted(): void {
    this.db.prepare("UPDATE project_reviews SET status = 'failed', error = ?, finished_at = ? WHERE status = 'running'").run(m.srv_project_review_interrupted(), now());
  }

  latest(projectId: string): ProjectReview | null {
    const row = this.db.prepare('SELECT * FROM project_reviews WHERE project_id = ? ORDER BY rowid DESC LIMIT 1').get(projectId) as Row | undefined;
    return row ? toReview(row) : null;
  }

  lastDone(projectId: string): ProjectReview | null {
    const row = this.db.prepare("SELECT * FROM project_reviews WHERE project_id = ? AND status = 'done' ORDER BY rowid DESC LIMIT 1").get(projectId) as Row | undefined;
    return row ? toReview(row) : null;
  }

  /** The most harmful first, then the oldest. */
  findings(projectId: string, states: FindingState[]): ReviewFinding[] {
    return (this.db.prepare(`SELECT * FROM project_review_findings WHERE project_id = ? AND state IN (SELECT value FROM json_each(?)) ORDER BY impact = 'blocks_goal' DESC, rowid`)
      .all(projectId, JSON.stringify(states)) as Row[]).map(toFinding);
  }

  finding(projectId: string, id: string): ReviewFinding {
    const row = this.db.prepare('SELECT * FROM project_review_findings WHERE id = ? AND project_id = ?').get(id, projectId) as Row | undefined;
    if (!row) throw new DomainError('not_found', m.srv_project_review_finding_unknown());
    return toFinding(row);
  }

  findingOfTask(taskId: string): ReviewFinding | null {
    const row = this.db.prepare('SELECT * FROM project_review_findings WHERE task_id = ?').get(taskId) as Row | undefined;
    return row ? toFinding(row) : null;
  }

  update(id: string, patch: Partial<Pick<ReviewFinding, 'state' | 'dismissReason' | 'taskId' | 'conversationId' | 'ideaId' | 'autoTried'>>): void {
    const columns = { state: 'state', dismissReason: 'dismiss_reason', taskId: 'task_id', conversationId: 'conversation_id', ideaId: 'idea_id', autoTried: 'auto_tried' } as const;
    for (const [key, value] of Object.entries(patch) as Array<[keyof typeof columns, string | boolean | null]>) {
      this.db.prepare(`UPDATE project_review_findings SET ${columns[key]} = ?, updated_at = ? WHERE id = ?`).run(typeof value === 'boolean' ? Number(value) : value, now(), id);
    }
  }

  /** The ideas one review graded and nobody took up from their card meanwhile, the ones to build and to ask about first, then by value. */
  ideas(reviewId: string): GradedIdea[] {
    return (this.db.prepare(`SELECT * FROM project_review_ideas WHERE review_id = ?
      AND NOT (state = 'open' AND EXISTS (SELECT 1 FROM hub_suggestions s WHERE s.id = suggestion_id AND s.state = 'used'))
      ORDER BY CASE decision WHEN 'build' THEN 0 WHEN 'ask' THEN 1 WHEN 'later' THEN 2 ELSE 3 END, value DESC, rowid`).all(reviewId) as Row[]).map(toIdea);
  }

  idea(projectId: string, id: string): GradedIdea {
    const row = this.db.prepare('SELECT * FROM project_review_ideas WHERE id = ? AND project_id = ?').get(id, projectId) as Row | undefined;
    if (!row) throw new DomainError('not_found', m.srv_project_review_idea_unknown());
    return toIdea(row);
  }

  /** What the last review that looked at the suggestion decided. */
  lastGrade(suggestionId: string): { decision: GradedIdea['decision']; reason: string } | null {
    const row = this.db.prepare('SELECT decision, reason FROM project_review_ideas WHERE suggestion_id = ? ORDER BY rowid DESC LIMIT 1').get(suggestionId) as { decision: GradedIdea['decision']; reason: string } | undefined;
    return row ? { ...row } : null;
  }

  updateIdea(id: string, state: GradedIdea['state'], roadmapItemId: string | null): void {
    this.db.prepare('UPDATE project_review_ideas SET state = ?, roadmap_item_id = ? WHERE id = ?').run(state, roadmapItemId, id);
  }
}
