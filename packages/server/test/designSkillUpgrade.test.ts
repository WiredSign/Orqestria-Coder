import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentInput } from '../src/agents.ts';
import { DEFAULT_TEAM, seedDefaultTeam } from '../src/defaultTeam.ts';
import type { Runtime } from '../src/runtime.ts';
import { upgradeTeamSkillRules } from '../src/teamSkillUpgrade.ts';
import { makeRuntime, scratchDir } from './helpers.ts';

const NAMES = ['design-critique', 'design-handoff'] as const;
// Frozen before the design skill addition. A future persona edit must not silently broaden this upgrade.
const PROFILES: Readonly<Record<string, string>> = {
  Aria: '5b0f068a3a01e88c410f5b58625b2f394a60ab18421549ccf5e59c9d324ce7d0',
  Clara: '0dc80544139866d25d93f079407919beb827624923e36a04c491c4c39ffb9187',
  Mira: 'e71acc97925127443e29e1b96c9fee3fa98ecab055a069b62589f2ef961b6457',
  Prism: '90bbf938e0a2156252809debd3116e0ca7f6f7be52a2dad4c6a1bc46c5602eb1',
  Pixel: '09b670b325e05f788c3e65d23720ed50d43164c0d2f75de00e00259417e8debe',
  Vera: 'a4cf60d074694991d39314d5afc1f6fa5891e60978effcd7986c24104fb077f1',
  Ada: '3be031be90a6c902b848d458de00aa15fec3935eddec8f51a170435eb358e7d0',
  Finn: 'e45cc388e0c6814ac997967795ee71ee2d1ce4095d19cb05182b8999b0ee1340',
};
const runtimes: Runtime[] = [];
// Keep fixture databases available for inspection and recovery.
afterEach(() => { for (const runtime of runtimes.splice(0)) runtime.close(); });

function writeSkill(root: string, name: string) {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: Design workflow instructions\n---\n# ${name}\n\nUse the approved design and report evidence.\n`);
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

function designRules(rt: Runtime, agentId: string) {
  const names = new Map(rt.skills.list().map((skill) => [skill.id, skill.name]));
  return rt.skills.assignments({ agentId }).filter((rule) => NAMES.some((name) => name === names.get(rule.skillId)))
    .map((rule) => ({ name: names.get(rule.skillId), mode: rule.mode, phase: rule.phase })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

describe('existing default agents design skill upgrade', () => {
  it('adds the role-specific phase rules once to all historical profiles while preserving engine choices', async () => {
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
      expect(designRules(rt, agent.id), agent.name).toEqual(expected);
      expect(rt.agents.get(agent.id)).toEqual(agent);
    }
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
  });

  it.each([
    { name: 'custom persona', patch: { persona: { expertise: 'Follow my design process.' } } },
    { name: 'same-name custom agent', patch: { role: 'Custom illustrator' } },
    { name: 'custom portrait', patch: { avatarUrl: '/my-portrait.png' } },
    { name: 'renamed agent', patch: { name: 'My designer' } },
    { name: 'inactive agent', patch: { active: false } },
  ])('preserves a $name even when the older generic skill upgrade has not run', async ({ patch }) => {
    const { rt, agents: [agent] } = await installation({ only: 'Aria', patch, olderUpgradePending: true });
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
    expect(rt.skills.assignments({ agentId: agent!.id })).toEqual([]);
    expect(rt.agents.get(agent!.id)).toEqual(agent);
  });

  it('preserves disabled, custom phase and previously removed assignments', async () => {
    const { rt, agents, id } = await installation();
    const aria = agents.find((agent) => agent.name === 'Aria')!;
    const clara = agents.find((agent) => agent.name === 'Clara')!;
    rt.skills.assign({ skillId: id(NAMES[0]), agentId: aria.id, mode: 'disabled' }, 'user');
    const removed = rt.skills.assign({ skillId: id(NAMES[1]), agentId: aria.id, mode: 'dynamic' }, 'user');
    rt.skills.unassign(removed.id, 'user');
    rt.skills.assign({ skillId: id(NAMES[0]), agentId: clara.id, phase: 'chat', mode: 'dynamic' }, 'user');
    const before = { aria: designRules(rt, aria.id), clara: designRules(rt, clara.id) };
    const changes = upgradeTeamSkillRules(rt, 'system');
    expect(changes.some((change) => change.agent === 'Aria')).toBe(false);
    expect(designRules(rt, aria.id)).toEqual(before.aria);
    expect(designRules(rt, clara.id).filter((rule) => rule.name === NAMES[0])).toEqual(before.clara);
  });

  it('respects an explicit allowed-agent list for the skill', async () => {
    const { rt, agents: [aria], id } = await installation({ only: 'Aria' });
    const other = rt.agents.create({ name: 'My design reviewer', role: 'Reviewer', provider: 'codex' }, 'user');
    rt.skills.setAgents(id(NAMES[0]), [other.id], 'user');
    const changes = upgradeTeamSkillRules(rt, 'system');
    expect(changes.map((change) => change.skill)).toEqual([NAMES[1]]);
    expect(designRules(rt, aria!.id).some((rule) => rule.name === NAMES[0])).toBe(false);
    expect(rt.skills.get(id(NAMES[0])).assignments.map((rule) => rule.agentId)).toEqual([other.id]);
  });

  it('keeps a custom handoff phase rule without adding either default mode for the same skill', async () => {
    const { rt, agents: [aria], id } = await installation({ only: 'Aria' });
    const custom = rt.skills.assign({ skillId: id(NAMES[1]), agentId: aria!.id, phase: 'chat', mode: 'dynamic' }, 'user');
    expect(upgradeTeamSkillRules(rt, 'system').map((change) => change.skill)).toEqual([NAMES[0]]);
    expect(rt.skills.assignments({ agentId: aria!.id }).filter((rule) => rule.skillId === id(NAMES[1]))).toEqual([custom]);
  });

  it('waits for both shipped capabilities before recording completion, including with the old upgrade pending', async () => {
    const { rt, builtin, agents: [aria] } = await installation({ only: 'Aria', partial: true, olderUpgradePending: true });
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
    expect(designRules(rt, aria!.id)).toEqual([]);
    writeSkill(builtin, NAMES[1]);
    await rt.skills.discover('test');
    expect(upgradeTeamSkillRules(rt, 'system').map((change) => change.skill).sort()).toEqual([...NAMES]);
  });

  it('waits for a blocked shipped capability and does not change its trust decision', async () => {
    const { rt, agents: [aria], id } = await installation({ only: 'Aria' });
    rt.skills.setActive(id(NAMES[1]), false, 'user');
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
    expect(designRules(rt, aria!.id)).toEqual([]);
    expect(rt.skills.get(id(NAMES[1])).trust).toBe('blocked');
    rt.skills.setActive(id(NAMES[1]), true, 'user');
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
    expect(rt.skills.get(id(NAMES[1])).trust).toBe('untrusted');
    rt.skills.setTrust(id(NAMES[1]), 'trusted', 'user');
    expect(upgradeTeamSkillRules(rt, 'system').map((change) => change.skill).sort()).toEqual([...NAMES]);
  });

  it('preserves rules and removal history when shipped assets move to another path', async () => {
    const { rt, agents: [aria], id } = await installation({ only: 'Aria' });
    const kept = rt.skills.assign({ skillId: id(NAMES[0]), agentId: aria!.id, phase: 'chat', mode: 'dynamic' }, 'user');
    rt.skills.unassign(rt.skills.assign({ skillId: id(NAMES[1]), agentId: aria!.id, mode: 'dynamic' }, 'user').id, 'user');
    // Discovery must keep the same row and its history when a release moves the bundled directory.
    for (const name of NAMES) rt.db.prepare('UPDATE skills SET origin_path = ? WHERE id = ?').run(join('/previous-release/skills', name, 'SKILL.md'), id(name));
    await rt.skills.discover('test');
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
    expect(rt.skills.assignments({ agentId: aria!.id })).toEqual([kept]);
  });

  it('leaves freshly seeded assignments unchanged', async () => {
    const { rt } = await installation({ empty: true, olderUpgradePending: true });
    const agents = seedDefaultTeam(rt, 'setup');
    const before = agents.map((agent) => rt.skills.assignments({ agentId: agent.id }));
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
    expect(agents.map((agent) => rt.skills.assignments({ agentId: agent.id }))).toEqual(before);
  });
});
