/** A Hub task stopped while its work was on the board (Stop, or the power switch) can be continued from its cards (owner, 2026-11-06). */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { boardSnapshot } from '../src/board.ts';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: Array<{ rt: Runtime; dir: string }> = [];
afterEach(async () => {
  for (const { rt, dir } of fixtures.splice(0)) {
    rt.chat.stop(); rt.orchestrator.stop();
    await rt.chat.idle(); await rt.orchestrator.waitForIdle();
    rt.close(); cleanup(dir);
  }
});

async function stoppedTask() {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: (req) => new Promise((resolve) => {
    if (req.signal.aborted) resolve({ ok: false, cancelled: true });
    else req.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true });
  }) });
  const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
  fixtures.push({ rt, dir });
  const project = await rt.projects.register({ name: 'Stopped', repoPath: await makeRepo(dir) }, 'test');
  const agent = rt.agents.create({ name: 'Owner', role: 'Project lead developer', provider: 'codex' }, 'test');
  const conversationId = randomUUID(), stamp = new Date().toISOString();
  rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(conversationId, project.id, 'Plan', 'test', stamp, stamp);
  const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: agent.id, originMessageId: null,
    title: 'Check the base', summary: 'Two parts', consult: [], path: 'chat', autonomy: 'autonomous', status: 'running', settings: { ...HUB_TASK_DEFAULTS, mergeAtEnd: false } }, 'test');
  const item = () => rt.workItems.create({ projectId: project.id, title: 'A part', description: 'Brief', acceptance: ['Works'], type: 'task', source: 'chat', chatConversationId: conversationId }, 'test');
  const done = item(), open = item(), ready = item(), waiting = item();
  rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(done.id);
  rt.db.prepare("UPDATE work_items SET state = 'paused' WHERE id = ?").run(open.id);
  rt.db.prepare("UPDATE work_items SET state = 'ready' WHERE id = ?").run(ready.id);
  const stamp2 = new Date().toISOString();
  rt.db.prepare("INSERT INTO runs (id,project_id,work_item_id,template,phases,state,budget,execution_count,created_at,updated_at) VALUES (?,?,?,'small','[\"implementation\"]','paused','{\"maxExecutions\":10}',1,?,?)").run(randomUUID(), project.id, open.id, stamp2, stamp2);
  rt.chat.tasks.update(task.id, { workItemIds: [done.id, open.id, ready.id, waiting.id] }, 'test');
  rt.chat.suspendPower();
  return { rt, project, task: rt.chat.tasks.get(task.id), done, open, ready, waiting };
}

describe('a stopped task with work on the board', () => {
  it('continues started work, starts ready work that never ran, and leaves the backlog and done work alone', async () => {
    const { rt, project, task, done, open, ready, waiting } = await stoppedTask();
    expect(task.status).toBe('cancelled');
    const card = (id: string) => boardSnapshot(rt, project.id).cards.find((c) => c.id === id)!.stoppedTask;
    expect(card(open.id)).toEqual({ id: task.id, started: true });
    expect(card(ready.id)).toEqual({ id: task.id, started: false });
    expect(card(waiting.id)).toBeNull();
    expect(card(done.id)).toBeNull();
  });

  it('continues: the task runs again, its cards lose the mark, and the conversation says so', async () => {
    const { rt, project, task, open } = await stoppedTask();
    const continued = rt.chat.continueTask(task.id, 'person');
    expect(continued.status).toBe('running');
    expect(boardSnapshot(rt, project.id).cards.find((card) => card.id === open.id)!.stoppedTask).toBeNull();
    expect(rt.chat.messages(task.conversationId).some((message) => message.note?.kind === 'task_continued')).toBe(true);
  });

  it('a person resuming the work on the board continues the stopped task with it', async () => {
    const { rt, project, task, open } = await stoppedTask();
    rt.orchestrator.resume(open.id, 'person');
    await new Promise((resolve) => setImmediate(resolve));
    expect(rt.chat.tasks.get(task.id).status).toBe('running');
    expect(boardSnapshot(rt, project.id).cards.find((card) => card.id === open.id)!.stoppedTask).toBeNull();
    expect(rt.chat.messages(task.conversationId).some((message) => message.note?.kind === 'task_continued')).toBe(true);
  });

  it('a card whose run is going is never marked stopped', async () => {
    const { rt, project, task, open } = await stoppedTask();
    rt.db.prepare("UPDATE runs SET state = 'active' WHERE work_item_id = ?").run(open.id);
    expect(rt.chat.tasks.get(task.id).status).toBe('cancelled');
    expect(boardSnapshot(rt, project.id).cards.find((card) => card.id === open.id)!.stoppedTask).toBeNull();
  });

  it('refuses a task that is not stopped, or that stopped before any work reached the board', async () => {
    const { rt, task } = await stoppedTask();
    rt.chat.continueTask(task.id, 'person');
    expect(() => rt.chat.continueTask(task.id, 'person')).toThrow();
    rt.chat.tasks.update(task.id, { status: 'cancelled', workItemIds: [] }, 'test');
    expect(() => rt.chat.continueTask(task.id, 'person')).toThrow();
  });
});
