import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { TryoutService } from '../src/tryout.ts';
import type { Runtime } from '../src/runtime.ts';
import type { CheckDef } from '../src/roadmap/types.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) { rt.chat.stop(); rt.orchestrator.stop(); await rt.chat.idle(); await rt.orchestrator.waitForIdle(); rt.close(); }
  vi.restoreAllMocks();
});
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

it.each(['same_source', 'restart', 'source_changed', 'definition_changed', 'invalidated', 'receipt_missing'] as const)('retains exact prior check evidence while repairing screenshots: %s', async mode => {
  const dir = scratchDir();
  let check!: CheckDef, rt!: Runtime;
  const leads = new Set<string>();
  const backend = new ScriptedBackend({ script: request => {
    if (request.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'Reviewed', findings: [] }) };
    if (request.mode === 'workspace_write') {
      // A retry or challenger belongs to the same implementation attempt.
      const execution = rt.db.prepare("SELECT attempt_id FROM executions WHERE state = 'running' AND role = 'lead' AND agent_id = ? ORDER BY rowid DESC LIMIT 1").get(request.agent.id) as { attempt_id: string };
      leads.add(execution.attempt_id);
      writeFileSync(join(request.cwd, 'report.txt'), mode === 'source_changed' && leads.size > 1 ? 'changed result\n' : 'calibration recorded\n');
      if (leads.size > 1 && mode === 'definition_changed') check = { ...check, steps: [{ goto: '/' }, { click: 'Save calibration' }, { expectText: 'New result' }] } as CheckDef;
      if (leads.size > 1 && mode === 'invalidated') rt.db.prepare("UPDATE roadmap_verifications SET invalidated_at = '2026-01-01T00:00:00Z' WHERE stage = 'branch'").run();
      if (leads.size > 1 && mode === 'receipt_missing') rt.db.prepare("UPDATE phase_attempts SET selection = json_remove(selection, '$.roadmapCheckResults') WHERE phase = 'preview'").run();
    }
    return { answer: 'Saved report.\n```orqestria-checks\n' + JSON.stringify([check]) + '\n```' };
  } });
  rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend }); runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), settings: { autoPullBacklog: false } }, 'test');
  const author = rt.agents.create({ name: 'Author', role: 'Developer', provider: 'claude-code' }, 'test');
  rt.agents.create({ name: 'Reviewer', role: 'Reviewer', provider: 'codex' }, 'test');
  const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Calibration report', committed: true }, 'test');
  const criterion = rt.roadmap.addCriterion(project.id, part.id, 'Calibration is recorded', 'test');
  check = { criterionId: criterion.id, kind: 'browser', steps: [{ goto: '/' }, { click: 'Save calibration' }, { expectText: 'Saved' }] };
  vi.spyOn(TryoutService.prototype, 'planFor').mockReturnValue({ via: 'launch', paths: ['/'], mobile: false });
  let captures = 0, effects = 0;
  const preview = vi.spyOn(TryoutService.prototype, 'run').mockImplementation(async input => {
    captures++;
    const checks = input.checks ?? [];
    effects += checks.length;
    const screen = { path: '/', title: 'Calibration report', click: [], waitFor: null };
    return { report: 'Host screenshot capture', shots: [{ screen, viewport: 'desktop', url: 'http://localhost:1234/', status: 200,
      png: PNG, error: captures === 1 ? 'Screenshot unavailable' : null, consoleErrors: [] }], url: 'http://localhost:1234', verdict: { kind: 'shown' },
      checks: checks.map(def => ({ def, outcome: { result: 'passed' as const, log: ['Recorded once'], failedStep: null, reason: null, pictures: [] } })) };
  });
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Record calibration and photograph its report', runPolicy: { reviewRounds: 2 } }, 'test');
  rt.roadmap.link(project.id, part.id, item.id, 'test');
  const oldRuntime = mode === 'restart' ? vi.spyOn(rt.orchestrator as unknown as { reusablePreviewChecks(): Map<string, never> }, 'reusablePreviewChecks').mockReturnValue(new Map<string, never>()) : null;
  const oldReconciliation = mode === 'restart' ? vi.spyOn(rt.orchestrator, 'completedPreviewReplayEvidence').mockReturnValue(null) : null;
  await rt.orchestrator.start(item.id, 'test'); await rt.orchestrator.waitForIdle();
  let run = rt.orchestrator.latestRun(item.id)!;
  if (mode === 'restart') {
    expect(run.blockedDetail?.code).toBe('verification_replay_blocked');
    const conversationId = randomUUID(), stamp = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(conversationId, project.id, 'Calibration', 'person', stamp, stamp);
    rt.projectLead.initialize(project.id, { agentId: author.id, autonomy: 'autonomous', instructions: 'Finish the existing authorized task.' }, 'person');
    const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: author.id,
      originMessageId: null, title: item.title, summary: item.title, consult: [], path: 'chat', autonomy: 'autonomous', status: 'running',
      settings: { ...HUB_TASK_DEFAULTS, mergeAtEnd: false, projectLead: { agentId: author.id, revision: 1 } },
    }, 'person');
    rt.chat.tasks.update(task.id, { workItemIds: [item.id] }, 'test');
    rt.orchestrator.recover(); rt.chat.recover();
    for (let tick = 0; tick < 3; tick++) { await rt.chat.supervise(); await rt.chat.idle(); await rt.orchestrator.waitForIdle(); }
    expect(rt.chat.tasks.get(task.id).question).toMatchObject({ kind: 'unblock', stopReason: 'technical_stop' });
    oldRuntime!.mockRestore(); oldReconciliation!.mockRestore();
    await rt.chat.supervise(); await rt.chat.idle(); await rt.orchestrator.waitForIdle();
    run = rt.orchestrator.latestRun(item.id)!;
  }
  const previews = rt.orchestrator.attempts(run.id).filter(a => a.phase === 'preview');
  expect(leads.size).toBe(2);
  expect(previews).toHaveLength(mode === 'restart' ? 3 : 2);
  expect(effects).toBe(1);
  if (mode !== 'same_source' && mode !== 'restart') {
    expect(run.blockedDetail?.code).toBe('verification_replay_blocked');
    expect(preview).toHaveBeenCalledTimes(1);
    return;
  }
  expect(run.state).toBe('completed');
  expect(preview).toHaveBeenCalledTimes(2);
  expect(previews.at(-1)?.selection.roadmapCheckResults).toEqual([expect.objectContaining({ result: 'passed',
    reusedFrom: expect.objectContaining({ attemptId: previews[0]!.id, artifactId: previews[0]!.artifactId }) })]);
  const records = rt.roadmapEvidence.verifications(project.id);
  expect(records.at(-1)?.evidence).toMatchObject({ reusedFrom: expect.objectContaining({ verificationId: records[0]!.id }) });
});
