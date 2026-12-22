import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { now } from '../src/db.ts';
import { roadmapSnapshot } from '../src/roadmap/snapshot.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';
import { completedRoadmapIntegration } from './roadmapFixtures.ts';
import { gitText } from '../src/git.ts';
let rt: Runtime;
let dir: string;
let projectId: string;
let head: string;
beforeEach(async () => {
  dir = scratchDir(); rt = makeRuntime(dir);
  const repo = await makeRepo(dir);
  projectId = (await rt.projects.register({ repoPath: repo }, 'person')).id;
  head = await gitText(repo, ['rev-parse', 'HEAD']);
});
afterEach(() => { rt.close(); cleanup(dir); });
function record(workItemId: string, project: string, state: 'conflict' | 'pending' | 'applied', reason: string) {
  const runId = randomUUID(), attemptId = randomUUID(), id = randomUUID();
  rt.db.prepare("INSERT INTO runs(id,project_id,work_item_id,template,phases,state,created_at,updated_at) VALUES(?,?,?,'task','[]','completed',?,?)").run(runId, project, workItemId, now(), now());
  rt.db.prepare("INSERT INTO phase_attempts(id,run_id,phase,attempt,state,created_at,updated_at) VALUES(?,?,'implementation',1,'complete',?,?)").run(attemptId, runId, now(), now());
  const integration = completedRoadmapIntegration(rt, project, workItemId, head);
  rt.db.prepare('INSERT INTO roadmap_changesets(id,project_id,work_item_id,run_id,attempt_id,agent_id,request_id,base_version,payload,state,integration_id,result,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, project, workItemId, runId, attemptId, 'author', id, 0, '{}', state, integration.id, JSON.stringify({ reason }), now());
  return id;
}
it('shows the latest unresolved conflict per task without hiding it behind a pending repair', async () => {
  const work = rt.workItems.create({ projectId, type: 'task', title: 'Remove legacy export' }, 'person');
  record(work.id, projectId, 'conflict', 'Older reason');
  const latest = record(work.id, projectId, 'conflict', 'The plan changed while this task was running.');
  record(work.id, projectId, 'pending', 'Repair awaiting review');
  const other = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 'person')).id;
  const foreign = rt.workItems.create({ projectId: other, type: 'task', title: 'Private task' }, 'person');
  record(foreign.id, other, 'conflict', 'Private reason');
  expect(roadmapSnapshot(rt, projectId).maintenance).toEqual([{ id: latest, workItemId: work.id, title: 'Remove legacy export', reason: 'The plan changed while this task was running.' }]);
  const repair = record(work.id, projectId, 'applied', 'Reviewed repair applied');
  expect(roadmapSnapshot(rt, projectId).maintenance).toHaveLength(1);
  rt.db.prepare("UPDATE roadmap_changesets SET result = json_set(result, '$.resolvedBy', ?) WHERE project_id = ? AND work_item_id = ? AND state = 'conflict'").run(repair, projectId, work.id);
  expect(roadmapSnapshot(rt, projectId).maintenance).toEqual([]);
});
