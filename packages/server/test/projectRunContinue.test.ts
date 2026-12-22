import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reserveLeadExecution } from '../src/projectLeadResources.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { taskAllowances } from '../src/workflow/allowances.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let backend: ScriptedBackend;
let projectId: string;
const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const runTasks = () => rt.db.prepare("SELECT id, status FROM chat_tasks WHERE project_id = ? AND json_extract(settings, '$.projectRunId') IS NOT NULL ORDER BY created_at, rowid").all(projectId) as Array<{ id: string; status: string }>;

beforeEach(async () => {
  dir = scratchDir();
  // Planning answers nothing usable here: these tests are about when a slice starts, not how it is planned.
  backend = new ScriptedBackend({ script: () => ({ answer: 'Thinking.' }) });
  rt = makeRuntime(dir, {}, { backend });
  projectId = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 't')).id;
  const lead = rt.agents.create({ name: 'Orion', role: 'Project planner', provider: 'codex' }, 't').id;
  rt.projectLead.update(projectId, { agentId: lead, autonomy: 'autonomous', instructions: '', expectedRevision: 0, allowances: ['lead_swap_in_team', 'direction_decisions', 'worktree_cleanup', 'test_environment_access'] }, 'person');
  rt.roadmap.createItem({ projectId, parentId: null, title: 'Clients', committed: true }, 't');
});
afterEach(async () => { await rt.chat.idle(); rt.close(); cleanup(dir); });

describe('a project run from slice to slice', () => {
  it('starts the first slice in the lead’s name, bound to the run', () => {
    const run = rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    const task = rt.chat.continueProjectRun(projectId);
    expect(task).not.toBeNull();
    expect(task!.settings.projectRunId).toBe(run.id);
    expect(task!.question?.kind).not.toBe('start');
    expect(runTasks()).toHaveLength(1);
  });

  it('commits shared and task charges before the provider sees planning, and never charges closure again', async () => {
    rt.projectRun.start(projectId, { budget: 40, deadline: inHours(8) }, 'person');
    const observed: number[] = [];
    const original = backend.run.bind(backend);
    backend.run = async request => {
      const spent = rt.projectRun.get(projectId)!.spent;
      observed.push(spent);
      expect(spent).toBe(observed.length);
      return original(request);
    };
    const first = rt.chat.continueProjectRun(projectId)!;
    await rt.chat.idle();
    expect(observed.length).toBeGreaterThan(0);
    const spent = rt.projectRun.get(projectId)!.spent;
    rt.projectRun.stop(projectId, 'person', 'person');
    rt.db.prepare("UPDATE chat_tasks SET status='done' WHERE id=?").run(first.id);
    rt.chat.handOffProjectRun(projectId);
    rt.chat.handOffProjectRun(projectId);
    expect(rt.projectRun.get(projectId)!.spent).toBe(spent);
  });

  it('starts nothing while a slice is open, without a model call', () => {
    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    rt.chat.continueProjectRun(projectId);
    const calls = backend.calls.length;
    expect(rt.chat.continueProjectRun(projectId)).toBeNull();
    expect(runTasks()).toHaveLength(1);
    expect(backend.calls.length).toBe(calls);
  });

  it('settles a closed slice and starts the next', () => {
    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    const first = rt.chat.continueProjectRun(projectId)!;
    expect(reserveLeadExecution(rt.db, first.id, 'design')).toBe('reserved');
    rt.db.prepare("UPDATE chat_tasks SET status = 'done', settings=json_set(settings,'$.projectRunStage','design') WHERE id = ?").run(first.id);
    const next = rt.chat.continueProjectRun(projectId);
    expect(next?.id).not.toBe(first.id);
    expect(runTasks()).toHaveLength(2);
    expect(rt.projectRun.get(projectId)).toMatchObject({ spent: 1, designSpent: 1 });
    rt.chat.continueProjectRun(projectId);
    expect(rt.projectRun.get(projectId)).toMatchObject({ spent: 1, designSpent: 1 });
    expect(rt.db.prepare("SELECT json_extract(settings, '$.projectRunCharged') AS c FROM chat_tasks WHERE id = ?").get(first.id)).toEqual({ c: 1 });
  });

  it('starts nothing after the run stopped or while the project is paused', () => {
    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    rt.projects.setPause(projectId, { workItemIds: [], at: new Date().toISOString() }, 'person');
    expect(rt.chat.continueProjectRun(projectId)).toBeNull();
    rt.projects.setPause(projectId, null, 'person');
    rt.projectRun.stop(projectId, 'person', 'person');
    expect(rt.chat.continueProjectRun(projectId)).toBeNull();
    expect(runTasks()).toHaveLength(0);
  });

  it('stops the run instead of starting a slice the remaining allowance cannot finish', () => {
    rt.projectRun.start(projectId, { budget: 5, deadline: inHours(8) }, 'person');
    expect(rt.chat.continueProjectRun(projectId)).toBeNull();
    expect(rt.projectRun.get(projectId)).toMatchObject({ status: 'stopped', stoppedReason: 'budget' });
  });

  it.each([[11, 1, 'active'], [20, 1, 'stopped'], [11, 3, 'active'], [20, 3, 'stopped']] as const)('keeps completion funding after %s dispatches with %s waiting slices', (spent, waiting, status) => {
    rt.projectRun.start(projectId, { budget: 20, deadline: inHours(8) }, 'person');
    const task = rt.chat.continueProjectRun(projectId)!;
    rt.db.prepare("UPDATE chat_tasks SET status='awaiting_unblock' WHERE id=?").run(task.id);
    for (let n = 1; n < waiting; n++) {
      const next = rt.chat.continueProjectRun(projectId)!;
      rt.db.prepare("UPDATE chat_tasks SET status='awaiting_unblock' WHERE id=?").run(next.id);
    }
    for (let n = 0; n < spent; n++) expect(reserveLeadExecution(rt.db, task.id, `work-${n}`)).toBe('reserved');
    rt.db.prepare("UPDATE chat_tasks SET status='awaiting_unblock' WHERE id=?").run(task.id);
    expect(rt.chat.continueProjectRun(projectId)).toBeNull();
    expect(rt.projectRun.get(projectId)?.status).toBe(status);
    expect(reserveLeadExecution(rt.db, task.id, 'completion-review')).toBe(status === 'active' ? 'reserved' : 'exhausted');
  });

  it('keeps a test environment with the owner during a run, whatever the level allows', () => {
    rt.projectRun.start(projectId, { budget: 100, deadline: inHours(8) }, 'person');
    const task = rt.chat.continueProjectRun(projectId)!;
    expect(taskAllowances(rt.db, task.id)).not.toContain('test_environment_access');
    expect(taskAllowances(rt.db, task.id)).toContain('worktree_cleanup');
  });
});
