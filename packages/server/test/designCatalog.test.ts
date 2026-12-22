import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_TEAM, seedDefaultMember } from '../src/defaultTeam.ts';
import { DESIGN_SKILL_NAMES, DESIGN_SKILL_RULES } from '../src/designSkills.ts';
import { buildBuiltinCatalog } from '../src/catalog/curated.ts';
import { builtinAvatar, verifiedBuiltinEntities } from '../src/catalog/builtins.ts';
import type { Bundle } from '../src/catalog/bundle.ts';
import { layout } from '../src/layout.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRuntime, scratchDir } from './helpers.ts';

const packages = buildBuiltinCatalog();
const runtimes: Runtime[] = [];
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); });
function runtime(): Runtime {
  const dir = scratchDir();
  const rt = makeRuntime(dir, { dbPath: ':memory:' }, { builtinSkillDir: layout.builtinSkillDir, skillHomeDir: join(dir, 'isolated-person') });
  runtimes.push(rt);
  return rt;
}
function bundle(kind: 'agent' | 'skill', key: string): Bundle {
  return structuredClone(packages.find(({ bundle }) => bundle.package.id === `orqestria-${kind}-${key}`)!.bundle);
}
// Exercise import restrictions independently of the export regression.
function restricted(kind: 'agent' | 'skill', key: string): Bundle {
  const result = bundle(kind, key);
  for (const skill of result.entities.skills)
    if (DESIGN_SKILL_NAMES.some((name) => name === skill.name)) skill.agentScope = 'assigned';
  return result;
}
const install = async (rt: Runtime, bundle: Bundle) => rt.catalog.install({ previewId: (await rt.catalog.preview({ bundle })).previewId, confirm: true }, 'test');
const phaseRules = (rt: Runtime, agentId: string, skillId: string) => rt.skills.assignments({ agentId })
  .filter((rule) => rule.skillId === skillId).map(({ phase, mode }) => ({ phase, mode })).sort((a, b) => String(a.phase).localeCompare(String(b.phase)));

describe('design skills in portable catalog packages', () => {
  it('exports both standalone skills and all eight agent dependencies with assigned-only scope', () => {
    for (const name of DESIGN_SKILL_NAMES) {
      expect(bundle('skill', name).entities.skills[0]).toMatchObject({ name, agentScope: 'assigned' });
      for (const agentName of Object.keys(DESIGN_SKILL_RULES)) {
        const dependency = bundle('agent', agentName.toLowerCase()).entities.skills.find((skill) => skill.name === name);
        if (DESIGN_SKILL_RULES[agentName]!.some((rule) => rule.name === name)) expect(dependency).toMatchObject({ agentScope: 'assigned' });
      }
    }
  });

  it('does not verify a design builtin whose assigned-only scope was removed', () => {
    const candidate = restricted('agent', 'aria');
    const skill = candidate.entities.skills.find((skill) => skill.name === 'design-handoff')!;
    delete skill.agentScope;
    const verified = verifiedBuiltinEntities(candidate);
    expect(verified.has(skill.id)).toBe(false);
    expect(verified.has('agent-aria')).toBe(false);
  });

  it('imports the eight agents sequentially, restores mixed phase modes, and preserves trust and edited rules', async () => {
    const rt = runtime();
    const first = await install(rt, restricted('agent', 'aria'));
    const handoffId = first.mappedIds.skills['skill-design-handoff']!;
    expect(phaseRules(rt, first.root, handoffId)).toEqual([
      { phase: 'design', mode: 'mandatory' }, { phase: 'fix', mode: 'dynamic' },
      { phase: 'fix_plan', mode: 'mandatory' }, { phase: 'implementation', mode: 'dynamic' },
      { phase: 'implementation_plan', mode: 'mandatory' },
    ]);
    rt.skills.assign({ skillId: handoffId, agentId: first.root, phase: 'design', mode: 'disabled' }, 'person');
    rt.skills.setTrust(handoffId, 'blocked', 'person');
    const edited = phaseRules(rt, first.root, handoffId);
    for (const name of Object.keys(DESIGN_SKILL_RULES).filter((name) => name !== 'Aria')) {
      const receipt = await install(rt, restricted('agent', name.toLowerCase()));
      for (const rule of DESIGN_SKILL_RULES[name]!) {
        const skillId = receipt.mappedIds.skills[`skill-${rule.name}`]!;
        expect(rt.skills.get(skillId)).toMatchObject({ agentScope: 'assigned', trust: rule.name === 'design-handoff' ? 'blocked' : 'untrusted' });
        expect(phaseRules(rt, receipt.root, skillId)).toEqual(rule.phases!.map((phase) => ({ phase, mode: rule.mode })).sort((a, b) => a.phase.localeCompare(b.phase)));
      }
      expect(receipt.mappedIds.skills['skill-design-handoff']).toBe(handoffId);
    }
    expect(rt.agents.list()).toHaveLength(8);
    expect(phaseRules(rt, first.root, handoffId)).toEqual(edited);
  }, 30_000);

  it('allows standalone installation with existing legitimate shared owners without changing assignments', async () => {
    const rt = runtime();
    await rt.skills.discover('test');
    for (const name of Object.keys(DESIGN_SKILL_RULES)) seedDefaultMember(rt, DEFAULT_TEAM.find((member) => member.name === name)!, 'test');
    const before = rt.skills.assignments({});
    for (const name of DESIGN_SKILL_NAMES) {
      const id = rt.skills.builtinIdByName(name)!;
      const trust = rt.skills.get(id).trust;
      expect((await install(rt, restricted('skill', name))).root).toBe(id);
      expect(rt.skills.get(id)).toMatchObject({ agentScope: 'assigned', trust });
    }
    expect(rt.skills.assignments({})).toEqual(before);
  }, 30_000);

  it('rejects unrelated same-name owners and preserves a person’s explicit sharing choice', async () => {
    const rt = runtime();
    const first = await install(rt, restricted('skill', 'design-handoff'));
    const impostor = rt.agents.create({ name: 'Aria', role: 'Unrelated custom agent', provider: 'codex' }, 'person');
    rt.skills.assign({ skillId: first.root, agentId: impostor.id, phase: 'design', mode: 'dynamic' }, 'person');
    const before = rt.skills.assignments({ agentId: impostor.id });
    await expect(install(rt, restricted('agent', 'clara'))).rejects.toMatchObject({ code: 'conflict' });
    expect(rt.skills.assignments({ agentId: impostor.id })).toEqual(before);
    rt.skills.setAgents(first.root, [], 'person');
    await expect(install(rt, restricted('agent', 'clara'))).rejects.toMatchObject({ code: 'conflict' });
    expect(rt.skills.get(first.root).agentScope).toBe('all');
    expect(rt.agents.list()).toHaveLength(1);
  });

  it('retains the package-local owner fence for unverified skills with the same design name', async () => {
    const rt = runtime();
    const custom = restricted('skill', 'design-handoff');
    custom.package.id = 'private-design-skill';
    custom.entities.skills[0]!.origin = 'private-design-skill';
    const first = await install(rt, custom);
    const outsider = rt.agents.create({ name: 'Aria', role: 'Custom owner', provider: 'codex' }, 'person');
    rt.skills.assign({ skillId: first.root, agentId: outsider.id, mode: 'dynamic' }, 'person');
    const agentPackage = structuredClone(custom);
    agentPackage.package = { ...agentPackage.package, id: 'private-design-agent', kind: 'agent', root: 'custom-agent' };
    const { avatar, blobs } = builtinAvatar(DEFAULT_TEAM.find((member) => member.name === 'Aria')!);
    Object.assign(agentPackage.blobs, blobs);
    agentPackage.entities.agents.push({ id: 'custom-agent', origin: 'private-design-agent', version: '1.0.0',
      profile: { ...bundle('agent', 'aria').entities.agents[0]!.profile, name: 'Custom consumer' }, avatar,
      skills: [{ skillId: custom.entities.skills[0]!.id, mode: 'dynamic' }] });
    await expect(install(rt, agentPackage)).rejects.toMatchObject({ code: 'conflict' });
    expect(rt.agents.list()).toHaveLength(1);
    expect(rt.skills.get(first.root)).toMatchObject({ agentScope: 'assigned', trust: 'untrusted' });
  });

  it('does not lend builtin shared-owner access to a custom package that embeds an exact builtin skill', async () => {
    const rt = runtime();
    const aria = await install(rt, restricted('agent', 'aria'));
    const custom = restricted('skill', 'design-handoff');
    custom.package = { ...custom.package, id: 'custom-design-consumer', kind: 'agent', root: 'custom-agent' };
    const { avatar, blobs } = builtinAvatar(DEFAULT_TEAM.find((member) => member.name === 'Aria')!);
    Object.assign(custom.blobs, blobs);
    custom.entities.agents.push({ id: 'custom-agent', origin: 'custom-design-consumer', version: '1.0.0',
      profile: { ...bundle('agent', 'aria').entities.agents[0]!.profile, name: 'Custom consumer' }, avatar,
      skills: [{ skillId: 'skill-design-handoff', mode: 'dynamic' }] });
    const before = rt.skills.assignments({ agentId: aria.root });
    await expect(install(rt, custom)).rejects.toMatchObject({ code: 'conflict' });
    expect(rt.agents.list()).toHaveLength(1);
    expect(rt.skills.assignments({ agentId: aria.root })).toEqual(before);
    custom.entities.agents[0]!.origin = 'orqestria-builtin-agent-aria';
    await expect(rt.catalog.preview({ bundle: custom })).rejects.toMatchObject({ code: 'validation_error' });
  });
});
