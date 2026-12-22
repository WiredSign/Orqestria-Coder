/** New main-launch diagnostics must reach the already-owned setup task without replaying its old work. */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { m } from '@orqestria/i18n';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { uncertaintyNeedsPerson } from '../src/workflow/recoveryHold.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    await rt.launch.idle();
    rt.chat.stop();
    rt.orchestrator.stop();
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    rt.close();
  }
  vi.restoreAllMocks();
  // Fixture repositories remain available for inspection. No database or task copy is deleted.
});

async function blockedSetup(boundary?: 'paused' | 'owner' | 'uncertain') {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: async () => ({ answer: '```orqestria-unblock\n' + JSON.stringify({ outcome: 'human', choices: [], serious: true, ownerField: 'live_data', why: 'Reconcile the retained external receipt before another write.' }) + '\n```' }) });
  const rt = makeRuntime(dir, { dbPath: ':memory:', supervisionIntervalMs: 0 }, { backend });
  runtimes.push(rt);
  vi.spyOn(rt.mcp, 'forDecision').mockResolvedValue({ disable: [] });
  const project = await rt.projects.register({ name: 'Compiler workbench', repoPath: await makeRepo(dir) }, 'test');
  const lead = rt.agents.create({ name: 'Lead', role: 'Project lead', provider: 'codex' }, 'test');
  const policy = rt.projectLead.update(project.id, { agentId: lead.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test').policy;
  const conversationId = randomUUID(), stamp = new Date().toISOString();
  rt.db.prepare('INSERT INTO chat_conversations (id,project_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run(conversationId, project.id, 'Prepare the compiler workbench', 'test', stamp, stamp);
  const item = rt.workItems.create({ projectId: project.id, type: 'task', source: 'chat', chatConversationId: conversationId,
    title: 'Prepare the compiler workbench', description: 'Make the local compiler workbench start.', acceptance: ['The local compiler workbench starts.'] }, 'test');
  const runId = randomUUID();
  rt.db.prepare(`INSERT INTO runs (id,project_id,work_item_id,template,phases,state,budget,execution_count,blocked_reason,created_at,updated_at)
    VALUES (?,?,?,'small','["implementation"]','blocked','{"maxExecutions":10}',1,'Earlier setup attempt stopped',?,?)`)
    .run(runId, project.id, item.id, stamp, stamp);
  const attemptId = randomUUID();
  const selection = boundary === 'uncertain' ? { recoveryRequired: true, interruptedExecutionIds: [] } : {};
  rt.db.prepare(`INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,selection,created_at,updated_at)
    VALUES (?,?,'implementation',1,'failed',?,?,?,?)`).run(attemptId, runId, lead.id, JSON.stringify(selection), stamp, stamp);
  rt.db.prepare("UPDATE work_items SET state = 'blocked' WHERE id = ?").run(item.id);
  if (boundary === 'paused') rt.projects.setPause(project.id, { workItemIds: [item.id], at: stamp }, 'person');
  const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: lead.id,
    originMessageId: null, title: item.title, summary: item.description, consult: [], path: 'board', autonomy: 'autonomous', status: 'awaiting_unblock',
    settings: { ...HUB_TASK_DEFAULTS, launchSetup: true, projectLead: { agentId: lead.id, revision: policy.revision } } }, 'test');
  rt.chat.tasks.update(task.id, { workItemIds: [item.id], question: { kind: 'unblock', workItemId: item.id, title: item.title,
    speaker: lead.name, text: 'Earlier setup attempt stopped', why: 'Earlier setup attempt stopped', choices: [], serious: true,
    ...(boundary === 'owner' ? { ownerField: 'live_data', stopReason: 'owner_decision' } as const
      : { machineReason: { kind: boundary === 'uncertain' ? 'planning_unknown' : 'recovery_changed' } } as const),
    recovery: rt.orchestrator.recoveryReference(item.id) } }, 'test');
  return { rt, backend, project, item, runId, attemptId, task: rt.chat.tasks.get(task.id) };
}

describe('new main-launch failures handed to an existing blocked setup task', () => {
  it('records the new main failure in the same task conversation before reporting the handoff', async () => {
    const { rt, project, task, runId, attemptId } = await blockedSetup();
    const diagnostic = 'compiler fixture: backend target is unavailable';
    rt.launch.saveRecipe(project.id, { steps: [{ id: 'compile', run: [process.execPath, '-e', `console.error(${JSON.stringify(diagnostic)}); process.exit(3)`] }],
      services: [{ id: 'workbench', kind: 'web', run: [process.execPath, '-e', 'setInterval(()=>{},1000)'] }] }, 'test');
    const environment = await rt.launch.start(project.id, { kind: 'main' }, {}, 'person');
    await rt.launch.idle();
    const failed = (await rt.launch.overview(project.id)).environments.find(value => value.id === environment.id)!;
    expect(failed.state).toBe('failed');
    expect(failed.handedTo).toEqual({ taskId: task.id, conversationId: task.conversationId });
    expect(rt.launch.log(environment.id, 'setup')).toContain(m.srv_launch_log_handed_to_agent());
    expect(rt.chat.tasks.listProject(project.id)).toHaveLength(1);
    expect(rt.orchestrator.getRun(runId).state).toBe('blocked');
    expect(rt.orchestrator.attempts(runId).map(value => value.id)).toEqual([attemptId]);
    // This is the missing contract: launch claims delivery, but the existing-task early return loses the report.
    expect(rt.chat.messages(task.conversationId).some(message => message.content.includes(diagnostic))).toBe(true);
    rt.launch.retry(environment.id, 'person');
    await rt.launch.idle();
    expect(rt.chat.messages(task.conversationId).filter(message => message.content.includes(diagnostic))).toHaveLength(1);
  });

  it('deduplicates the first failure when it created the setup task itself', async () => {
    const { rt, project, task } = await blockedSetup();
    rt.chat.tasks.update(task.id, { status: 'cancelled', question: null }, 'test');
    vi.spyOn(rt.chat as unknown as { advanceTask(): Promise<void> }, 'advanceTask').mockResolvedValue();
    const input = { failure: 'The compiler target is unavailable.', failureSource: { environmentId: 'fixture-main', fingerprint: 'fixture-compiler-unavailable' } };
    const first = rt.chat.startLaunchTask(project.id, input, 'system');
    expect(first.existing).toBe(false);
    expect(rt.chat.startLaunchTask(project.id, input, 'system')).toMatchObject({ taskId: first.taskId, existing: true });
    expect(rt.chat.messages(first.conversationId).filter(message => message.content.includes(input.failure))).toHaveLength(1);
  });

  it('retains one report for an identical repeated failure without creating a parallel setup task', async () => {
    const { rt, backend, project, task, runId, attemptId } = await blockedSetup('owner');
    const failure = 'Internal fixture API did not answer the local readiness request.';
    const first = rt.chat.startLaunchTask(project.id, { failure }, 'system');
    const repeated = rt.chat.startLaunchTask(project.id, { failure }, 'system');
    expect(first).toEqual({ taskId: task.id, conversationId: task.conversationId, existing: true });
    expect(repeated).toEqual(first);
    expect(rt.chat.tasks.listProject(project.id)).toHaveLength(1);
    expect(backend.calls).toHaveLength(0);
    expect(rt.orchestrator.attempts(runId).map(value => value.id)).toEqual([attemptId]);
    expect(rt.chat.tasks.get(task.id).question).toEqual(task.question);
    expect(rt.chat.messages(task.conversationId).filter(message => message.content.includes(failure))).toHaveLength(1);
  });

  it('gives a new diagnostic to the existing recovery even after its previous input was already considered', async () => {
    const { rt, backend, project, task, item, runId, attemptId } = await blockedSetup();
    const key = (rt.chat as unknown as { retakeKey(value: typeof task, workItemId: string): string }).retakeKey(task, item.id);
    rt.events.append({ projectId: project.id, type: 'project_lead.question_retaken', actor: 'system', payload: { taskId: task.id, workItemId: item.id, key } });
    const failure = 'The local compiler cannot load the configured backend.';
    rt.chat.startLaunchTask(project.id, { failure }, 'system');
    rt.chat.recover();
    await rt.chat.idle();
    for (let heartbeat = 0; heartbeat < 3; heartbeat++) { await rt.chat.supervise(); await rt.chat.idle(); }
    expect(backend.calls.some(call => call.prompt.includes(failure))).toBe(true);
    expect(rt.orchestrator.getRun(runId).state).toBe('blocked');
    expect(rt.orchestrator.attempts(runId).map(value => value.id)).toEqual([attemptId]);
    const calls = backend.calls.length;
    rt.chat.startLaunchTask(project.id, { failure }, 'system');
    for (let heartbeat = 0; heartbeat < 3; heartbeat++) { await rt.chat.supervise(); await rt.chat.idle(); }
    expect(backend.calls).toHaveLength(calls);
  });

  it('passes the final compiler error from a long host report to the existing recovery', async () => {
    const { rt, backend, project } = await blockedSetup();
    const diagnostic = 'Compiler fixture final error: backend ABI is incompatible.';
    const command = join(project.repoPath, 'compiler-fixture.mjs');
    writeFileSync(command, `for (let i = 0; i < 100; i++) console.log('Compiling fixture module ' + i + ': intermediate object analysis is still running');\nconsole.error(${JSON.stringify(diagnostic)}); process.exit(3);\n`);
    rt.launch.saveRecipe(project.id, { steps: [{ id: 'compile', run: [process.execPath, command] }],
      services: [{ id: 'workbench', kind: 'web', run: [process.execPath, '-e', 'setInterval(()=>{},1000)'] }] }, 'test');
    await rt.launch.start(project.id, { kind: 'main' }, {}, 'person');
    await rt.launch.idle();
    rt.chat.recover();
    await rt.chat.idle();
    for (let heartbeat = 0; heartbeat < 3; heartbeat++) { await rt.chat.supervise(); await rt.chat.idle(); }
    expect(backend.calls.some(call => call.prompt.includes(diagnostic))).toBe(true);
  });

  it('invalidates a recovery result bound to the old diagnostic without changing the run allowance', async () => {
    const { rt, project, task, item, runId } = await blockedSetup('owner');
    const binding = rt.orchestrator.beginRecovery(item.id, { taskId: task.id, messageId: randomUUID(), kind: 'unblock_diagnosis' }, 'test');
    const before = rt.orchestrator.getRun(runId);
    rt.db.prepare('UPDATE runs SET agent_exchange_count = 7 WHERE id = ?').run(runId);
    expect(rt.orchestrator.recoveryCurrent(binding)).toBe(true);
    rt.chat.startLaunchTask(project.id, { failure: 'Internal fixture API now rejects the local health request.' }, 'system');
    expect(rt.orchestrator.recoveryCurrent(binding)).toBe(false);
    const after = rt.orchestrator.getRun(runId);
    expect(after.budget).toEqual(before.budget);
    expect(after.executionCount).toBe(before.executionCount);
    expect(rt.db.prepare('SELECT agent_exchange_count FROM runs WHERE id = ?').get(runId)).toEqual({ agent_exchange_count: 7 });
  });

  it.each(['paused', 'owner', 'uncertain'] as const)('keeps the existing %s boundary when a new diagnostic arrives', async boundary => {
    const { rt, backend, project, task, runId, attemptId } = await blockedSetup(boundary);
    rt.chat.startLaunchTask(project.id, { failure: 'New local compiler diagnostic, not permission to repeat earlier work.' }, 'system');
    rt.chat.recover();
    await rt.chat.idle();
    for (let heartbeat = 0; heartbeat < 3; heartbeat++) { await rt.chat.supervise(); await rt.chat.idle(); }
    const question = task.question!;
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: {
      kind: question.kind, workItemId: task.workItemIds[0], serious: true,
      ...(question.kind === 'unblock' && question.ownerField ? { ownerField: question.ownerField, stopReason: question.stopReason } : {}),
      ...(question.kind === 'unblock' && question.machineReason ? { machineReason: question.machineReason } : {}),
    } });
    expect(rt.orchestrator.getRun(runId).state).toBe('blocked');
    expect(rt.orchestrator.attempts(runId).map(value => value.id)).toEqual([attemptId]);
    if (boundary === 'uncertain') expect(uncertaintyNeedsPerson(rt.orchestrator.attempts(runId)[0]!.selection)).toBe(true);
    // A person's decision whose ways went stale asks the lead once for fresh ways (chatRetake.test.ts); it starts no work.
    if (boundary === 'owner') expect(backend.calls.every((call) => call.phase === 'chat') && backend.calls.length <= 1).toBe(true);
    else expect(backend.calls).toHaveLength(0);
    expect(rt.chat.tasks.listProject(project.id)).toHaveLength(1);
  });
});
