/**
 * A work item remembers which agent wrote its brief (handoff lessons design, step 5): the speaker that wrote
 * the specification, at the moment it was accepted; Cortex as 'cortex'; nobody for what a person wrote.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatTask } from '../src/chatTasks.ts';
import { ScriptedBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import { CORTEX_AUTHOR } from '../src/learning/briefAuthor.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) { await rt.chat.idle(); rt.close(); }
  if (dir) cleanup(dir);
  dir = undefined;
});

const fence = (name: string, value: unknown) => `\n\`\`\`${name}\n${JSON.stringify(value)}\n\`\`\``;
// A data migration task, not the UI example the design started from.
const SPEC = {
  workflow: 'small', title: 'Archive closed orders', description: 'Move orders closed before 2024 to the archive table.',
  acceptance: ['Closed orders before 2024 are in orders_archive'], lead: { agent: 'Leo' }, reviewers: [{ agent: 'Maya' }],
  subtasks: [], askBeforeStart: false, askBeforeMerge: false, reason: '', author: 'someone-else',
};

async function setup() {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script: async (req: ExecutionRequest) => {
    if (req.prompt.includes('Now write the specification')) return { answer: `Plan.${fence('orqestria-task-spec', SPEC)}` };
    return { answer: `Understood.${fence('orqestria-task', { title: 'Archive closed orders', summary: '', consult: [] })}` };
  } });
  const rt = makeRuntime(dir, {}, { backend });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Shop' }, 'test');
  const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
  rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'codex' }, 'test');
  const orion = rt.agents.create({ name: 'Orion', role: 'Software architect', provider: 'claude-code' }, 'test');
  rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
  return { rt, project, leo, orion };
}

async function planned(rt: Runtime, conversationId: string): Promise<ChatTask> {
  let task: ChatTask | undefined;
  for (let i = 0; i < 200 && (task = rt.chat.tasks.list(conversationId)[0])?.status !== 'awaiting_start'; i++) {
    await rt.chat.idle();
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(task?.status).toBe('awaiting_start');
  return task!;
}

describe('the brief author of a work item', () => {
  it('is cortex when Cortex wrote the specification, whatever the block says', async () => {
    const { rt, project } = await setup();
    const sent = await rt.chat.send(project.id, { message: 'Archive the closed orders', autonomy: 'approval' }, 'test');
    const task = await planned(rt, sent.conversation.id);
    expect(task.workItemIds.map((id) => rt.workItems.get(id).briefAuthor)).toEqual([CORTEX_AUTHOR]);
  });

  it('is the speaker that wrote it, and stays when the project lead takes the task over', async () => {
    const { rt, project, leo, orion } = await setup();
    const sent = await rt.chat.send(project.id, { agentId: leo.id, message: 'Archive the closed orders', autonomy: 'approval' }, 'test');
    const task = await planned(rt, sent.conversation.id);
    const [id] = task.workItemIds;
    expect(rt.workItems.get(id!).briefAuthor).toBe(leo.id);
    rt.projectLead.update(project.id, { agentId: orion.id, autonomy: 'approval', instructions: '', expectedRevision: 0 }, 'test');
    rt.chat.answer(task.id, 'yes', 'test');
    await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id).speakerAgentId).toBe(orion.id);
    expect(rt.workItems.get(id!).briefAuthor).toBe(leo.id);
  });

  it('is nobody for a work item a person wrote', async () => {
    const { rt, project } = await setup();
    expect(rt.workItems.create({ projectId: project.id, type: 'task', title: 'Archive closed orders' }, 'gabor').briefAuthor).toBeNull();
  });

  it('is set once: a later writer does not replace it', async () => {
    const { rt, project, leo, orion } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Archive closed orders' }, 'gabor');
    rt.workItems.setBriefAuthor(item.id, leo.id);
    rt.workItems.setBriefAuthor(item.id, orion.id);
    expect(rt.workItems.get(item.id).briefAuthor).toBe(leo.id);
  });
});

describe('a change request', () => {
  it('records whether a person wrote it or the program sent it', async () => {
    const { rt, project } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Archive closed orders' }, 'gabor');
    const own = rt.conversation.post(item.id, { kind: 'change_request', body: 'Archiving must not delete the rows.' }, 'gabor').comment;
    const sent = rt.conversation.post(item.id, { kind: 'change_request', body: 'The app did not start: log tail', generated: true }, 'gabor').comment;
    const generated = (id: string) => (rt.db.prepare('SELECT generated FROM comments WHERE id = ?').get(id) as { generated: number }).generated;
    expect([generated(own.id), generated(sent.id)]).toEqual([0, 1]);
  });
});
