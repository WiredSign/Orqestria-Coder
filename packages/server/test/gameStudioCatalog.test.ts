import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_TEAM, seedDefaultMember } from '../src/defaultTeam.ts';
import { GAME_STUDIO_SKILL_NAMES, GAME_STUDIO_SKILL_RULES } from '../src/gameStudioSkills.ts';
import { buildBuiltinCatalog } from '../src/catalog/curated.ts';
import { verifiedBuiltinEntities } from '../src/catalog/builtins.ts';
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
function restricted(kind: 'agent' | 'skill', key: string): Bundle {
  const result = bundle(kind, key);
  for (const skill of result.entities.skills)
    if (GAME_STUDIO_SKILL_NAMES.some((name) => name === skill.name)) skill.agentScope = 'assigned';
  return result;
}
const install = async (rt: Runtime, bundle: Bundle) => rt.catalog.install({ previewId: (await rt.catalog.preview({ bundle })).previewId, confirm: true }, 'test');
const phaseRules = (rt: Runtime, agentId: string, skillId: string) => rt.skills.assignments({ agentId })
  .filter((rule) => rule.skillId === skillId).map(({ phase, mode }) => ({ phase, mode })).sort((a, b) => String(a.phase).localeCompare(String(b.phase)));

describe('game studio skills in portable catalog packages', () => {
  it('exports all five standalone skills and all eight game agent dependencies with assigned-only scope', () => {
    for (const name of GAME_STUDIO_SKILL_NAMES) {
      expect(bundle('skill', name).entities.skills[0]).toMatchObject({ name, agentScope: 'assigned' });
      for (const agentName of Object.keys(GAME_STUDIO_SKILL_RULES)) {
        const dependency = bundle('agent', agentName.toLowerCase()).entities.skills.find((skill) => skill.name === name);
        if (GAME_STUDIO_SKILL_RULES[agentName]!.some((rule) => rule.name === name)) expect(dependency).toMatchObject({ agentScope: 'assigned' });
      }
    }
  });

  it('does not verify a game studio builtin whose assigned-only scope was removed', () => {
    const candidate = restricted('agent', 'tessa');
    const skill = candidate.entities.skills.find((skill) => skill.name === 'game-studio-systems-gdd')!;
    delete skill.agentScope;
    const verified = verifiedBuiltinEntities(candidate);
    expect(verified.has(skill.id)).toBe(false);
    expect(verified.has('agent-tessa')).toBe(false);
  });

  it('imports the eight game agents sequentially, restores mixed phase modes, and preserves trust and edited rules', async () => {
    const rt = runtime();
    const first = await install(rt, restricted('agent', 'tessa'));
    const gddId = first.mappedIds.skills['skill-game-studio-systems-gdd']!;
    expect(phaseRules(rt, first.root, gddId)).toEqual([
      { phase: 'design', mode: 'mandatory' },
      { phase: 'documentation', mode: 'dynamic' },
      { phase: 'fix', mode: 'dynamic' },
      { phase: 'fix_plan', mode: 'dynamic' },
      { phase: 'implementation', mode: 'dynamic' },
      { phase: 'implementation_plan', mode: 'dynamic' },
      { phase: 'planning', mode: 'dynamic' },
      { phase: 'specification', mode: 'mandatory' },
    ]);
    rt.skills.assign({ skillId: gddId, agentId: first.root, phase: 'design', mode: 'disabled' }, 'person');
    rt.skills.setTrust(gddId, 'blocked', 'person');
    const edited = phaseRules(rt, first.root, gddId);
    for (const name of Object.keys(GAME_STUDIO_SKILL_RULES).filter((name) => name !== 'Tessa')) {
      const receipt = await install(rt, restricted('agent', name.toLowerCase()));
      for (const rule of GAME_STUDIO_SKILL_RULES[name]!) {
        const skillId = receipt.mappedIds.skills[`skill-${rule.name}`]!;
        expect(rt.skills.get(skillId).agentScope).toBe('assigned');
      }
      if (GAME_STUDIO_SKILL_RULES[name]!.some((rule) => rule.name === 'game-studio-systems-gdd')) {
        expect(receipt.mappedIds.skills['skill-game-studio-systems-gdd']).toBe(gddId);
      }
    }
    expect(rt.agents.list()).toHaveLength(8);
    expect(phaseRules(rt, first.root, gddId)).toEqual(edited);
  }, 30_000);

  it('allows standalone installation with existing legitimate shared owners without changing assignments', async () => {
    const rt = runtime();
    await rt.skills.discover('test');
    for (const name of Object.keys(GAME_STUDIO_SKILL_RULES)) seedDefaultMember(rt, DEFAULT_TEAM.find((member) => member.name === name)!, 'test');
    const before = rt.skills.assignments({});
    for (const name of GAME_STUDIO_SKILL_NAMES) {
      const id = rt.skills.builtinIdByName(name)!;
      const trust = rt.skills.get(id).trust;
      expect((await install(rt, restricted('skill', name))).root).toBe(id);
      expect(rt.skills.get(id)).toMatchObject({ agentScope: 'assigned', trust });
    }
    expect(rt.skills.assignments({})).toEqual(before);
  }, 30_000);

  it('rejects unrelated same-name owners and preserves a person’s explicit sharing choice', async () => {
    const rt = runtime();
    const first = await install(rt, restricted('skill', 'game-studio-systems-gdd'));
    const impostor = rt.agents.create({ name: 'Tessa', role: 'Unrelated custom agent', provider: 'codex' }, 'person');
    rt.skills.assign({ skillId: first.root, agentId: impostor.id, phase: 'design', mode: 'dynamic' }, 'person');
    const before = rt.skills.assignments({ agentId: impostor.id });
    await expect(install(rt, restricted('agent', 'max'))).rejects.toMatchObject({ code: 'conflict' });
    expect(rt.skills.assignments({ agentId: impostor.id })).toEqual(before);
  });
});
