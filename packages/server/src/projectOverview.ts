/** Read-only cards for the cross-project home. No board snapshots or provider calls. */
import { agentRef, type AgentRef } from './board.ts';
import { projectPause } from './projects.ts';
import { projectCompletion } from './roadmap/progress.ts';
import type { Runtime } from './runtime.ts';

export interface ProjectOverview {
  id: string;
  name: string;
  goal: string | null;
  updatedAt: string;
  totalCount: number;
  doneCount: number;
  blockedCount: number;
  progressPercent: number | null;
  agents: AgentRef[];
  /** The person paused the whole project: nothing in it starts or continues. */
  paused: boolean;
  /** Agents with an agent run in progress in this project right now. */
  runningAgentIds: string[];
}

export function projectOverview(rt: Runtime): ProjectOverview[] {
  const counts = rt.db.prepare(`SELECT project_id, COUNT(*) AS totalCount,
    SUM(CASE WHEN state = 'done' THEN 1 ELSE 0 END) AS doneCount,
    SUM(CASE WHEN state IN ('blocked', 'failed') AND archived_at IS NULL THEN 1 ELSE 0 END) AS blockedCount
    FROM work_items WHERE deleted_at IS NULL AND state != 'cancelled'
      AND (archived_at IS NULL OR state = 'done') GROUP BY project_id`).all() as unknown as Array<{
      project_id: string; totalCount: number; doneCount: number; blockedCount: number;
    }>;
  const stats = new Map(counts.map((row) => [row.project_id, row]));
  const updates = rt.db.prepare(`SELECT project_id, MAX(updated_at) AS updatedAt FROM (
    SELECT project_id, updated_at FROM work_items WHERE deleted_at IS NULL
    UNION ALL SELECT project_id, updated_at FROM knowledge_documents
    ) GROUP BY project_id`).all() as unknown as Array<{project_id: string; updatedAt: string}>;
  const lastUpdates = new Map(updates.map((row) => [row.project_id, row.updatedAt]));
  const running = new Map<string, string[]>();
  for (const row of rt.db.prepare("SELECT DISTINCT project_id, agent_id FROM executions WHERE state = 'running'").all() as unknown as Array<{project_id: string; agent_id: string}>) {
    running.set(row.project_id, [...(running.get(row.project_id) ?? []), row.agent_id]);
  }
  return rt.projects.list().map((project) => {
    const count = stats.get(project.id);
    const completion = projectCompletion(rt.roadmap, rt.roadmapEvidence, project.id, {
      doneCount: count?.doneCount ?? 0,
      totalCount: count?.totalCount ?? 0,
    });
    const goal = rt.knowledge.goals(project.id)?.content.trim() || rt.knowledge.brief(project.id)?.content.trim() || null;
    return {
      id: project.id, name: project.name,
      goal: goal ? goal.replace(/^Kind: [^\n]*\n\s*/, '').slice(0, 1200) : null,
      updatedAt: [project.updatedAt, lastUpdates.get(project.id) ?? ''].sort().at(-1)!,
      totalCount: completion.totalCount, doneCount: completion.doneCount, blockedCount: count?.blockedCount ?? 0,
      progressPercent: completion.progressPercent,
      agents: rt.agents.listForProject(project.id).map((agent) => agentRef(agent)!),
      paused: projectPause(project) !== null,
      runningAgentIds: running.get(project.id) ?? [],
    };
  });
}
