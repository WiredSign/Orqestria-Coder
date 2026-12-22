import { afterEach, describe, expect, it } from 'vitest';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir, cleanup } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

async function setup() {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, { skillHomeDir: `${dir}/skill-home` });
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
  const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 't');
  const maya = rt.agents.create({ name: 'Maya', role: 'Reviewer', provider: 'codex' }, 't');
  return { rt, project, leo, maya };
}

describe('Skill editor semantics (ContentTrail "Assigned AI agents" and "Active")', () => {
  it('limits a skill to its assigned agents and opens it to everyone again when none are left', async () => {
    const { rt, project, leo, maya } = await setup();
    const skill = rt.skills.create({ name: 'api-design', description: 'REST endpoint naming rules for the API', body: '# API design\n\nUse nouns.', agentIds: [leo.id], projectId: project.id }, 'u');
    expect(skill).toMatchObject({ agentScope: 'assigned', usable: true });
    const pick = (agentId: string) => rt.skills.select({ agentId, phase: 'implementation', projectId: project.id, skillIds: [skill.id] }).selected.map((s) => s.name);
    expect(pick(leo.id)).toEqual(['api-design']);
    expect(pick(maya.id)).toEqual([]);

    rt.skills.update(skill.id, { agentIds: [maya.id] }, 'u');
    expect(pick(leo.id)).toEqual([]);
    expect(pick(maya.id)).toEqual(['api-design']);
    expect(rt.skills.assignments({ skillId: skill.id }).map((a) => [a.agentId, a.mode])).toEqual([[maya.id, 'dynamic']]);

    rt.skills.update(skill.id, { agentIds: [] }, 'u');
    expect(rt.skills.get(skill.id).agentScope).toBe('all');
    expect(pick(leo.id)).toEqual(['api-design']);
    expect(pick(maya.id)).toEqual(['api-design']);
  });

  it('keeps phase and project rules, lifts a disabled agent rule when the agent is assigned', async () => {
    const { rt, project, leo, maya } = await setup();
    const skill = rt.skills.create({ name: 'api-design', description: 'REST endpoint naming rules for the API', body: 'x', projectId: project.id }, 'u');
    rt.skills.assign({ skillId: skill.id, phase: 'implementation', mode: 'mandatory' }, 'u');
    rt.skills.assign({ skillId: skill.id, agentId: leo.id, mode: 'disabled' }, 'u');
    rt.skills.setAgents(skill.id, [leo.id], 'u');
    const rules = rt.skills.assignments({ skillId: skill.id }).map((a) => [a.agentId, a.phase, a.mode]);
    expect(rules).toContainEqual([null, 'implementation', 'mandatory']);
    expect(rules).toContainEqual([leo.id, null, 'dynamic']);
    const sel = rt.skills.select({ agentId: leo.id, phase: 'implementation', projectId: project.id });
    expect(sel.selected.map((s) => [s.name, s.mode])).toEqual([['api-design', 'mandatory']]);
    expect(rt.skills.select({ agentId: maya.id, phase: 'implementation', projectId: project.id }).selected).toEqual([]);
    expect(() => rt.skills.setAgents(skill.id, ['no-such-agent'], 'u')).toThrow(/Agent not found/);
  });

  it('turns a skill off and on: manual skills come back trusted, imported ones go back to review', async () => {
    const { rt, project, leo } = await setup();
    const manual = rt.skills.create({ name: 'api-design', description: 'REST endpoint naming rules for the API', body: 'x', active: false }, 'u');
    expect(manual.trust).toBe('blocked');
    expect(rt.skills.select({ agentId: leo.id, phase: 'implementation', projectId: project.id }).selected).toEqual([]);
    expect(rt.skills.update(manual.id, { active: true }, 'u')).toMatchObject({ trust: 'trusted', usable: true });

    const imported = rt.skills.importSkill({ content: '---\nname: release-notes\ndescription: Release notes\n---\nBody' }, 'u');
    rt.skills.setTrust(imported.id, 'trusted', 'u');
    rt.skills.update(imported.id, { active: false }, 'u');
    expect(rt.skills.update(imported.id, { active: true }, 'u')).toMatchObject({ trust: 'untrusted', usable: false });
  });

  it('lets assignment and the switch change on a discovered skill, but not its file content', async () => {
    const { rt, leo } = await setup();
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(`${dir}/skill-home/.claude/skills/triage`, { recursive: true });
    writeFileSync(`${dir}/skill-home/.claude/skills/triage/SKILL.md`, '---\nname: triage\ndescription: Triage errors\n---\nSteps');
    await rt.skills.discover('t');
    const found = rt.skills.list().find((s) => s.name === 'triage')!;
    const same = rt.skills.get(found.id);
    expect(rt.skills.update(found.id, { name: same.name, description: same.description, body: same.body, agentIds: [leo.id], active: false }, 'u'))
      .toMatchObject({ agentScope: 'assigned', trust: 'blocked' });
    expect(() => rt.skills.update(found.id, { body: 'changed' }, 'u')).toThrow(/read-only/);
  });
});
