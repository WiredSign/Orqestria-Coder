/**
 * What the Roadmap page loads in one call (Roadmap design §11): the plan, its live parts and notes,
 * the agents' pending ideas, the archived parts, and, while the plan has no goal, the project brief's
 * opening as a goal to accept (design C24).
 */
import type { Db } from '../db.ts';
import type { Runtime } from '../runtime.ts';
import type { RoadmapAiProposal } from './ai.ts';
import { liveStates, type LiveState } from './live.ts';
import { computeProgress } from './progress.ts';
import type { CheckRunSummary } from './verifier.ts';
import { ROADMAP_GOAL_MAX, type ArchivedPart, type RoadmapProgress, type RoadmapCriterion, type RoadmapIdeaProposal, type RoadmapItem, type RoadmapLink, type RoadmapNote, type RoadmapPlan } from './types.ts';

export interface RoadmapMaintenanceConflict { id: string; workItemId: string; title: string; reason: string }

export interface RoadmapSnapshot {
  /** Merged tasks whose reviewed plan update has not yet been applied successfully. */
  maintenance: RoadmapMaintenanceConflict[];
  plan: RoadmapPlan;
  items: RoadmapItem[];
  notes: RoadmapNote[];
  proposals: RoadmapIdeaProposal[];
  archived: ArchivedPart[];
  goalSuggestion: string | null;
  criteria: RoadmapCriterion[];
  links: RoadmapLink[];
  /** Per part, up to three pictures (attachment ids) from the latest try-out of its linked work, newest work first. */
  thumbnails: Record<string, string[]>;
  /** The AI passes the page shows: running, waiting for the person's review, failed or out of date. */
  ai: RoadmapAiProposal[];
  /** Percentages, chips and the criteria's marks (progress.ts): only what is proven counts. */
  progress: RoadmapProgress;
  /** The parts "Ellenőrizzük most" is checking, and how the last check run went. */
  checking: { running: string[]; last: CheckRunSummary | null };
  /** Per part with work on it: who works on it, or what waits for the person (live.ts). */
  live: Record<string, LiveState>;
}

const THUMBNAILS = 3;

export function roadmapSnapshot(runtime: Pick<Runtime, 'db' | 'roadmap' | 'roadmapAi' | 'roadmapEvidence' | 'roadmapVerifier' | 'knowledge' | 'previews'>, projectId: string): RoadmapSnapshot {
  const plan = runtime.roadmap.plan(projectId);
  const links = runtime.roadmap.links(projectId);
  const items = runtime.roadmap.items(projectId);
  const criteria = runtime.roadmap.criteria(projectId);
  const progress = computeProgress({ items, criteria, verifications: runtime.roadmapEvidence.verifications(projectId), checks: runtime.roadmapEvidence.currentChecks(projectId, undefined, 'all'), links });
  return {
    maintenance: unresolvedMaintenance(runtime.db, projectId),
    plan,
    items,
    notes: runtime.roadmap.notes(projectId),
    proposals: runtime.roadmap.proposals(projectId),
    archived: runtime.roadmap.archivedParts(projectId),
    goalSuggestion: plan.goal ? null : briefOpening(runtime.knowledge.brief(projectId)?.content ?? ''),
    criteria,
    links,
    thumbnails: withCheckPictures(thumbnailsOf(links, (workItemId) => runtime.previews.list(workItemId)), criteria, progress),
    ai: runtime.roadmapAi.open(projectId),
    progress,
    checking: runtime.roadmapVerifier.status(projectId),
    live: liveStates(runtime.db, projectId, items, links),
  };
}

/** A pending repair cannot hide a failed merge update; only an explicitly linked, applied repair resolves it. */
function unresolvedMaintenance(db: Db, projectId: string): RoadmapMaintenanceConflict[] {
  const rows = db.prepare(`SELECT c.id, c.work_item_id, w.title, c.result FROM roadmap_changesets c
    JOIN work_items w ON w.id = c.work_item_id AND w.project_id = c.project_id
    WHERE c.project_id = ? AND c.state = 'conflict' AND c.integration_id IS NOT NULL AND json_extract(c.result, '$.resolvedBy') IS NULL
      AND NOT EXISTS (SELECT 1 FROM roadmap_changesets newer WHERE newer.work_item_id = c.work_item_id
        AND newer.project_id = c.project_id AND newer.rowid > c.rowid AND newer.state = 'conflict'
        AND json_extract(newer.result, '$.resolvedBy') IS NULL)
    ORDER BY c.rowid DESC`).all(projectId) as Array<{ id: string; work_item_id: string; title: string; result: string | null }>;
  return rows.map((row) => {
    const result = row.result ? JSON.parse(row.result) as { reason?: unknown } : null;
    return { id: row.id, workItemId: row.work_item_id, title: row.title, reason: typeof result?.reason === 'string' ? result.reason : '' };
  });
}

/** The desktop pictures of each linked work item's latest try-out, newest link first, at most three per part. */
function thumbnailsOf(links: RoadmapLink[], previews: (workItemId: string) => Array<{ shots: Array<{ viewport: string; attachment: { id: string } }> }>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const link of [...links].reverse()) {
    const have = out[link.itemId] ?? [];
    if (have.length >= THUMBNAILS) continue;
    const latest = previews(link.workItemId)[0];
    for (const shot of latest?.shots ?? []) {
      if (shot.viewport === 'desktop' && have.length < THUMBNAILS && !have.includes(shot.attachment.id)) have.push(shot.attachment.id);
    }
    if (have.length) out[link.itemId] = have;
  }
  return out;
}

/** Each part's check pictures (its criteria's latest proof or failure) first, then its try-out pictures, at most three. */
function withCheckPictures(tryouts: Record<string, string[]>, criteria: RoadmapCriterion[], progress: RoadmapProgress): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const c of criteria) {
    const pictures = progress.criteria[c.id]?.evidence?.pictures ?? [];
    if (pictures.length) out[c.itemId] = [...(out[c.itemId] ?? []), ...pictures];
  }
  for (const [itemId, ids] of Object.entries(tryouts)) out[itemId] = [...(out[itemId] ?? []), ...ids];
  return Object.fromEntries(Object.entries(out).map(([itemId, ids]) => [itemId, [...new Set(ids)].slice(0, THUMBNAILS)]));
}

/** The first two sentences of a brief, without Markdown headings and list markers; null when it has none. */
export function briefOpening(markdown: string): string | null {
  const text = markdown
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim())
    .filter(Boolean)
    .join(' ');
  if (!text) return null;
  const sentences = text.match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) ?? [text];
  const opening = sentences.slice(0, 2).map((s) => s.trim()).join(' ');
  return opening.length > ROADMAP_GOAL_MAX ? `${opening.slice(0, ROADMAP_GOAL_MAX - 1).trimEnd()}…` : opening;
}
