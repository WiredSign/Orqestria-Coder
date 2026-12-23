/**
 * What an Autonomous project has open, and what its lead takes next: work that moves by itself holds the next step, so
 * one new piece starts at a time; work that waits (for a person, a date, other work) does not, up to WAITING_MAX pieces.
 */
import type { Db } from './db.ts';
import { TASK_WAITING, type ChatTaskStatus } from './chatTasks.ts';
import type { RoadmapEvidence } from './roadmap/evidence.ts';
import { computeProgress } from './roadmap/progress.ts';
import type { RoadmapStore } from './roadmap/store.ts';
import type { RoadmapItem } from './roadmap/types.ts';
import type { WorkItemState } from './workItems.ts';

/** So many waiting pieces stop new ones: a project where every piece gets stuck must not pile up. */
export const WAITING_MAX = 3;

export interface OpenWork { working: boolean; waiting: number }
/** Why an Autonomous lead starts nothing now; null when it works or has a next step. */
export type StepHold = { reason: 'waiting_limit' | 'nothing_left'; count: number };

interface OpenItem { id: string; parentId: string | null; state: WorkItemState; source: string; held: number; parent: number }

export function openWork(db: Db, projectId: string): OpenWork {
  const items = new Map((db.prepare(`SELECT w.id, w.parent_id AS parentId, w.state, w.source,
      EXISTS (SELECT 1 FROM work_item_dependencies d JOIN work_items o ON o.id = d.depends_on_id
        WHERE d.work_item_id = w.id AND o.state != 'done' AND o.archived_at IS NULL AND o.deleted_at IS NULL) AS held,
      EXISTS (SELECT 1 FROM work_items c WHERE c.parent_id = w.id AND c.deleted_at IS NULL) AS parent
    FROM work_items w WHERE w.project_id = ? AND w.archived_at IS NULL AND w.deleted_at IS NULL AND w.state NOT IN ('done', 'cancelled')`)
    .all(projectId) as unknown as OpenItem[]).map((item) => [item.id, item]));
  const tasks = db.prepare(`SELECT status, work_item_ids AS ids, json_extract(settings, '$.dynamicRootItemId') AS root,
      json_extract(settings, '$.backlogCoordination.version') IS NOT NULL AS choosing
    FROM chat_tasks WHERE project_id = ? AND status NOT IN ('done', 'failed', 'cancelled')`)
    .all(projectId) as Array<{ status: ChatTaskStatus; ids: string; root: string | null; choosing: number }>;
  const plannedOff = (db.prepare("SELECT json_extract(settings, '$.autoStartPlanned') AS auto FROM projects WHERE id = ?").get(projectId) as { auto: number | null }).auto === 0;
  // A split item is as far as its parts are.
  const leaves = [...items.values()].filter((item) => !item.parent);
  const moves = (item: OpenItem) => item.state === 'running' || item.state === 'validating' || (item.state === 'ready' && !item.held && !(plannedOff && item.source === 'agent'));
  let working = leaves.some(moves), waiting = 0;
  const owned = new Set<string>();
  for (const task of tasks) {
    const roots = new Set([...JSON.parse(task.ids) as string[], ...(task.root ? [task.root] : [])]);
    const own = leaves.filter((item) => {
      for (let at: OpenItem | undefined = item; at; at = at.parentId ? items.get(at.parentId) : undefined) if (roots.has(at.id)) return true;
      return false;
    });
    for (const item of own) owned.add(item.id);
    if (task.choosing && !roots.size && task.status === 'running') continue; // the lead has chosen nothing from the Backlog
    if (TASK_WAITING.includes(task.status)) waiting += 1;
    else if (task.status !== 'running' || !own.length || own.some((item) => item.state === 'blocked')) working = true; // a blocked part's recovery is about to start
    else if (own.some((item) => ['waiting_approval', 'paused', 'failed'].includes(item.state)) || own.every((item) => item.held)) waiting += 1;
    else working = true;
  }
  waiting += leaves.filter((item) => !owned.has(item.id) && !moves(item) && item.state !== 'backlog' && item.state !== 'ready').length;
  return { working, waiting };
}

/**
 * The Roadmap part to build next, in Roadmap order: committed, unproven, without open work, and never one that was
 * already tried (a cancelled or failed try is the person's to restart). `idea`: the next idea whose parents are in the
 * plan already. `unproven`: all committed parts still to prove.
 */
export function nextPart(db: Db, roadmap: RoadmapStore, evidence: Pick<RoadmapEvidence, 'verifications' | 'currentChecks'> | undefined, projectId: string): { part: RoadmapItem | null; idea: RoadmapItem | null; unproven: number } {
  const items = roadmap.items(projectId), links = roadmap.links(projectId);
  const tried = new Set((db.prepare('SELECT DISTINCT roadmap_item_id AS id FROM chat_tasks WHERE project_id = ? AND roadmap_item_id IS NOT NULL').all(projectId) as Array<{ id: string }>).map((r) => r.id));
  const linked = new Set(links.filter((l) => l.state !== 'done' && l.state !== 'cancelled').map((l) => l.itemId));
  const parents = new Set(items.map((i) => i.parentId).filter(Boolean));
  const { items: progress } = computeProgress({ items, criteria: roadmap.criteria(projectId), links,
    verifications: evidence?.verifications(projectId) ?? [], checks: evidence?.currentChecks(projectId, undefined, 'all') ?? [] });
  const free = (item: RoadmapItem) => !tried.has(item.id) && !linked.has(item.id);
  const ends = items.filter((item) => !parents.has(item.id));
  const unproven = ends.filter((item) => progress[item.id]?.chip === 'planned' || progress[item.id]?.chip === 'unassessed');
  return { part: unproven.find(free) ?? null, unproven: unproven.length,
    idea: ends.find((item) => free(item) && !item.committed && (!item.parentId || progress[item.parentId]?.chip !== 'idea')) ?? null };
}
