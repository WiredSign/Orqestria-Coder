/**
 * "Elkészíttetem" (Roadmap design C13, C26): a part becomes an Agent Hub task. The runtime makes the
 * conversation and the task itself, starting at the specification; one open task per part; open work
 * on the part is offered first; the work items the specification makes are linked to the part.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ExecutionRequest } from '../src/execution/backend.ts';
import { updateHubTaskSettings } from '../src/chatTasks.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeProbe, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
let rt: Runtime;
afterEach(async () => {
  await rt?.chat.idle();
  rt?.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const fence = (name: string, value: unknown) => `\n\`\`\`${name}\n${JSON.stringify(value)}\n\`\`\``;
const SPEC = {
  title: 'Jegyzetek az ügyféladatlapon',
  description: 'Notes on the client sheet.',
  acceptance: ['A saved note is still there after a reload'],
  lead: { agent: 'Leo' },
  reviewers: [],
  subtasks: [
    { title: 'Notes table', description: 'The table and the model.', acceptance: ['Notes are stored'], lead: { agent: 'Leo' }, reviewers: [], dependsOn: [] },
    { title: 'Notes UI', description: 'The list and the form.', acceptance: ['A note can be added', 'A saved note is still there after a reload'], lead: { agent: 'Leo' }, reviewers: [], dependsOn: [0] },
  ],
  askBeforeStart: true,
  askBeforeMerge: false,
  reason: 'Start when you are ready.',
};

async function setup() {
  dir = scratchDir();
  const prompts: string[] = [];
  const backend = new ScriptedBackend({
    script: async (req: ExecutionRequest) => {
      prompts.push(req.prompt);
      if (req.prompt.includes('Now write the specification')) return { answer: `Here is the plan.${fence('orqestria-task-spec', SPEC)}` };
      return { answer: 'A question instead of a task?' };
    },
  });
  const listModelsFn: ConstructorParameters<typeof ProviderHealthService>[0]['listModelsFn'] = async (adapter) => ({
    provider: adapter.id, models: [...adapter.knownModels], source: 'fallback', reason: 'test', options: adapter.modelOptions([...adapter.knownModels]),
  });
  rt = makeRuntime(dir, {}, { backend, providers: new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!, listModelsFn }) });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Ügyfélkezelő' }, 'test');
  rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
  updateHubTaskSettings(rt.projects, project.id, { onTask: 'go' }, 'test');
  const group = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Ügyfelek', committed: true, kind: 'group' }, 't');
  const part = rt.roadmap.createItem({ projectId: project.id, parentId: group.id, title: 'Jegyzetek', committed: true, description: 'Jegyzetek egy ügyfélhez.' }, 't');
  rt.roadmap.addCriterion(project.id, part.id, 'A mentett jegyzet újratöltés után is megvan', 't');
  return { project, part, prompts };
}

async function settle(until: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !until(); i++) {
    await rt.chat.idle();
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('"Elkészíttetem"', () => {
  it('captures the accepted roadmap version before planning and rejects changed requirements', async () => {
    const { project, part } = await setup();
    const started = rt.chat.startRoadmapTask(project.id, part.id, {}, 'person');
    if (!('started' in started)) throw new Error('not started');
    const task = rt.chat.tasks.get(started.started.taskId);
    expect(task.settings.leadScope).toMatchObject({ version: 1, title: part.title, roadmap: [{ itemId: part.id, version: part.version, criteria: expect.any(Object) }] });
    const criterion = rt.roadmap.criteria(project.id).find(c => c.itemId === part.id)!;
    rt.roadmap.updateCriterion(project.id, criterion.id, { text: 'A materially different promised outcome', expectedVersion: criterion.version }, 'person');
    await rt.chat.idle();
    expect(rt.chat.tasks.get(task.id).workItemIds).toEqual([]);
    expect(rt.chat.tasks.get(task.id).status).toBe('failed');
  });

  it('starts a Hub task about the part at the specification, and links every work item it makes', async () => {
    const { project, part, prompts } = await setup();
    const started = rt.chat.startRoadmapTask(project.id, part.id, {}, 'gabor');
    if (!('started' in started)) throw new Error('not started');
    const { conversationId, taskId } = started.started;
    await settle(() => rt.chat.tasks.get(taskId).status === 'awaiting_start');

    const { conversation, messages } = rt.chat.get(conversationId);
    expect(conversation.title).toBe('Jegyzetek');
    expect(messages[0]).toMatchObject({ role: 'user', author: 'gabor' });
    expect(messages[0]!.content).toContain('Ügyfelek › Jegyzetek');
    expect(messages[0]!.content).toContain('A mentett jegyzet újratöltés után is megvan');
    // The speaker was asked for the specification straight away, never for a reply that could be a question.
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Now write the specification');

    const task = rt.chat.tasks.get(taskId);
    expect(task).toMatchObject({ roadmapItemId: part.id, status: 'awaiting_start' });
    expect(task.workItemIds).toHaveLength(3);
    expect(rt.roadmap.links(project.id).filter((l) => l.itemId === part.id).map((l) => l.workItemId).sort()).toEqual([...task.workItemIds].sort());
  });

  it('a second press opens the task already open for the part', async () => {
    const { project, part } = await setup();
    const first = rt.chat.startRoadmapTask(project.id, part.id, {}, 'gabor');
    const again = rt.chat.startRoadmapTask(project.id, part.id, { force: true }, 'gabor');
    if (!('started' in first)) throw new Error('not started');
    expect(again).toEqual({ open: { task: first.started, work: [] } });
  });

  it('offers the open work on the part first, unless the person asks for a new task anyway', async () => {
    const { project, part } = await setup();
    const work = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Jegyzetek mentése' }, 't');
    rt.roadmap.link(project.id, part.id, work.id, 't');
    expect(rt.chat.startRoadmapTask(project.id, part.id, {}, 'gabor')).toEqual({ open: { task: null, work: [{ workItemId: work.id, title: 'Jegyzetek mentése', state: work.state }] } });
    expect('started' in rt.chat.startRoadmapTask(project.id, part.id, { force: true }, 'gabor')).toBe(true);
  });

  it('refuses an idea: only a part in the plan is made', async () => {
    const { project } = await setup();
    const idea = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Export', committed: false }, 't');
    expect(() => rt.chat.startRoadmapTask(project.id, idea.id, {}, 'gabor')).toThrow();
  });
});
