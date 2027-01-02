/**
 * Design first: work that builds the screens of a product whose look is not chosen yet waits for the person's
 * choice among design directions, and the runtime has those directions made. Work that follows an existing look
 * (an adapted open-source product, an accepted design) or has no screens is not held.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatTask } from '../src/chatTasks.ts';
import { ScriptedBackend, type ExecutionRequest } from '../src/execution/backend.ts';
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
const spec = (visualDesign: string, title = 'Build the appointment booking screens') => ({
  workflow: 'small', title, description: 'Pet owners pick a vet, a day and a time slot.',
  acceptance: ['A pet owner can book a free slot'], lead: { agent: 'Leo' }, reviewers: [{ agent: 'Maya' }],
  subtasks: [], askBeforeStart: false, askBeforeMerge: false, reason: '', visualDesign,
});

async function setup(visualDesign: string, extra: Record<string, unknown> = {}) {
  dir = scratchDir();
  const prompts: string[] = [];
  const backend = new ScriptedBackend({ script: async (req: ExecutionRequest) => {
    if (req.prompt.includes('Now write the specification')) {
      prompts.push(req.prompt);
      // The directions task the runtime starts plans directions, never screens.
      return { answer: `Plan.${fence('orqestria-task-spec', req.prompt.includes('DESIGN DIRECTIONS') ? spec('directions', 'Design directions') : { ...spec(visualDesign), ...extra })}` };
    }
    return { answer: `Understood.${fence('orqestria-task', { title: 'Booking screens', summary: 'Booking for the vet clinic app', consult: [] })}` };
  } });
  const rt = makeRuntime(dir, {}, { backend });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Vet clinic' }, 'test');
  rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
  rt.agents.create({ name: 'Maya', role: 'Product designer', provider: 'codex' }, 'test');
  rt.chat.updateHubSettings(project.id, { onTask: 'go' }, 'test');
  return { rt, project, prompts };
}

async function settled(rt: Runtime, id: () => ChatTask | undefined, status: ChatTask['status']): Promise<ChatTask> {
  let task: ChatTask | undefined;
  for (let i = 0; i < 200 && (task = id())?.status !== status; i++) {
    await rt.chat.idle();
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(task?.status).toBe(status);
  return task!;
}

describe('design first', () => {
  it.each([['create', {}, true], ['follow', {}, undefined], ['none', { judgedByEye: true }, true]])('marks work whose look is chosen inside it for the direction round (%s %o)', async (visualDesign, extra, expected) => {
    const { rt, project } = await setup(visualDesign, extra);
    vi.spyOn(rt.orchestrator, 'startOrQueue').mockResolvedValue(undefined as never);
    const sent = await rt.chat.send(project.id, { message: 'Build the booking app', autonomy: 'autonomous' }, 'test');
    const task = await settled(rt, () => rt.chat.tasks.list(sent.conversation.id)[0], 'running');
    const policy = rt.workItems.get(task.workItemIds[0]!).runPolicy;
    expect(policy.judgedByEye).toBe(expected);
    expect(policy.foundation).toBe(expected);
  });

  it('has quick work record the look it settles instead of running the direction round', async () => {
    const { rt, project } = await setup('create');
    vi.spyOn(rt.orchestrator, 'startOrQueue').mockResolvedValue(undefined as never);
    const sent = await rt.chat.send(project.id, { message: 'Build the booking app', autonomy: 'autonomous', workMode: 'quick' }, 'test');
    const task = await settled(rt, () => rt.chat.tasks.list(sent.conversation.id)[0], 'running');
    const policy = rt.workItems.get(task.workItemIds[0]!).runPolicy;
    expect(policy.recordsLook).toBe(true);
    expect(policy.judgedByEye).toBeUndefined();
    expect(policy.foundation).toBeUndefined();
  });

  it('recovers a previously persisted design gate after the person grants autonomy', async () => {
    const { rt, project } = await setup('create');
    vi.spyOn(rt.orchestrator, 'startOrQueue').mockResolvedValue(undefined as never);
    const sent = await rt.chat.send(project.id, { message: 'Build the booking app', autonomy: 'approval' }, 'test');
    const held = await settled(rt, () => rt.chat.tasks.list(sent.conversation.id)[0], 'awaiting_unblock');
    rt.chat.tasks.update(held.id, { autonomy: 'autonomous' }, 'test');
    rt.chat.recover();
    await rt.chat.idle();
    await rt.chat.supervise();
    const resumed = await settled(rt, () => rt.chat.tasks.get(held.id), 'running');
    expect(resumed.question).toBeNull();
    expect(resumed.workItemIds).toHaveLength(1);
    expect(rt.moodboard.snapshot(project.id).design).toBeNull();
  });

  it('lets an autonomous lead carry a reversible design through implementation without an unsolicited owner decision', async () => {
    const { rt, project } = await setup('create');
    vi.spyOn(rt.orchestrator, 'startOrQueue').mockResolvedValue(undefined as never);
    const sent = await rt.chat.send(project.id, { message: 'Build the booking app', autonomy: 'autonomous' }, 'test');
    const task = await settled(rt, () => rt.chat.tasks.list(sent.conversation.id)[0], 'running');
    expect(task.question).toBeNull();
    expect(task.workItemIds).toHaveLength(1);
    expect(rt.chat.tasks.listProject(project.id).filter(other => other.settings.designDirections)).toEqual([]);
    expect(rt.moodboard.snapshot(project.id).design).toBeNull();
  });

  it.each(['asked', 'money'])('keeps the actual %s decision instead of replacing it with a design-choice stop', async blockingField => {
    const { rt, project } = await setup('create', { blockingQuestion: 'Which of these proposed options should the team use?', blockingField });
    const sent = await rt.chat.send(project.id, { message: 'Build the booking app', autonomy: 'autonomous' }, 'test');
    const task = await settled(rt, () => rt.chat.tasks.list(sent.conversation.id)[0], 'awaiting_start');
    expect(task.question).toMatchObject({ kind: 'start', text: 'Which of these proposed options should the team use?' });
    expect(task.spec?.blockingField).toBe(blockingField);
    expect(rt.chat.tasks.listProject(project.id).filter(other => other.settings.designDirections)).toEqual([]);
  });

  it('holds screen building of a product without a chosen look and starts the design directions', async () => {
    const { rt, project, prompts } = await setup('create');
    const sent = await rt.chat.send(project.id, { message: 'Build the booking app', autonomy: 'approval' }, 'test');
    const held = await settled(rt, () => rt.chat.tasks.list(sent.conversation.id)[0], 'awaiting_unblock');
    expect(held.question).toMatchObject({ kind: 'unblock', machineReason: { kind: 'design_choice' }, resumePlanning: 'specifying' });
    expect(held.workItemIds).toEqual([]);
    const directions = await settled(rt, () => rt.chat.tasks.listProject(project.id).find((task) => task.settings.designDirections), 'awaiting_start');
    expect(directions.workItemIds).toHaveLength(1);
    expect(prompts.some((prompt) => prompt.includes('DESIGN DIRECTIONS'))).toBe(true);

    // The person accepts a design: the held work plans again, now following it.
    rt.moodboard.saveDesign(project.id, { content: '# Look\nCalm teal, rounded cards.', expectedVersion: 0, requestId: 'chosen', reason: 'Chosen direction' }, 'test', true);
    const resumed = await settled(rt, () => rt.chat.tasks.get(held.id), 'awaiting_start');
    expect(resumed.workItemIds).toHaveLength(1);
    expect(rt.chat.tasks.listProject(project.id).filter((task) => task.settings.designDirections)).toHaveLength(1);
  });

  it('holds without a second directions task while proposals wait for the person', async () => {
    const { rt, project } = await setup('create');
    rt.moodboard.saveDesign(project.id, { content: '# Direction A', expectedVersion: 0, requestId: 'a', reason: 'Direction A' }, 'agent:designer', false);
    const sent = await rt.chat.send(project.id, { message: 'Build the booking app', autonomy: 'approval' }, 'test');
    await settled(rt, () => rt.chat.tasks.list(sent.conversation.id)[0], 'awaiting_unblock');
    expect(rt.chat.tasks.listProject(project.id).filter((task) => task.settings.designDirections)).toEqual([]);
  });

  // 2026-12-19: ten tasks in a row "followed" the bare default styling of a first version nobody had designed.
  it('tells the planner whether the look was ever chosen', async () => {
    const { rt, project, prompts } = await setup('follow');
    vi.spyOn(rt.orchestrator, 'startOrQueue').mockResolvedValue(undefined as never);
    await rt.chat.send(project.id, { message: 'Rework the vaccination calendar page' }, 'test');
    await vi.waitFor(() => expect(prompts.length).toBeGreaterThan(0));
    expect(prompts[0]).toContain('This project has no accepted design.md');
    await rt.chat.idle();

    const snapshot = rt.moodboard.snapshot(project.id);
    vi.spyOn(rt.moodboard, 'snapshot').mockReturnValue({ ...snapshot, design: { id: 'd1' } as never });
    prompts.length = 0;
    await rt.chat.send(project.id, { message: 'Rework the owner profile page' }, 'test');
    await vi.waitFor(() => expect(prompts.length).toBeGreaterThan(0));
    expect(prompts[0]).not.toContain('This project has no accepted design.md');
  });

  it.each(['follow', 'none'])('does not hold %s work', async (visualDesign) => {
    const { rt, project } = await setup(visualDesign);
    const sent = await rt.chat.send(project.id, { message: 'Add the booking API', autonomy: 'approval' }, 'test');
    const task = await settled(rt, () => rt.chat.tasks.list(sent.conversation.id)[0], 'awaiting_start');
    expect(task.workItemIds).toHaveLength(1);
    expect(rt.chat.tasks.listProject(project.id).filter((t) => t.settings.designDirections)).toEqual([]);
  });
});
