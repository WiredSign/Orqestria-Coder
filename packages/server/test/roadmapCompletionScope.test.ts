import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { roadmapTaskFingerprint } from '../src/roadmap/agentMcp.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRoadmapRuntime, scratchDir } from './helpers.ts';

let dir: string; let rt: Runtime; let taskId: string; let partId: string;
const approved = JSON.stringify({ verdict: 'approved', summary: 'The frozen task artifact meets its brief.', findings: [] });
afterEach(async () => {
  if (rt) { await rt.orchestrator.waitForIdle(); await rt.roadmapVerifier.idle(); rt.close(); }
  if (dir) cleanup(dir);
});
async function fixture(script: ScriptFn, options: { approval?: boolean; tests?: string[] } = {}) {
  dir = scratchDir();
  rt = makeRoadmapRuntime(dir, {}, { backend: new ScriptedBackend({ script }) });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), settings: options.tests ? { testCommand: options.tests } : {} }, 'person');
  for (const [name, role, provider] of [['Leo', 'Lead developer', 'claude-code'], ['Maya', 'Code reviewer', 'codex'], ['Nova', 'QA reviewer', 'antigravity']] as const) rt.agents.create({ name, role, provider }, 'person');
  const workflow = rt.workflows.create({ fromKey: 'small' }, 'person');
  rt.workflows.save(workflow.key, { ...workflow, steps: options.tests ? [{ type: 'implementation' }, { type: 'testing' }] : [{ type: 'documentation' }] }, workflow.version, 'person');
  partId = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Notes', committed: true }, 'person').id;
  taskId = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Document notes', description: 'Describe the notes capability.', template: workflow.key, ...(options.approval ? { approvalPhases: ['documentation'] } : {}) }, 'person').id;
  return project;
}
const lead: ScriptFn = req => {
  if (req.prompt.includes('Classify this authorized work item')) return { answer: JSON.stringify({ kind: 'existing', itemIds: [partId] }) };
  if (req.role === 'reviewer') return { answer: approved };
  writeFileSync(join(req.cwd, 'notes.md'), 'The notes capability.\n');
  return { answer: 'Documented notes.\n```orqestria-roadmap-changes\n' + JSON.stringify({ requestId: 'notes-documentation', expectedVersion: rt.roadmap.plan(rt.workItems.get(taskId).projectId).version, changes: [], reason: 'Documentation matches the existing Notes metadata.' }) + '\n```' };
};
function changeScope(reclassify: boolean) {
  rt.workItems.update(taskId, { description: 'Replace this with a new billing capability.' }, 'person');
  if (reclassify) rt.roadmapClassification.classifyWorkItem(taskId, { kind: 'existing', itemIds: [partId] }, 'person');
}

it.each([false, true])('does not complete old reviews after the task changes (fresh classification: %s)', async reclassify => {
  let reviewers = 0; let release!: () => void;
  const bothRunning = new Promise<void>(resolve => { release = resolve; });
  await fixture(async req => {
    if (req.role !== 'reviewer') return lead(req);
    if (++reviewers === 2) { changeScope(reclassify); release(); }
    await bothRunning;
    return { answer: approved };
  });
  await rt.orchestrator.start(taskId, 'person'); await rt.orchestrator.waitForIdle();
  expect(reviewers).toBe(2);
  expect(rt.orchestrator.latestRun(taskId)?.state).toBe('blocked');
  expect(rt.workItems.get(taskId).state).not.toBe('done');
  expect(rt.orchestrator.attempts(rt.orchestrator.latestRun(taskId)!.id).at(-1)?.state).not.toBe('complete');
}, 30000);

it('keeps a human approval pending for an old artifact even after the edited task is reclassified', async () => {
  const project = await fixture(lead, { approval: true });
  await rt.orchestrator.start(taskId, 'person'); await rt.orchestrator.waitForIdle();
  const approval = rt.orchestrator.approvals(project.id, 'pending')[0]!;
  expect(approval).toBeTruthy();
  changeScope(true);
  expect(() => rt.roadmapClassification.requireClassified(taskId)).not.toThrow();
  expect(() => rt.orchestrator.decideApproval(approval.id, 'approve', 'person')).toThrow();
  expect(rt.orchestrator.approvals(project.id, 'pending').map(row => row.id)).toContain(approval.id);
  expect(rt.orchestrator.latestRun(taskId)?.state).toBe('waiting_approval');
  // A revision is still available; refusing stale approval must not trap the task.
  rt.orchestrator.decideApproval(approval.id, 'request_changes', 'person', 'Implement the revised billing scope.');
  await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.attempts(rt.orchestrator.latestRun(taskId)!.id).length).toBeGreaterThan(1);
}, 30000);

it('does not complete an automatic test step when its scope changes while the command runs', async () => {
  // File barriers wait for the actual test subprocess, without timing-dependent sleeps.
  let testCwd = '';
  const program = 'const fs=require("fs");fs.writeFileSync("scope-test-started", "");const timer=setInterval(()=>{if(fs.existsSync("scope-test-release")){clearInterval(timer);process.exit(0)}},10);setTimeout(()=>process.exit(2),10000);';
  await fixture(req => {
    testCwd = req.cwd;
    return lead(req);
  }, { tests: [process.execPath, '-e', program] });
  await rt.orchestrator.start(taskId, 'person');
  await expect.poll(() => testCwd && existsSync(join(testCwd, 'scope-test-started')), { timeout: 10000 }).toBe(true);
  changeScope(true); writeFileSync(join(testCwd, 'scope-test-release'), '');
  await rt.orchestrator.waitForIdle();
  // The command runs before the reviewers (Pre-Review Fast Gate). The attempt it ran in while the scope changed is
  // never accepted: its reviews do not count and it goes back to the lead. Whatever completes after that was made,
  // checked and tested for the brief as it stands now.
  const attempts = rt.orchestrator.attempts(rt.orchestrator.latestRun(taskId)!.id);
  const current = roadmapTaskFingerprint(rt.workItems.get(taskId));
  expect(attempts[0]).toMatchObject({ phase: 'implementation', state: 'revision_requested' });
  expect(attempts[0]!.selection.roadmapTaskFingerprint).not.toBe(current);
  expect(rt.orchestrator.reviews(attempts[0]!.id).map(review => review.verdict)).toEqual(['invalid', 'invalid']);
  const completed = attempts.filter(attempt => attempt.state === 'complete');
  expect(completed.map(attempt => attempt.phase)).toEqual(['implementation', 'testing']);
  expect(completed.every(attempt => attempt.selection.roadmapTaskFingerprint === current)).toBe(true);
}, 30000);

it.each(['changed', 'unclassified', 'unchanged'] as const)('keeps a %s Hub parent from closing without losing its completed child', async state => {
  let parentId = ''; let edited = false;
  const project = await fixture(req => {
    if (state === 'changed' && req.mode === 'workspace_write' && !edited) {
      rt.workItems.update(parentId, { description: 'Build billing instead of notes.' }, 'person'); edited = true;
    }
    return lead(req);
  });
  const template = rt.workItems.get(taskId).template;
  const parent = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Notes scope', description: 'Describe notes.', ...(state === 'unclassified' ? {} : { roadmap: { kind: 'existing' as const, itemIds: [partId] } }) }, 'person');
  parentId = parent.id;
  taskId = rt.workItems.create({ projectId: project.id, parentId, type: 'subtask', title: 'Notes child', description: 'Document notes.', ...(template ? { template } : {}), roadmap: { kind: 'existing', itemIds: [partId] } }, 'person').id;
  await rt.orchestrator.start(taskId, 'person'); await rt.orchestrator.waitForIdle();
  expect(rt.orchestrator.latestRun(taskId)?.state).toBe('completed');
  expect(rt.workItems.get(taskId).state).toBe('done');
  expect(rt.workItems.get(parentId).state).toBe(state === 'unchanged' ? 'done' : 'blocked');
  if (state !== 'unchanged') {
    const event = rt.db.prepare("SELECT payload FROM events WHERE type='work_item.state_changed' AND json_extract(payload, '$.workItemId')=? AND json_extract(payload, '$.to')='blocked' ORDER BY id DESC LIMIT 1").get(parentId) as { payload: string } | undefined;
    expect(JSON.parse(event!.payload).reason).toBeTruthy();
  }
}, 30000);

it('does not close a replanned parent from children of its older frozen plan', async () => {
  let childWorkflow = '';
  const project = await fixture(req => {
    if (req.phase === 'planning' && req.role === 'lead' && !req.prompt.includes('Classify this authorized work item')) {
      return { answer: JSON.stringify({ items: [{ key: 'notes', title: 'Document notes child', description: 'Describe notes.', workflow: childWorkflow, roadmap: { kind: 'existing', itemIds: [partId] } }] }) };
    }
    return lead(req);
  });
  childWorkflow = rt.workItems.get(taskId).template!;
  rt.projects.update(project.id, { settings: { autoStartPlanned: false } }, 'person');
  const workflow = rt.workflows.create({ fromKey: 'small' }, 'person');
  rt.workflows.save(workflow.key, { ...workflow, steps: [{ type: 'planning' }] }, workflow.version, 'person');
  const parent = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Notes plan', description: 'Describe notes.', template: workflow.key, roadmap: { kind: 'existing', itemIds: [partId] } }, 'person');
  taskId = parent.id;
  await rt.orchestrator.start(parent.id, 'person'); await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(parent.id).state).toBe('validating');
  changeScope(true);
  expect(() => rt.roadmapClassification.requireClassified(parent.id)).not.toThrow();
  taskId = rt.workItems.children(parent.id)[0]!.id;
  await rt.orchestrator.start(taskId, 'person'); await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(taskId).state).toBe('done');
  expect(rt.workItems.get(parent.id).state).toBe('blocked');
}, 30000);
