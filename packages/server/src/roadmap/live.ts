/**
 * What a Roadmap row says about the work on it now (Roadmap design §5.2, §9, C28): the agent working on
 * it, or what waits for the person, from the work items linked to the part and to the parts under it.
 * The person comes first: anything that waits for them wins over work that runs. Done work whose branch
 * was never merged into the default branch is not done for the Roadmap: it waits for the person too.
 * Derived on every load, never stored (C1).
 */
import type { Db } from '../db.ts';
import { TASK_WAITING } from '../chatTasks.ts';
import type { RoadmapItem, RoadmapLink } from './types.ts';

/** blocked: stuck or failed; approval: waits for a decision or is paused; hub: its Hub task asks something; unmerged: done, not merged. */
export type LiveWaiting = 'blocked' | 'approval' | 'hub' | 'unmerged';

export interface LiveState {
  /** The agent working on the part (or under it), by name. */
  working: string | null;
  waiting: LiveWaiting | null;
  /** The title of the work item the state comes from. */
  workTitle: string | null;
}

const WAIT_ORDER: readonly LiveWaiting[] = ['blocked', 'approval', 'hub', 'unmerged'];

export function liveStates(db: Db, projectId: string, items: RoadmapItem[], links: RoadmapLink[]): Record<string, LiveState> {
  if (!links.length) return {};
  const ids = [...new Set(links.map((l) => l.workItemId))];
  const marks = ids.map(() => '?').join(', ');
  const hubWaiting = new Set((db.prepare(`
    SELECT w.value AS id FROM chat_tasks t, json_each(t.work_item_ids) w WHERE t.project_id = ? AND t.status IN (${TASK_WAITING.map(() => '?').join(', ')})
  `).all(projectId, ...TASK_WAITING) as Array<{ id: string }>).map((r) => r.id));
  const merged = new Set((db.prepare(`SELECT DISTINCT work_item_id AS id FROM integrations WHERE work_item_id IN (${marks}) AND state = 'completed'`).all(...ids) as Array<{ id: string }>).map((r) => r.id));
  const inWorktree = new Set((db.prepare(`SELECT work_item_id AS id FROM worktrees WHERE work_item_id IN (${marks}) AND status = 'active'`).all(...ids) as Array<{ id: string }>).map((r) => r.id));
  // Who works on it: the lead of the newest step of its open run, else the lead it was given.
  const leads = new Map((db.prepare(`
    SELECT w.id, COALESCE(
      (SELECT ag.name FROM runs r JOIN phase_attempts a ON a.run_id = r.id JOIN agents ag ON ag.id = a.lead_agent_id
        WHERE r.work_item_id = w.id AND r.state = 'active' ORDER BY a.rowid DESC LIMIT 1),
      (SELECT ag.name FROM agents ag WHERE ag.id = w.preferred_lead_agent_id)
    ) AS name FROM work_items w WHERE w.id IN (${marks})
  `).all(...ids) as Array<{ id: string; name: string | null }>).map((r) => [r.id, r.name]));

  /** One work item's own state, or null when it neither runs nor waits. */
  const stateOf = (link: RoadmapLink): LiveState | null => {
    let waiting: LiveWaiting | null = null;
    if (link.state === 'blocked' || link.state === 'failed') waiting = 'blocked';
    else if (link.state === 'waiting_approval' || link.state === 'paused') waiting = 'approval';
    else if (hubWaiting.has(link.workItemId)) waiting = 'hub';
    else if (link.state === 'done' && inWorktree.has(link.workItemId) && !merged.has(link.workItemId)) waiting = 'unmerged';
    if (waiting) return { working: null, waiting, workTitle: link.title };
    if (link.state === 'running' || link.state === 'validating') return { working: leads.get(link.workItemId) ?? null, waiting: null, workTitle: link.title };
    return null;
  };

  const own = new Map<string, LiveState[]>();
  for (const link of links) {
    const state = stateOf(link);
    if (state) own.set(link.itemId, [...(own.get(link.itemId) ?? []), state]);
  }
  const children = new Map<string, string[]>();
  for (const item of items) if (item.parentId) children.set(item.parentId, [...(children.get(item.parentId) ?? []), item.id]);
  const under = (id: string): LiveState[] => [...(own.get(id) ?? []), ...(children.get(id) ?? []).flatMap(under)];

  const out: Record<string, LiveState> = {};
  for (const item of items) {
    const states = under(item.id);
    if (!states.length) continue;
    const waiting = WAIT_ORDER.map((w) => states.find((s) => s.waiting === w)).find(Boolean);
    const working = states.find((s) => s.working !== null || s.waiting === null);
    out[item.id] = waiting ?? { working: working?.working ?? null, waiting: null, workTitle: working?.workTitle ?? null };
  }
  return out;
}
