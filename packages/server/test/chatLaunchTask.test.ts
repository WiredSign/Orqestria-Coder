import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend, type ExecutionRequest, type ExecutionResult } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: Array<{ rt: Runtime; dir: string; release: () => void }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { rt, dir, release } of fixtures.splice(0)) {
    rt.chat.stop(); rt.orchestrator.stop(); release();
    await rt.chat.idle(); await rt.orchestrator.waitForIdle(); rt.close(); cleanup(dir);
  }
});

async function fixture(options: { discovery?: boolean } = {}) {
  const dir = scratchDir();
  const held: Array<{ request: ExecutionRequest; resolve: (result: Partial<ExecutionResult>) => void }> = [];
  const backend = new ScriptedBackend({ script: (request) => new Promise((resolve) => { held.push({ request, resolve }); }) });
  const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend, ...(options.discovery ? { discovery: true } : {}) });
  fixtures.push({ rt, dir, release: () => held.forEach((call) => call.resolve({ ok: false, cancelled: true })) });
  vi.spyOn(rt.mcp, 'forDecision').mockResolvedValue({ disable: [] });
  const project = await rt.projects.register({ name: 'Openable fixture', repoPath: await makeRepo(dir) }, 'test');
  const lead = rt.agents.create({ name: 'Orion', role: 'Project lead', provider: 'codex' }, 'test');
  rt.projectLead.update(project.id, { agentId: lead.id, autonomy: 'autonomous', instructions: '', expectedRevision: rt.projectLead.get(project.id).policy.revision }, 'test');
  return { rt, project, lead, held, dir };
}

describe('the task that makes a project openable', () => {
  it('starts one Hub task led by the project lead with its autonomy, and gives the same one while it is open', async () => {
    const { rt, project, lead } = await fixture();
    expect(rt.chat.openLaunchTask(project.id)).toBeNull();
    const first = rt.chat.startLaunchTask(project.id, {}, 'person');
    expect(first.existing).toBe(false);
    const task = rt.chat.tasks.get(first.taskId);
    expect(task).toMatchObject({ projectId: project.id, conversationId: first.conversationId, speakerAgentId: lead.id, autonomy: 'autonomous' });
    expect(task.settings.launchSetup).toBe(true);
    // The opening message is the person's request in their words, not a recipe to save.
    const opening = rt.chat.messages(first.conversationId)[0]!;
    expect(opening).toMatchObject({ role: 'user' });
    expect(opening.content.length).toBeGreaterThan(20);
    expect(rt.chat.openLaunchTask(project.id)).toMatchObject({ taskId: first.taskId, conversationId: first.conversationId });
    const again = rt.chat.startLaunchTask(project.id, {}, 'person');
    expect(again).toMatchObject({ existing: true, taskId: first.taskId });
    // Once it is over, a new one can start.
    rt.chat.cancelTask(first.taskId, 'person');
    expect(rt.chat.openLaunchTask(project.id)).toBeNull();
    expect(rt.chat.startLaunchTask(project.id, {}, 'person').taskId).not.toBe(first.taskId);
  });

  it('carries the failure Open stopped with, for the agent to fix', async () => {
    const { rt, project } = await fixture();
    const started = rt.chat.startLaunchTask(project.id, { failure: 'Step npm-install failed: npm ERR! missing script: dev' }, 'system');
    expect(rt.chat.messages(started.conversationId)[0]!.content).toContain('npm ERR! missing script: dev');
  });

  it('gets to know an existing project: the lead also makes it openable, and Open project finds the same task', async () => {
    const { rt, project, lead } = await fixture();
    const started = rt.chat.startLaunchTask(project.id, {}, 'system', 'discovery');
    const task = rt.chat.tasks.get(started.taskId);
    expect(task).toMatchObject({ speakerAgentId: lead.id, title: 'Get to know the project' });
    expect(task.settings).toMatchObject({ discovery: true, launchSetup: true });
    expect(rt.chat.messages(started.conversationId)[0]!.content).toContain('screenshots');
    expect(rt.chat.startLaunchTask(project.id, {}, 'person')).toMatchObject({ existing: true, taskId: started.taskId });
  });

  it('starts by itself when a folder with its own code is added, and not for one Orqestria made', async () => {
    const { rt, project, dir } = await fixture({ discovery: true });
    expect(rt.chat.openLaunchTask(project.id)).toBeNull();
    const existing = await rt.projects.registerExisting({ name: 'Shop', repoPath: await makeRepo(dir, 'shop') }, 'person');
    const open = rt.chat.openLaunchTask(existing.id)!;
    expect(rt.chat.tasks.get(open.taskId).settings.discovery).toBe(true);
  });

  it('is not started for an archived project', async () => {
    const { rt, project } = await fixture();
    rt.projects.archive(project.id, 'test');
    expect(() => rt.chat.startLaunchTask(project.id, {}, 'person')).toThrow();
  });
});

describe('the specification of a task that makes a project openable', () => {
  it('tells the lead to prove the application preview with the try-out tool; other tasks hear nothing of it', async () => {
    const { specPrompt, HUB_TASK_DEFAULTS } = await import('../src/chatTasks.ts');
    const base = { id: 't', conversationId: 'c', projectId: 'p', speakerAgentId: null, originMessageId: null, title: 'Make the project openable', summary: 's', consult: [], path: null, autonomy: 'autonomous', status: 'specifying', spec: null, workItemIds: [], question: null, error: null, failure: null, dismissed: false, unblock: { items: {}, decided: [] }, roadmapItemId: null, createdAt: '', updatedAt: '' } as never as import('../src/chatTasks.ts').ChatTask;
    const launch = specPrompt({ ...base, settings: { ...HUB_TASK_DEFAULTS, launchSetup: true } }, false, ['Leo'], [], HUB_TASK_DEFAULTS, 4, undefined, { draftGoals: false });
    expect(launch).toContain('try_launch');
    expect(launch).toContain('prepare_environment');
    expect(launch).toContain('run the application preview through try_launch');
    const other = specPrompt({ ...base, settings: { ...HUB_TASK_DEFAULTS } }, false, ['Leo'], [], HUB_TASK_DEFAULTS, 4, undefined, { draftGoals: false });
    expect(other).not.toContain('try_launch');
  });
});
