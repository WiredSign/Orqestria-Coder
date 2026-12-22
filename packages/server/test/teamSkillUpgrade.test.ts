import { cpSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_TEAM, seedDefaultTeam } from '../src/defaultTeam.ts';
import type { Runtime } from '../src/runtime.ts';
import { upgradeTeamSkillRules } from '../src/teamSkillUpgrade.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

const SHIPPED = resolve(dirname(fileURLToPath(import.meta.url)), '../skills');

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

/** An agent's rules, one line per skill and mode: "skill:mode", or "skill:mode@phase,phase" for a rule held in some phases. */
function rulesOf(rt: Runtime, agentId: string): string[] {
  // The names alone: the catalog (skills.list) compares every shipped skill with every other.
  const name = new Map((rt.db.prepare('SELECT id, name FROM skills').all() as Array<{ id: string; name: string }>).map((s) => [s.id, s.name]));
  const phases = new Map<string, string[]>();
  for (const a of rt.skills.assignments({ agentId })) {
    const key = `${name.get(a.skillId)}:${a.mode}`;
    phases.set(key, [...(phases.get(key) ?? []), ...(a.phase ? [a.phase] : [])]);
  }
  return [...phases].map(([key, list]) => (list.length ? `${key}@${list.sort().join(',')}` : key)).sort();
}

/** An installation in a folder of its own under the test's folder, with the shipped skills. */
function installation(name: string): Runtime {
  dir ??= scratchDir();
  const home = join(dir, name);
  mkdirSync(home, { recursive: true });
  const rt = makeRuntime(home, {}, { skillHomeDir: join(home, 'skill-home'), builtinSkillDir: SHIPPED });
  runtimes.push(rt);
  return rt;
}

/** The shipped skills discovered, and Aria, Orion and Leo created as an earlier version seeded them, without rules. */
async function earlierTeam() {
  const rt = installation('earlier');
  await rt.skills.discover('t');
  const id = (name: string) => (rt.db.prepare("SELECT id FROM skills WHERE name = ? AND origin = 'builtin'").get(name) as { id: string }).id;
  // Name and portrait are a default member's built-in identity (catalog/builtins.ts), which the later upgrades require.
  const create = (name: string, role: string) => rt.agents.create({ name, role, avatarUrl: DEFAULT_TEAM.find((m) => m.name === name)!.avatarUrl, provider: 'claude-code' }, 't');
  const team = { leo: create('Leo', 'Lead developer'), orion: create('Orion', 'Architect, planner, backend developer'), aria: create('Aria', 'UI/UX designer and design engineer') };
  const give = (agentId: string, rules: Array<[string, 'mandatory' | 'dynamic' | 'disabled', string?]>) => {
    for (const [skill, mode, phase] of rules) rt.skills.assign({ skillId: id(skill), agentId, phase: phase ?? null, mode }, 'setup');
  };
  return { rt, id, give, ...team };
}

describe('Upgrading the skill rules of a team seeded by an earlier version', () => {
  it('adds the rules the person never had and moves an unchanged earlier default to its phases', async () => {
    const { rt, id, give, leo, orion, aria } = await earlierTeam();
    // As the version of 2026-10-17 seeded them.
    give(aria.id, [['web-accessibility', 'mandatory'], ['visual-qa', 'mandatory'], ['design-system', 'dynamic'], ['ui-motion', 'dynamic'], ['web-performance', 'dynamic'], ['landing-page-conversion', 'dynamic'], ['mobile-app-ux', 'dynamic']]);
    give(orion.id, [['codebase-discovery', 'mandatory'], ['backend-implementation', 'mandatory'], ['database-migrations', 'dynamic'], ['background-jobs', 'dynamic'], ['observability', 'dynamic'], ['secure-coding', 'dynamic'], ['testing-discipline', 'dynamic'], ['clean-changes', 'dynamic']]);
    // What the person changed since: visual-qa dynamic for Aria, ui-motion taken from her, secure-coding
    // limited to Leo, backend-implementation off for Orion in merges, architecture-planning mandatory in every phase.
    give(aria.id, [['visual-qa', 'dynamic']]);
    rt.skills.unassign(rt.skills.assignments({ agentId: aria.id }).find((a) => a.skillId === id('ui-motion'))!.id, 'u');
    rt.skills.setAgents(id('secure-coding'), [leo.id], 'u');
    give(orion.id, [['backend-implementation', 'disabled', 'merge_resolution'], ['architecture-planning', 'mandatory']]);
    const persona = { aria: rt.agents.get(aria.id), orion: rt.agents.get(orion.id), leo: rt.agents.get(leo.id) };

    const changes = upgradeTeamSkillRules(rt, 'system');
    expect(changes.map((c) => `${c.agent} ${c.skill}: ${c.change}`).sort()).toEqual([
      'Aria frontend-design: added',
      'Aria frontend-ui-engineering: added',
      'Aria visual-asset-brief: added',
      'Aria web-accessibility: moved to phases',
      'Leo api-integration: added',
      'Leo backend-implementation: added',
      'Leo background-jobs: added',
      'Leo business-project-foundations: added',
      'Leo clean-changes: added',
      'Leo codebase-discovery: added',
      'Leo database-migrations: added',
      'Leo observability: added',
      'Leo risk-based-testing: added',
      'Leo testing-discipline: added',
      'Orion api-integration: added',
      'Orion business-project-foundations: added',
      'Orion codebase-discovery: moved to phases',
      'Orion legacy-refactoring: added',
      'Orion task-breakdown: added',
    ]);
    expect(rulesOf(rt, aria.id)).toEqual([
      'design-system:dynamic',
      'frontend-design:mandatory@design',
      'frontend-ui-engineering:mandatory@fix,implementation',
      'landing-page-conversion:dynamic',
      'mobile-app-ux:dynamic',
      'visual-asset-brief:dynamic',
      'visual-qa:dynamic',
      'web-accessibility:mandatory@design,fix,implementation',
      'web-performance:dynamic',
    ]);
    expect(rulesOf(rt, orion.id)).toEqual([
      'api-integration:dynamic',
      'architecture-planning:mandatory',
      'backend-implementation:disabled@merge_resolution',
      'backend-implementation:mandatory',
      'background-jobs:dynamic',
      'business-project-foundations:mandatory@chat,decision,design,implementation_plan,investigation,planning,specification',
      'clean-changes:dynamic',
      'codebase-discovery:mandatory@design,diagnosis,implementation_plan,investigation,planning',
      'database-migrations:dynamic',
      'legacy-refactoring:dynamic',
      'observability:dynamic',
      'task-breakdown:mandatory@implementation_plan,planning',
      'testing-discipline:dynamic',
    ]);
    // Leo had no rules; secure-coding, limited to him by the person, stays as they set it.
    expect(rulesOf(rt, leo.id)).toEqual([
      'api-integration:dynamic',
      'backend-implementation:mandatory@fix,implementation,merge_resolution',
      'background-jobs:dynamic',
      'business-project-foundations:mandatory@chat,decision,design,implementation_plan,investigation,planning,specification',
      'clean-changes:dynamic',
      'codebase-discovery:mandatory@fix_plan,implementation,implementation_plan,merge_resolution',
      'database-migrations:dynamic',
      'observability:dynamic',
      'risk-based-testing:mandatory@fix,fix_plan,implementation_plan',
      'secure-coding:dynamic',
      'testing-discipline:dynamic',
    ]);
    // The agents themselves stay as they were.
    expect(rt.agents.get(aria.id)).toEqual(persona.aria);
    expect(rt.agents.get(orion.id)).toEqual(persona.orion);
    expect(rt.agents.get(leo.id)).toEqual(persona.leo);
  });

  it('runs once, so a rule the person sets back afterwards stays', async () => {
    const { rt, id, give, aria } = await earlierTeam();
    give(aria.id, [['web-accessibility', 'mandatory']]);
    expect(upgradeTeamSkillRules(rt, 'system').length).toBeGreaterThan(0);
    // The person puts web-accessibility back in every phase, in place of its phase rules.
    for (const a of rt.skills.assignments({ agentId: aria.id }).filter((a) => a.skillId === id('web-accessibility'))) rt.skills.unassign(a.id, 'u');
    give(aria.id, [['web-accessibility', 'mandatory']]);
    const before = rulesOf(rt, aria.id);
    expect(before).toContain('web-accessibility:mandatory');
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
    expect(rulesOf(rt, aria.id)).toEqual(before);
  });

  it('leaves a team seeded by this version as it is', async () => {
    const rt = installation('current');
    await rt.skills.discover('t');
    const seeded = seedDefaultTeam(rt, 't');
    const rules = seeded.map((a) => rulesOf(rt, a.id));
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
    expect(seeded.map((a) => rulesOf(rt, a.id))).toEqual(rules);
  });

  it('waits for the shipped skills: before the first scan there is nothing to give', async () => {
    const rt = installation('early');
    const orion = rt.agents.create({ name: 'Orion', role: 'Architect', avatarUrl: DEFAULT_TEAM.find((m) => m.name === 'Orion')!.avatarUrl, provider: 'claude-code' }, 't');
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
    await rt.skills.discover('t');
    expect(rulesOf(rt, orion.id)).toEqual([]);
    const orionRules = DEFAULT_TEAM.flatMap((m) => (m.name === 'Orion' && 'skills' in m ? m.skills : []));
    expect(upgradeTeamSkillRules(rt, 'system')).toHaveLength(orionRules.length);
    expect(rulesOf(rt, orion.id)).toContain('task-breakdown:mandatory@implementation_plan,planning');
  });

  it('counts a rule on the shipped skill from before the skill folder moved as the person’s', async () => {
    dir = scratchDir();
    const home = join(dir, 'moved');
    const open = (skillDir: string) => {
      const rt = makeRuntime(home, {}, { skillHomeDir: join(home, 'skill-home'), builtinSkillDir: skillDir });
      runtimes.push(rt);
      return rt;
    };
    cpSync(SHIPPED, join(dir, 'skills-before'), { recursive: true });
    const before = open(join(dir, 'skills-before'));
    await before.skills.discover('t');
    const aria = before.agents.create({ name: 'Aria', role: 'UI/UX designer and design engineer', provider: 'claude-code' }, 't');
    const old = (name: string) => before.skills.list().find((s) => s.name === name)!.id;
    before.skills.assign({ skillId: old('web-accessibility'), agentId: aria.id, mode: 'mandatory' }, 'setup');
    before.skills.assign({ skillId: old('visual-qa'), agentId: aria.id, mode: 'dynamic' }, 'u');
    before.skills.unassign(before.skills.assign({ skillId: old('ui-motion'), agentId: aria.id, mode: 'dynamic' }, 'setup').id, 'u');
    before.close();
    runtimes.splice(runtimes.indexOf(before), 1);

    // The same data folder, its shipped skills now found in another place.
    const rt = open(SHIPPED);
    await rt.skills.discover('t');
    const changes = upgradeTeamSkillRules(rt, 'system').map((c) => `${c.skill}: ${c.change}`);
    expect(changes).toContain('web-accessibility: moved to phases');
    expect(changes).toContain('frontend-design: added');
    // Taken away, or set by the person, on the rows from before: not given again.
    expect(changes.filter((c) => c.startsWith('ui-motion') || c.startsWith('visual-qa'))).toEqual([]);
    expect(rulesOf(rt, aria.id)).toContain('web-accessibility:mandatory@design,fix,implementation');
  });

  it('leaves a member alone who no longer has the default name', async () => {
    const { rt, aria } = await earlierTeam();
    rt.agents.update(aria.id, { name: 'Ariadne' }, 'u');
    expect(upgradeTeamSkillRules(rt, 'system').some((c) => c.agent === 'Aria')).toBe(false);
    expect(rulesOf(rt, aria.id)).toEqual([]);
  });
});
