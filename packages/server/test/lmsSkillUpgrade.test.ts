import { cpSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentInput } from '../src/agents.ts';
import type { Runtime } from '../src/runtime.ts';
import { upgradeTeamSkillRules } from '../src/teamSkillUpgrade.ts';
import { makeRuntime, scratchDir } from './helpers.ts';

const BUILTIN = resolve(import.meta.dirname, '../skills');
const BEFORE = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/liora-before-learning-delivery.json'), 'utf8')) as Pick<AgentInput, 'name' | 'role' | 'avatarUrl' | 'persona'>;
const EARLIER_SKILLS = ['lms-domain-modeling', 'testing-discipline', 'learning-progress-assessment', 'learning-interoperability', 'authorization-verification', 'web-accessibility', 'api-integration'];
const ADDITIONS = ['learning-content-production', 'lms-commerce-enrolment'];
const runtimes: Runtime[] = [];
// Keep fixture databases available for inspection and recovery.
afterEach(() => { for (const rt of runtimes.splice(0)) rt.close(); });

async function installation(patch: Partial<AgentInput> = {}, partial = false) {
  const dir = scratchDir();
  const skillDir = partial ? join(dir, 'builtin') : BUILTIN;
  if (partial) {
    mkdirSync(skillDir, { recursive: true });
    cpSync(join(BUILTIN, 'templates.json'), join(skillDir, 'templates.json'));
    for (const name of [...EARLIER_SKILLS, ADDITIONS[0]!]) cpSync(join(BUILTIN, name), join(skillDir, name), { recursive: true });
  }
  const rt = makeRuntime(dir, {}, { builtinSkillDir: skillDir, skillHomeDir: join(dir, 'skill-home') });
  runtimes.push(rt);
  await rt.skills.discover('test');
  const agent = rt.agents.create({ ...BEFORE, provider: 'codex', preferredModel: 'astra', ...patch }, 'setup');
  const id = (name: string) => rt.skills.list().find((skill) => skill.origin === 'builtin' && skill.name === name)!.id;
  for (const name of EARLIER_SKILLS) rt.skills.assign({ skillId: id(name), agentId: agent.id, mode: ['lms-domain-modeling', 'testing-discipline'].includes(name) ? 'mandatory' : 'dynamic' }, 'setup');
  return { rt, agent, id, skillDir };
}

describe('existing Liora learning-delivery skill upgrade', () => {
  it('adds both new capabilities once to the unchanged historical profile without changing personal engine choices', async () => {
    const { rt, agent, id } = await installation();
    const before = rt.skills.assignments({ agentId: agent.id });
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual(ADDITIONS.map((skill) => ({ agent: 'Liora', skill, change: 'added' })));
    expect(rt.skills.assignments({ agentId: agent.id }).filter((rule) => ADDITIONS.some((name) => rule.skillId === id(name))).map((rule) => rule.mode)).toEqual(['dynamic', 'dynamic']);
    expect(rt.skills.assignments({ agentId: agent.id }).filter((rule) => before.some((old) => old.id === rule.id))).toEqual(before);
    expect(rt.agents.get(agent.id)).toEqual(agent);
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
  });

  it.each([
    { name: 'custom persona', patch: { persona: { ...BEFORE.persona, mustDo: 'Use my own learning workflow.' } } },
    { name: 'same-name custom agent', patch: { role: 'Custom role', persona: { expertise: 'My own instructions' } } },
    { name: 'renamed specialist', patch: { name: 'My teaching specialist' } },
    { name: 'inactive specialist', patch: { active: false } },
  ])('preserves $name', async ({ patch }) => {
    const { rt, agent } = await installation(patch);
    const before = rt.skills.assignments({ agentId: agent.id });
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
    expect(rt.skills.assignments({ agentId: agent.id })).toEqual(before);
    expect(rt.agents.get(agent.id)).toEqual(agent);
  });

  it('preserves a disabled rule and a previously removed rule', async () => {
    const { rt, agent, id } = await installation();
    rt.skills.assign({ skillId: id(ADDITIONS[0]!), agentId: agent.id, mode: 'disabled' }, 'user');
    const removed = rt.skills.assign({ skillId: id(ADDITIONS[1]!), agentId: agent.id, mode: 'dynamic' }, 'user');
    rt.skills.unassign(removed.id, 'user');
    const before = rt.skills.assignments({ agentId: agent.id });
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
    expect(rt.skills.assignments({ agentId: agent.id })).toEqual(before);
  });

  it('respects an explicit allowed-agent list and a blocked capability', async () => {
    const { rt, agent, id } = await installation();
    const other = rt.agents.create({ name: 'Course author', role: 'Writer', provider: 'codex' }, 'user');
    rt.skills.setAgents(id(ADDITIONS[0]!), [other.id], 'user');
    rt.skills.setActive(id(ADDITIONS[1]!), false, 'user');
    const before = rt.skills.assignments({ agentId: agent.id });
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
    expect(rt.skills.assignments({ agentId: agent.id })).toEqual(before);
    expect(rt.skills.get(id(ADDITIONS[1]!)).trust).toBe('blocked');
  });

  it('waits for both shipped skills before recording the one-time upgrade', async () => {
    const { rt, skillDir } = await installation({}, true);
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual([]);
    cpSync(join(BUILTIN, ADDITIONS[1]!), join(skillDir, ADDITIONS[1]!), { recursive: true });
    await rt.skills.discover('test');
    expect(upgradeTeamSkillRules(rt, 'system')).toEqual(ADDITIONS.map((skill) => ({ agent: 'Liora', skill, change: 'added' })));
  });
});
