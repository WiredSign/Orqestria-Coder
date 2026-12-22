import { ANTISLOP_SKILL_NAME, ANTISLOP_SKILL_RULES } from '../src/designSkills.ts';
import { BUSINESS_FOUNDATIONS_AGENTS } from '../src/businessFoundations.ts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_TEAM, seedDefaultTeam, seedMissingDefaultTeam } from '../src/defaultTeam.ts';
import { SPECIALISTS, specialistMember } from '../src/specialists/index.ts';
import { type Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';
import { specialistUiData } from '../../../scripts/specialistUiData.ts';

const ROOT = resolve(import.meta.dirname, '../../..');
const BUILTIN = join(ROOT, 'packages/server/skills');
const dirs: string[] = [];
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  for (const dir of dirs.splice(0)) cleanup(dir);
});

async function fixture() {
  const dir = scratchDir();
  dirs.push(dir);
  const rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: BUILTIN });
  runtimes.push(rt);
  await rt.skills.discover('test');
  return { dir, rt };
}

describe('specialist expansion', () => {
  it('uses all 40 unique original 576px PNG portraits and distinct profiles with seven explicit skill rules', () => {
    expect(SPECIALISTS).toHaveLength(40);
    expect(JSON.parse(readFileSync(join(ROOT, 'packages/ui/src/specialistCatalog.json'), 'utf8'))).toEqual(specialistUiData());
    expect(new Set(DEFAULT_TEAM.map((a) => a.name)).size).toBe(DEFAULT_TEAM.length);
    expect(new Set(SPECIALISTS.map((a) => a.id)).size).toBe(40);
    expect(SPECIALISTS.filter((a) => a.portrait.endsWith('-w.png'))).toHaveLength(20);
    const hashes = new Set<string>();
    const manifest = JSON.parse(readFileSync(join(ROOT, 'docs/research/2026-10-25-specialist-portraits.json'), 'utf8')) as Array<{ file: string; sha256: string }>;
    for (const definition of SPECIALISTS) {
      const bytes = readFileSync(join(ROOT, 'packages/ui/assets/agents/portraits', definition.portrait));
      expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([576, 576]);
      const hash = createHash('sha256').update(bytes).digest('hex');
      hashes.add(hash);
      expect(hash).toBe(manifest.find((entry) => entry.file === definition.portrait)?.sha256);
      expect(definition.skills, definition.name).toHaveLength(7);
      expect(new Set(definition.skills.map((s) => s.name)).size).toBe(7);
      expect(definition.skills.filter((s) => s.mode === 'mandatory')).toHaveLength(2);
      expect(definition.sources.length).toBeGreaterThan(0);
      for (const rule of definition.skills) {
        expect(rule.when.length).toBeGreaterThan(20);
        expect(readFileSync(join(BUILTIN, rule.name, 'SKILL.md'), 'utf8').length).toBeGreaterThan(200);
      }
      const member = specialistMember(definition);
      expect(member.persona.mustDo).toContain(definition.skills[0]!.when);
      expect(member.fallbackEngines.every((e) => e.provider !== member.provider)).toBe(true);
    }
    expect(hashes.size).toBe(40);
    expect(SPECIALISTS.map((a) => Number.parseInt(a.portrait, 10)).sort((a, b) => a - b)).toEqual(Array.from({ length: 40 }, (_, i) => 143 + i));
  });

  it('seeds real skill assignments and loads both mandatory skills within the runtime budget', async () => {
    const { dir, rt } = await fixture();
    const seeded = seedDefaultTeam(rt, 'test');
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    const skillsById = new Map(rt.skills.list().map((s) => [s.id, s]));
    for (const definition of SPECIALISTS) {
      const agent = seeded.find((a) => a.name === definition.name)!;
      const rules = rt.skills.assignments({ agentId: agent.id });
      const foundationRules = rules.filter((rule) => skillsById.get(rule.skillId)?.name === 'business-project-foundations');
      const antiSlopRules = rules.filter((rule) => skillsById.get(rule.skillId)?.name === ANTISLOP_SKILL_NAME);
      const specialistRules = rules.filter((rule) => !['business-project-foundations', ANTISLOP_SKILL_NAME].includes(skillsById.get(rule.skillId)?.name ?? ''));
      expect(antiSlopRules.map((rule) => [rule.phase, rule.mode]).sort(), definition.name).toEqual(
        (ANTISLOP_SKILL_RULES[definition.name] ?? []).flatMap((rule) => (rule.phases ?? [null]).map((phase) => [phase, rule.mode])).sort());
      expect(specialistRules.map((r) => [skillsById.get(r.skillId)?.name, r.mode]).sort()).toEqual(definition.skills.map((r) => [r.name, r.mode]).sort());
      expect(specialistRules.every((r) => r.phase === null)).toBe(true);
      const planner = (BUSINESS_FOUNDATIONS_AGENTS as readonly string[]).includes(definition.name);
      expect(foundationRules.map((rule) => [rule.phase, rule.mode]).sort()).toEqual(planner
        ? ['chat', 'decision', 'design', 'implementation_plan', 'investigation', 'planning', 'specification'].map((phase) => [phase, 'mandatory']) : []);
      const selection = rt.skills.select({ agentId: agent.id, projectId: project.id, phase: 'implementation' });
      for (const rule of definition.skills.filter((s) => s.mode === 'mandatory')) {
        const loaded = selection.selected.find((s) => s.name === rule.name);
        expect(loaded?.mode, `${definition.name}: ${rule.name}`).toBe('mandatory');
        const source = [...skillsById.values()].find((s) => s.name === rule.name)!;
        expect(loaded?.body).toBe(rt.skills.get(source.id).body);
      }
      expect(selection.selected.reduce((n, s) => n + s.body.length, 0)).toBeLessThanOrEqual(20000);
    }
    const primarySkills = SPECIALISTS.map((definition) => [...skillsById.values()].find((skill) => skill.name === definition.skills[0]!.name)!);
    expect(primarySkills.every((skill) => skill.agentScope === 'assigned')).toBe(true);
    const generalist = seeded.find((agent) => agent.name === 'Leo')!;
    const forced = rt.skills.select({ agentId: generalist.id, projectId: project.id, phase: 'implementation', pinnedSkillIds: primarySkills.map((s) => s.id) });
    expect(forced.selected.some((skill) => primarySkills.some((primary) => primary.id === skill.skillId))).toBe(false);
    expect(forced.skipped.filter((s) => s.reason.includes('limited to its assigned agents'))).toHaveLength(40);
  });

  it('backfills existing teams once, preserving edited, renamed, deleted and disabled choices', async () => {
    const { dir, rt } = await fixture();
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    const first = SPECIALISTS[0]!;
    const second = SPECIALISTS[1]!;
    rt.agents.create({ name: 'Existing colleague', role: 'Custom role', provider: 'codex' }, 'user');
    const customized = rt.agents.create({ name: first.name, role: 'User-defined role', provider: 'codex', preferredModel: 'gpt-5.6-luna', fallbackModels: [], preferredEffort: null, persona: { expertise: 'Keep these instructions' } }, 'user');
    const added = seedMissingDefaultTeam(rt, 'system').added;
    expect(added.filter((a) => SPECIALISTS.some((s) => s.name === a.name))).toHaveLength(39);
    expect(rt.agents.get(customized.id).persona.expertise).toBe('Keep these instructions');
    expect(rt.agents.get(customized.id)).toMatchObject({ provider: 'codex', preferredModel: 'gpt-5.6-luna', fallbackEngines: [] });
    expect(rt.skills.assignments({ agentId: customized.id })).toEqual([]);
    const renamed = rt.agents.list().find((a) => a.name === second.name)!;
    rt.agents.update(renamed.id, { name: 'My specialist' }, 'user');
    const rule = rt.skills.assignments({ agentId: renamed.id })[0]!;
    const disabled = rt.skills.assign({ skillId: rule.skillId, agentId: renamed.id, mode: 'disabled' }, 'user');
    rt.db.prepare('DELETE FROM agents WHERE id = ?').run(customized.id);
    await rt.skills.discover('system');
    expect(seedMissingDefaultTeam(rt, 'system').added).toEqual([]);
    expect(rt.skills.assignments({ agentId: renamed.id }).find((r) => r.id === disabled.id)).toEqual(disabled);
    // A global disable still wins over the newly phase-scoped mandatory rule and explicit pins.
    for (const phase of ['chat', 'investigation', 'implementation']) {
      const selection = rt.skills.select({ agentId: renamed.id, projectId: project.id, phase,
        pinnedSkillIds: [rule.skillId] });
      expect(selection.selected.some((skill) => skill.skillId === rule.skillId)).toBe(false);
    }
    expect(rt.agents.list().some((a) => a.name === first.name || a.name === second.name)).toBe(false);
  });
});
