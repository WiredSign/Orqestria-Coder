import { writeFileSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createHttpServer } from '../src/http.ts';
import { loadOrCreateToken } from '../src/auth.ts';
import { afterEach, expect, it, vi } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { TryoutService } from '../src/tryout.ts';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import type { Runtime } from '../src/runtime.ts';
import type { CheckDef } from '../src/roadmap/types.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  for (const rt of runtimes.splice(0)) {
    rt.chat.stop(); rt.orchestrator.stop();
    await rt.chat.idle(); await rt.orchestrator.waitForIdle(); rt.close();
  }
  vi.restoreAllMocks();
});
const fence = (name: string, value: unknown) => `\n\`\`\`${name}\n${JSON.stringify(value)}\n\`\`\``;

it.each(['browser', 'api', 'test', 'legacy', 'legacy_pending', 'receipt_missing', 'receipt_corrupt', 'reconciled'] as const)('handles a %s final replay from durable evidence without blind effects', async kind => {
  const dir = scratchDir();
  let check!: CheckDef;
  let recoveryCalls = 0;
  const backend = new ScriptedBackend({ script: request => {
    if (request.phase === 'chat') {
      if (!request.prompt.includes('COMPLETED TRY-OUT CHECKS')) return { answer: 'Both retained calibration records have been verified.' };
      recoveryCalls++;
      if (kind === 'reconciled') {
        expect(request.mode).toBe('read_only');
        expect(request.prompt).toContain('COMPLETED TRY-OUT CHECKS');
        expect(request.prompt).toContain('Saved calibration');
        return { answer: fence('orqestria-unblock', { reconciled: true, serious: false, choices: [{
          label: 'Verify with a fresh retained calibration', kind: 'repair_current', environment: 'local', reversible: true,
          instruction: 'Keep the earlier calibration. Use a fresh synthetic calibration identifier, verify the repaired application and retain both records.',
          constraints: ['preserve_data', 'no_publication', 'preserve_access'],
        }] }) };
      }
      return { answer: fence('orqestria-unblock', recoveryCalls <= 3
        ? { choices: [{ label: `Preserve and verify ${recoveryCalls}`, instruction: `Keep the saved implementation and check the remaining observation, approach ${recoveryCalls}.`, kind: 'repair_current', reversible: true, environment: 'test' }], serious: false }
        : { outcome: 'human', choices: [], serious: true, why: 'Fixture bound reached' }) };
    }
    if (request.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'Reviewed saved implementation', findings: [], verified: [1] }) };
    if (kind === 'reconciled' && request.phase === 'implementation' && recoveryCalls) {
      check = { criterionId: check.criterionId, kind: 'browser', steps: [{ goto: '/' }, { fill: 'Calibration id', value: 'second' }, { click: 'Save calibration' }, { expectText: 'Saved' }] };
    }
    if (request.mode === 'workspace_write') writeFileSync(join(request.cwd, `${request.phase}.txt`), 'durable result\n');
    return { answer: 'Saved.' + (request.phase === 'implementation' ? fence('orqestria-checks', [check]) : '') };
  } });
  const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend }); runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), settings: { autoPullBacklog: false } }, 'test');
  const owner = rt.agents.create({ name: 'Owner', role: 'Project supervisor', provider: 'claude-code' }, 'test');
  rt.agents.create({ name: 'Reviewer', role: 'Independent reviewer', provider: 'codex' }, 'test');
  rt.projectLead.initialize(project.id, { agentId: owner.id, autonomy: 'autonomous', instructions: 'Preserve finished work.' }, 'person');
  const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Calibration record', committed: true }, 'test');
  const criterion = rt.roadmap.addCriterion(project.id, part.id, 'Calibration is recorded', 'test');
  check = kind === 'api' ? { criterionId: criterion.id, kind: 'api', requests: [{ method: 'POST', path: '/records', expectStatus: 201 }] }
    : kind === 'test' ? { criterionId: criterion.id, kind: 'test', file: 'calibration.test.ts', name: 'stores calibration' }
    : { criterionId: criterion.id, kind: 'browser', steps: [{ goto: '/' }, { fill: 'Calibration id', value: 'first' }, { click: 'Save calibration' }, { expectText: 'Saved' }] };
  if (kind === 'test') vi.spyOn(TryoutService.prototype, 'usesProjectVerification').mockReturnValue(false);
  const small = rt.workflows.get('small');
  rt.workflows.save('small', { ...small, steps: [...small.steps, { type: 'documentation' }] }, small.version, 'test');
  vi.spyOn(TryoutService.prototype, 'planFor').mockReturnValue({ via: 'launch', paths: [], mobile: false });
  const records = new Set<string>();
  const preview = vi.spyOn(TryoutService.prototype, 'run').mockImplementation(async () => {
    if (kind === 'reconciled' && check.kind === 'browser') {
      const fill = check.steps.find(step => 'fill' in step)!;
      const id = 'value' in fill ? fill.value : '';
      expect(records.has(id)).toBe(false);
      records.add(id);
    }
    return { report: 'Saved calibration', shots: [], url: 'http://localhost:1234', verdict: { kind: 'shown' }, checks: [{ def: check, outcome: { result: 'passed', log: [], failedStep: null, reason: null, pictures: [] } }] }; });
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Record calibration', acceptance: ['Calibration is recorded'], acceptanceChecks: [[{ kind: 'review' }]] }, 'test');
  rt.roadmap.link(project.id, part.id, item.id, 'test');
  const token = loadOrCreateToken(rt.config.tokenPath);
  const server = createHttpServer(rt, { token }); servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const started = await fetch(`${base}/api/work-items/${item.id}/start`, { method: 'POST', headers, body: '{}' });
  expect(started.status).toBe(201);
  const run = await started.json() as { id: string };
  await rt.orchestrator.waitForIdle();
  const held = rt.orchestrator.getRun(run.id);
  expect(held.state).toBe('blocked');
  expect(preview).toHaveBeenCalledTimes(1);
  const before = rt.orchestrator.attempts(run.id);
  const artifact = before.find(a => a.phase === 'implementation')!.artifactId;
  const path = rt.worktrees.forWorkItem(item.id)!.path;
  const content = readFileSync(join(path, 'implementation.txt'), 'utf8');
  const conversationId = randomUUID(), stamp = new Date().toISOString();
  rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(conversationId, project.id, 'Calibration', 'person', stamp, stamp);
  const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: owner.id, originMessageId: null,
    title: 'Finish calibration', summary: 'Keep finished work and verify the result', consult: [], path: 'chat', autonomy: 'autonomous', status: 'running',
    settings: { ...HUB_TASK_DEFAULTS, mergeAtEnd: false, restarts: 0, projectLead: { agentId: owner.id, revision: 1 } },
  }, 'person');
  rt.chat.tasks.update(task.id, { workItemIds: [item.id], spec: {
    title: item.title, description: item.description, acceptance: item.acceptance,
    lead: { agent: owner.name }, reviewers: [], dependsOn: [], workflow: item.template,
    weight: item.runPolicy.weight, skillIds: [], subtasks: [], askBeforeStart: false, askBeforeMerge: false, reason: 'Finish the existing calibration',
  } }, 'test');
  const firstPreview = before.find(attempt => attempt.phase === 'preview' && attempt.artifactId)!;
  if (kind === 'receipt_missing') rt.db.prepare('UPDATE phase_attempts SET artifact_id = NULL WHERE id = ?').run(firstPreview.id);
  if (kind === 'receipt_corrupt') rt.db.prepare('UPDATE artifacts SET content_hash = ? WHERE id = ?').run('invalid', firstPreview.artifactId);

  // Reproduce a persisted hold written by the previous version, which saved no typed code.
  if (kind === 'legacy' || kind === 'legacy_pending') rt.db.prepare('UPDATE runs SET blocked_detail = NULL WHERE id = ?').run(run.id);
  if (kind === 'legacy_pending') rt.chat.tasks.update(task.id, { status: 'unblocking', unblock: { ...task.unblock, current: { workItemId: item.id, stage: 'decision', ask: [], next: 0, reason: held.blockedReason! } } }, 'test');
  rt.orchestrator.recover(); rt.chat.recover();
  for (let tick = 0; tick < 5; tick++) { await rt.chat.supervise(); await rt.chat.idle(); await rt.orchestrator.waitForIdle(); }
  const after = rt.orchestrator.attempts(run.id);
  writeFileSync(join(dir, 'trace.json'), JSON.stringify({ dir, before: before.length, after: after.length, recoveryCalls, beforeCount: held.executionCount, afterCount: rt.orchestrator.getRun(run.id).executionCount, state: rt.chat.tasks.get(task.id).status, reason: rt.orchestrator.getRun(run.id).blockedReason, detail: held.blockedDetail }, null, 2));
  if (kind === 'reconciled') {
    expect(rt.orchestrator.getRun(run.id).state).toBe('completed');
    expect(recoveryCalls).toBe(1);
    expect(preview).toHaveBeenCalledTimes(2);
    expect([...records]).toEqual(['first', 'second']);
    expect(after.filter(attempt => attempt.phase === 'implementation')).toHaveLength(2);
    expect(after.filter(attempt => attempt.phase === 'preview' && attempt.artifactId)).toHaveLength(2);
    expect(rt.chat.tasks.get(task.id).question).toBeNull();
    return;
  }
  expect(preview).toHaveBeenCalledTimes(1);
  expect(readFileSync(join(path, 'implementation.txt'), 'utf8')).toBe(content);
  expect(after.find(a => a.phase === 'implementation')!.artifactId).toBe(artifact);
  expect(after).toHaveLength(before.length);
  expect(rt.orchestrator.getRun(run.id).blockedReason).toBe(held.blockedReason);
  const evidenceMissing = kind === 'receipt_missing' || kind === 'receipt_corrupt';
  expect(recoveryCalls).toBe(evidenceMissing ? 0 : 1);
  expect(rt.orchestrator.getRun(run.id).executionCount).toBe(held.executionCount + recoveryCalls);
  expect(rt.chat.tasks.get(task.id).question).toMatchObject({ kind: 'unblock', block: { code: 'verification_replay_blocked' } });
  const question = rt.chat.tasks.get(task.id).question;
  expect(question?.kind === 'unblock' ? question.choices : null).toHaveLength(evidenceMissing ? 0 : 1);
  const response = await fetch(`${base}/api/work-items/${item.id}/run`, { headers });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ blockedDetail: { code: 'verification_replay_blocked' }, state: 'blocked' });
  const savedTask = rt.chat.tasks.get(task.id);
  const notices = () => rt.db.prepare("SELECT id FROM events WHERE type = 'notice.posted'").all();
  const noticeRows = notices();
  expect(noticeRows).toHaveLength(1);
  const savedArtifact = rt.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(artifact);
  rt.chat.stop(); rt.orchestrator.stop(); await rt.chat.idle(); await rt.orchestrator.waitForIdle();
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); servers.splice(servers.indexOf(server), 1);
  rt.close(); runtimes.splice(runtimes.indexOf(rt), 1);
  const next = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend }); runtimes.push(next);
  next.orchestrator.recover(); next.chat.recover();
  for (let tick = 0; tick < 3; tick++) { await next.chat.supervise(); await next.chat.idle(); await next.orchestrator.waitForIdle(); }
  expect(next.orchestrator.attempts(run.id)).toEqual(after);
  expect(next.orchestrator.getRun(run.id)).toMatchObject({ state: 'blocked', executionCount: held.executionCount + recoveryCalls, blockedReason: held.blockedReason, budget: held.budget });
  expect(next.chat.tasks.get(task.id).question).toEqual(savedTask.question);
  expect(next.db.prepare("SELECT id FROM events WHERE type = 'notice.posted'").all()).toEqual(noticeRows);
  expect(next.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(artifact)).toEqual(savedArtifact);
  expect(preview).toHaveBeenCalledTimes(1);
  expect(readFileSync(join(path, 'implementation.txt'), 'utf8')).toBe(content);
});
