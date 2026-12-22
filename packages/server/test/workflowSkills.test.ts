import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { BUILTIN_SKILL_DIR } from '../src/skills.ts';
import type { StepSettings } from '../src/workflow/steps.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const writer: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), 'x\n');
  return { answer: `# ${req.phase} document\n\nContent for ${req.phase}.` };
};

const STEP = 'set on this step in the workflow';

async function setup(options: { builtin?: boolean } = {}) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script: writer });
  const rt = makeRuntime(dir, {}, {
    backend,
    skillHomeDir: join(dir, 'skill-home'),
    cooldownMs: 60_000,
    ...(options.builtin ? { builtinSkillDir: BUILTIN_SKILL_DIR } : {}),
  });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
  const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 't');
  const maya = rt.agents.create({ name: 'Maya', role: 'Code reviewer', provider: 'codex' }, 't');
  rt.agents.create({ name: 'Nova', role: 'QA reviewer', provider: 'antigravity' }, 't');
  if (options.builtin) await rt.skills.discover('t');
  return { rt, project, leo, maya };
}

/** Saves the built-in `small` with `change` applied to the steps it names. */
function editSmall(rt: Runtime, change: Partial<Record<StepSettings['type'], Partial<StepSettings>>>) {
  const current = rt.workflows.get('small');
  const steps = current.steps.map((s) => (change[s.type] ? { ...s, ...change[s.type] } : s));
  return rt.workflows.save('small', { ...current, steps }, current.version, 'u');
}

type Summary = { selected: Array<{ skillId: string; name: string; reason: string }>; skipped: Array<{ skillId: string; name: string; reason: string }> };

/** Runs a subtask through `small` and returns what each agent was given, per phase. */
async function runSmall(rt: Runtime, projectId: string, title = 'Add a health check', skillIds?: string[]) {
  const item = rt.workItems.create({ projectId, type: 'subtask', title, acceptance: ['GET /health returns 200'], runPolicy: { skillIds } }, 'u');
  await rt.orchestrator.start(item.id, 'u');
  await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('done');
  const run = rt.orchestrator.latestRun(item.id)!;
  const attempts = rt.orchestrator.attempts(run.id);
  const skillsOf = (phase: string): Record<string, Summary> => (attempts.find((a) => a.phase === phase)!.selection.skills ?? {}) as Record<string, Summary>;
  return { item, run, attempts, skillsOf, leadOf: (phase: string) => attempts.find((a) => a.phase === phase)!.leadAgentId! };
}

describe('Skills on a workflow step', () => {
  it('keeps an explicitly requested skill visible with a long generic workflow goal', async () => {
    const { rt, project } = await setup();
    const skill = rt.skills.create({ name: 'primary-evidence', description: 'Research sources', body: 'Read the primary sources.', projectId: project.id }, 'u');
    editSmall(rt, { implementation: { goal: Array.from({ length: 90 }, (_, i) => `workflowword${i}`).join(' ') } });
    const { skillsOf, leadOf } = await runSmall(rt, project.id, 'Research sources for the import schema', [skill.id]);
    expect(skillsOf('implementation')[leadOf('implementation')]!.selected.map((s) => s.skillId)).toContain(skill.id);
  });

  it('includes a step skill for that step only', async () => {
    const { rt, project } = await setup();
    const skill = rt.skills.create({ name: 'house-style', description: 'zzz', body: 'Use our house style.', projectId: project.id }, 'u');
    const workflow = editSmall(rt, { implementation: { skillIds: [skill.id] } });
    // This test needs a second agent step to verify that the skill does not leak.
    rt.workflows.save('small', { ...workflow, steps: [...workflow.steps, { type: 'documentation' }] }, workflow.version, 'u');

    const { skillsOf, leadOf } = await runSmall(rt, project.id);

    const implementation = skillsOf('implementation');
    expect(implementation[leadOf('implementation')]!.selected).toEqual([expect.objectContaining({ skillId: skill.id, name: 'house-style', mode: 'pinned', reason: STEP })]);
    // The reviewers of the step get it too, as they do for a pin.
    expect(Object.values(implementation).length).toBeGreaterThan(1);
    for (const summary of Object.values(implementation)) expect(summary.selected.map((s) => s.skillId)).toEqual([skill.id]);
    for (const summary of Object.values(skillsOf('documentation'))) expect(summary.selected.map((s) => s.skillId)).not.toContain(skill.id);
    for (const summary of Object.values(skillsOf('testing'))) expect(summary.selected.map((s) => s.skillId)).not.toContain(skill.id);
  });

  it('skips a step skill that is untrusted or off in the project, and the step still runs', async () => {
    const { rt, project } = await setup();
    const untrusted = rt.skills.importSkill({ content: '---\nname: imported-one\n---\nBody', projectId: project.id }, 'u');
    const off = rt.skills.create({ name: 'switched-off', description: 'zzz', body: 'x', projectId: project.id }, 'u');
    rt.skills.deactivate(project.id, off.id, 'u');
    editSmall(rt, { implementation: { skillIds: [untrusted.id, off.id] } });

    const { skillsOf, leadOf } = await runSmall(rt, project.id);

    const lead = skillsOf('implementation')[leadOf('implementation')]!;
    expect(lead.selected).toEqual([]);
    expect(lead.skipped).toEqual(expect.arrayContaining([
      { skillId: untrusted.id, name: 'imported-one', reason: `${STEP}, but not trusted in its current version` },
      { skillId: off.id, name: 'switched-off', reason: `${STEP}, but off in this project` },
    ]));
    expect(lead.skipped).toHaveLength(2);
  });

  it('pins testing-discipline when TDD is on, and not when it is off', async () => {
    const { rt, project } = await setup({ builtin: true });
    const testing = rt.skills.builtinIdByName('testing-discipline')!;
    expect(testing).toEqual(expect.any(String));
    // The built-ins turn TDD on for implementation.
    expect(rt.workflows.get('small').steps.find((s) => s.type === 'implementation')).toMatchObject({ tdd: true });

    const on = await runSmall(rt, project.id);
    const lead = on.skillsOf('implementation')[on.leadOf('implementation')]!;
    // The other shipped defaults may match the task by themselves; this one is there because of the step.
    expect(lead.selected).toContainEqual(expect.objectContaining({ skillId: testing, name: 'testing-discipline', mode: 'pinned', reason: STEP }));

    editSmall(rt, { implementation: { tdd: false } });
    const off = await runSmall(rt, project.id, 'Add another health check');
    const without = off.skillsOf('implementation')[off.leadOf('implementation')]!;
    expect(without.selected.map((s) => s.skillId)).not.toContain(testing);
  });
});

describe('Skill selection for a step', () => {
  async function selecting() {
    const ctx = await setup();
    const { rt, project, leo, maya } = ctx;
    const skill = rt.skills.create({ name: 'unrelated-name', description: 'nothing in common', body: 'Step body.', projectId: project.id }, 'u');
    const input = { phase: 'implementation', projectId: project.id };
    return { ...ctx, skill, input, select: (extra: { agentId?: string; pinnedSkillIds?: string[]; stepSkillIds?: string[] }) => rt.skills.select({ ...input, agentId: leo.id, ...extra }), maya };
  }

  it('gives a step skill to the agent like a pin, and nothing without the step', async () => {
    const { skill, select } = await selecting();
    expect(select({}).selected).toEqual([]);
    expect(select({ stepSkillIds: [skill.id] }).selected).toEqual([
      expect.objectContaining({ skillId: skill.id, mode: 'pinned', reason: STEP, body: 'Step body.' }),
    ]);
  });

  it('honors an explicit project switch for both a workflow skill and a work item pin', async () => {
    const { rt, project, skill, select } = await selecting();
    rt.skills.deactivate(project.id, skill.id, 'u');
    const stepOnly = select({ stepSkillIds: [skill.id] });
    expect(stepOnly.selected).toEqual([]);
    expect(stepOnly.skipped).toEqual([{ skillId: skill.id, name: 'unrelated-name', reason: `${STEP}, but off in this project` }]);
    const pinned = select({ pinnedSkillIds: [skill.id], stepSkillIds: [skill.id] });
    expect(pinned.selected).toEqual([]);
    expect(pinned.skipped).toEqual([{ skillId: skill.id, name: 'unrelated-name', reason: 'pinned to this work item, but off in this project' }]);
  });

  it('includes a skill once when the item pins it and the step names it, with the pin’s reason', async () => {
    const { skill, select } = await selecting();
    const both = select({ pinnedSkillIds: [skill.id], stepSkillIds: [skill.id, skill.id] });
    expect(both.selected).toEqual([expect.objectContaining({ skillId: skill.id, mode: 'pinned', reason: 'pinned to this work item' })]);
    expect(both.skipped).toEqual([]);
  });

  it('keeps a disabled rule, an agent limit and a changed skill above a step skill', async () => {
    const { rt, project, skill, select, maya, leo } = await selecting();
    rt.skills.assign({ skillId: skill.id, agentId: maya.id, mode: 'disabled' }, 'u');
    const forMaya = select({ agentId: maya.id, stepSkillIds: [skill.id] });
    expect(forMaya.selected).toEqual([]);
    expect(forMaya.skipped).toEqual([{ skillId: skill.id, name: 'unrelated-name', reason: `${STEP}, but disabled for this agent` }]);

    const limited = rt.skills.create({ name: 'limited', description: '', body: 'x', agentIds: [maya.id], projectId: project.id }, 'u');
    expect(select({ agentId: leo.id, stepSkillIds: [limited.id] }).skipped).toEqual([{ skillId: limited.id, name: 'limited', reason: `${STEP}, but limited to its assigned agents` }]);

    rt.skills.setTrust(skill.id, 'blocked', 'u');
    expect(select({ stepSkillIds: [skill.id] }).skipped).toEqual([{ skillId: skill.id, name: 'unrelated-name', reason: `${STEP}, but blocked or no longer available` }]);
  });

  it('lets a requested teammate skill reach any agent when the work takes skills from the whole team, never a disabled or switched-off one', async () => {
    const { rt, project, maya, leo } = await selecting();
    const limited = rt.skills.create({ name: 'limited', description: '', body: 'Limited body.', agentIds: [maya.id], projectId: project.id }, 'u');
    const input = { phase: 'implementation', projectId: project.id, agentId: leo.id, skillIds: [limited.id] };
    expect(rt.skills.select(input).selected).toEqual([]);
    expect(rt.skills.select({ ...input, anyOwner: true }).selected).toEqual([expect.objectContaining({ skillId: limited.id, mode: 'dynamic', body: 'Limited body.' })]);
    // Only what the work asked for: an unrequested teammate skill stays with its teammate.
    expect(rt.skills.select({ ...input, skillIds: [], anyOwner: true }).selected).toEqual([]);
    rt.skills.assign({ skillId: limited.id, agentId: leo.id, mode: 'disabled' }, 'u');
    expect(rt.skills.select({ ...input, anyOwner: true }).selected).toEqual([]);
    const other = rt.skills.create({ name: 'other-limited', description: '', body: 'x', agentIds: [maya.id], projectId: project.id }, 'u');
    rt.skills.deactivate(project.id, other.id, 'u');
    expect(rt.skills.select({ ...input, skillIds: [other.id], anyOwner: true }).selected).toEqual([]);
  });

  it('finds the shipped skill by name, and only a shipped one', async () => {
    const { rt } = await setup({ builtin: true });
    rt.skills.create({ name: 'testing-discipline', description: '', body: 'My own take.' }, 'u');
    rt.skills.create({ name: 'my-own', description: '', body: 'x' }, 'u');
    const shipped = rt.skills.list().find((s) => s.name === 'testing-discipline' && s.origin === 'builtin')!;
    expect(rt.skills.builtinIdByName('testing-discipline')).toBe(shipped.id);
    expect(rt.skills.builtinIdByName('my-own')).toBeNull();
    expect(rt.skills.builtinIdByName('not-a-skill')).toBeNull();
  });

  it('has no shipped skill to find when none are loaded', async () => {
    const { rt } = await setup();
    expect(rt.skills.builtinIdByName('testing-discipline')).toBeNull();
  });
});
