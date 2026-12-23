/** What holds an Autonomous project's next step and what only waits (projectFlow.ts). */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { HUB_TASK_DEFAULTS, type ChatTaskStatus } from '../src/chatTasks.ts';
import { openWork } from '../src/projectFlow.ts';
import type { Runtime } from '../src/runtime.ts';
import type { WorkItemState } from '../src/workItems.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let rt: Runtime, dir: string;
afterEach(async () => { rt.chat.stop(); await rt.chat.idle(); rt.close(); cleanup(dir); });

async function setup() {
  dir = scratchDir();
  rt = makeRuntime(dir, { supervisionIntervalMs: 0 });
  const project = await rt.projects.register({ name: 'Clinic', repoPath: await makeRepo(dir) }, 'test');
  const item = (state: WorkItemState, over: object = {}) => {
    const made = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Piece', source: 'agent', ...over }, 'test');
    rt.db.prepare('UPDATE work_items SET state = ? WHERE id = ?').run(state, made.id);
    return made.id;
  };
  const task = (status: ChatTaskStatus, workItemIds: string[] = [], settings: object = {}) => {
    const conversationId = randomUUID(), at = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(conversationId, project.id, 'T', 'test', at, at);
    const made = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: null, originMessageId: null, title: 'T', summary: '', consult: [], path: 'board', autonomy: 'autonomous', status, settings: { ...HUB_TASK_DEFAULTS, ...settings } }, 'test');
    if (workItemIds.length) rt.chat.tasks.update(made.id, { workItemIds }, 'test');
  };
  const dependsOn = (id: string, on: string) => rt.workItems.addDependency(id, on);
  return { project, item, task, dependsOn, work: () => openWork(rt.db, project.id) };
}

describe('open work of a project', () => {
  it('counts what agents do as working', async () => {
    const s = await setup();
    s.task('running', [s.item('running')]);
    expect(s.work()).toEqual({ working: true, waiting: 0 });
  });

  it('counts a blocked item under a running task as working: its recovery is about to start', async () => {
    const s = await setup();
    s.task('running', [s.item('blocked')]);
    expect(s.work()).toEqual({ working: true, waiting: 0 });
  });

  it('counts a running task whose part is paused as one waiting thing, its later parts included', async () => {
    const s = await setup();
    s.task('running', [s.item('paused'), s.item('backlog')]);
    expect(s.work()).toEqual({ working: false, waiting: 1 });
  });

  it('counts a running task that waits for unfinished other work as waiting', async () => {
    const s = await setup();
    const own = s.item('backlog'), other = s.item('blocked');
    s.dependsOn(own, other);
    s.task('awaiting_unblock', [other]);
    s.task('running', [own]);
    expect(s.work()).toEqual({ working: false, waiting: 2 });
  });

  it('still counts a waiting task as working while another part of it runs', async () => {
    const s = await setup();
    s.task('awaiting_unblock', [s.item('blocked'), s.item('running')]);
    expect(s.work().working).toBe(true);
  });

  it('leaves out Backlog cards, archived work and a backlog choice the lead has not made', async () => {
    const s = await setup();
    s.item('backlog');
    s.task('running', [], { backlogCoordination: { version: 1, authority: 'board_auto_pull' } });
    rt.db.prepare('UPDATE work_items SET archived_at = ? WHERE id = ?').run(new Date().toISOString(), s.item('blocked'));
    expect(s.work()).toEqual({ working: false, waiting: 0 });
  });

  it('lets a Ready card start first, and takes a blocked card on the Board as waiting', async () => {
    const s = await setup();
    s.item('blocked');
    expect(s.work()).toEqual({ working: false, waiting: 1 });
    s.item('ready');
    expect(s.work().working).toBe(true);
  });
});
