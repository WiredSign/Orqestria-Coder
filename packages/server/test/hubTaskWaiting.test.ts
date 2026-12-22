import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { HUB_TASK_DEFAULTS } from '../src/chatTasks.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: Array<{ rt: Runtime; dir: string }> = [];
afterEach(async () => {
  for (const { rt, dir } of fixtures.splice(0)) { rt.chat.stop(); rt.orchestrator.stop(); await rt.chat.idle(); await rt.orchestrator.waitForIdle(); rt.close(); cleanup(dir); }
});

describe('a Hub task whose work waits for other work says so', () => {
  // A field far from the reported case (a mining dashboard behind a payout-address step): a school timetable.
  it('names the unfinished work its item waits for, and nothing once that is done', async () => {
    const dir = scratchDir();
    const rt = makeRuntime(dir, { supervisionIntervalMs: 0 });
    fixtures.push({ rt, dir });
    const project = await rt.projects.register({ name: 'Timetable', repoPath: await makeRepo(dir) }, 'test');
    const agent = rt.agents.create({ name: 'Tess', role: 'Lead developer', provider: 'claude-code' }, 'test');
    const conversationId = randomUUID(), stamp = new Date().toISOString();
    rt.db.prepare('INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(conversationId, project.id, 'Timetable', 'test', stamp, stamp);
    const first = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Import the teachers', description: '', acceptance: ['x'] }, 'test');
    rt.db.prepare("UPDATE work_items SET state = 'blocked' WHERE id = ?").run(first.id);
    const second = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Print the timetable', description: '', acceptance: ['x'], source: 'chat', chatConversationId: conversationId, dependsOn: [first.id] }, 'test');
    const task = rt.chat.tasks.create({ id: randomUUID(), conversationId, projectId: project.id, speakerAgentId: agent.id, originMessageId: null,
      title: 'Print the timetable', summary: '', consult: [], path: 'board', autonomy: 'autonomous', status: 'running', settings: { ...HUB_TASK_DEFAULTS } }, 'test');
    rt.chat.tasks.update(task.id, { workItemIds: [second.id] }, 'test');

    expect(rt.chat.get(conversationId).tasks[0]!.waitingOn).toEqual({ workItemId: first.id, title: 'Import the teachers', state: 'blocked' });
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(first.id);
    expect(rt.chat.get(conversationId).tasks[0]!.waitingOn).toBeUndefined();
  });
});
