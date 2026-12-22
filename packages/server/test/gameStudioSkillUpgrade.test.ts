import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentInput } from '../src/agents.ts';
import { DEFAULT_TEAM, seedDefaultTeam } from '../src/defaultTeam.ts';
import { GAME_STUDIO_SKILL_NAMES } from '../src/gameStudioSkills.ts';
import type { Runtime } from '../src/runtime.ts';
import { upgradeTeamSkillRules } from '../src/teamSkillUpgrade.ts';
import { makeRuntime, scratchDir } from './helpers.ts';

const NAMES = GAME_STUDIO_SKILL_NAMES;
// Frozen before the game studio skill addition. A future persona edit must not silently broaden this upgrade.
const PROFILES: Readonly<Record<string, string>> = {
  Max: 'e6fd2f954b9a3a0f2da3f8073c66bcf2f668b6afd4f9ee7883989e2917d52889',
  Jett: '6ade996c0d455ab2e418e808c0a444ee0fd21f167e2b0037d4f90502ce4ba3fc',
  Lumi: 'b777a7f39e4fdb5ed2795d667b286f277dd79ba6b9085283c5ef7fae3315bcb8',
  Soren: '34e2f8cd26e6ab84e0d355721097f9d21b8ec227c52d32fcb188bd7c81b9df3d',
  Niko: '402c393307f701bc876d81231d419bf023a7d149ebf6e0b2a2d0a9d8f49f232d',
  Vega: 'ab743e2e7e21b0a0f59486375a87ea98d9848093f92ed825343802f79748ca31',
  Riff: '6f0c7b61c6c1b0484191cbceb31623ee72e09db391cf0b6ffbda9166604d052c',
  Tessa: '0624302d3a23b91c400c4e7994c1c53f6bc5edbcf9649a44d0a1e02e7133a967',
};
const runtimes: Runtime[] = [];
afterEach(() => { for (const runtime of runtimes.splice(0)) runtime.close(); });

function writeSkill(root: string, name: string) {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: Game studio workflow instructions\n---\n# ${name}\n\nUse the studio production protocol and report evidence.\n`);
}

async function installation(options: { patch?: Partial<AgentInput>; only?: string; partial?: boolean; olderUpgradePending?: boolean; empty?: boolean } = {}) {
  const dir = scratchDir();
  const builtin = join(dir, 'builtin');
  mkdirSync(builtin, { recursive: true });
  writeFileSync(join(builtin, 'templates.json'), JSON.stringify({ defaults: NAMES, assignedOnly: NAMES, templates: [] }));
  for (const name of options.partial ? [NAMES[0]] : NAMES) writeSkill(builtin, name);
  const rt = makeRuntime(dir, {}, { builtinSkillDir: builtin, skillHomeDir: join(dir, 'skill-home') });
  runtimes.push(rt);
  await rt.skills.discover('test');
  if (!options.olderUpgradePending) rt.skills.runOnce('team.defaultSkillRulesUpgraded', () => undefined);
  const agents = options.empty ? [] : DEFAULT_TEAM.filter((member) => member.name in PROFILES && (!options.only || member.name === options.only)).map((member) => {
    const identity = createHash('sha256').update(JSON.stringify([
      member.name, member.role, member.avatarUrl, Object.entries(member.persona).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
    ])).digest('hex');
    expect(identity, `${member.name}: historical profile`).toBe(PROFILES[member.name]);
    return rt.agents.create({ name: member.name, role: member.role, avatarUrl: member.avatarUrl, persona: { ...member.persona }, provider: 'codex', preferredModel: 'astra', preferredEffort: 'low', ...options.patch }, 'setup');
  });
  const id = (name: string) => rt.skills.list().find((skill) => skill.origin === 'builtin' && skill.name === name)!.id;
  return { rt, builtin, agents, id };
}

function gameStudioRules(rt: Runtime, agentId: string) {
  const names = new Map(rt.skills.list().map((skill) => [skill.id, skill.name]));
  return rt.skills.assignments({ agentId }).filter((rule) => NAMES.some((name) => name === names.get(rule.skillId)))
    .map((rule) => ({ name: names.get(rule.skillId), mode: rule.mode, phase: rule.phase })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

describe('existing default game agents studio skill upgrade', () => {
  it('adds the role-specific phase rules once to all eight historical game profiles while preserving engine choices', async () => {
    const { rt, agents } = await installation();
    const changes = upgradeTeamSkillRules(rt, 'system');
    expect(changes.length).toBeGreaterThan(0);
    expect(new Set(changes.map((change) => change.agent))).toEqual(new Set(Object.keys(PROFILES)));
    expect(new Set(changes.map((change) => `${change.agent}:${change.skill}`)).size).toBe(changes.length);
    for (const agent of agents) {
      const expected = DEFAULT_TEAM.find((member) => member.name === agent.name)!.skills.filter((rule) => NAMES.some((name) => name === rule.name))
        .flatMap((rule) => (rule.phases ?? [null]).map((phase) => ({ name: rule.name, mode: rule.mode, phase })))
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      expect(expected.length, agent.name).toBeGreaterThan(0);
      expect(gameStudioRules(rt, agent.id), agent.name).toEqual(expected);
      expect(rt.agents.get(agent.id)).toEqual(agent);
    }
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
  });

  it.each([
    { name: 'custom persona', patch: { persona: { expertise: 'Follow my custom game studio process.' } } },
    { name: 'same-name custom agent', patch: { role: 'Custom game designer' } },
    { name: 'custom portrait', patch: { avatarUrl: '/my-portrait.png' } },
    { name: 'renamed agent', patch: { name: 'My game designer' } },
    { name: 'inactive agent', patch: { active: false } },
  ])('preserves a $name even when the older generic skill upgrade has not run', async ({ patch }) => {
    const { rt, agents: [agent] } = await installation({ only: 'Tessa', patch, olderUpgradePending: true });
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
    expect(rt.skills.assignments({ agentId: agent!.id })).toEqual([]);
    expect(rt.agents.get(agent!.id)).toEqual(agent);
  });

  it('preserves disabled, custom phase and previously removed assignments', async () => {
    const { rt, agents, id } = await installation();
    const tessa = agents.find((agent) => agent.name === 'Tessa')!;
    const max = agents.find((agent) => agent.name === 'Max')!;
    rt.skills.assign({ skillId: id(NAMES[0]), agentId: tessa.id, mode: 'disabled' }, 'user');
    const removed = rt.skills.assign({ skillId: id(NAMES[2]), agentId: tessa.id, mode: 'dynamic' }, 'user');
    rt.skills.unassign(removed.id, 'user');
    const removedRelease = rt.skills.assign({ skillId: id(NAMES[4]), agentId: tessa.id, mode: 'dynamic' }, 'user');
    rt.skills.unassign(removedRelease.id, 'user');
    rt.skills.assign({ skillId: id(NAMES[0]), agentId: max.id, phase: 'chat', mode: 'dynamic' }, 'user');
    const before = { tessa: gameStudioRules(rt, tessa.id), max: gameStudioRules(rt, max.id) };
    const changes = upgradeTeamSkillRules(rt, 'system');
    expect(changes.some((change) => change.agent === 'Tessa')).toBe(false);
    expect(gameStudioRules(rt, tessa.id)).toEqual(before.tessa);
    expect(gameStudioRules(rt, max.id).filter((rule) => rule.name === NAMES[0])).toEqual(before.max);
  });

  it('respects an explicit allowed-agent list for a game studio skill', async () => {
    const { rt, agents: [tessa], id } = await installation({ only: 'Tessa' });
    const other = rt.agents.create({ name: 'My studio director', role: 'Director', provider: 'codex' }, 'user');
    rt.skills.setAgents(id(NAMES[0]), [other.id], 'user');
    const changes = upgradeTeamSkillRules(rt, 'system');
    expect(changes.map((change) => change.skill).sort()).toEqual([NAMES[2], NAMES[4]].sort());
    expect(gameStudioRules(rt, tessa!.id).some((rule) => rule.name === NAMES[0])).toBe(false);
    expect(rt.skills.get(id(NAMES[0])).assignments.map((rule) => rule.agentId)).toEqual([other.id]);
  });

  it('waits for all five shipped capabilities before recording completion', async () => {
    const { rt, builtin, agents: [tessa] } = await installation({ only: 'Tessa', partial: true, olderUpgradePending: true });
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
    expect(gameStudioRules(rt, tessa!.id)).toEqual([]);
    for (const name of NAMES.slice(1)) writeSkill(builtin, name);
    await rt.skills.discover('test');
    expect(upgradeTeamSkillRules(rt, 'system').map((change) => change.skill).sort()).toEqual([NAMES[0], NAMES[2], NAMES[4]].sort());
  });

  it('leaves freshly seeded assignments unchanged', async () => {
    const { rt } = await installation({ empty: true, olderUpgradePending: true });
    const agents = seedDefaultTeam(rt, 'setup');
    const before = agents.map((agent) => rt.skills.assignments({ agentId: agent.id }));
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
    expect(agents.map((agent) => rt.skills.assignments({ agentId: agent.id }))).toEqual(before);
  });
});
