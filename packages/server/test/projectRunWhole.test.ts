import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let repo: string;
let projectId: string;
async function commit(path: string) {
  mkdirSync(join(repo, path, '..'), { recursive: true });
  writeFileSync(join(repo, path), `# ${path}\n`);
  await git(repo, ['add', '-A']);
  await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', path]);
}
/** One heartbeat's work: the next slice, closed at once as if its epic were done. */
function heartbeat() {
  const task = rt.chat.continueProjectRun(projectId);
  if (task) rt.db.prepare("UPDATE chat_tasks SET status = 'done' WHERE id = ?").run(task.id);
  rt.chat.handOffProjectRun(projectId);
  return task?.settings.projectRunStage ?? null;
}

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: () => ({ answer: 'Thinking.' }) }) });
  repo = await makeRepo(dir);
  projectId = (await rt.projects.register({ repoPath: repo }, 't')).id;
  const lead = rt.agents.create({ name: 'Orion', role: 'Project planner', provider: 'codex' }, 't').id;
  rt.projectLead.update(projectId, { agentId: lead, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'person');
  rt.roadmap.createItem({ projectId, parentId: null, title: 'Client documents', committed: true }, 't');
});
afterEach(async () => { await rt.chat.idle(); rt.close(); cleanup(dir); });

describe('a whole project run', () => {
  it('goes from research to building, stops at its end time and hands off once', async () => {
    rt.projectRun.start(projectId, { budget: 200, deadline: new Date(Date.now() + 3_600_000).toISOString() }, 'person');
    const stages = [heartbeat()];
    await commit('docs/project-run/research.md');
    // Design first: the owner chooses the look while the business plan is written.
    stages.push(heartbeat(), heartbeat());
    await commit('docs/project-run/business-plan.md');
    stages.push(heartbeat());
    expect(stages).toEqual(['research', 'design', 'business', 'build']);
    rt.db.prepare("UPDATE projects SET settings = json_set(settings, '$.projectRun.deadline', ?) WHERE id = ?").run(new Date(Date.now() - 60_000).toISOString(), projectId);
    expect(heartbeat()).toBeNull();
    heartbeat();
    expect(rt.projectRun.get(projectId)).toMatchObject({ status: 'stopped', stoppedReason: 'deadline', handoffMessageId: expect.any(String) });
    const handoffs = rt.db.prepare("SELECT count(*) AS n FROM chat_messages WHERE json_extract(note, '$.kind') = 'project_run_handoff'").get() as { n: number };
    expect(handoffs.n).toBe(1);
    const slices = rt.db.prepare("SELECT count(*) AS n FROM chat_tasks WHERE json_extract(settings, '$.projectRunId') IS NOT NULL").get() as { n: number };
    expect(slices.n).toBe(4);
  });
});
