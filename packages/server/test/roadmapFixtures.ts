import { randomUUID } from 'node:crypto';
import { now } from '../src/db.ts';
import type { Integration } from '../src/integration.ts';
import type { Runtime } from '../src/runtime.ts';
import type { CheckDef } from '../src/roadmap/types.ts';

/** A completed task run with checks authored for the given repository snapshot. */
export function savePendingChecks(rt: Runtime, projectId: string, workItemId: string, defs: CheckDef[], commit: string) {
  const runId = randomUUID();
  rt.db.prepare("INSERT INTO runs (id, project_id, work_item_id, template, phases, state, created_at, updated_at) VALUES (?, ?, ?, 'subtask', '[]', 'completed', ?, ?)")
    .run(runId, projectId, workItemId, now(), now());
  rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(workItemId);
  const criterionVersions = Object.fromEntries(rt.roadmap.criteria(projectId).map((c) => [c.id, c.version]));
  return rt.roadmapEvidence.saveChecks(projectId, defs, 'test author', workItemId, { criterionVersions, runId, commit });
}

/** Persist the integration exactly as IntegrationService does before its afterMerge callback. */
export function completedRoadmapIntegration(rt: Runtime, projectId: string, workItemId: string, commit: string, branchSha = commit): Integration {
  const integration: Integration = { id: randomUUID(), projectId, workItemId, state: 'completed', targetBranch: rt.projects.get(projectId).defaultBranch, baseSha: commit, branchSha, mergeSha: commit, details: {}, createdAt: now() };
  rt.db.prepare("INSERT INTO integrations (id, project_id, work_item_id, state, target_branch, base_sha, branch_sha, merge_sha, details, created_at) VALUES (?, ?, ?, 'completed', ?, ?, ?, ?, '{}', ?)")
    .run(integration.id, projectId, workItemId, integration.targetBranch, integration.baseSha, branchSha, commit, integration.createdAt);
  return integration;
}
