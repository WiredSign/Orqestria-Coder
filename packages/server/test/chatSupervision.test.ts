import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HUB_TASK_DEFAULTS, type ChatTaskStatus } from '../src/chatTasks.ts';
import { resolveConfig } from '../src/config.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: Array<{ rt: Runtime; dir: string }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { rt, dir } of fixtures.splice(0)) {
    rt.chat.stop();
    rt.orchestrator.stop();
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    rt.close();
    cleanup(dir);
  }
});

async function fixture(interval = 0) {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: (req) => new Promise((resolve) => {
    if (req.signal.aborted) resolve({ ok: false, cancelled: true });
    else req.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true });
  }) });
  const rt = makeRuntime(dir, { supervisionIntervalMs: interval }, { backend });
  fixtures.push({ rt, dir });
  const project = await rt.projects.register({ name: 'Supervision', repoPath: await makeRepo(dir) }, 'test');
  const agent = rt.agents.create({ name: 'Owner', role: 'Project lead developer', provider: 'codex' }, 'test');
  const conversationId = randomUUID();
  const stamp = new Date().toISOString();
  rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(conversationId, project.id, 'Open conversation', 'test', stamp, stamp);
  const makeTask = (status: ChatTaskStatus = 'running') => rt.chat.tasks.create({
    id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: agent.id, originMessageId: null,
    title: 'Keep the commitment', summary: 'Deliver the agreed work', consult: [], path: 'chat', autonomy: 'autonomous', status,
    settings: { ...HUB_TASK_DEFAULTS, mergeAtEnd: false },
  }, 'test');
  const makeItem = () => rt.workItems.create({ projectId: project.id, title: 'Implement the agreed change', description: 'A real task brief', acceptance: ['The change works'], type: 'task', source: 'chat', chatConversationId: conversationId }, 'test');
  return { rt, dir, backend, project, agent, conversationId, makeTask, makeItem };
}

async function waitFor(test: () => boolean) {
  for (let i = 0; i < 200 && !test(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(test()).toBe(true);
}

describe('existing project supervisor reconciliation', () => {
  it('binds only previously started standalone blocks and preserves human waits across 100 unchanged checks', async () => {
    const { rt, project, agent, backend, makeItem, makeTask } = await fixture();
    rt.projectLead.update(project.id, { agentId: agent.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test');
    const authorized = makeItem(), backlog = makeItem(), paused = makeItem();
    const runId = randomUUID(), stamp = new Date().toISOString();
    const detail = { code: 'lead_question', phase: 'implementation', class: 'owner', agent: 'person', question: 'Approve the external purchase?' };
    rt.db.prepare("INSERT INTO runs (id,project_id,work_item_id,template,phases,state,budget,execution_count,blocked_detail,blocked_reason,created_at,updated_at) VALUES (?,?,?,'small','[\"implementation\"]','blocked','{\"maxExecutions\":10}',1,?,'Needs owner decision',?,?)").run(runId, project.id, authorized.id, JSON.stringify(detail), stamp, stamp);
    rt.db.prepare("INSERT INTO phase_attempts (id,run_id,phase,attempt,state,lead_agent_id,selection,created_at,updated_at) VALUES (?,?,'implementation',1,'failed',?,?,?,?)").run(randomUUID(), runId, agent.id, JSON.stringify({ leadQuestion: detail }), stamp, stamp);
    rt.db.prepare("UPDATE work_items SET state = 'blocked' WHERE id = ?").run(authorized.id);
    rt.db.prepare("UPDATE work_items SET state = 'paused' WHERE id = ?").run(paused.id);
    rt.chat.recover(); await rt.chat.supervise(); await rt.chat.idle();
    const task = rt.chat.tasks.forWorkItem(authorized.id);
    expect(task).toMatchObject({ status: 'awaiting_unblock', question: { why: detail.question, serious: true } });
    expect(task?.spec).toMatchObject({ title: authorized.title, description: authorized.description, acceptance: authorized.acceptance, acceptanceChecks: authorized.acceptanceChecks, workflow: authorized.template, subtasks: [] });
    // Older host-bound recoveries omitted this existing contract. Repair only that proven binding.
    rt.chat.tasks.update(task!.id, { spec: null }, 'test');
    const unrelated = makeTask('awaiting_start');
    expect(rt.chat.tasks.forWorkItem(backlog.id)).toBeNull();
    expect(rt.chat.tasks.forWorkItem(paused.id)).toBeNull();
    const count = rt.chat.messages(task!.conversationId).length;
    const taskCount = rt.db.prepare('SELECT count(*) AS n FROM chat_tasks WHERE project_id = ?').get(project.id);
    const workCount = rt.db.prepare('SELECT count(*) AS n FROM work_items WHERE project_id = ?').get(project.id);
    for (let check = 0; check < 100; check++) {
      await rt.chat.supervise();
      await rt.chat.idle();
    }
    expect(rt.chat.messages(task!.conversationId)).toHaveLength(count);
    expect(rt.db.prepare('SELECT count(*) AS n FROM chat_tasks WHERE project_id = ?').get(project.id)).toEqual(taskCount);
    expect(rt.db.prepare('SELECT count(*) AS n FROM work_items WHERE project_id = ?').get(project.id)).toEqual(workCount);
    expect(backend.calls).toHaveLength(0);
    expect(rt.chat.tasks.get(task!.id).spec?.acceptance).toEqual(authorized.acceptance);
    expect(rt.chat.tasks.get(task!.id).question).toEqual(task!.question);
    expect(rt.chat.tasks.get(unrelated.id).spec).toBeNull();
  });

  it('contains a heartbeat discovery failure and retries at the next heartbeat without stopping live work', async () => {
    const { rt, project, makeTask, makeItem } = await fixture();
    const task = makeTask('awaiting_start');
    const item = makeItem();
    rt.chat.tasks.update(task.id, { workItemIds: [item.id] }, 'test');
    rt.chat.recover(); await rt.chat.supervise(); await rt.chat.idle();
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {});
    const chat = rt.chat as unknown as { scheduleSupervision(heartbeat: boolean): void; projectsNeedingSupervision(): Set<string> };
    const discovery = vi.spyOn(chat, 'projectsNeedingSupervision').mockImplementationOnce(() => { throw new Error('synthetic SQLite preflight failure'); });
    const reconcile = vi.spyOn(rt.orchestrator, 'reconcile');
    expect(() => chat.scheduleSupervision(true)).not.toThrow();
    await rt.chat.idle();
    expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining('supervision'), expect.objectContaining({ message: 'synthetic SQLite preflight failure' }));
    expect(rt.db.isOpen).toBe(true);
    expect(rt.chat.tasks.get(task.id).status).toBe('awaiting_start');
    expect(rt.orchestrator.latestRun(item.id)).toBeNull();
    expect(reconcile).not.toHaveBeenCalled();
    chat.scheduleSupervision(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    await rt.chat.idle();
    expect(discovery.mock.calls.length).toBeGreaterThan(1);
    expect(reconcile).toHaveBeenCalledWith(project.id);
  });

  it('logs a failed scheduled reconciliation while direct callers still receive the error', async () => {
    const { rt, makeTask } = await fixture();
    makeTask('awaiting_start');
    rt.chat.recover(); await rt.chat.supervise(); await rt.chat.idle();
    const chat = rt.chat as unknown as { scheduleSupervision(heartbeat: boolean): void; superviseTasks(): Promise<void> };
    const failure = new Error('synthetic reconciliation failure');
    const reconcile = vi.spyOn(chat, 'superviseTasks').mockRejectedValueOnce(failure);
    await expect(rt.chat.supervise()).rejects.toBe(failure);
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {});
    reconcile.mockRejectedValueOnce(failure);
    chat.scheduleSupervision(false);
    await new Promise<void>(resolve => setImmediate(resolve)); await rt.chat.idle();
    expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining('supervision'), failure);
    await expect(rt.chat.supervise()).resolves.toBeUndefined();
    expect(reconcile).toHaveBeenCalledTimes(3);
    expect(rt.db.isOpen).toBe(true);
  });

  it('defaults to 30 seconds, permits disabling the timer, and rejects invalid intervals', () => {
    expect(resolveConfig({}).supervisionIntervalMs).toBe(30_000);
    expect(resolveConfig({ ORQESTRIA_SUPERVISION_INTERVAL_MS: '0' }).supervisionIntervalMs).toBe(0);
    expect(resolveConfig({ ORQESTRIA_SUPERVISION_INTERVAL_MS: '1200' }).supervisionIntervalMs).toBe(1200);
    expect(resolveConfig({ ORQESTRIA_SUPERVISION_INTERVAL_MS: '-1' }).supervisionIntervalMs).toBe(30_000);
  });

  it('does not supervise an empty project just because it has a designated owner', async () => {
    const { rt, backend, project, agent, makeTask } = await fixture(15);
    rt.projectLead.update(project.id, { agentId: agent.id, autonomy: 'autonomous', instructions: '', expectedRevision: 0 }, 'test');
    const reconcile = vi.spyOn(rt.orchestrator, 'reconcile');
    const supervise = vi.spyOn(rt.chat, 'supervise');
    rt.chat.recover();
    await rt.chat.supervise();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(reconcile).not.toHaveBeenCalled();
    supervise.mockClear();
    await new Promise((resolve) => setTimeout(resolve, 65));
    expect(supervise).not.toHaveBeenCalled();
    const task = makeTask('cancelled');
    await new Promise<void>((resolve) => setImmediate(resolve));
    await rt.chat.supervise();
    supervise.mockClear();
    // A reopened commitment must wake the idle project even if its event was lost.
    rt.db.prepare("UPDATE chat_tasks SET status = 'awaiting_start' WHERE id = ?").run(task.id);
    await waitFor(() => supervise.mock.calls.length > 0);
    expect(reconcile).toHaveBeenCalledWith(project.id);
    rt.db.prepare("UPDATE chat_tasks SET status = 'cancelled' WHERE id = ?").run(task.id);
    await rt.chat.supervise();
    supervise.mockClear();
    await new Promise((resolve) => setTimeout(resolve, 65));
    expect(supervise).not.toHaveBeenCalled();
    expect(backend.calls).toHaveLength(0);
  });

  it('supervises only unfinished committed roadmap work and resumes when its proof changes', async () => {
    const { rt, backend, project } = await fixture();
    const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Agreed feature', committed: true }, 'test');
    const criterion = rt.roadmap.addCriterion(project.id, part.id, 'The agreed result works', 'test');
    const idea = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Future idea', committed: false }, 'test');
    rt.roadmap.createItem({ projectId: project.id, parentId: idea.id, title: 'Idea detail', committed: true }, 'test');
    const reconcile = vi.spyOn(rt.orchestrator, 'reconcile');
    rt.chat.recover();
    await rt.chat.supervise();
    expect(reconcile).toHaveBeenCalledWith(project.id);
    rt.roadmapEvidence.confirm(project.id, part.id, rt.roadmap.plan(project.id).version, 'test');
    reconcile.mockClear();
    await rt.chat.supervise();
    expect(reconcile).not.toHaveBeenCalled();
    rt.roadmap.updateCriterion(project.id, criterion.id, { text: 'The revised result works', expectedVersion: criterion.version }, 'test');
    await rt.chat.supervise();
    expect(reconcile).toHaveBeenCalledWith(project.id);
    rt.roadmap.archiveItem(project.id, part.id, { expectedVersion: rt.roadmap.item(project.id, part.id).version }, 'test');
    reconcile.mockClear();
    await rt.chat.supervise();
    expect(reconcile).not.toHaveBeenCalled();
    expect(backend.calls).toHaveLength(0);
  });

  it('keeps unassessed roadmap commitments eligible without starting an invented task', async () => {
    const { rt, backend, project } = await fixture();
    rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Agreed scope to detail', committed: true, kind: 'group' }, 'test');
    const reconcile = vi.spyOn(rt.orchestrator, 'reconcile');
    rt.chat.recover();
    await rt.chat.supervise();
    expect(reconcile).toHaveBeenCalledWith(project.id);
    expect(backend.calls).toHaveLength(0);
    expect(rt.db.prepare('SELECT count(*) AS n FROM chat_tasks').get()).toEqual({ n: 0 });
  });

  it('limits supervision to the project with open work and stops when the work closes', async () => {
    const { rt, dir, project, makeTask, makeItem } = await fixture();
    const idleProject = await rt.projects.register({ name: 'Idle project', repoPath: await makeRepo(dir, 'idle') }, 'test');
    const task = makeTask('awaiting_start');
    const item = makeItem();
    rt.chat.tasks.update(task.id, { workItemIds: [item.id] }, 'test');
    const reconcile = vi.spyOn(rt.orchestrator, 'reconcile');
    rt.chat.recover();
    await rt.chat.supervise();
    expect(reconcile).toHaveBeenCalledWith(project.id);
    expect(reconcile).not.toHaveBeenCalledWith(idleProject.id);
    rt.chat.tasks.update(task.id, { status: 'cancelled' }, 'test');
    rt.workItems.transition(item.id, 'cancelled', { actor: 'test' });
    reconcile.mockClear();
    await rt.chat.supervise();
    expect(reconcile).not.toHaveBeenCalled();
    const archived = makeItem();
    rt.db.prepare('UPDATE work_items SET archived_at = ? WHERE id = ?').run(new Date().toISOString(), archived.id);
    await rt.chat.supervise();
    expect(reconcile).not.toHaveBeenCalled();
    const deleted = makeItem();
    rt.db.prepare('UPDATE work_items SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), deleted.id);
    await rt.chat.supervise();
    expect(reconcile).not.toHaveBeenCalled();
    const openTask = makeTask('awaiting_start');
    await rt.chat.supervise();
    expect(reconcile).toHaveBeenCalledWith(project.id);
    expect(rt.chat.tasks.get(openTask.id).status).toBe('awaiting_start');
  });

  it('recovers a lost launch exactly once across overlapping checks', async () => {
    const { rt, makeTask, makeItem } = await fixture();
    const task = makeTask();
    const item = makeItem();
    rt.chat.tasks.update(task.id, { workItemIds: [item.id] }, 'test');
    rt.chat.recover();
    await Promise.all([rt.chat.supervise(), rt.chat.supervise(), rt.chat.supervise()]);
    await waitFor(() => Boolean(rt.orchestrator.latestRun(item.id)));
    expect(rt.db.prepare('SELECT count(*) AS n FROM runs WHERE work_item_id = ?').get(item.id)).toEqual({ n: 1 });
  });

  it('keeps an event arriving during a check for a trailing pass with the timer disabled', async () => {
    const { rt, makeTask, makeItem } = await fixture();
    const first = makeTask();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const reconcile = rt.chat.reconcileCompletion.bind(rt.chat);
    vi.spyOn(rt.chat, 'reconcileCompletion').mockImplementation(async (id) => {
      if (id !== first.id) return reconcile(id);
      await held;
      return true;
    });
    rt.chat.recover();
    const pending = rt.chat.supervise();
    const second = makeTask();
    const item = makeItem();
    rt.chat.tasks.update(second.id, { workItemIds: [item.id] }, 'test');
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();
    await pending;
    await waitFor(() => Boolean(rt.orchestrator.latestRun(item.id)));
    expect(rt.db.prepare('SELECT count(*) AS n FROM runs WHERE work_item_id = ?').get(item.id)).toEqual({ n: 1 });
  });

  it('repairs queued board work without treating its open chat as a commitment', async () => {
    const { rt, makeItem } = await fixture();
    const item = makeItem();
    rt.db.prepare("UPDATE work_items SET state = 'ready' WHERE id = ?").run(item.id);
    rt.chat.recover();
    await rt.chat.supervise();
    await waitFor(() => Boolean(rt.orchestrator.latestRun(item.id)));
    expect(rt.db.prepare('SELECT count(*) AS n FROM chat_tasks').get()).toEqual({ n: 0 });
  });

  it('leaves an open chat, waiting commitments, and cancelled commitments silent with zero model calls', async () => {
    const { rt, backend, makeTask, makeItem } = await fixture();
    for (const status of ['choosing', 'created', 'awaiting_start', 'awaiting_unblock', 'awaiting_merge', 'cancelled'] as const) {
      const task = makeTask(status);
      const item = makeItem();
      rt.chat.tasks.update(task.id, { workItemIds: [item.id] }, 'test');
    }
    const before = rt.db.prepare('SELECT count(*) AS n FROM chat_messages').get();
    rt.chat.recover();
    const readConversation = vi.spyOn(rt.chat, 'messages');
    for (let i = 0; i < 5; i++) await rt.chat.supervise();
    expect(backend.calls).toHaveLength(0);
    expect(readConversation).not.toHaveBeenCalled();
    expect(rt.db.prepare('SELECT count(*) AS n FROM runs').get()).toEqual({ n: 0 });
    expect(rt.db.prepare('SELECT count(*) AS n FROM chat_messages').get()).toEqual(before);
  });

  it('does not restart paused or cancelled runs, or treat a long silent live execution as stalled', async () => {
    const { rt, backend, makeTask, makeItem } = await fixture();
    const task = makeTask();
    const item = makeItem();
    rt.chat.tasks.update(task.id, { workItemIds: [item.id] }, 'test');
    rt.chat.recover();
    await waitFor(() => backend.calls.length > 0);
    const run = rt.orchestrator.latestRun(item.id)!;
    rt.db.prepare('UPDATE runs SET updated_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', run.id);
    const count = backend.calls.length;
    for (let i = 0; i < 3; i++) await rt.chat.supervise();
    expect(backend.calls).toHaveLength(count);
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('active');
    rt.orchestrator.pause(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    await rt.chat.supervise();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('paused');
    rt.orchestrator.cancel(item.id, 'test');
    await rt.chat.supervise();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('cancelled');
    expect(backend.calls).toHaveLength(count);
  });

  it('continues a persisted planning commitment after restart using its designated owner once', async () => {
    const { rt, dir, agent, conversationId, makeTask } = await fixture();
    const task = makeTask('specifying');
    const messageId = randomUUID();
    rt.db.prepare("INSERT INTO chat_messages (id, conversation_id, role, author, content, status, task_id, created_at) VALUES (?, ?, 'assistant', ?, '', 'running', ?, ?)")
      .run(messageId, conversationId, agent.name, task.id, new Date().toISOString());
    rt.events.append({ projectId: task.projectId, type: 'chat.task_step_dispatched', payload: { dispatchId: randomUUID(), taskId: task.id, messageId, step: 'spec', backend: 'scripted', capabilityPolicy: 'isolated-read-only-v1' }, actor: 'system' });
    rt.close();
    fixtures.splice(fixtures.findIndex((entry) => entry.rt === rt), 1);
    const backend = new ScriptedBackend({ script: (request) => new Promise((resolve) => {
      request.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true });
    }) });
    const next = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
    fixtures.push({ rt: next, dir });
    expect(next.chat.message(messageId).status).toBe('running');
    next.orchestrator.recover();
    next.chat.recover();
    await Promise.all([next.chat.supervise(), next.chat.supervise()]);
    await waitFor(() => backend.calls.length === 1);
    expect(backend.calls[0]!.agent.id).toBe(agent.id);
    expect(next.chat.message(messageId).status).toBe('failed');
    next.chat.stop();
    await next.chat.idle();
    expect(next.chat.tasks.get(task.id).status).toBe('specifying');
  });

  it('does not wake a provider wait or repeat a pending question on unchanged checks', async () => {
    const { rt, backend, makeTask, makeItem } = await fixture();
    const task = makeTask();
    const item = makeItem();
    rt.chat.tasks.update(task.id, { workItemIds: [item.id] }, 'test');
    rt.chat.recover();
    await waitFor(() => backend.calls.length > 0);
    rt.orchestrator.pause(item.id, 'test');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    rt.db.prepare("UPDATE runs SET state = 'blocked', blocked_detail = ? WHERE id = ?")
      .run(JSON.stringify({ code: 'waiting_providers', providers: [{ provider: 'codex', hold: 'quota', until: '2099-01-01T00:00:00.000Z' }] }), run.id);
    const calls = backend.calls.length;
    for (let i = 0; i < 3; i++) await rt.chat.supervise();
    expect(backend.calls).toHaveLength(calls);
    expect(rt.chat.tasks.get(task.id).status).toBe('running');
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('blocked');
  });

  it('uses the configured timer only after explicit recovery and stops it with the service', async () => {
    const { rt, makeTask, makeItem } = await fixture(15);
    const task = makeTask('created');
    const item = makeItem();
    await new Promise((r) => setTimeout(r, 35));
    expect(rt.orchestrator.latestRun(item.id)).toBeNull();
    rt.chat.recover();
    await rt.chat.supervise();
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Simulate a committed state whose event was lost.
    rt.db.prepare("UPDATE chat_tasks SET status = 'running', work_item_ids = ? WHERE id = ?").run(JSON.stringify([item.id]), task.id);
    await waitFor(() => Boolean(rt.orchestrator.latestRun(item.id)));
    rt.chat.stop();
    const next = makeItem();
    rt.db.prepare('UPDATE chat_tasks SET work_item_ids = ? WHERE id = ?').run(JSON.stringify([next.id]), task.id);
    await new Promise((r) => setTimeout(r, 35));
    expect(rt.orchestrator.latestRun(next.id)).toBeNull();
  });
});
