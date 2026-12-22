import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_TEAM } from '../src/defaultTeam.ts';
import type { Runtime } from '../src/runtime.ts';
import { upgradeTeamSkillRules } from '../src/teamSkillUpgrade.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const SHIPPED = resolve(import.meta.dirname, '../skills');
const ADDITIONS = {
  Jett: ['unity-input-rebinding', 'unity-combat-physics', 'unity-cinemachine-cameras', 'unity-gameplay-ui-accessibility'],
  Lumi: ['unity-animation-rigging', 'unity-urp-render-graph', 'unity-lighting-probe-volumes', 'unity-terrain-world-building'],
  Soren: ['unity-behavior-tree-graphs', 'unity-utility-ai-decisions', 'unity-npc-squads-crowds', 'unity-ai-scenario-testing'],
};
const ORIGINAL = {
  Jett: ['unity-gameplay-systems', 'unity-character-game-feel', 'unity-gameplay-progression-save'],
  Lumi: ['unity-technical-art', 'unity-shader-vfx', 'unity-art-asset-pipeline'],
  Soren: ['unity-npc-behavior', 'unity-npc-navigation-perception', 'unity-npc-ai-debugging'],
};
let dir: string | undefined;
let rt: Runtime | undefined;
afterEach(() => { rt?.close(); rt = undefined; if (dir) cleanup(dir); dir = undefined; });

async function earlierTeam() {
  dir = scratchDir();
  const runtime = rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: SHIPPED });
  await runtime.skills.discover('t');
  const skillId = (name: string) => (runtime.db.prepare("SELECT id FROM skills WHERE name = ? AND origin = 'builtin'").get(name) as { id: string }).id;
  const agents = Object.fromEntries(Object.entries(ORIGINAL).map(([name, skills]) => {
    // Made with the member's name and portrait, its built-in identity; role and persona are the person's.
    const agent = runtime.agents.create({ name, avatarUrl: DEFAULT_TEAM.find((member) => member.name === name)!.avatarUrl, role: 'My specialist role', provider: 'antigravity', preferredModel: 'argon', persona: { expertise: 'Keep these custom instructions' } }, 'setup');
    skills.forEach((name, i) => runtime.skills.assign({ skillId: skillId(name), agentId: agent.id, mode: i === 0 ? 'mandatory' : 'dynamic' }, 'setup'));
    return [name, agent];
  }));
  // The original default-team skill upgrade already ran in version 0.5.839.
  runtime.skills.runOnce('team.defaultSkillRulesUpgraded', () => null);
  return { runtime, agents, skillId };
}

describe('Unity specialist skill expansion for existing installations', () => {
  it('adds four scoped skills per existing agent after the old upgrade, once, without changing their profiles', async () => {
    const { runtime, agents, skillId } = await earlierTeam();
    const before = runtime.agents.list();
    const changes = upgradeTeamSkillRules(runtime, 'system');
    expect(changes.map((c) => `${c.agent}:${c.skill}`).sort()).toEqual(Object.entries(ADDITIONS).flatMap(([name, skills]) => skills.map((s) => `${name}:${s}`)).sort());
    expect(runtime.agents.list()).toEqual(before);
    for (const [name, names] of Object.entries(ADDITIONS)) {
      const rules = runtime.skills.assignments({ agentId: agents[name]!.id });
      expect(rules).toHaveLength(7);
      for (const skill of names) {
        expect(runtime.skills.get(skillId(skill))).toMatchObject({ agentScope: 'assigned', usable: true, executable: [] });
        expect(runtime.skills.assignments({ skillId: skillId(skill) })).toMatchObject([{ agentId: agents[name]!.id, mode: 'dynamic' }]);
      }
    }
    expect(upgradeTeamSkillRules(runtime, 'system')).toEqual([]);
    // Rescanning retains the assignment limit and does not duplicate rules.
    await runtime.skills.discover('t');
    for (const agent of Object.values(agents)) expect(runtime.skills.assignments({ agentId: agent.id })).toHaveLength(7);
    expect(upgradeTeamSkillRules(runtime, 'system')).toEqual([]);
  });

  it('preserves disabled and removed rules and keeps each added skill unavailable to the other specialists', async () => {
    const { runtime, agents, skillId } = await earlierTeam();
    const disabled = skillId('unity-combat-physics');
    const removed = skillId('unity-cinemachine-cameras');
    runtime.skills.assign({ skillId: disabled, agentId: agents.Jett!.id, mode: 'disabled' }, 'u');
    const rule = runtime.skills.assign({ skillId: removed, agentId: agents.Jett!.id, mode: 'dynamic' }, 'u');
    runtime.skills.unassign(rule.id, 'u');
    expect(upgradeTeamSkillRules(runtime, 'system')).toHaveLength(10);
    expect(runtime.skills.assignments({ skillId: disabled })).toMatchObject([{ agentId: agents.Jett!.id, mode: 'disabled' }]);
    expect(runtime.skills.assignments({ skillId: removed })).toEqual([]);
    const project = await runtime.projects.register({ repoPath: await makeRepo(dir!) }, 'u');
    const allNames = Object.values(ADDITIONS).flat();
    for (const [name, skills] of Object.entries(ADDITIONS)) {
      const selected = runtime.skills.select({ agentId: agents[name]!.id, phase: 'implementation', projectId: project.id, pinnedSkillIds: allNames.map(skillId) });
      const expected = name === 'Jett' ? skills.filter((s) => s !== 'unity-combat-physics' && s !== 'unity-cinemachine-cameras') : skills;
      expect(selected.selected.filter((s) => allNames.includes(s.name)).map((s) => s.name).sort()).toEqual([...expected].sort());
    }
    // Taking a newly added rule away later remains the person's choice on the next start.
    const added = runtime.skills.assignments({ skillId: skillId('unity-input-rebinding') })[0]!;
    runtime.skills.unassign(added.id, 'u');
    expect(upgradeTeamSkillRules(runtime, 'system')).toEqual([]);
    expect(runtime.skills.assignments({ skillId: added.skillId })).toEqual([]);
  });

  it('waits for the full skill bundle and leaves renamed agents alone', async () => {
    const { runtime, agents, skillId } = await earlierTeam();
    runtime.agents.update(agents.Lumi!.id, { name: 'My Artist' }, 'u');
    runtime.db.prepare("UPDATE skills SET status = 'missing' WHERE id = ?").run(skillId('unity-input-rebinding'));
    expect(upgradeTeamSkillRules(runtime, 'system')).toEqual([]);
    expect(runtime.skills.assignments({ agentId: agents.Jett!.id })).toHaveLength(3);
    await runtime.skills.discover('t');
    expect(upgradeTeamSkillRules(runtime, 'system')).toHaveLength(8);
    expect(runtime.skills.assignments({ agentId: agents.Jett!.id })).toHaveLength(7);
    expect(runtime.skills.assignments({ agentId: agents.Soren!.id })).toHaveLength(7);
    expect(runtime.skills.assignments({ agentId: agents.Lumi!.id })).toHaveLength(3);
  });

  it('gives nothing to a person\'s own agent that only shares a member\'s name', async () => {
    const { runtime } = await earlierTeam();
    runtime.agents.update(runtime.agents.list().find((agent) => agent.name === 'Jett')!.id, { name: 'Jett (old)' }, 'person');
    const jett = runtime.agents.create({ name: 'Jett', role: 'Mein Spieleentwickler', provider: 'codex' }, 'person');
    expect(upgradeTeamSkillRules(runtime, 'system').map((change) => change.agent)).not.toContain('Jett');
    expect(runtime.skills.assignments({ agentId: jett.id })).toEqual([]);
  });
});
