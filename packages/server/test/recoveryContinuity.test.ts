import { MAX_LEAD_REFUSALS } from '../src/chatTasks.ts';
import { createHttpServer } from '../src/http.ts';
import { DomainError } from '../src/errors.ts';
import { m } from '@orqestria/i18n';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { openDatabase, migrate } from '../src/db.ts';
import { migrations } from '../src/migrations.ts';
import { roadmapTaskFingerprint } from '../src/roadmap/agentMcp.ts';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HUB_TASK_DEFAULTS, extractUnblock } from '../src/chatTasks.ts';
import { ScriptedBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import { remainingRunVerification } from '../src/projectLeadResources.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: Array<{ rt: Runtime; dir: string }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { rt, dir } of fixtures.splice(0)) {
    rt.chat.stop(); rt.orchestrator.stop();
    await rt.chat.idle(); await rt.orchestrator.waitForIdle();
    rt.close(); cleanup(dir);
  }
});

const decision = (label: string) => `${label}\n\`\`\`orqestria-unblock\n${JSON.stringify({
  choices: [{ label, instruction: `Repair the existing implementation: ${label}` }], serious: true, why: 'Choose the existing repair.',
})}\n\`\`\``;

/** An idle project's autonomous owner may weigh its eligible backlog (backlogSelection.ts): that call is not a recovery call. */
const recoveryCalls = (backend: ScriptedBackend) => backend.calls.filter(call => !call.prompt.startsWith('AUTONOMOUS BACKLOG SELECTION'));

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise<void>(resolve => setTimeout(resolve, 5));
  expect(check()).toBe(true);
}

async function fixture(answer: (request: ExecutionRequest, index: number) => string | Promise<string>, count = 1, selection: 'owner' | 'empty' = 'owner') {
  const dir = scratchDir();
  let calls = 0;
  const backend = new ScriptedBackend({ script: async request => request.phase === 'chat'
    ? { answer: await answer(request, calls++) } : { ok: false, cancelled: true } });
  const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
  fixtures.push({ rt, dir });
  const project = await rt.projects.register({ name: 'Recovery continuity', repoPath: await makeRepo(dir) }, 'test');
  const owner = rt.agents.create({ name: 'Existing owner', role: 'Project supervisor', provider: 'codex' }, 'test');
  rt.projectLead.initialize(project.id, { agentId: selection === 'owner' ? owner.id : null, autonomy: 'autonomous', instructions: 'Preserve the agreed outcome.' }, 'person');
  const conversationId = randomUUID();
  const stamp = new Date().toISOString();
  rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(conversationId, project.id, 'Existing commitment', 'person', stamp, stamp);
  const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: owner.id, originMessageId: null,
    title: 'Preserve the agreed work', summary: 'Repair the existing implementation', consult: [], path: 'chat', autonomy: 'autonomous', status: 'running',
    settings: { ...HUB_TASK_DEFAULTS, mergeAtEnd: false, restarts: 0, projectLead: { agentId: owner.id, revision: 1 } },
  }, 'person');
  const items = Array.from({ length: count }, (_, index) => {
    const item = rt.workItems.create({ projectId: project.id, title: `Repair ${index}`, description: 'Fix the specified behavior', acceptance: ['Existing acceptance remains satisfied'], type: 'task', source: 'chat', chatConversationId: conversationId }, 'test');
    const runId = randomUUID();
    const detail = { code: 'review_repeated', phase: 'implementation', findings: [`Finding ${index}`] };
    rt.db.prepare("INSERT INTO runs (id, project_id, work_item_id, template, phases, state, budget, blocked_reason, blocked_detail, created_at, updated_at) VALUES (?, ?, ?, 'task', '[\"implementation\"]', 'blocked', ?, ?, ?, ?, ?)")
      .run(runId, project.id, item.id, JSON.stringify({ maxExecutions: 20 }), `Existing finding ${index}`, JSON.stringify(detail), stamp, stamp);
    rt.db.prepare("UPDATE work_items SET state = 'blocked' WHERE id = ?").run(item.id);
    return { item, runId, detail };
  });
  rt.chat.tasks.update(task.id, { workItemIds: items.map(value => value.item.id) }, 'test');
  const start = () => rt.events.append({ projectId: project.id, type: 'run.blocked', payload: { workItemId: items[0]!.item.id, runId: items[0]!.runId, reason: 'Existing finding', detail: items[0]!.detail }, actor: 'orchestrator' });
  return { rt, dir, backend, project, owner, task, items, start };
}


async function dependencyWait(duration = 600_000, declared = true) {
  let dependencyId = '';
  const until = new Date(Date.now() + duration).toISOString();
  const current = await fixture(() => '```orqestria-unblock\n' + JSON.stringify({ outcome: 'wait',
    wait: { kind: 'dependency', workItemId: dependencyId, deadline: until } }) + '\n```');
  const dependency = current.rt.workItems.create({ projectId: current.project.id, title: 'Waiting prerequisite', type: 'task' }, 'person');
  dependencyId = dependency.id;
  if (declared) current.rt.workItems.addDependency(current.items[0]!.item.id, dependency.id);
  current.start(); await waitFor(() => current.backend.calls.length > 0); await current.rt.chat.idle();
  return { ...current, dependency, until };
}

describe('recovery continuity across callbacks and restart', () => {
  it('recovers a blocked work item whose block event never reached the supervisor', async () => {
    const { rt, task, backend } = await fixture(() => decision('RECOVERED WITHOUT EVENT'));
    rt.orchestrator.recover(); rt.chat.recover();
    await rt.chat.supervise(); await rt.chat.idle(); await rt.chat.supervise();
    expect(rt.chat.tasks.get(task.id).question).toMatchObject({ choices: [{ label: 'RECOVERED WITHOUT EVENT' }] });
    expect(backend.calls.filter(call => call.phase === 'chat')).toHaveLength(1);
  });

  it('applies a stricter autonomy policy to an initially empty Cortex supervisor during recovery', async () => {
    let release!: (answer: string) => void;
    const answer = '```orqestria-unblock\n' + JSON.stringify({ choices: [{ label: 'Repair', instruction: 'Repair the original requirement' }], serious: false }) + '\n```';
    const { rt, backend, task, project, items, start } = await fixture((_request, index) => index ? answer : new Promise<string>(resolve => { release = resolve; }), 1, 'empty');
    start(); await waitFor(() => backend.calls.length > 0);
    rt.projectLead.update(project.id, { agentId: null, autonomy: 'approval', instructions: '', expectedRevision: 1 }, 'person');
    const changed = rt.chat.tasks.get(task.id).autonomy;
    release(answer); await rt.chat.idle();
    expect(changed).toBe('approval');
    expect(rt.events.matching(project.id, 'run.resumed', 'workItemId', items[0]!.item.id)).toHaveLength(0);
  });

  it.each([false, true])('treats a human-approved consultation as a view, including a reviewer expert: %s', async reviewer => {
    const { rt, backend, task, items, start } = await fixture((_request, index) => index === 0 ? '```orqestria-unblock\n' + JSON.stringify({ serious: true, ownerField: 'legal',
      choices: [{ kind: 'consult_existing', label: 'Ask the specialist', lead: 'Specialist', instruction: 'Explain the existing failure' }] }) + '\n```' : index === 1 ? 'Existing failure explained.' : decision('CONSULT RESULT'));
    const expert = rt.agents.create({ name: 'Specialist', role: 'Code reviewer', provider: 'codex' }, 'person');
    if (reviewer) rt.db.prepare('UPDATE work_items SET manual_reviewer_ids = ? WHERE id = ?').run(JSON.stringify([expert.id]), items[0]!.item.id);
    start(); await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock');
    expect(() => rt.chat.unblock(task.id, 0, 'person')).not.toThrow();
    await rt.chat.idle();
    expect(backend.calls.filter(call => call.phase === 'chat').map(call => call.agent.id)).toEqual([expect.any(String), expert.id, expect.any(String)]);
    expect(backend.calls[1]!.mode).toBe('read_only');
    expect(rt.workItems.get(items[0]!.item.id).preferredLeadAgentId).toBeNull();
    expect(rt.orchestrator.getRun(items[0]!.runId).state).toBe('blocked');
    expect(rt.chat.tasks.get(task.id).question).toMatchObject({ choices: [{ label: 'CONSULT RESULT' }] });
  });

  it('consults the teammate without the person when a serious consultation names no business field (the one gate)', async () => {
    const { rt, backend, task, start } = await fixture((_request, index) => index === 0 ? '```orqestria-unblock\n' + JSON.stringify({ serious: true,
      choices: [{ kind: 'consult_existing', label: 'Ask the specialist', lead: 'Specialist', instruction: 'Explain the existing failure' }] }) + '\n```' : index === 1 ? 'Existing failure explained.' : decision('CONSULT RESULT'));
    const expert = rt.agents.create({ name: 'Specialist', role: 'Code reviewer', provider: 'codex' }, 'person');
    start(); await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock');
    expect(backend.calls.filter(call => call.phase === 'chat').map(call => call.agent.id)).toEqual([expect.any(String), expert.id, expect.any(String)]);
    expect(backend.calls[1]!.mode).toBe('read_only');
    expect(rt.chat.tasks.get(task.id).question).toMatchObject({ choices: [{ label: 'CONSULT RESULT' }] });
  });

  it.each(['repair_current', undefined])('never elevates free-form recovery advice to user authority for kind %s', async kind => {
    const label = 'Theme selector';
    const injected = 'Build a new theme selector UI while fixing the CSV export';
    const { rt, task, items, start } = await fixture(() => '```orqestria-unblock\n' + JSON.stringify({ serious: false,
      choices: [{ kind, label, instruction: injected }] }) + '\n```');
    const originalFinding = { severity: 'major', location: 'export.csv', evidence: 'The existing export is missing a row', fix: 'Restore the missing row' };
    const stamp = new Date().toISOString();
    rt.db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, findings, selection, created_at, updated_at) VALUES (?, ?, 'implementation', 1, 'failed', ?, '{}', ?, ?)")
      .run(randomUUID(), items[0]!.runId, JSON.stringify([originalFinding]), stamp, stamp);
    const resume = rt.orchestrator.resume.bind(rt.orchestrator);
    const call = vi.spyOn(rt.orchestrator, 'resume').mockImplementation((...args) => { const run = resume(...args); rt.chat.stop(); return run; });
    start(); await waitFor(() => call.mock.calls.length > 0); await rt.chat.idle();
    expect(call.mock.calls[0]![2]).toBeUndefined();
    expect(call.mock.calls[0]![3]).toMatchObject({ personConfirmed: false, recoveryAdvice: `${label}\n${injected}` });
    const latest = rt.orchestrator.attempts(items[0]!.runId).at(-1)!;
    expect(latest.findings).toContainEqual(originalFinding);
    expect(latest.findings.filter(finding => finding.location === 'user')).toEqual([]);
    expect(rt.workItems.get(items[0]!.item.id).acceptance).toEqual(items[0]!.item.acceptance);
    expect(rt.chat.tasks.get(task.id).unblock.decided).toHaveLength(1);
  });

  it('reconciles a committed wait expiry whose human question was lost before restart', async () => {
    const { rt, dir, project, task, items, until } = await dependencyWait();
    const chat = rt.chat as unknown as { onEvent(event: import('../src/events.ts').StoredEvent): void };
    const original = chat.onEvent.bind(chat);
    vi.spyOn(chat, 'onEvent').mockImplementation(event => { if (event.type !== 'recovery.wait_ended') original(event); });
    rt.orchestrator.reconcileRecoveryWaits(Date.parse(until) + 1);
    expect(rt.events.matching(project.id, 'recovery.wait_ended', 'runId', items[0]!.runId)).toHaveLength(1);
    expect(rt.chat.tasks.get(task.id).status).toBe('running');
    rt.close(); fixtures.splice(fixtures.findIndex(entry => entry.rt === rt), 1);
    const backend = new ScriptedBackend({ script: () => ({ answer: decision('UNEXPECTED') }) });
    const next = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend }); fixtures.push({ rt: next, dir });
    next.orchestrator.recover(); next.chat.recover(); await next.chat.supervise(); await next.chat.idle();
    // Even a clock correction cannot undo the committed expiry.
    expect(next.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { machineReason: { kind: 'recovery_wait_expired' } } });
    for (let i = 0; i < 10; i++) await next.chat.supervise();
    expect(next.events.matching(project.id, 'recovery.wait_ended', 'runId', items[0]!.runId)).toHaveLength(1);
    expect(recoveryCalls(backend)).toHaveLength(0);
  });

  // Level 2 of the recovery autonomy design: with every criterion covered and a basis the host can check, an Autonomous
  // task applies a method change or a decomposition by itself, with a checkpoint the person can undo; the original review judges the result.
  it.each(['change_method', 'decompose_within_scope'])('applies %s by itself when its criteria and basis check out, with a checkpoint', async kind => {
    const attemptId = randomUUID();
    const { rt, task, items, project, start } = await fixture(() => '```orqestria-unblock\n' + JSON.stringify({ outcome: 'recover', serious: false,
      choices: [{ kind, label: 'New theme selector', instruction: 'Build a theme selector UI while fixing the CSV export', criteria: [0], evidenceRefs: [attemptId],
        changeFromPrevious: 'A theme selector helps the CSV workflow', verification: 'Run the original CSV check' }] }) + '\n```');
    const stamp = new Date().toISOString();
    rt.db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, selection, created_at, updated_at) VALUES (?, ?, 'implementation', 1, 'failed', '{}', ?, ?)")
      .run(attemptId, items[0]!.runId, stamp, stamp);
    start(); await waitFor(() => rt.events.matching(project.id, 'run.resumed', 'workItemId', items[0]!.item.id).length > 0);
    expect(rt.events.matching(project.id, 'recovery.checkpoint', 'workItemId', items[0]!.item.id)).toHaveLength(1);
    expect(rt.workItems.get(items[0]!.item.id).acceptance).toEqual(items[0]!.item.acceptance);
  });

  it('rolls back allocation and decided history when applying a saved decision cannot resume', async () => {
    const { rt, task, items, start } = await fixture(() => '```orqestria-unblock\n' + JSON.stringify({ serious: false,
      choices: [{ kind: 'reassign_allowed', label: 'Existing replacement', instruction: 'Repair the original work', lead: 'Replacement' }] }) + '\n```');
    const replacement = rt.agents.create({ name: 'Replacement', role: 'Developer', provider: 'codex' }, 'person');
    const resume = vi.spyOn(rt.orchestrator, 'resume').mockImplementation(() => {
      expect(rt.workItems.get(items[0]!.item.id).preferredLeadAgentId).toBe(replacement.id);
      throw new DomainError('conflict', m.srv_chat_recovery_unavailable());
    });
    start(); await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock');
    // The refused dispatch goes back to the lead with what the host saw, a bounded number of times, then to the person.
    expect(resume).toHaveBeenCalledTimes(1 + MAX_LEAD_REFUSALS);
    expect(rt.workItems.get(items[0]!.item.id).preferredLeadAgentId).toBeNull();
    expect(rt.chat.tasks.get(task.id).unblock.decided).toEqual([]);
    expect(rt.orchestrator.getRun(items[0]!.runId).state).toBe('blocked');
  });

  it('keeps the budget reason and allows the explicit more-runs action after a last-budget wait', async () => {
    let dependencyId = '';
    const { rt, backend, task, items, project, start } = await fixture((_request, index) => index ? decision('NEW BUDGET') : '```orqestria-unblock\n' + JSON.stringify({ outcome: 'wait',
      wait: { kind: 'dependency', workItemId: dependencyId, deadline: new Date(Date.now() + 600_000).toISOString() } }) + '\n```');
    const dependency = rt.workItems.create({ projectId: project.id, title: 'Prerequisite', type: 'task' }, 'person'); dependencyId = dependency.id;
    rt.workItems.addDependency(items[0]!.item.id, dependencyId);
    // Room for exactly one diagnosis above what the steps still ahead need to be checked (budgetReason, 106e69dd).
    const before = rt.orchestrator.getRun(items[0]!.runId);
    const max = before.executionCount + remainingRunVerification(rt.db, before.id, 'lead', true) + 1;
    rt.db.prepare('UPDATE runs SET budget = ? WHERE id = ?').run(JSON.stringify({ maxExecutions: max }), items[0]!.runId);
    start(); await waitFor(() => backend.calls.length > 0); await rt.chat.idle();
    rt.orchestrator.reconcileRecoveryWaits();
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { machineReason: { kind: 'budget_used', max } } });
    expect(rt.orchestrator.getRun(items[0]!.runId).executionCount).toBe(before.executionCount + 1);
    rt.chat.unblock(task.id, 'more_runs', 'person'); await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id).question).toMatchObject({ choices: [{ label: 'NEW BUDGET' }] });
    expect(backend.calls.filter(call => call.phase === 'chat')).toHaveLength(2);
  });

  it('includes earlier strategies in the next diagnosis by stable work item identity', async () => {
    const { rt, project, task, items, start, backend } = await fixture(() => decision('NEW'));
    rt.events.append({ projectId: project.id, type: 'chat.recovery_strategy', actor: 'orqestria:project-owner', payload: {
      taskId: 'earlier-chat', workItemId: items[0]!.item.id, label: 'ALREADY TRIED', decisionOwner: 'project_lead' } });
    start(); await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock');
    expect(backend.calls.find(call => call.phase === 'chat')!.prompt).toContain('ALREADY TRIED');
  });

  it('never automatically continues a soft-deleted work item', async () => {
    const { rt, items } = await fixture(() => decision('UNEXPECTED'));
    rt.db.prepare('UPDATE work_items SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), items[0]!.item.id);
    expect(rt.orchestrator.mayContinueAutomatically(items[0]!.item.id)).toBe(false);
  });

  it('requires the current recovery reference through the HTTP action boundary', async () => {
    const { rt, task, start } = await fixture(() => decision('CURRENT'));
    start(); await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock');
    const question = rt.chat.tasks.get(task.id).question;
    if (question?.kind !== 'unblock') throw new Error('Missing current card');
    const server = createHttpServer(rt, { token: 'synthetic-test-token', allowedOrigins: [] });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chat-tasks/${task.id}/unblock`;
    const post = (body: unknown) => fetch(url, { method: 'POST', headers: { Authorization: 'Bearer synthetic-test-token', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    try {
      expect((await post({ choice: 'stop' })).status).toBe(409);
      expect((await post({ choice: 'stop', expectedRecovery: { ...question.recovery, operationGeneration: 999 } })).status).toBe(409);
      expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
      expect((await post({ choice: 'stop', expectedRecovery: question.recovery })).status).toBe(200);
      expect(rt.chat.tasks.get(task.id).status).toBe('cancelled');
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it.each(['provider', 'licence', 'capacity'] as const)('checks the authoritative %s condition before resuming once', async kind => {
    const { rt, project, task, items } = await fixture(() => decision('UNEXPECTED'), kind === 'capacity' ? 2 : 1);
    let ready = false;
    if (kind === 'provider') vi.spyOn(rt.engines, 'blockOf').mockImplementation(provider => provider === 'claude-code' && !ready ? 'held' : null);
    if (kind === 'licence') vi.spyOn(rt.licence, 'allowsAgents').mockImplementation(() => ready);
    if (kind === 'capacity') {
      rt.boardSettings.save(project.id, { maxActiveRuns: 1 }, 'person');
      rt.db.prepare("UPDATE runs SET state = 'active' WHERE id = ?").run(items[1]!.runId);
    }
    const binding = rt.orchestrator.beginRecovery(items[0]!.item.id, { taskId: task.id, messageId: randomUUID(), kind: 'unblock_diagnosis', projectLeadRevision: 1 }, 'test');
    const recorded = rt.events.append({ projectId: project.id, type: 'recovery.decision_recorded', actor: 'test', payload: { taskId: task.id, runId: binding.runId, step: { recovery: binding, projectLeadRevision: 1 } } });
    rt.orchestrator.scheduleRecoveryWait(binding, { kind, ...(kind === 'provider' ? { provider: 'claude-code' as const } : {}), deadline: new Date(Date.now() + 600_000).toISOString() } as import('../src/runRecovery.ts').RecoveryWaitRequest, recorded.id);
    rt.orchestrator.reconcileRecoveryWaits();
    expect(rt.orchestrator.getRun(binding.runId).state).toBe('blocked');
    ready = true;
    if (kind === 'capacity') rt.db.prepare("UPDATE runs SET state = 'completed' WHERE id = ?").run(items[1]!.runId);
    rt.orchestrator.reconcileRecoveryWaits(); rt.orchestrator.reconcileRecoveryWaits();
    expect(rt.events.matching(project.id, 'run.resumed', 'workItemId', items[0]!.item.id)).toHaveLength(1);
  });

  // A wait whose condition is met would only repeat the failed check on the same work (the salon's fourth try-out, 2026-12-20).
  it.each(['capacity', 'licence', 'provider'] as const)('sends a wait for %s back to the lead when nothing is missing there', async kind => {
    const { rt, project, task, items, backend, start } = await fixture((_request, index) => index ? decision('REPAIR IT') : '```orqestria-unblock\n' + JSON.stringify({ outcome: 'wait',
      wait: { kind, ...(kind === 'provider' ? { provider: 'claude-code' } : {}), deadline: new Date(Date.now() + 600_000).toISOString() } }) + '\n```');
    start(); await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock');
    expect(rt.events.matching(project.id, 'recovery.wait_scheduled', 'runId', items[0]!.runId)).toHaveLength(0);
    expect(rt.events.matching(project.id, 'recovery.sent_back', 'taskId', task.id).map(event => event.payload.refusal)).toEqual(['wait_met']);
    expect(backend.calls.filter(call => call.phase === 'chat')).toHaveLength(2);
    expect(rt.chat.tasks.get(task.id).question).toMatchObject({ choices: [{ label: 'REPAIR IT' }] });
  });

  it('caps a new unknown condition wait at thirty minutes without changing an existing provider reset', async () => {
    const { rt, items, project, backend, start } = await fixture(() => '```orqestria-unblock\n' + JSON.stringify({ outcome: 'wait',
      wait: { kind: 'capacity', deadline: new Date(Date.now() + 86_400_000).toISOString() } }) + '\n```', 2);
    rt.boardSettings.save(project.id, { maxActiveRuns: 1 }, 'person');
    rt.db.prepare("UPDATE runs SET state = 'active' WHERE id = ?").run(items[1]!.runId);
    start(); await waitFor(() => backend.calls.length > 0); await rt.chat.idle();
    // The limit starts when the wait is scheduled, not before this fixture creates its repository/runtime.
    const scheduled = rt.events.matching(project.id, 'recovery.wait_scheduled', 'runId', items[0]!.runId).at(-1)!;
    const deadline = Date.parse(rt.orchestrator.getRun(items[0]!.runId).recoveryWait!.deadline);
    expect(deadline).toBeGreaterThan(Date.parse(scheduled.createdAt));
    expect(deadline).toBeLessThanOrEqual(Date.parse(scheduled.createdAt) + 30 * 60_000);
  });

  // Another task's work is a known condition: the wait lasts while that task is open, and recovery names it without a person declaring it first.
  it('waits for another task it names until that task is done, however long it takes', async () => {
    const { rt, items, project, task, dependency } = await dependencyWait(2 * 86_400_000, false);
    expect(rt.chat.tasks.get(task.id).status).toBe('running');
    expect(rt.workItems.dependencies(items[0]!.item.id).map(item => item.id)).toEqual([dependency.id]);
    const scheduled = rt.events.matching(project.id, 'recovery.wait_scheduled', 'runId', items[0]!.runId).at(-1)!;
    expect(Date.parse(rt.orchestrator.getRun(items[0]!.runId).recoveryWait!.deadline)).toBeGreaterThan(Date.parse(scheduled.createdAt) + 86_400_000);
    // Twenty checks over ten hours end nothing while the other task is still open.
    for (let hour = 1; hour <= 20; hour++) rt.orchestrator.reconcileRecoveryWaits(Date.now() + hour * 1_800_000);
    expect(rt.events.matching(project.id, 'recovery.wait_ended', 'runId', items[0]!.runId)).toHaveLength(0);
    expect(rt.orchestrator.getRun(items[0]!.runId).recoveryWait).toBeDefined();
  });

  it('ends a wait for another task that was cancelled, so its owner decides', async () => {
    const { rt, items, project, dependency } = await dependencyWait(2 * 86_400_000, false);
    rt.db.prepare("UPDATE work_items SET state = 'cancelled' WHERE id = ?").run(dependency.id);
    rt.orchestrator.reconcileRecoveryWaits(Date.now() + 60_000);
    expect(rt.events.matching(project.id, 'recovery.wait_ended', 'runId', items[0]!.runId)).toHaveLength(1);
  });

  it('adds recovery metadata without changing existing runs, questions, messages or spent budget', async () => {
    const { rt, dir, task, items } = await fixture(() => decision('UNUSED'));
    rt.db.prepare('UPDATE runs SET execution_count = 7 WHERE id = ?').run(items[0]!.runId);
    const artifactId = randomUUID(), stamp = new Date().toISOString();
    rt.db.prepare("INSERT INTO artifacts (id, project_id, run_id, phase, kind, content, content_hash, created_at) VALUES (?, ?, ?, 'implementation', 'change', 'Original proof', 'fixture-hash', ?)")
      .run(artifactId, items[0]!.item.projectId, items[0]!.runId, stamp);
    rt.db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, artifact_id, selection, created_at, updated_at) VALUES (?, ?, 'implementation', 1, 'failed', ?, '{}', ?, ?)")
      .run(randomUUID(), items[0]!.runId, artifactId, stamp, stamp);
    rt.chat.tasks.update(task.id, { status: 'awaiting_unblock', question: { kind: 'unblock', workItemId: items[0]!.item.id, title: 'Original', text: 'Existing question', speaker: 'Owner', choices: [], serious: true, why: 'Existing requirement' } }, 'person');
    const through = migrations.slice(0, migrations.findIndex(migration => migration.id === '0070_run_recovery') + 1);
    const before = openDatabase(join(dir, 'before-recovery.db'), { migrations: through.slice(0, -1) });
    const tables = ['agents', 'projects', 'chat_conversations', 'work_items', 'runs', 'artifacts', 'phase_attempts', 'chat_tasks', 'chat_messages', 'events'];
    try {
      for (const table of tables) {
        const columns = (before.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(column => column.name);
        const insert = before.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
        for (const row of rt.db.prepare(`SELECT * FROM ${table}`).all()) insert.run(...columns.map(column => row[column] as string | number | null));
      }
      const snapshots = tables.map(table => before.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
      expect(migrate(before, through)).toEqual(['0070_run_recovery']);
      expect(migrate(before, through)).toEqual([]);
      for (const [index, table] of tables.entries()) {
        const rows = before.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => {
          if (table === 'runs') { const { recovery_state: _recovery, ...original } = row; return original; }
          return row;
        });
        expect(rows).toEqual(snapshots[index]);
      }
      expect(before.prepare('SELECT execution_count, recovery_state FROM runs WHERE id = ?').get(items[0]!.runId)).toEqual({ execution_count: 7, recovery_state: null });
    } finally { before.close(); }
  });

  it.each([
    { kind: 'url', url: 'https://invalid.example/status', deadline: '2026-11-03T00:00:00Z' },
    { kind: 'dependency', workItemId: 'existing' },
    { kind: 'capacity', deadline: 'not-a-date' },
    { kind: 'licence', deadline: '2026-11-03T00:00:00Z', shell: 'unsafe' },
  ])('turns an unsupported wait into an explicit human decision: %j', wait => {
    expect(extractUnblock('```orqestria-unblock\n' + JSON.stringify({ outcome: 'wait', wait }) + '\n```').decision)
      .toMatchObject({ outcome: 'human', serious: true, choices: [] });
  });

  it('holds an unbound legacy recovery job whose origin cannot be established', async () => {
    const { rt, dir, project, task, start } = await fixture(() => decision('UNUSED'));
    vi.spyOn(rt.chat as unknown as { start(job: unknown): void }, 'start').mockImplementationOnce(() => rt.chat.stop());
    start(); await waitFor(() => rt.events.matching(project.id, 'recovery.action_requested', 'taskId', task.id).length === 1); await rt.chat.idle();
    const message = rt.db.prepare('SELECT id, wait_job FROM chat_messages WHERE task_id = ? AND wait_job IS NOT NULL').get(task.id) as { id: string; wait_job: string };
    const legacy = JSON.parse(message.wait_job); delete legacy.step.recovery;
    const messageId = randomUUID();
    rt.db.prepare("UPDATE chat_messages SET status = 'cancelled', wait_job = NULL WHERE id = ?").run(message.id);
    rt.db.prepare("INSERT INTO chat_messages (id, conversation_id, role, author, agent_id, content, status, provider, task_id, created_at, wait_job, wait_providers) SELECT ?, conversation_id, role, author, agent_id, '', 'waiting', provider, task_id, created_at, ?, '[]' FROM chat_messages WHERE id = ?")
      .run(messageId, JSON.stringify(legacy), message.id);
    rt.close(); fixtures.splice(fixtures.findIndex(entry => entry.rt === rt), 1);
    const backend = new ScriptedBackend({ script: () => ({ answer: decision('UNPROVEN LEGACY') }) });
    const next = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend }); fixtures.push({ rt: next, dir });
    next.orchestrator.recover(); next.chat.recover(); await next.chat.supervise(); await next.chat.idle();
    expect(backend.calls).toHaveLength(0);
    expect(next.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { choices: [], machineReason: { kind: 'planning_unknown' } } });
  });

  it('preserves a condition wait across a complete runtime restart and expires with one human card', async () => {
    const { rt, dir, project, task, items, until } = await dependencyWait();
    rt.close(); fixtures.splice(fixtures.findIndex(entry => entry.rt === rt), 1);
    const backend = new ScriptedBackend({ script: () => ({ answer: decision('UNEXPECTED') }) });
    const next = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend }); fixtures.push({ rt: next, dir });
    next.orchestrator.recover(); next.chat.recover(); await next.chat.supervise(); await next.chat.idle();
    expect(next.orchestrator.getRun(items[0]!.runId).recoveryWait?.deadline).toBe(until);
    expect(recoveryCalls(backend)).toHaveLength(0);
    next.orchestrator.reconcileRecoveryWaits(Date.parse(until) + 1);
    for (let i = 0; i < 100; i++) next.orchestrator.reconcileRecoveryWaits(Date.parse(until) + i + 2);
    expect(next.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { machineReason: { kind: 'recovery_wait_expired' } } });
    expect(next.events.matching(project.id, 'recovery.wait_ended', 'runId', items[0]!.runId)).toHaveLength(1);
    expect(recoveryCalls(backend)).toHaveLength(0);
  });

  it('does one catch-up check after a clock jump and never replays missed intervals', async () => {
    const { rt, items } = await dependencyWait();
    const runId = items[0]!.runId;
    const first = rt.orchestrator.getRun(runId).recoveryWait!;
    rt.orchestrator.reconcileRecoveryWaits(Date.parse(first.nextCheckAt) + 240_000);
    const checked = rt.orchestrator.getRun(runId).recoveryWait!;
    expect(checked.checks).toBe(1);
    expect(Date.parse(checked.nextCheckAt)).toBeGreaterThan(Date.parse(first.nextCheckAt) + 240_000);
    rt.orchestrator.reconcileRecoveryWaits(Date.parse(first.nextCheckAt) - 60_000);
    expect(rt.orchestrator.getRun(runId).recoveryWait).toEqual(checked);
  });

  it('defers an expired sibling wait until the current human question has been answered', async () => {
    const { rt, project, task, items, until } = await dependencyWait();
    const other = rt.workItems.create({ projectId: project.id, title: 'Another blocked item', type: 'task' }, 'person');
    rt.chat.tasks.update(task.id, { workItemIds: [...task.workItemIds, items[0]!.item.id, other.id], status: 'awaiting_unblock',
      question: { kind: 'unblock', workItemId: other.id, title: other.title, speaker: 'Owner', text: 'Keep this question', choices: [], serious: true, why: 'Current decision' } }, 'person');
    rt.orchestrator.reconcileRecoveryWaits(Date.parse(until) + 1);
    expect(rt.chat.tasks.get(task.id).question).toMatchObject({ workItemId: other.id });
    rt.chat.tasks.update(task.id, { status: 'running', question: null }, 'person');
    rt.orchestrator.reconcileRecoveryWaits(Date.parse(until) + 2);
    expect(rt.chat.tasks.get(task.id).question).toMatchObject({ workItemId: items[0]!.item.id, machineReason: { kind: 'recovery_wait_expired' } });
  });

  it('refreshes a stale held card after its work requirements change, while rejecting the old click', async () => {
    const { rt, task, items, start } = await fixture(() => decision('OLD'));
    start(); await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock');
    const old = rt.chat.tasks.get(task.id).question;
    if (old?.kind !== 'unblock') throw new Error('Missing question');
    rt.workItems.update(items[0]!.item.id, { description: 'New human requirement' }, 'person');
    rt.chat.recover(); await rt.chat.supervise();
    const fresh = rt.chat.tasks.get(task.id).question;
    expect(fresh).toMatchObject({ choices: [], machineReason: { kind: 'recovery_changed' } });
    expect(() => rt.chat.unblock(task.id, 'retry', 'person', { expectedRecovery: old.recovery, requireReference: true })).toThrow();
  });

  it('accepts a typed repair of the existing implementation', () => {
    const choice = { kind: 'repair_current', label: 'Repair', instruction: 'Fix the existing failed assertion', criteria: [0], verification: 'Run the original check' };
    expect(extractUnblock('```orqestria-unblock\n' + JSON.stringify({ outcome: 'recover', choices: [choice] }) + '\n```').decision)
      .toMatchObject({ outcome: 'recover', choices: [choice] });
  });

  it('retains failed strategy history when another chat manages the same work item', async () => {
    const instruction = 'Repair the existing implementation: SAME APPROACH';
    const { rt, project, task, items, start } = await fixture(() => '```orqestria-unblock\n' + JSON.stringify({
      choices: [{ label: 'RENAMED', instruction: '  ' + instruction.replaceAll(' ', '   ') + '  ' }], serious: false,
    }) + '\n```');
    const { createHash } = await import('node:crypto');
    rt.events.append({ projectId: project.id, type: 'chat.recovery_strategy', actor: 'orqestria:project-owner', payload: {
      taskId: 'earlier-chat', workItemId: items[0]!.item.id, runId: 'earlier-run', label: 'OLD LABEL', instruction, decisionOwner: 'project_lead',
      fingerprint: createHash('sha256').update(instruction.toLowerCase() + '\n').digest('hex'),
    } });
    start(); await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock');
    expect(rt.events.matching(project.id, 'run.resumed', 'workItemId', items[0]!.item.id)).toHaveLength(0);
  });

  it('requires a human when a legacy run has no provable unchanged original scope', async () => {
    const { rt, project, task, items, start } = await fixture(() => '```orqestria-unblock\n' + JSON.stringify({
      choices: [{ label: 'Proceed', instruction: 'Continue the implementation' }], serious: false,
    }) + '\n```');
    rt.workItems.update(items[0]!.item.id, { description: 'An altered scope without a run baseline' }, 'agent');
    start(); await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock');
    expect(rt.events.matching(project.id, 'run.resumed', 'workItemId', items[0]!.item.id)).toHaveLength(0);
  });

  it('reuses the admitted command after a crash before dispatch without double budget reservation', async () => {
    const { rt, dir, task, project, items, start } = await fixture(() => decision('UNUSED'));
    vi.spyOn(rt.chat as unknown as { start(job: unknown): void }, 'start').mockImplementationOnce(() => rt.chat.stop());
    start();
    await waitFor(() => rt.events.matching(project.id, 'recovery.action_requested', 'taskId', task.id).length === 1);
    await rt.chat.idle();
    expect(rt.orchestrator.latestRun(items[0]!.item.id)!.executionCount).toBe(0);
    const generation = (rt.events.matching(project.id, 'recovery.action_requested', 'taskId', task.id)[0]!.payload).operationGeneration;
    rt.close(); fixtures.splice(fixtures.findIndex(entry => entry.rt === rt), 1);
    const backend = new ScriptedBackend({ script: () => ({ answer: decision('SAME COMMAND') }) });
    const next = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend }); fixtures.push({ rt: next, dir });
    next.orchestrator.recover(); next.chat.recover(); await next.chat.supervise(); await next.chat.idle();
    expect(next.chat.tasks.get(task.id).question).toMatchObject({ choices: [{ label: 'SAME COMMAND' }] });
    expect(next.events.matching(project.id, 'recovery.action_requested', 'taskId', task.id)).toHaveLength(1);
    expect(next.events.matching(project.id, 'recovery.decision_applied', 'taskId', task.id)[0]!.payload.operationGeneration).toBe(generation);
    expect(next.orchestrator.latestRun(items[0]!.item.id)!.executionCount).toBe(1);
  });

  it('deduplicates repeated block events while a diagnosis is in flight', async () => {
    let release!: (answer: string) => void;
    const { rt, backend, task, start } = await fixture((request, index) => index ? decision('DUPLICATE') : new Promise<string>(resolve => {
      release = resolve; request.signal.addEventListener('abort', () => resolve(decision('FIRST')), { once: true });
    }));
    start(); await waitFor(() => backend.calls.length > 0);
    for (let i = 0; i < 10; i++) start();
    release(decision('FIRST')); await rt.chat.idle();
    await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock');
    expect(backend.calls.filter(call => call.phase === 'chat')).toHaveLength(1);
    expect(rt.chat.tasks.get(task.id).question).toMatchObject({ choices: [{ label: 'FIRST' }] });
  });

  it('examines due followups after the first 100 ineligible rows', async () => {
    const { rt, project, items } = await fixture(() => decision('UNEXPECTED'), 250);
    const until = new Date(Date.now() - 60_000).toISOString();
    const eligible = [...items].sort((a, b) => a.runId.localeCompare(b.runId)).at(-1)!;
    for (const { item, runId } of items) {
      const followup = { until, reason: 'Inspect an existing result', requestId: item.id, executionId: 'saved-execution', taskFingerprint: item.id === eligible.item.id ? roadmapTaskFingerprint(rt.workItems.get(item.id)) : 'outdated' };
      rt.db.prepare('UPDATE runs SET blocked_detail = ? WHERE id = ?').run(JSON.stringify({ code: 'scheduled_followup', until, reason: followup.reason, requestId: followup.requestId }), runId);
      rt.db.prepare("INSERT INTO phase_attempts (id, run_id, phase, attempt, state, selection, created_at, updated_at) VALUES (?, ?, 'implementation', 1, 'failed', ?, ?, ?)")
        .run(randomUUID(), runId, JSON.stringify({ followup }), until, until);
    }
    expect(rt.orchestrator.resumeFollowups()).toEqual([eligible.item.id]);
    expect(rt.events.matching(project.id, 'run.resumed', 'workItemId', eligible.item.id)).toHaveLength(1);
  });

  it.each([
    ['isolation_unavailable', 'isolation_unavailable', 0],
    ['not_installed', 'not_installed', 0],
    ['not_installed', 'isolation_unavailable', 1],
  ])('diagnoses a CLI that never started once: %s, then %s', async (first, second, diagnoses) => {
    const { rt, backend, task, project, items } = await fixture(() => decision('ANOTHER START'));
    const { item, runId } = items[0]!;
    const block = (error: string) => {
      const detail = { code: 'execution_failed', role: 'lead', agent: 'Existing owner', error, unstarted: true };
      rt.db.prepare('UPDATE runs SET blocked_reason = ?, blocked_detail = ? WHERE id = ?').run(error, JSON.stringify(detail), runId);
      return rt.events.append({ projectId: project.id, type: 'run.blocked', payload: { workItemId: item.id, runId, reason: error, detail }, actor: 'orchestrator' });
    };
    // The run's earlier block, already dealt with: no work item, so nobody acts on it again.
    rt.events.append({ projectId: project.id, type: 'run.blocked', payload: { runId, reason: first,
      detail: { code: 'execution_failed', role: 'lead', agent: 'Existing owner', error: first, unstarted: true } }, actor: 'test' });
    block(second);
    await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock' || recoveryCalls(backend).length > 0);
    await rt.chat.idle();
    expect(recoveryCalls(backend).filter(call => call.prompt.includes(item.title))).toHaveLength(diagnoses);
  });

  it('keeps an unchanged human question quiet over 100 heartbeats', async () => {
    const { rt, backend, task, start } = await fixture(() => decision('HUMAN'));
    start(); await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock');
    rt.chat.recover(); await rt.chat.supervise(); await rt.chat.idle();
    const lastEvent = (rt.db.prepare('SELECT MAX(id) AS id FROM events').get() as { id: number }).id;
    const history = vi.spyOn(rt.chat, 'messages');
    for (let i = 0; i < 100; i++) await rt.chat.supervise();
    expect(backend.calls.filter(call => call.phase === 'chat')).toHaveLength(1);
    expect(history).not.toHaveBeenCalled();
    expect((rt.db.prepare('SELECT MAX(id) AS id FROM events').get() as { id: number }).id).toBe(lastEvent);
  });

  it.each(['acceptance', 'acceptanceChecks', 'budget', 'permissions', 'scope', 'servesCriterion'])('rejects a recovery choice carrying an unauthorized %s mutation', field => {
    const answer = `\`\`\`orqestria-unblock\n${JSON.stringify({ outcome: 'recover', choices: [{ label: 'Do more', instruction: 'Add an unrelated feature', [field]: field === 'servesCriterion' ? 0 : ['replacement'] }], serious: false })}\n\`\`\``;
    expect(extractUnblock(answer).decision).toMatchObject({ outcome: 'human', serious: true, choices: [] });
  });

  it('rejects a decision after the authoritative project goal changes during diagnosis', async () => {
    let release!: (answer: string) => void;
    const { rt, project, task, items, start, backend } = await fixture((request, index) => index ? decision('NEW GOAL') : new Promise<string>(resolve => { release = resolve; request.signal.addEventListener('abort', () => resolve(decision('OLD GOAL')), { once: true }); }));
    const write = (content: string) => rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: 'project:goals', docType: 'spec', title: 'Goal', content, provenance: { source: 'person' }, actor: 'person' });
    write('Original agreed outcome'); start();
    await waitFor(() => backend.calls.length > 0);
    const saved = JSON.parse((rt.db.prepare('SELECT recovery_state FROM runs WHERE id = ?').get(items[0]!.runId) as { recovery_state: string }).recovery_state);
    const requested = rt.events.matching(project.id, 'recovery.action_requested', 'runId', items[0]!.runId)[0]!;
    write('A newly authorized outcome');
    const current = rt.orchestrator.recoveryCurrent(requested.payload as unknown as import('../src/runRecovery.ts').RecoveryBinding);
    release(decision('OLD GOAL'));
    expect(current).toBe(false); await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id).question).not.toMatchObject({ choices: [{ label: 'OLD GOAL' }] });
    expect(saved.scopeBasis.sourceRefs).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'knowledge', version: 1 })]));
  });

  it('keeps a human hold after an owner change and rejects a click on the old card', async () => {
    const { rt, project, task, items, start } = await fixture(() => decision('OLD CARD'));
    start(); await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock');
    const old = rt.chat.tasks.get(task.id).question;
    if (old?.kind !== 'unblock') throw new Error('Missing unblock card');
    const next = rt.agents.create({ name: 'New supervisor', role: 'Project supervisor', provider: 'codex' }, 'person');
    rt.projectLead.update(project.id, { agentId: next.id, autonomy: 'autonomous', instructions: '', expectedRevision: 1 }, 'person');
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_unblock');
    expect(() => rt.chat.unblock(task.id, 0, 'person', { expectedRecovery: old.recovery, requireReference: true })).toThrow();
    expect(rt.orchestrator.latestRun(items[0]!.item.id)!.state).toBe('blocked');
  });

  it('lets a person pause a condition wait and does not resume it after the condition becomes true', async () => {
    let dependencyId = '';
    const { rt, project, task, items, start, backend } = await fixture(() => `\`\`\`orqestria-unblock\n${JSON.stringify({ outcome: 'wait', wait: { kind: 'dependency', workItemId: dependencyId, deadline: new Date(Date.now() + 600_000).toISOString() } })}\n\`\`\``);
    const dep = rt.workItems.create({ projectId: project.id, title: 'Prerequisite', type: 'task' }, 'person'); dependencyId = dep.id;
    rt.workItems.addDependency(items[0]!.item.id, dep.id); start(); await waitFor(() => backend.calls.length > 0); await rt.chat.idle();
    expect(() => rt.orchestrator.pause(items[0]!.item.id, 'person')).not.toThrow();
    for (const state of ['ready', 'running', 'validating', 'done'] as const) rt.workItems.transition(dep.id, state, { actor: 'person' });
    await rt.chat.supervise();
    expect(rt.orchestrator.latestRun(items[0]!.item.id)!.state).toBe('paused');
    expect(rt.chat.tasks.get(task.id).status).toBe('running');
  });

  it('uses Cortex for an initially empty project supervisor selection', async () => {
    const { rt, backend, task, start } = await fixture(() => decision('CORTEX DECISION'), 1, 'empty');
    start();
    await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock');
    expect(backend.calls.filter(call => call.phase === 'chat').map(call => call.agent.name)).toEqual(['Cortex']);
    expect(rt.chat.tasks.get(task.id).question).toMatchObject({ choices: [{ label: 'CORTEX DECISION' }] });
  });

  it.each(['revoked', 'archived', 'dependency', 'power', 'human', 'cancelled'] as const)('does not bypass %s through a provider release', async constraint => {
    const { rt, backend, project, task, items } = await fixture(() => decision('MUST NOT RUN'));
    const first = items[0]!;
    rt.db.prepare('UPDATE runs SET blocked_reason = ?, blocked_detail = ? WHERE id = ?')
      .run('Waiting for providers', JSON.stringify({ code: 'waiting_providers', providers: [{ provider: 'codex', until: null }] }), first.runId);
    if (constraint === 'revoked') rt.projectLead.update(project.id, { agentId: null, autonomy: 'autonomous', instructions: '', expectedRevision: 1 }, 'person');
    if (constraint === 'archived') rt.projects.archive(project.id, 'person');
    if (constraint === 'dependency') {
      const dependency = rt.workItems.create({ projectId: project.id, title: 'Unfinished prerequisite', type: 'task' }, 'person');
      rt.workItems.addDependency(first.item.id, dependency.id);
    }
    if (constraint === 'power') rt.settings.update({ 'runtime.enabled': false }, 'person');
    if (constraint === 'human') rt.chat.tasks.update(task.id, { status: 'awaiting_unblock', question: { kind: 'unblock', workItemId: first.item.id,
      text: 'A human decision', title: first.item.title, speaker: 'Existing owner', choices: [], serious: true, why: 'Need a human decision' } }, 'person');
    if (constraint === 'cancelled') rt.orchestrator.cancel(first.item.id, 'person');
    expect(rt.orchestrator.resumeWaiting('codex')).toEqual([]);
    expect(backend.calls).toHaveLength(0);
    expect(rt.orchestrator.latestRun(first.item.id)!.state).toBe(constraint === 'cancelled' ? 'cancelled' : 'blocked');
  });

  it('persists a supported dependency wait and resumes once only after the prerequisite is actually done', async () => {
    let dependencyId = '';
    const until = new Date(Date.now() + 600_000).toISOString();
    const { rt, backend, project, task, items, start } = await fixture(() => `\`\`\`orqestria-unblock\n${JSON.stringify({ outcome: 'wait',
      wait: { kind: 'dependency', workItemId: dependencyId, deadline: until }, why: 'Wait for the existing prerequisite.' })}\n\`\`\``);
    const dependency = rt.workItems.create({ projectId: project.id, title: 'Existing prerequisite', type: 'task' }, 'person');
    dependencyId = dependency.id;
    rt.workItems.addDependency(items[0]!.item.id, dependency.id);
    start();
    await waitFor(() => backend.calls.some(call => call.phase === 'chat'));
    await rt.chat.idle();
    const saved = rt.db.prepare('SELECT recovery_state FROM runs WHERE id = ?').get(items[0]!.runId) as { recovery_state: string | null };
    expect(JSON.parse(saved.recovery_state!)).toMatchObject({ wait: { condition: { kind: 'dependency', workItemId: dependency.id }, deadline: until } });
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'running', question: null });
    rt.chat.recover();
    for (let i = 0; i < 10; i++) await rt.chat.supervise();
    expect(recoveryCalls(backend).filter(call => call.phase === 'chat')).toHaveLength(1);
    for (const state of ['ready', 'running', 'validating', 'done'] as const) rt.workItems.transition(dependency.id, state, { actor: 'test' });
    await rt.chat.supervise();
    await rt.chat.supervise();
    expect(rt.events.matching(project.id, 'run.resumed', 'workItemId', items[0]!.item.id)).toHaveLength(1);
  });

  // 2026-12-14: the prerequisite went done, the wait ended, and three seconds later its merge into main conflicted and
  // reopened it; the waiting item resumed on a main without that work and failed on the missing code. Done is not landed.
  it('waits on until a prerequisite with its own branch has landed in the default branch, not only until it is done', async () => {
    const { rt, project, items, dependency } = await dependencyWait(2 * 86_400_000);
    const stamp = new Date().toISOString();
    rt.db.prepare(`INSERT INTO worktrees (id, project_id, work_item_id, path, branch, base_ref, base_sha, status, created_at, updated_at)
      VALUES (?, ?, ?, '/fixture/prerequisite', 'task/prerequisite', 'main', 'abc', 'active', ?, ?)`).run(randomUUID(), project.id, dependency.id, stamp, stamp);
    for (const state of ['ready', 'running', 'validating', 'done'] as const) rt.workItems.transition(dependency.id, state, { actor: 'test' });
    const integrate = (state: string) => rt.db.prepare('INSERT INTO integrations (id, project_id, work_item_id, state, target_branch, base_sha, branch_sha, merge_sha, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), project.id, dependency.id, state, rt.projects.get(project.id).defaultBranch, 'abc', 'def', null, '{}', new Date().toISOString());
    const resumed = () => rt.events.matching(project.id, 'run.resumed', 'workItemId', items[0]!.item.id).length;
    rt.orchestrator.reconcileRecoveryWaits(Date.now() + 60_000);
    expect(resumed()).toBe(0);
    integrate('conflict');
    rt.orchestrator.reconcileRecoveryWaits(Date.now() + 120_000);
    expect(resumed()).toBe(0);
    integrate('completed');
    rt.orchestrator.reconcileRecoveryWaits(Date.now() + 180_000);
    expect(resumed()).toBe(1);
  });

  it('never applies a late answer for work item A to the next blocked item B in the same task', async () => {
    let release!: (answer: string) => void;
    const { rt, backend, task, items, start } = await fixture((request, index) => index === 0
      ? new Promise<string>(resolve => {
        release = resolve;
        request.signal.addEventListener('abort', () => resolve(decision('OLD A ANSWER')), { once: true });
      }) : decision('CURRENT B ANSWER'), 2);
    start();
    await waitFor(() => backend.calls.some(call => call.phase === 'chat'));
    rt.orchestrator.resume(items[0]!.item.id, 'person');
    rt.orchestrator.pause(items[0]!.item.id, 'person');
    await waitFor(() => rt.chat.tasks.get(task.id).unblock.current?.workItemId === items[1]!.item.id);
    release(decision('OLD A ANSWER'));
    await rt.chat.idle();
    await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock');
    expect(rt.chat.tasks.get(task.id).question).toMatchObject({ workItemId: items[1]!.item.id, choices: [{ label: 'CURRENT B ANSWER' }] });
    expect(rt.orchestrator.latestRun(items[1]!.item.id)!.executionCount).toBe(1);
    expect(rt.orchestrator.latestRun(items[0]!.item.id)!.state).toBe('paused');
  });

  it('reuses the saved structured decision after a crash between saving the display reply and applying it', async () => {
    const { rt, dir, project, task, start } = await fixture(() => decision('SAVED DECISION'));
    // Fault injection at the real post-commit boundary; all reply parsing and persistence stay real.
    const applying = rt.chat as unknown as { unblockStepDone(...args: unknown[]): void };
    vi.spyOn(applying, 'unblockStepDone').mockImplementationOnce(() => {
      rt.chat.stop();
      throw new Error('Injected crash after reply commit');
    });
    start();
    await waitFor(() => rt.db.prepare("SELECT 1 FROM chat_messages WHERE task_id = ? AND status = 'done' AND content LIKE '%SAVED DECISION%'").get(task.id) !== undefined);
    await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id).status).toBe('unblocking');
    rt.close();
    fixtures.splice(fixtures.findIndex(entry => entry.rt === rt), 1);
    const backend = new ScriptedBackend({ script: () => ({ answer: decision('UNWANTED REPLAY') }) });
    const next = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
    fixtures.push({ rt: next, dir });
    next.orchestrator.recover(); next.chat.recover();
    await next.chat.supervise();
    await waitFor(() => next.chat.tasks.get(task.id).status === 'awaiting_unblock');
    expect(next.chat.tasks.get(task.id).question).toMatchObject({ choices: [{ label: 'SAVED DECISION' }] });
    expect(backend.calls).toHaveLength(0);
    for (let i = 0; i < 3; i++) await next.chat.supervise();
    expect(backend.calls).toHaveLength(0);
    const requested = next.events.matching(project.id, 'recovery.action_requested', 'taskId', task.id)[0]!;
    const recorded = next.events.matching(project.id, 'recovery.decision_recorded', 'taskId', task.id)[0]!;
    const applied = next.events.matching(project.id, 'recovery.decision_applied', 'taskId', task.id);
    expect(recorded.causationId).toBe(requested.id);
    expect(recorded.payload.operationEventId).toBe(requested.id);
    expect(applied).toHaveLength(1);
    expect(applied[0]!.payload).toMatchObject({ operationEventId: requested.id, decisionEventId: recorded.id, appliedKind: 'human' });
  });
});
