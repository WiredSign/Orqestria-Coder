import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_TEAM, seedDefaultTeam, seedMissingDefaultTeam } from '../src/defaultTeam.ts';
import { ALL_SPECIALISTS, DOMAIN_SPECIALISTS, SPECIALISTS } from '../src/specialists/index.ts';
import { specialistUiData } from '../../../scripts/specialistUiData.ts';
import { buildBuiltinCatalog } from '../src/catalog/curated.ts';
import { validateBundle } from '../src/catalog/bundle.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const ROOT = resolve(import.meta.dirname, '../../..');
const BUILTIN = join(ROOT, 'packages/server/skills');
const runtimes: Runtime[] = [];
// Preserve fixture databases for recovery; no data removal is authorized by these tests.
afterEach(() => { for (const runtime of runtimes.splice(0)) runtime.close(); });
async function fixture() {
  const dir = scratchDir();
  const rt = makeRuntime(dir, {}, { skillHomeDir: join(dir, 'skill-home'), builtinSkillDir: BUILTIN });
  runtimes.push(rt);
  await rt.skills.discover('test');
  return { dir, rt };
}

const EXPECTED = [
  { name: 'Liora', role: 'Learning management system (LMS) developer', portrait: 'liora.png', skills: ['lms-domain-modeling', 'learning-content-production', 'lms-commerce-enrolment', 'learning-progress-assessment', 'learning-interoperability', 'testing-discipline', 'authorization-verification', 'web-accessibility', 'api-integration'] },
  { name: 'Silas', role: 'Recruitment and applicant tracking system (ATS) developer', portrait: 'silas.png', skills: ['ats-domain-modeling', 'recruitment-workflow-integrations', 'recruitment-data-lifecycle', 'testing-discipline', 'authorization-verification', 'secure-coding', 'api-integration'] },
] as const;

describe('domain specialist configuration', () => {
  it.each(EXPECTED)('ships $name with the real domain role, portrait and dedicated skill assignments', (expected) => {
    const member = DEFAULT_TEAM.find((agent) => agent.name === expected.name);
    expect(member, expected.name).toBeDefined();
    expect(member?.role).toBe(expected.role);
    expect(member?.avatarUrl).toBe(`/agents/portraits/${expected.portrait}`);
    expect(member?.skills.map((skill) => skill.name).sort()).toEqual([...expected.skills].sort());
    expect(member?.skills.filter((skill) => skill.mode === 'mandatory')).toHaveLength(2);
  });
});


describe('domain specialist integration', () => {
  it('extends the installed and UI catalogs while preserving the original forty-specialist batch', () => {
    expect(SPECIALISTS).toHaveLength(40);
    expect(DOMAIN_SPECIALISTS).toHaveLength(2);
    expect(new Set(DEFAULT_TEAM.map((member) => member.name)).size).toBe(DEFAULT_TEAM.length);
    expect(specialistUiData().map((member) => member.name).sort()).toEqual(ALL_SPECIALISTS.map((member) => member.name).sort());
    for (const specialist of ALL_SPECIALISTS) expect(DEFAULT_TEAM.filter((member) => member.name === specialist.name)).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(ROOT, 'packages/ui/src/specialistCatalog.json'), 'utf8'))).toEqual(specialistUiData());
    for (const definition of DOMAIN_SPECIALISTS) {
      expect(SPECIALISTS.some((member) => member.name === definition.name)).toBe(false);
      const image = readFileSync(join(ROOT, 'packages/ui/assets/agents/portraits', definition.portrait));
      expect(image.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      expect([image.readUInt32BE(16), image.readUInt32BE(20)]).toEqual([576, 576]);
      expect(definition.skills.every((skill) => skill.when.length > 20)).toBe(true);
    }
  });

  it('seeds the real domain assignments and selects both complete mandatory skills', async () => {
    const { dir, rt } = await fixture();
    const seeded = seedDefaultTeam(rt, 'test');
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    const byId = new Map(rt.skills.list().map((skill) => [skill.id, skill]));
    for (const definition of DOMAIN_SPECIALISTS) {
      const agent = seeded.find((member) => member.name === definition.name)!;
      const assignments = rt.skills.assignments({ agentId: agent.id });
      expect(assignments.map((rule) => [byId.get(rule.skillId)?.name, rule.mode]).sort()).toEqual(definition.skills.map((skill) => [skill.name, skill.mode]).sort());
      const selection = rt.skills.select({ agentId: agent.id, projectId: project.id, phase: 'implementation' });
      for (const rule of definition.skills.filter((skill) => skill.mode === 'mandatory')) {
        const loaded = selection.selected.find((skill) => skill.name === rule.name);
        const source = [...byId.values()].find((skill) => skill.name === rule.name)!;
        expect(loaded?.mode).toBe('mandatory');
        expect(loaded?.body).toBe(rt.skills.get(source.id).body);
      }
      expect(selection.selected.reduce((size, skill) => size + skill.body.length, 0)).toBeLessThanOrEqual(20_000);
      if (definition.name === 'Liora') {
        const journeySkills = ['learning-content-production', 'lms-commerce-enrolment', 'learning-progress-assessment'];
        const journey = rt.skills.select({ agentId: agent.id, projectId: project.id, phase: 'implementation', skillIds: journeySkills.map(name => rt.skills.builtinIdByName(name)!) });
        expect(journey.selected.filter((skill) => skill.mode === 'dynamic').map((skill) => skill.name).sort()).toEqual([...journeySkills].sort());
        for (const loaded of journey.selected) {
          const source = [...byId.values()].find((skill) => skill.name === loaded.name)!;
          expect(loaded.body, loaded.name).toBe(rt.skills.get(source.id).body);
        }
        expect(journey.selected.reduce((size, skill) => size + skill.body.length, 0)).toBeLessThanOrEqual(20_000);
      }
    }
  });

  it('backfills new specialists once while preserving a customized existing identity and renamed specialist', async () => {
    const { rt } = await fixture();
    const custom = rt.agents.create({ name: 'Liora', role: 'Custom role', provider: 'claude-code', preferredModel: 'claude-opus-5-5', preferredEffort: 'high', persona: { expertise: 'Keep my instructions' } }, 'user');
    const added = seedMissingDefaultTeam(rt, 'test').added;
    expect(added.filter((agent) => DOMAIN_SPECIALISTS.some((member) => member.name === agent.name)).map((agent) => agent.name)).toEqual(['Silas']);
    expect(rt.agents.get(custom.id)).toMatchObject({ role: 'Custom role', preferredModel: 'claude-opus-5-5', persona: { expertise: 'Keep my instructions' } });
    expect(rt.skills.assignments({ agentId: custom.id })).toEqual([]);
    const silas = added.find((agent) => agent.name === 'Silas')!;
    rt.agents.update(silas.id, { name: 'My recruitment engineer' }, 'user');
    expect(seedMissingDefaultTeam(rt, 'test').added).toEqual([]);
    expect(rt.agents.get(silas.id).name).toBe('My recruitment engineer');
  });

  it('round-trips both canonical agent bundles with their portraits and all assigned skills', async () => {
    const packages = buildBuiltinCatalog();
    for (const expected of EXPECTED) {
      const { rt } = await fixture();
      const bundle = packages.find((entry) => entry.bundle.package.id === `orqestria-agent-${expected.name.toLowerCase()}`)!.bundle;
      const decoded = validateBundle(JSON.parse(JSON.stringify(bundle)));
      expect(decoded.entities.skills.map((skill) => skill.name).sort()).toEqual([...expected.skills].sort());
      const preview = await rt.catalog.preview({ bundle: decoded });
      const receipt = await rt.catalog.install({ previewId: preview.previewId, confirm: true }, 'test');
      const installed = rt.agents.get(receipt.root);
      expect(installed).toMatchObject({ name: expected.name, role: expected.role });
      expect(rt.skills.assignments({ agentId: installed.id })).toHaveLength(expected.skills.length);
      const exported = await rt.catalog.export({ kind: 'agent', id: installed.id, package: { id: `roundtrip-${expected.name.toLowerCase()}`, version: '1.0.0', name: expected.name, description: 'Domain specialist roundtrip', readme: '', requirements: [] } });
      expect(validateBundle(exported)).toEqual(exported);
      expect(exported.entities.skills.map((skill) => skill.name).sort()).toEqual([...expected.skills].sort());
      expect(exported.entities.agents[0]?.profile).toEqual(decoded.entities.agents[0]?.profile);
      expect(exported.entities.agents[0]?.avatar).toEqual(decoded.entities.agents[0]?.avatar);
      expect(exported.blobs).toEqual(decoded.blobs);
    }
  }, 30_000);
});
