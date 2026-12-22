import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TEAM, seedDefaultMember } from '../src/defaultTeam.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { BuiltinInventory } from '../src/catalog/builtins.ts';
import { ensureFoundationExperts } from '../src/catalog/foundationExperts.ts';
import type { Runtime } from '../src/runtime.ts';
import { createFirstProject } from '../src/setupProject.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

vi.hoisted(() => { process.env.GIT_CEILING_DIRECTORIES = new URL('../../../.scratch', import.meta.url).pathname; });
const runtimes: Runtime[] = [];
// Retain fixture databases for recovery; the project data must not be deleted by test cleanup.
afterEach(async () => { for (const runtime of runtimes.splice(0)) { await runtime.chat.idle(); runtime.close(); } });
async function setup(script?: ScriptFn) {
  const dir = scratchDir(), backend = new ScriptedBackend({ script: script ?? (() => ({ answer: 'Understood.\n```orqestria-foundation\n{"review":false,"question":""}\n```' })) });
  const runtime = makeRuntime(dir, {}, { backend, foundationProtocol: 'script', builtinSkillDir: new URL('../skills', import.meta.url).pathname, skillHomeDir: join(dir, 'skills') });
  runtimes.push(runtime);
  vi.spyOn(runtime.mcp, 'forDecision').mockResolvedValue({ allow: [] });
  await runtime.skills.discover('test');
  const context = { projects: runtime.projects, agents: runtime.agents, skills: runtime.skills, knowledge: runtime.knowledge,
    db: runtime.db, workflows: runtime.workflows, forbiddenRoots: runtime.config.forbiddenRoots, home: dir,
    dataDir: runtime.config.home, worktreeRoot: runtime.config.worktreeRoot };
  return { dir, runtime, backend, context };
}
function experts(runtime: Runtime) {
  const inventory = new BuiltinInventory(runtime, []);
  return ['bram', 'yara'].map((name) => inventory.local(inventory.byId.get(`agent-${name}`)!));
}

describe('foundation experts in the project lifecycle', () => {
  it.each(['auto', 'manual'] as const)('keeps the full initial roster and expert union through first setup in %s mode', async (mode) => {
    const { runtime, dir } = await setup();
    const created = await runtime.setup.createProject({ mode: 'new', name: 'First project', location: join(dir, 'projects'),
      ...(mode === 'manual' ? { agentIds: ['Leo'] } : {}) }, 'owner');
    expect(experts(runtime).every(Boolean)).toBe(true);
    await runtime.setup.complete('owner');
    expect(runtime.agents.list()).toHaveLength(DEFAULT_TEAM.length);
    const selected = runtime.agents.listForProject(created.project.id).map((agent) => agent.name);
    expect(selected).toEqual(expect.arrayContaining(['Bram', 'Yara']));
    if (mode === 'manual') expect(selected.sort()).toEqual(['Bram', 'Leo', 'Yara']);
  }); // Use the shared durable-SQLite harness budget; product deadlines are unchanged.

  it('rolls back a failed specialist install and keeps repeated global ensures profile- and skill-stable', async () => {
    const { runtime } = await setup();
    const assignment = vi.spyOn(runtime.skills, 'assign').mockImplementationOnce(() => { throw new Error('fixture assignment failure'); });
    expect(() => ensureFoundationExperts(runtime, 'owner')).toThrow('fixture assignment failure');
    assignment.mockRestore();
    expect(runtime.agents.list()).toEqual([]);
    const installed = ensureFoundationExperts(runtime, 'owner');
    const rules = runtime.skills.assignments();
    expect(ensureFoundationExperts(runtime, 'owner')).toEqual(installed);
    expect(runtime.skills.assignments()).toEqual(rules);
    expect(runtime.agents.list()).toHaveLength(2);
  });

  it('adds the exact built-in experts alongside manual picks, preserving renamed disabled members and unrelated name collisions', async () => {
    const { runtime, context, dir } = await setup();
    const custom = runtime.agents.create({ name: 'Bram', role: 'My unrelated assistant', provider: 'codex' }, 'owner');
    const yara = seedDefaultMember(runtime, DEFAULT_TEAM.find((member) => member.name === 'Yara')!, 'test');
    runtime.agents.update(yara.id, { name: 'My adoption reviewer', active: false, persona: { expertise: 'My custom rules' } }, 'owner');
    const preserved = runtime.agents.get(yara.id);
    const created = await createFirstProject({ mode: 'new', name: 'CRM', location: join(dir, 'projects'), description: 'Track customers and quotes.', agentIds: [custom.id] }, context, 'owner');
    const [bramId, yaraId] = experts(runtime);
    expect(bramId).toBeTruthy();
    expect(bramId).not.toBe(custom.id);
    expect(yaraId).toBe(yara.id);
    expect(runtime.agents.get(yara.id)).toEqual(preserved);
    expect(runtime.agents.inactiveInProject(created.project.id)).not.toContain(bramId);
    expect(runtime.agents.inactiveInProject(created.project.id)).not.toContain(yara.id);
    expect(runtime.agents.listForProject(created.project.id).map((agent) => agent.id)).toEqual(expect.arrayContaining([custom.id, bramId]));
    expect(runtime.skills.assignments({ agentId: bramId! }).length).toBeGreaterThan(0);
  });

  it('makes the first project discussion consult both specialists through a read-only round and return an actionable recommendation', async () => {
    const { runtime, backend, dir, context } = await setup((request) => {
      if (request.agent.name !== 'Cortex') return { answer: `${request.agent.name}: compare business fit, license and update costs.` };
      if (request.prompt.includes('YOUR DRAFT')) return { answer: '[Kanboard](#/catalog?repository=kanboard) fits a small task board; Bram and Yara reviewed the fit and adoption limits.' };
      if (request.prompt.includes('FOUNDATION ADVICE')) return { answer: 'I will compare suitable foundations.\n```orqestria-foundation\n{"review":true,"intent":"none","question":"Which repository and team fit this business goal, and what adoption limits matter?"}\n```' };
      return { answer: 'No specialists available.' };
    });
    const description = 'Our repair shop needs a shared task board for servicing espresso machines.';
    const { project } = await createFirstProject({ mode: 'new', name: 'Task board', description, location: join(dir, 'projects') }, context, 'owner');
    const sent = await runtime.chat.send(project.id, { message: 'I want a simple task board for my business. Recommend a project foundation.' }, 'owner');
    await runtime.chat.idle();
    expect(backend.calls.map((call) => call.agent.name)).toEqual(['Cortex', 'Bram', 'Yara', 'Cortex']);
    expect(backend.calls.every((call) => call.mode === 'read_only')).toBe(true);
    expect(backend.calls[0]!.webSearch).toBe(true);
    expect(backend.calls.slice(1).every((call) => call.mcp?.allow?.length === 0 && call.webSearch === true)).toBe(true);
    expect(backend.calls.every((call) => call.prompt.includes('TRUSTED FOUNDATION CATALOG'))).toBe(true);
    expect(backend.calls.every((call) => call.prompt.includes(description))).toBe(true);
    expect(backend.calls[0]!.prompt).toContain('#/catalog?repository=<slug>');
    expect(backend.calls[0]!.prompt).toContain('Do not clone');
    expect(runtime.chat.messages(sent.conversation.id).at(-1)!.content).toContain('#/catalog?repository=kanboard');
    expect(runtime.chat.messages(sent.conversation.id).every(message => !message.content.includes('orqestria-foundation'))).toBe(true);
    expect(runtime.workItems.list(project.id)).toEqual([]);
  });

  it('validates before installing and never reactivates a later project-level opt-out on another message or conversation', async () => {
    const { runtime, backend, dir } = await setup();
    const project = await runtime.projects.register({ repoPath: await makeRepo(dir) }, 'owner');
    await expect(runtime.chat.send(project.id, { message: ' ' }, 'owner')).rejects.toThrow();
    await expect(runtime.chat.send(project.id, { message: 'Invalid configuration', model: 'astra' }, 'owner')).rejects.toThrow();
    expect(runtime.agents.list()).toEqual([]);
    const first = await runtime.chat.send(project.id, { message: 'Plan my new business app.' }, 'owner');
    await runtime.chat.idle();
    const [bramId, yaraId] = experts(runtime);
    expect(bramId).toBeTruthy(); expect(yaraId).toBeTruthy();
    runtime.projects.update(project.id, { settings: { ...runtime.projects.get(project.id).settings, inactiveAgentIds: [yaraId] } }, 'owner');
    const before = runtime.agents.list();
    await runtime.chat.send(project.id, { conversationId: first.conversation.id, message: 'Continue.' }, 'owner');
    await runtime.chat.idle();
    await runtime.chat.send(project.id, { message: 'Another conversation.' }, 'owner');
    await runtime.chat.idle();
    expect(runtime.agents.list()).toEqual(before);
    expect(runtime.agents.inactiveInProject(project.id)).toContain(yaraId);
    expect(backend.calls.at(-1)!.prompt).toContain('Available foundation specialists: ["Bram"]');
    expect(backend.calls.at(-1)!.prompt).toContain('Unavailable specialists: ["Yara"]');
    runtime.workItems.create({ projectId: project.id, type: 'task', title: 'Implement the accepted plan' }, 'owner');
    await runtime.chat.send(project.id, { message: 'What is next?' }, 'owner');
    await runtime.chat.idle();
    expect(backend.calls.at(-1)!.prompt).not.toContain('FOUNDATION ADVICE');
  });

  it('brings the experts into the project whose discussion made them, not into the projects that already exist', async () => {
    const { runtime, dir } = await setup();
    const earlier = await runtime.projects.register({ repoPath: await makeRepo(dir, 'earlier') }, 'owner');
    const project = await runtime.projects.register({ repoPath: await makeRepo(dir) }, 'owner');
    await runtime.chat.send(project.id, { message: 'Plan my new business app.' }, 'owner');
    await runtime.chat.idle();
    const ids = experts(runtime).filter((id): id is string => Boolean(id));
    expect(ids).toHaveLength(2);
    const activeIn = (projectId: string) => runtime.agents.listForProject(projectId).map((agent) => agent.id);
    for (const id of ids) {
      expect(activeIn(project.id)).toContain(id);
      expect(activeIn(earlier.id)).not.toContain(id);
    }
    expect(runtime.agents.staffInProject(earlier.id, ids, 'agent:lead').keptOff).toEqual([]);
  });

  it('still consults the experts when the business goal follows an initial greeting', async () => {
    const { runtime, backend, dir } = await setup((request) => {
      if (request.agent.name !== 'Cortex') return { answer: 'A targeted review of the goal and repository constraints.' };
      if (request.prompt.includes('YOUR DRAFT')) return { answer: 'Use the recommended foundation with the matching team.' };
      if (request.prompt.includes('FOUNDATION ADVICE') && request.prompt.includes('Build a repair booking portal')) {
        return { answer: 'Checking the foundation.\n```orqestria-foundation\n{"review":true,"intent":"none","question":"What can we adapt for the booking portal, and what adoption obstacles matter?"}\n```' };
      }
      return { answer: 'Hello.\n```orqestria-foundation\n{"review":false,"question":""}\n```' };
    });
    const project = await runtime.projects.register({ repoPath: await makeRepo(dir) }, 'owner');
    const first = await runtime.chat.send(project.id, { message: 'Hello.' }, 'owner');
    await runtime.chat.idle();
    const before = runtime.agents.list();
    await runtime.chat.send(project.id, { conversationId: first.conversation.id, message: 'Build a repair booking portal for my shop.' }, 'owner');
    await runtime.chat.idle();
    expect(backend.calls.map((call) => call.agent.name)).toEqual(['Cortex', 'Cortex', 'Bram', 'Yara', 'Cortex']);
    expect(runtime.agents.list()).toEqual(before);
  });
});
