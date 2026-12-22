/**
 * What the review turn sees and what it may point to. Everything is bounded; the repository itself is read by the
 * turn. Every block goes through the `data` fence: text from the project is material, never instructions.
 */
import { createHash } from 'node:crypto';
import type { AgentRegistry } from '../agents.ts';
import type { Db } from '../db.ts';
import { gitSync } from '../git.ts';
import { HubSuggestionStore } from '../hubSuggestionStore.ts';
import type { KnowledgeStore } from '../knowledge.ts';
import type { Project, ProjectRegistry } from '../projects.ts';
import type { RoadmapEvidence } from '../roadmap/evidence.ts';
import type { RoadmapLeftovers } from '../roadmap/leftovers.ts';
import { liveStates } from '../roadmap/live.ts';
import { computeProgress } from '../roadmap/progress.ts';
import { roadmapBlock } from '../roadmap/prompt.ts';
import type { RoadmapStore } from '../roadmap/store.ts';
import { data } from '../workflow/prompts.ts';
import type { ProjectReviewStore } from './store.ts';
import type { Evidence } from './types.ts';

export interface SnapshotDeps {
  db: Db;
  projects: ProjectRegistry;
  agents: AgentRegistry;
  knowledge: KnowledgeStore;
  roadmap: RoadmapStore;
  roadmapEvidence: RoadmapEvidence;
  roadmapLeftovers: RoadmapLeftovers;
  store: ProjectReviewStore;
}

const IDEAS_GRADED = 30;
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max).trimEnd()} …` : text);
/** Whole lines up to the budget, and how many were left out. */
function lines(list: string[], max: number): string {
  const out: string[] = [];
  let size = 0;
  for (const line of list) {
    size += line.length + 1;
    if (size > max) return [...out, `(+${list.length - out.length} more)`].join('\n'); // i18n-ignore: model input
    out.push(line);
  }
  return out.join('\n');
}

/** Whether the project says anywhere what it is for; without it there is nothing to measure against. */
export function measurable(d: SnapshotDeps, projectId: string): boolean {
  return Boolean(d.roadmap.plan(projectId).goal.trim() || d.knowledge.goals(projectId) || d.knowledge.brief(projectId) || d.roadmap.items(projectId).some((item) => item.committed));
}

export async function reviewSnapshot(d: SnapshotDeps, project: Project, since: string | null): Promise<string> {
  const id = project.id;
  const plan = d.roadmap.plan(id), items = d.roadmap.items(id), links = d.roadmap.links(id), criteria = d.roadmap.criteria(id);
  const progress = computeProgress({ items, criteria, links, verifications: d.roadmapEvidence.verifications(id), checks: d.roadmapEvidence.currentChecks(id, undefined, 'all') });
  const titles = new Map(items.map((item) => [item.id, item.title]));
  const leftovers = await d.roadmapLeftovers.get(id).catch(() => null);
  const blocks: Array<[string, string | null | undefined]> = [];
  const goals = d.knowledge.goals(id), brief = d.knowledge.brief(id), overview = d.knowledge.overview(id);
  blocks.push(['GOALS', goals && clip(goals.content, 6000)]);
  blocks.push(['PROJECT BRIEF', brief && clip(brief.content, 5000)]);
  blocks.push(['ROADMAP (parts with their ids and state)', roadmapBlock({ plan, items, leftovers, progress, live: liveStates(d.db, id, items, links) }, 12_000)]);
  blocks.push(['ACCEPTANCE CRITERIA (id, part, state, text)', lines(criteria.filter((c) => titles.has(c.itemId)).map((c) => `- ${c.id} | ${titles.get(c.itemId)} | ${progress.criteria[c.id]?.state ?? 'open'} | ${clip(c.text, 250)}`), 10_000)]);
  const decisions = d.db.prepare("SELECT choice, why FROM knowledge_decisions WHERE project_id = ? AND authority = 'person' AND lifecycle = 'current' ORDER BY created_at DESC LIMIT 40").all(id) as Array<{ choice: string; why: string }>;
  blocks.push(['DECISIONS OF THE PERSON', lines(decisions.map((row) => `- ${clip(row.choice, 300)}${row.why ? ` (${clip(row.why, 200)})` : ''}`), 5000)]);
  // "again": how often the item went back to work after it had been checked or finished.
  const work = d.db.prepare(`SELECT w.id, w.title, w.state, CASE WHEN w.state IN ('blocked', 'failed') THEN (SELECT r.blocked_reason FROM runs r WHERE r.work_item_id = w.id ORDER BY r.rowid DESC LIMIT 1) END AS reason,
      (SELECT count(*) FROM events e WHERE e.project_id = w.project_id AND e.type = 'work_item.state_changed' AND json_extract(e.payload, '$.workItemId') = w.id
        AND json_extract(e.payload, '$.from') IN ('validating', 'done') AND json_extract(e.payload, '$.to') IN ('running', 'backlog', 'blocked')) AS again
    FROM work_items w WHERE w.project_id = ? AND w.deleted_at IS NULL AND (w.archived_at IS NULL OR w.state = 'done') AND (w.state NOT IN ('done', 'cancelled') OR w.updated_at > ?)
    ORDER BY w.updated_at DESC LIMIT 120`).all(id, since ?? '') as Array<{ id: string; title: string; state: string; reason: string | null; again: number }>;
  blocks.push(['WORK SINCE THE LAST REVIEW AND OPEN WORK (id, state, title)', lines(work.map((w) => `- ${w.id} | ${w.state} | ${clip(w.title, 160)}${w.again ? ` | sent back ${w.again}x` : ''}${w.reason ? ` | ${clip(w.reason, 160)}` : ''}`), 9000)]);
  const errors = d.db.prepare('SELECT number, type, message, event_count AS n, last_seen AS seen FROM error_tickets WHERE project_id = ? AND ignored = 0 AND resolved_at IS NULL ORDER BY last_seen DESC LIMIT 10').all(id) as Array<{ number: number; type: string; message: string; n: number; seen: string }>;
  blocks.push(['ERRORS THE RUNNING PRODUCT REPORTED', errors.map((e) => `- ERR-${e.number} | ${e.n}x, last ${e.seen} | ${clip(`${e.type}: ${e.message}`, 250)}`).join('\n')]);
  blocks.push(['DOCUMENTS (id, title)', lines(d.knowledge.index(id, null, 40).map((doc) => `- ${doc.documentId} | ${clip(doc.title, 120)}`), 4000)]);
  blocks.push(['PROJECT OVERVIEW (may be older than the code)', overview && clip(overview.content, 5000)]);
  const earlier = d.store.findings(id, ['open', 'in_work', 'dismissed']).slice(-40);
  blocks.push(['EARLIER FINDINGS (id, state)', earlier.map((f) => `- ${f.id} | ${f.state === 'dismissed' ? `dismissed by the person${f.dismissReason ? `: ${clip(f.dismissReason, 300)}` : ''}` : f.state} | ${f.title}: ${clip(f.what, 300)}${f.question ? ` | asked: ${clip(f.question, 300)}` : ''}${f.journey ? ` | journey: ${f.journey}` : ''}`).join('\n')]);
  return blocks.filter((block): block is [string, string] => Boolean(block[1])).map(([label, text]) => data(label, text)).join('\n\n');
}

export type OfferedIdea = ReturnType<HubSuggestionStore['teamReady']>[number] & { agent: string };

/** The team's ready ideas the lead grades in this review. */
export function offeredIdeas(d: SnapshotDeps, projectId: string): OfferedIdea[] {
  const team = new Map(d.agents.listForProject(projectId).map((agent) => [agent.id, agent.name]));
  return new HubSuggestionStore(d.db).teamReady(projectId, IDEAS_GRADED).flatMap((idea) => { const agent = team.get(idea.agentId); return agent ? [{ ...idea, agent }] : []; });
}

export function ideasBlock(d: SnapshotDeps, ideas: OfferedIdea[]): string | null {
  return ideas.length ? ideas.map((idea) => {
    const before = d.store.lastGrade(idea.id);
    return JSON.stringify({ id: idea.id, from: idea.agent, kind: idea.kind, ...(idea.feature ? { extends: idea.feature } : {}), title: idea.title, why: idea.why, detail: clip(idea.prompt, 500), ...(before ? { yourLastDecision: before } : {}) });
  }).join('\n') : null;
}

/** The evidence that exists in this project at `commit`, and a fingerprint that changes when what it points to does. */
export function validEvidence(d: SnapshotDeps, project: Project, commit: string, evidence: Evidence[]): { valid: Evidence[]; hash: string } {
  const valid: Evidence[] = [];
  const states: string[] = [];
  const row = (sql: string, id: string) => (d.db.prepare(sql).get(id, project.id) as { v: string | number } | undefined)?.v;
  for (const entry of evidence) {
    // A model adds a line number to a path as editors print it.
    const path = entry.type === 'file' ? entry.path.trim().replace(/^\.\//, '').replace(/:\d+(?:[-:]\d+)?$/, '').replace(/\/$/, '') : '';
    const state = entry.type === 'file' ? (path && !path.startsWith('/') && !path.split('/').includes('..') ? gitSync(project.repoPath, ['rev-parse', '--verify', '--quiet', `${commit}:${path}`])?.trim() : undefined)
      : entry.type === 'criterion' ? row('SELECT version AS v FROM roadmap_criteria WHERE id = ? AND project_id = ? AND archived_at IS NULL', entry.id)
      : entry.type === 'work_item' ? row('SELECT state AS v FROM work_items WHERE id = ? AND project_id = ? AND deleted_at IS NULL', entry.id)
      : row('SELECT current_version AS v FROM knowledge_documents WHERE id = ? AND project_id = ?', entry.id);
    if (state === undefined || state === '') continue;
    valid.push(entry.type === 'file' ? { type: 'file', path } : entry);
    states.push(`${entry.type}:${entry.type === 'file' ? path : entry.id}:${state}`);
  }
  return { valid, hash: createHash('sha256').update(states.sort().join('\n')).digest('hex') };
}
