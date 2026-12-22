import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reserveLeadExecution } from '../src/projectLeadResources.ts';
import { transaction } from '../src/db.ts';
import { extractSpec } from '../src/chatTasks.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { leadLevel } from '../src/workflow/levels.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let projectId: string;
let lead: string;
const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const setStatus = (id: string, status: string) => rt.db.prepare('UPDATE chat_tasks SET status = ? WHERE id = ?').run(status, id);
const runTasks = () => rt.db.prepare("SELECT id FROM chat_tasks WHERE project_id = ? AND json_extract(settings, '$.projectRunId') IS NOT NULL").all(projectId);
const dispatched = (taskId: string, step: string) => transaction(rt.db, () => {
  const dispatchId = `${taskId}-${step}-${Math.random()}`;
  expect(reserveLeadExecution(rt.db, taskId, dispatchId)).toBe('reserved');
  rt.events.append({ projectId, type: 'chat.task_step_dispatched', payload: { taskId, step, dispatchId }, actor: 't' });
});

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: () => ({ answer: 'Thinking.' }) }) });
  projectId = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 't')).id;
  lead = rt.agents.create({ name: 'Orion', role: 'Project planner', provider: 'codex' }, 't').id;
  rt.projectLead.update(projectId, { agentId: lead, autonomy: 'autonomous', instructions: '', expectedRevision: 0, allowances: ['lead_swap_in_team', 'direction_decisions', 'worktree_cleanup', 'test_environment_access'] }, 'person');
  const item = rt.roadmap.createItem({ projectId, parentId: null, title: 'Client documents', committed: true }, 't');
  rt.roadmap.addCriterion(projectId, item.id, 'A real Ügyfélkapu account signs in', 't');
  rt.roadmap.addCriterion(projectId, item.id, 'The document list loads', 't');
});
afterEach(async () => { await rt.chat.idle(); rt.close(); cleanup(dir); });

describe('a project run guards the night', () => {
  it('goes on with a new slice while an earlier one waits for the owner, but never while one works', () => {
    rt.projectRun.start(projectId, { budget: 200, deadline: inHours(8) }, 'person');
    const first = rt.chat.continueProjectRun(projectId)!;
    setStatus(first.id, 'running');
    expect(rt.chat.continueProjectRun(projectId)).toBeNull();
    setStatus(first.id, 'awaiting_unblock');
    expect(rt.chat.continueProjectRun(projectId)).not.toBeNull();
    expect(runTasks()).toHaveLength(2);
  });

  it('stops after three failed slices in a row without charging invocations that never started', () => {
    rt.projectRun.start(projectId, { budget: 200, deadline: inHours(8) }, 'person');
    for (let i = 0; i < 3; i++) setStatus(rt.chat.continueProjectRun(projectId)!.id, 'failed');
    expect(rt.chat.continueProjectRun(projectId)).toBeNull();
    expect(rt.projectRun.get(projectId)).toMatchObject({ status: 'stopped', stoppedReason: 'failed', spent: 0 });
  });

  it('settles a slice that closes after the run stopped without charging again, and hands off only once nothing works', () => {
    rt.projectRun.start(projectId, { budget: 200, deadline: inHours(8) }, 'person');
    const slice = rt.chat.continueProjectRun(projectId)!;
    setStatus(slice.id, 'running');
    dispatched(slice.id, 'spec');
    rt.projectRun.stop(projectId, 'person', 'person');
    expect(rt.chat.handOffProjectRun(projectId)).toBeNull();
    setStatus(slice.id, 'done');
    expect(rt.chat.handOffProjectRun(projectId)).not.toBeNull();
    expect(rt.projectRun.get(projectId)!.spent).toBe(1);
  });

  it('does not charge a recovery step twice', () => {
    rt.projectRun.start(projectId, { budget: 200, deadline: inHours(8) }, 'person');
    const slice = rt.chat.continueProjectRun(projectId)!;
    dispatched(slice.id, 'spec');
    dispatched(slice.id, 'unblock_diagnosis');
    expect(rt.projectRun.get(projectId)!.spent).toBe(2);
    setStatus(slice.id, 'done');
    rt.chat.continueProjectRun(projectId);
    expect(rt.projectRun.get(projectId)!.spent).toBe(2);
  });

  it('keeps a run at the Autonomous level even when the lead has Full autonomy, so money and publishing stay the owner’s', () => {
    rt.projectRun.start(projectId, { budget: 200, deadline: inHours(8) }, 'person');
    const slice = rt.chat.continueProjectRun(projectId)!;
    expect(leadLevel(rt.db, slice.id)).toBe('autonomous');
  });

  it('marks the criteria only the person can prove, and lists the proven parts in the hand-off', () => {
    rt.projectRun.start(projectId, { budget: 200, deadline: inHours(8) }, 'person');
    const slice = rt.chat.continueProjectRun(projectId)!;
    const [real] = rt.roadmap.criteria(projectId);
    expect(rt.chat.projectRunBrief(slice)).toContain(real!.id);
    const spec = extractSpec('```orqestria-task-spec\n' + JSON.stringify({ title: 's', description: 'd', acceptance: ['a'], lead: { agent: 'Orion' }, reviewers: [], subtasks: [], reason: '', roadmapOwnerOnly: [real!.id, 'unknown'] }) + '\n```').spec!;
    expect(spec.roadmapOwnerOnly).toEqual([real!.id, 'unknown']);
    rt.chat.applyProjectRunOwnerOnly(slice.id, spec.roadmapOwnerOnly!, 'Orion');
    expect(rt.projectRun.get(projectId)!.ownerOnlyCriterionIds).toEqual([real!.id]);
    expect(rt.projectRun.progress(projectId)).toMatchObject({ total: 1, ownerOnly: { total: 1 } });
  });
});
