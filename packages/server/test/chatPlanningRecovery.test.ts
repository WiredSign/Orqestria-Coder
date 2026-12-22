import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { groupAlive, processStartTime, stopGroup } from '@orqestria/providers';
import * as processHelpers from '@orqestria/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HUB_TASK_DEFAULTS, type TaskSpec } from '../src/chatTasks.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: Array<{ rt: Runtime; dir: string }> = [];
const processes: number[] = [];
afterEach(async () => {
  for (const { rt, dir } of fixtures.splice(0)) {
    rt.chat.stop(); rt.orchestrator.stop();
    await rt.chat.idle(); await rt.orchestrator.waitForIdle();
    rt.close(); cleanup(dir);
  }
  for (const pgid of processes.splice(0)) await stopGroup(pgid);
  vi.restoreAllMocks();
});

async function restarted(options: { proof?: boolean; savedSpec?: boolean; status?: 'running' | 'failed' | 'cancelled' | 'done' | 'waiting'; backend?: 'scripted' | 'cli'; process?: { pgid: number; startedAt: string | null }; finished?: boolean; waitTracked?: boolean; taskCancelled?: boolean } = {}) {
  const dir = scratchDir();
  const before = makeRuntime(dir, { supervisionIntervalMs: 0 });
  const project = await before.projects.register({ repoPath: await makeRepo(dir), name: 'Planning recovery' }, 'test');
  const owner = before.agents.create({ name: 'Owner', role: 'Developer and project owner', provider: 'claude-code' }, 'test');
  const conversationId = randomUUID();
  const stamp = new Date().toISOString();
  before.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(conversationId, project.id, 'Planning', 'person', stamp, stamp);
  const task = before.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: owner.id, originMessageId: null,
    title: 'Prepare health endpoint', summary: 'Deliver the existing commitment', consult: [], path: null, autonomy: 'approval', status: 'specifying', settings: HUB_TASK_DEFAULTS,
  }, 'person');
  const messageId = randomUUID();
  before.db.prepare("INSERT INTO chat_messages (id, conversation_id, role, author, agent_id, content, status, task_id, created_at) VALUES (?, ?, 'assistant', ?, ?, '', 'running', ?, ?)")
    .run(messageId, conversationId, owner.name, owner.id, task.id, stamp);
  if (options.status) before.db.prepare('UPDATE chat_messages SET status = ? WHERE id = ?').run(options.status, messageId);
  if (options.status === 'waiting') before.db.prepare("UPDATE chat_messages SET provider = 'claude-code', wait_providers = '[]', wait_job = ? WHERE id = ?").run(JSON.stringify({
    projectId: project.id, agentId: owner.id, prompt: 'Finish this planning step', actor: 'person', autonomy: 'approval', guest: false, step: { taskId: task.id, kind: 'spec' },
    // This new host-built fixture prompt contains no initial methods; legacy waits lack that proof.
    ...(options.waitTracked ? { taskStepDispatchTracked: true, promptSkills: [] } : {}),
  }), messageId);
  const dispatchId = randomUUID();
  if (options.proof) before.events.append({ projectId: project.id, type: 'chat.task_step_dispatched', payload: { dispatchId, taskId: task.id, messageId, step: 'spec', backend: options.backend ?? 'scripted', capabilityPolicy: 'isolated-read-only-v1' }, actor: 'system' });
  if (options.process) before.events.append({ projectId: project.id, type: 'chat.task_step_spawned', payload: { dispatchId, taskId: task.id, messageId, pgid: options.process.pgid, processStartedAt: options.process.startedAt }, actor: 'system' });
  if (options.finished) before.events.append({ projectId: project.id, type: 'chat.task_step_finished', payload: { dispatchId, taskId: task.id, messageId, ok: false }, actor: 'system' });
  if (options.savedSpec) before.chat.tasks.update(task.id, { spec: {
    title: task.title, description: task.summary, acceptance: ['GET /health returns 200'], lead: { agent: owner.name }, reviewers: [], dependsOn: [], subtasks: [], askBeforeStart: true, askBeforeMerge: true, reason: 'Confirm the plan',
  } as TaskSpec }, 'person');
  if (options.taskCancelled) before.chat.tasks.update(task.id, { status: 'cancelled' }, 'person');
  before.close();
  const backend = new ScriptedBackend({ script: (request) => new Promise((resolve) => {
    if (request.signal.aborted) resolve({ ok: false, cancelled: true });
    else request.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true });
  }) });
  const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
  fixtures.push({ rt, dir });
  rt.orchestrator.recover(); rt.chat.recover();
  return { rt, backend, task, messageId };
}

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(check()).toBe(true);
}

async function runningProcess() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  const pgid = child.pid!;
  processes.push(pgid);
  // The test runner sandbox cannot inspect ps; liveness and termination still use the real group.
  const startedAt = new Date().toISOString();
  const inspectStart = processStartTime;
  vi.spyOn(processHelpers, 'processStartTime').mockImplementation((pid) => pid === pgid ? new Date(startedAt) : inspectStart(pid));
  return { pgid, startedAt };
}

describe('planning recovery capability proof', () => {
  it('holds a legacy provider-waiting task step and prevents its serialized job from resuming', async () => {
    const { rt, backend, task, messageId } = await restarted({ status: 'waiting' });
    await rt.chat.supervise();
    expect(backend.calls).toHaveLength(0);
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { resumePlanning: 'specifying' } });
    expect(rt.chat.message(messageId).status).toBe('failed');
    expect(rt.db.prepare('SELECT wait_job FROM chat_messages WHERE id = ?').get(messageId)).toEqual({ wait_job: null });
  });

  it('resumes a new provider wait proven to have never dispatched a model', async () => {
    const { rt, backend, messageId } = await restarted({ status: 'waiting', waitTracked: true });
    await rt.chat.supervise();
    await waitFor(() => backend.calls.length === 1);
    expect(rt.chat.message(messageId).status).toBe('running');
  });

  it('never resumes a serialized task-step wait after its task was cancelled', async () => {
    const { rt, backend, task, messageId } = await restarted({ status: 'waiting', waitTracked: true, taskCancelled: true });
    await rt.chat.supervise();
    expect(backend.calls).toHaveLength(0);
    expect(rt.chat.tasks.get(task.id).status).toBe('cancelled');
    expect(rt.chat.message(messageId).status).toBe('cancelled');
  });

  it.each(['running', 'failed', 'cancelled', 'done'] as const)('holds legacy %s planning until the person confirms external effects were reconciled', async (status) => {
    const { rt, backend, task } = await restarted({ status });
    for (let i = 0; i < 3; i++) await rt.chat.supervise();
    expect(backend.calls).toHaveLength(0);
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { kind: 'unblock', serious: true, resumePlanning: 'specifying', machineReason: { kind: 'planning_unknown' } } });
    rt.chat.unblock(task.id, 'retry', 'person');
    await waitFor(() => backend.calls.length === 1);
    expect(backend.calls[0]!.mcp).toEqual({ claude: { definitions: {}, model: null }, allow: [] });
    expect(rt.db.prepare("SELECT count(*) AS n FROM events WHERE type = 'chat.planning_recovery_confirmed'").get()).toEqual({ n: 1 });
  });

  it('automatically continues an interrupted step with persisted isolated-read-only proof and records the new dispatch', async () => {
    const { rt, backend, task, messageId } = await restarted({ proof: true });
    await rt.chat.supervise();
    await waitFor(() => backend.calls.length === 1);
    expect(rt.chat.tasks.get(task.id).status).toBe('specifying');
    expect(rt.db.prepare("SELECT count(*) AS n FROM events WHERE type = 'chat.task_step_dispatched' AND json_extract(payload, '$.messageId') != ? AND json_extract(payload, '$.capabilityPolicy') = 'isolated-read-only-v1'").get(messageId)).toEqual({ n: 1 });
    expect(backend.calls[0]!.mcp).toEqual({ claude: { definitions: {}, model: null }, allow: [] });
    backend.calls[0]!.onSpawn?.(99_999_999);
    const spawned = rt.db.prepare("SELECT payload FROM events WHERE type = 'chat.task_step_spawned'").get() as { payload: string };
    expect(JSON.parse(spawned.payload)).toMatchObject({ taskId: task.id, pgid: 99_999_999, processStartedAt: null });
    expect(JSON.parse(spawned.payload).dispatchId).toBeTruthy();
  });

  it('holds a CLI dispatch with no process or durable result proof', async () => {
    const { rt, backend, task } = await restarted({ proof: true, backend: 'cli' });
    await rt.chat.supervise();
    expect(backend.calls).toHaveLength(0);
    expect(rt.chat.tasks.get(task.id)).toMatchObject({ status: 'awaiting_unblock', question: { resumePlanning: 'specifying' } });
  });

  it('accepts a durable returned result when the safe CLI failed before spawning', async () => {
    const { backend } = await restarted({ proof: true, backend: 'cli', finished: true });
    await waitFor(() => backend.calls.length === 1);
  });

  it('stops the recorded old CLI process before continuing the task', async () => {
    const process = await runningProcess();
    const { rt, backend } = await restarted({ proof: true, backend: 'cli', process });
    await waitFor(() => backend.calls.length === 1);
    expect(groupAlive(process.pgid)).toBe(false);
    expect(rt.db.prepare("SELECT count(*) AS n FROM events WHERE type = 'chat.task_step_process_reconciled'").get()).toEqual({ n: 1 });
  });

  it('does not kill an uncertain process identity or allow Retry beside a live old process', async () => {
    const process = await runningProcess();
    const { rt, backend, task } = await restarted({ proof: true, backend: 'cli', process: { ...process, startedAt: '2000-01-01T00:00:00.000Z' } });
    await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_unblock');
    expect(groupAlive(process.pgid)).toBe(true);
    expect(() => rt.chat.unblock(task.id, 'retry', 'person')).toThrow(/process/);
    expect(backend.calls).toHaveLength(0);
    await stopGroup(process.pgid);
    rt.chat.unblock(task.id, 'retry', 'person');
    await waitFor(() => backend.calls.length === 1);
  });

  it('applies an already saved specification without replaying the interrupted model call', async () => {
    const { rt, backend, task } = await restarted({ savedSpec: true });
    await rt.chat.supervise();
    await waitFor(() => rt.chat.tasks.get(task.id).status === 'awaiting_start');
    expect(rt.chat.tasks.get(task.id).workItemIds).toHaveLength(1);
    expect(backend.calls).toHaveLength(0);
  });

  it('respects stop on the legacy planning reconciliation card', async () => {
    const { rt, backend, task } = await restarted();
    rt.chat.unblock(task.id, 'stop', 'person');
    await rt.chat.supervise();
    expect(rt.chat.tasks.get(task.id).status).toBe('cancelled');
    expect(backend.calls).toHaveLength(0);
  });
});
