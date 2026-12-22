import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import type { ReuseReport } from '../src/workflow/reuse.ts';
import { cleanup, makeRepo, makeRoadmapRuntime, scratchDir } from './helpers.ts';

let rt: Runtime, dir: string, itemId = '', taskId = '';
afterEach(async () => { if (rt) { await rt.orchestrator.waitForIdle(); await rt.roadmapVerifier.idle(); rt.close(); } if (dir) cleanup(dir); vi.restoreAllMocks(); });
const sourceReport = (prompt: string): ReuseReport => JSON.parse(prompt.split('\n').find(line => line.startsWith('{"available"'))!);
function reuseAnswer(prompt: string, mode: 'reuse' | 'extend' | 'new' = 'reuse') {
  const report = sourceReport(prompt);
  return JSON.stringify({ mode, reason: 'The existing notification service already owns delivery.',
    candidates: report.candidates.map(c => ({ id: c.id, action: mode === 'new' ? 'reject' : mode, reason: 'The existing service is the correct place for delivery.' })),
    ...(!report.complete ? { limitations: 'Only the bounded source candidates were inspected.' } : {}),
  });
}
async function setup(onPreflight: (prompt: string, cwd: string) => string, title = 'Notify after export', options: { mapped?: boolean; noCode?: boolean } = {}) {
  dir = scratchDir(); itemId = ''; taskId = '';
  const backend = new ScriptedBackend({ script: req => {
    if (req.prompt.includes('REUSE DECISION REQUIRED')) {
      expect(req.mode).toBe('read_only');
      return { answer: onPreflight(req.prompt, req.cwd) };
    }
    if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'Uses the shared notifier', findings: [] }) };
    if (req.phase === 'planning') return { answer: JSON.stringify({ items: [{ key: 'wire-notice', title: 'Wire the existing notifier', description: 'Call sendNotice in notifier.ts after export.', roadmap: { kind: 'existing', itemIds: [itemId] } }] }) };
    if (req.mode === 'workspace_write') {
      writeFileSync(join(req.cwd, 'export.ts'), "import { sendNotice } from './notifier';\nexport const finishExport = () => sendNotice();\n");
      return { answer: 'Uses the existing notifier.\n\x60\x60\x60orqestria-roadmap-changes\n' + JSON.stringify({
        requestId: 'export-notice', expectedVersion: rt.roadmap.plan(rt.projects.list()[0]!.id).version,
        changes: [{ op: 'update', itemId, sourcePaths: ['export.ts'] }],
      }) + '\n\x60\x60\x60' };
    }
    return { answer: '# Plan\nUse the existing notifier.' };
  } });
  rt = makeRoadmapRuntime(dir, {}, { backend, reuseProtocol: 'script' });
  const repo = await makeRepo(dir);
  if (!options.noCode) {
    writeFileSync(join(repo, 'notifier.ts'), 'export function sendNotice() { return true; }\n');
    await git(repo, ['add', 'notifier.ts']); await git(repo, ['commit', '-m', 'Existing notifier']);
  }
  const project = await rt.projects.register({ repoPath: repo, settings: { testCommand: [process.execPath, '-e', 'process.exit(0)'] } }, 'person');
  rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'person');
  rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'codex' }, 'person');
  const workflow = rt.workflows.create({ fromKey: 'small' }, 'person');
  rt.workflows.save(workflow.key, { ...workflow, steps: [{ type: 'implementation', reviewerCount: 1 }, { type: 'testing' }] }, workflow.version, 'person');
  itemId = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Messages', committed: true,
    sources: options.mapped === false ? [] : [{ kind: 'code', path: 'notifier.ts' }] }, 'person').id;
  taskId = rt.workItems.create({ projectId: project.id, type: 'subtask', title, description: title + '.', acceptance: ['The export sends a notice.'], template: workflow.key }, 'person').id;
  rt.roadmapClassification.classifyWorkItem(taskId, { kind: 'existing', itemIds: [itemId] }, 'person');
  return { backend, repo, project };
}
const run = async () => { await rt.orchestrator.start(taskId, 'person'); await rt.orchestrator.waitForIdle(); return rt.orchestrator.latestRun(taskId)!; };

describe('reuse before implementation', () => {

  it('uses the isolated decision tool boundary for the read-only inspection', async () => {
    const { backend } = await setup(p => reuseAnswer(p));
    const isolated = vi.spyOn(rt.mcp, 'forDecision');
    expect((await run()).state).toBe('completed');
    const preflight = backend.calls.find(c => c.prompt.includes('REUSE DECISION REQUIRED'))!;
    expect(isolated).toHaveBeenCalledWith(preflight.agent.provider, preflight.cwd);
    expect(preflight.mcp).toMatchObject({ claude: { definitions: {} }, allow: [] });
    expect(preflight.mcp?.scopedExternalOperations).not.toBe(true);
  }, 60_000);

  it('still checks source before the first implementation after an earlier merge write', async () => {
    const { backend, project } = await setup(p => {
      const current = rt.orchestrator.latestRun(taskId)!;
      const lead = rt.agents.list()[0]!;
      // Recover the durable result of a prior merge step, before this inspection existed.
      rt.db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, lead_agent_id, created_at, updated_at) VALUES (?, ?, 'merge_resolution', 1, 'complete', ?, ?, ?)")
        .run('prior-merge', current.id, lead.id, '2020-01-01', '2020-01-01');
      rt.db.prepare("INSERT INTO executions (id, project_id, run_id, attempt_id, agent_id, role, provider, mode, step_key, state, started_at) VALUES (?, ?, ?, ?, ?, 'lead', ?, 'workspace_write', ?, 'succeeded', ?)")
        .run('prior-merge-write', project.id, current.id, 'prior-merge', lead.id, lead.provider, 'prior-merge:lead', '2020-01-01');
      return reuseAnswer(p);
    });
    const ordinary = rt.mcp.forRun.bind(rt.mcp);
    vi.spyOn(rt.mcp, 'forRun').mockImplementation(async (...args) => {
      if (args[3]?.mode === 'workspace_write') writeFileSync(join(args[2]!, 'notifier.ts'), 'export function sendNotice() { return "changed before writing"; }\n');
      return ordinary(...args);
    });
    const result = await run();
    expect(result.state).toBe('blocked');
    expect(result.blockedReason).toContain('source changed');
    expect(backend.calls.some(c => c.mode === 'workspace_write')).toBe(false);
  }, 60_000);
  it('checks already mapped work before any write and gives the accepted evidence to implementation and review', async () => {
    const { backend } = await setup(p => reuseAnswer(p));
    const result = await run();
    expect(result.state, result.blockedReason ?? '').toBe('completed');
    const preflight = backend.calls.findIndex(c => c.prompt.includes('REUSE DECISION REQUIRED'));
    const write = backend.calls.findIndex(c => c.mode === 'workspace_write');
    expect(preflight).toBeGreaterThanOrEqual(0); expect(write).toBeGreaterThan(preflight);
    expect(backend.calls[write]!.prompt).toContain('REUSE DECISION (source observed before implementation)');
    const review = backend.calls.find(c => c.role === 'reviewer')!;
    expect(review.prompt).toContain('notifier.ts');
    expect(review.prompt).toContain('Verify that promised reuse calls the existing implementation');
    const rows = rt.db.prepare('SELECT selection FROM phase_attempts WHERE run_id = ?').all(result.id) as Array<{ selection: string }>;
    expect(rows.some(row => JSON.parse(row.selection).reuse?.decision.mode === 'reuse')).toBe(true);
  }, 60_000);

  it('shows the accepted project design to the inspection, so it never reports the design missing from the repository', async () => {
    let seen = '';
    const { project } = await setup(p => { seen = p; return reuseAnswer(p); });
    rt.moodboard.saveDesign(project.id, { content: '# Harbour look\nDeep teal surfaces, rounded cards.', expectedVersion: 0, requestId: 'accept-1', reason: 'Human design decision' }, 'human', true);
    expect((await run()).state).toBe('completed');
    expect(seen).toContain('ACCEPTED PROJECT DESIGN');
    expect(seen).toContain('Deep teal surfaces, rounded cards.');
  }, 60_000);

  it('refuses prose and forged evidence with a bounded retry, even for an already classified task', async () => {
    const { backend } = await setup(() => '{"mode":"reuse","reason":"I checked the existing implementation.","candidates":[{"id":"invented","action":"reuse","reason":"This function exists already."}]}');
    const result = await run();
    expect(result.state).toBe('blocked');
    expect(backend.calls.filter(c => c.prompt.includes('REUSE DECISION REQUIRED')).length).toBeLessThanOrEqual(3);
    expect(backend.calls.some(c => c.mode === 'workspace_write')).toBe(false);
  }, 60_000);

  it('does not authorize code for a task changed during its preflight', async () => {
    const { backend } = await setup(p => {
      rt.workItems.update(taskId, { description: 'Replace every notification provider instead.' }, 'person');
      return reuseAnswer(p);
    });
    expect((await run()).state).toBe('blocked');
    expect(backend.calls.some(c => c.mode === 'workspace_write')).toBe(false);
  }, 60_000);

  it('rejects stale source evidence before writing and supplies refreshed candidates', async () => {
    let count = 0;
    const { backend } = await setup((p, cwd) => {
      count++;
      writeFileSync(join(cwd, 'notifier.ts'), 'export function sendNotice() { return ' + count + '; }\n');
      return reuseAnswer(p);
    });
    expect((await run()).state).toBe('blocked');
    expect(count).toBeGreaterThan(1);
    expect(backend.calls.some(c => c.mode === 'workspace_write')).toBe(false);
  }, 60_000);

  it('runs requested English searches for a Hungarian request before selecting the existing code', async () => {
    let count = 0;
    const { backend } = await setup(p => {
      count++;
      return count === 1 ? '{"queries":["sendNotice notification"]}' : reuseAnswer(p);
    }, 'Értesítés hozzáadása', { mapped: false });
    expect((await run()).state).toBe('completed');
    expect(count).toBe(2);
    expect(backend.calls.filter(c => c.prompt.includes('REUSE DECISION REQUIRED'))[1]!.prompt).toContain('sendNotice notification');
  }, 60_000);

  it('does not authorize writes while paused and refreshes changed evidence on resume', async () => {
    let count = 0;
    const { backend } = await setup(p => {
      if (++count === 1) rt.orchestrator.pause(taskId, 'person');
      return reuseAnswer(p);
    });
    expect((await run()).state).toBe('paused');
    expect(backend.calls.some(c => c.mode === 'workspace_write')).toBe(false);
    writeFileSync(join(backend.calls[0]!.cwd, 'notifier.ts'), 'export function sendNotice() { return "updated while paused"; }\n');
    rt.orchestrator.resume(taskId, 'person');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(taskId)!.state).toBe('completed');
    expect(count).toBe(2);
    expect(backend.calls.find(c => c.role === 'reviewer')!.prompt).toContain('REUSE DECISION');
  }, 60_000);

  it('can recover with a fresh inspection after exhausting invalid replies', async () => {
    let repaired = false, count = 0;
    await setup(p => { count++; return repaired ? reuseAnswer(p) : 'No structured decision.'; });
    expect((await run()).state).toBe('blocked');
    expect(count).toBe(3);
    repaired = true;
    rt.orchestrator.resume(taskId, 'person');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(taskId)!.state).toBe('completed');
    expect(count).toBe(4);
  }, 60_000);

  it('preserves the failed inspection diagnosis when resuming exhausted searches', async () => {
    let repaired = false;
    const { backend } = await setup(p => repaired ? reuseAnswer(p) : JSON.stringify({ queries: ['notification search ' + backend.calls.length] }));
    const blocked = await run();
    expect(blocked.state).toBe('blocked');
    const prior = rt.db.prepare('SELECT selection FROM phase_attempts WHERE run_id = ?').get(blocked.id) as { selection: string };
    const pending = JSON.parse(prior.selection).reusePending;
    expect(pending.feedback).toContain('No further host searches');
    expect(pending.report.queries).toHaveLength(3);
    const inspection = backend.calls.filter(c => c.prompt.includes('REUSE DECISION REQUIRED')).at(-1)!;
    writeFileSync(join(inspection.cwd, 'notifier.ts'), 'export function sendNotice() { return "updated before recovery"; }\n');
    repaired = true;
    rt.orchestrator.resume(taskId, 'person');
    await rt.orchestrator.waitForIdle();
    const resumed = rt.orchestrator.latestRun(taskId)!;
    expect(resumed.state, JSON.stringify(rt.db.prepare("SELECT content FROM artifacts WHERE run_id = ? AND kind = 'test_report'").all(resumed.id))).toBe('completed');
    const inspections = backend.calls.filter(c => c.prompt.includes('REUSE DECISION REQUIRED'));
    expect(inspections).toHaveLength(4);
    expect(inspections[3]!.prompt).toContain('No further host searches');
    expect(sourceReport(inspections[3]!.prompt).queries).toEqual(pending.report.queries);
    expect(sourceReport(inspections[3]!.prompt).fingerprint).not.toBe(pending.report.fingerprint);
  }, 60_000);

  it('inspects an epic before splitting it and each child or separate run gets its own decision', async () => {
    const { backend, project } = await setup(p => reuseAnswer(p));
    const implementationTask = taskId;
    const planning = rt.workflows.create({ fromKey: 'small' }, 'person');
    rt.workflows.save(planning.key, { ...planning, steps: [{ type: 'planning', reviewerCount: 1 }] }, planning.version, 'person');
    taskId = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Notify after export', description: 'Plan how to reuse notifier.ts.', template: planning.key }, 'person').id;
    rt.roadmapClassification.classifyWorkItem(taskId, { kind: 'existing', itemIds: [itemId] }, 'person');
    expect((await run()).state).toBe('completed');
    const planner = backend.calls.find(c => c.phase === 'planning' && !c.prompt.includes('REUSE DECISION REQUIRED'))!;
    expect(planner.prompt).toContain('notifier.ts');
    expect(planner.prompt).toContain('Carry their concrete paths into plans and child tasks');
    const child = rt.workItems.children(taskId)[0]!;
    expect(child.description).toContain('notifier.ts');
    for (const workItemId of [taskId, child.id, implementationTask]) {
      const finished = rt.orchestrator.latestRun(workItemId)!;
      expect(finished.state).toBe('completed');
      const checks = rt.db.prepare("SELECT id FROM executions WHERE run_id = ? AND step_key LIKE '%:reuse_check%'").all(finished.id);
      expect(checks).toHaveLength(1);
    }
    expect(backend.calls.filter(c => c.prompt.includes('REUSE DECISION REQUIRED'))).toHaveLength(3);
  }, 60_000);

});
