import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { m } from '@orqestria/i18n';
import { buildBuiltinCatalog } from '../src/catalog/curated.ts';
import { DEFAULT_TEAM, seedDefaultTeam } from '../src/defaultTeam.ts';
import { ANTISLOP_SKILL_NAME, ANTISLOP_SKILL_RULES } from '../src/designSkills.ts';
import type { Runtime } from '../src/runtime.ts';
import { DYNAMIC_CHARS, loadSkillCatalog, parseSkillFile } from '../src/skills.ts';
import { upgradeTeamSkillRules } from '../src/teamSkillUpgrade.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const SHIPPED = resolve(dirname(fileURLToPath(import.meta.url)), '../skills');
const FRONTEND_UX_DESIGN_AGENTS = [
  'Aria', 'Clara', 'Mira', 'Pixel', 'Prism', 'Vera', 'Ada', 'A11y', 'Craft', 'Graph', 'Flow',
  'Basil', 'Cora', 'Dorian', 'Elara', 'Henrik', 'Iona', 'Leif', 'Maeve', 'Remy',
] as const;

const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
});

describe('anti-slop skill integration', () => {
  it('ships anti-slop with pinned MIT source, license notice, and size within dynamic budget', () => {
    const dir = join(SHIPPED, ANTISLOP_SKILL_NAME);
    const skillPath = join(dir, 'SKILL.md');
    const licensePath = join(dir, 'LICENSE');
    expect(existsSync(skillPath)).toBe(true);
    expect(existsSync(licensePath)).toBe(true);

    const raw = readFileSync(skillPath, 'utf8');
    expect(raw.length).toBeLessThanOrEqual(DYNAMIC_CHARS);
    const parsed = parseSkillFile(raw);
    expect(parsed.frontmatter).toMatchObject({
      name: 'anti-slop',
      source: 'https://github.com/miqdadbadjuber/anti-slop/blob/9504989f162a92b1996853eccbb3d8a86e73df68/skills/antislop/SKILL.md',
      license: 'MIT',
    });
    expect(parsed.body).toContain('Craftsmanship Standard');
    expect(parsed.body).toContain('ENERGY');
    expect(parsed.body).toContain('RHYTHM');
    expect(parsed.body).toContain('MOTION');
    expect(parsed.body).toContain('Delivery Gate');
    expect(parsed.body).toContain('Modified for Orqestria');
    expect(parsed.body).toContain('Licensed under [MIT](LICENSE).');

    const license = readFileSync(licensePath, 'utf8');
    expect(license).toContain('MIT License');
    expect(license).toContain('Copyright (c) 2026 Miqdad Badjuber (antislop)');
    expect(license).toContain('Copyright (c) 2026 Addy Osmani');

    const typeSafety = readFileSync(join(SHIPPED, 'type-safety-contracts/SKILL.md'), 'utf8');
    expect(typeSafety.length).toBeLessThanOrEqual(DYNAMIC_CHARS);
    expect(typeSafety).toContain('Anti-Slop Type Evidence');
    expect(typeSafety).toContain('no-widen-then-assert');
    expect(typeSafety).toContain('satisfies');
    expect(typeSafety).toContain('as unknown as T');
    expect(typeSafety).toContain('SAFETY:');
    expect(typeSafety).toContain('Promise<unknown>');
    expect(typeSafety).toContain('Record<string, unknown>');

    const testingDiscipline = readFileSync(join(SHIPPED, 'testing-discipline/SKILL.md'), 'utf8');
    expect(testingDiscipline).toContain('vi.mock');
    expect(testingDiscipline).toContain('jest.mock');

    const cleanChanges = readFileSync(join(SHIPPED, 'clean-changes/SKILL.md'), 'utf8');
    expect(cleanChanges.length).toBeLessThanOrEqual(DYNAMIC_CHARS);
    expect(cleanChanges).toContain('O(n^2)');
    expect(cleanChanges).toContain('type laundering');

    const codeReview = readFileSync(join(SHIPPED, 'code-review/SKILL.md'), 'utf8');
    expect(codeReview.length).toBeLessThanOrEqual(DYNAMIC_CHARS);
    expect(codeReview).toContain('type laundering');
    expect(codeReview).toContain('reduce');

    const contextualReview = readFileSync(join(SHIPPED, 'contextual-code-review/SKILL.md'), 'utf8');
    expect(contextualReview.length).toBeLessThanOrEqual(DYNAMIC_CHARS);
    expect(contextualReview).toContain('type laundering');

    const backendImpl = readFileSync(join(SHIPPED, 'backend-implementation/SKILL.md'), 'utf8');
    expect(backendImpl.length).toBeLessThanOrEqual(DYNAMIC_CHARS);
    expect(backendImpl).toContain('satisfies');
    expect(backendImpl).toContain('SAFETY:');
  });

  it('assigns anti-slop to all built-in frontend, UX and designer agents and excludes unrelated backend agents', async () => {
    expect(Object.keys(ANTISLOP_SKILL_RULES).sort()).toEqual([...FRONTEND_UX_DESIGN_AGENTS].sort());
    const catalog = loadSkillCatalog(SHIPPED);
    expect(catalog.defaults).toContain(ANTISLOP_SKILL_NAME);
    expect(catalog.assignedOnly).toContain(ANTISLOP_SKILL_NAME);
    for (const templateId of ['ui-design', 'website', 'landing-page', 'saas', 'mobile-app']) {
      const tpl = catalog.templates.find((entry) => entry.id === templateId);
      expect(tpl?.skills.map((entry) => entry.name), templateId).toContain(ANTISLOP_SKILL_NAME);
    }

    const dir = scratchDir();
    const rt = makeRuntime(dir, { dbPath: ':memory:' }, { builtinSkillDir: SHIPPED, skillHomeDir: join(dir, 'home') });
    runtimes.push(rt);
    await rt.skills.discover('test');
    const seeded = seedDefaultTeam(rt, 'test');
    const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'UI craftsmanship' }, 'test');
    const skillId = rt.skills.builtinIdByName(ANTISLOP_SKILL_NAME)!;
    expect(rt.skills.get(skillId)).toMatchObject({ agentScope: 'assigned', usable: true, executable: [] });

    for (const name of FRONTEND_UX_DESIGN_AGENTS) {
      const agent = seeded.find((candidate) => candidate.name === name)!;
      const selected = rt.skills.select({
        agentId: agent.id,
        projectId: project.id,
        phase: 'implementation',
        skillIds: [skillId],
      });
      const hit = selected.selected.find((entry) => entry.name === ANTISLOP_SKILL_NAME);
      expect(hit, `${name} should select anti-slop`).toBeDefined();
      expect(hit?.body).not.toContain('[… truncated]');
      // The design playbooks are read on demand from the skill's own folder, outside the prompt budget.
      expect(hit?.body).toContain(`Support files root: ${join(SHIPPED, ANTISLOP_SKILL_NAME)}`);
    }
    for (const rel of ['craft-floor.md', 'critique-rubric.md', 'audit.md', 'polish.md', 'LICENSE', 'NOTICE.md', 'README.md']) {
      expect(existsSync(join(SHIPPED, ANTISLOP_SKILL_NAME, 'references/impeccable', rel)), rel).toBe(true);
    }

    const leo = seeded.find((candidate) => candidate.name === 'Leo')!;
    const backendSelected = rt.skills.select({
      agentId: leo.id,
      projectId: project.id,
      phase: 'implementation',
      skillIds: [skillId],
      pinnedSkillIds: [skillId],
    });
    expect(backendSelected.selected.some((entry) => entry.name === ANTISLOP_SKILL_NAME)).toBe(false);
    expect(backendSelected.skipped).toContainEqual(expect.objectContaining({
      skillId,
      reason: expect.stringContaining('limited to its assigned agents'),
    }));
  });

  it('upgrades existing default frontend, UX and designer agents once without overwriting custom or removed rules', async () => {
    const dir = scratchDir();
    const rt = makeRuntime(dir, { dbPath: ':memory:' }, { builtinSkillDir: SHIPPED, skillHomeDir: join(dir, 'home') });
    runtimes.push(rt);
    await rt.skills.discover('test');
    for (const key of [
      'team.defaultSkillRulesUpgraded',
      'team.unitySpecialistSkills20261024',
      'team.businessProjectFoundations20261025',
      'team.applicationStarterFoundations20261025',
      'team.learningDeliverySkills20261027',
      'team.designWorkflowSkills20261031',
    ]) {
      rt.skills.runOnce(key, () => undefined);
    }
    for (const name of FRONTEND_UX_DESIGN_AGENTS) {
      const member = DEFAULT_TEAM.find((candidate) => candidate.name === name)!;
      rt.agents.create({
        name: member.name,
        role: member.role,
        avatarUrl: member.avatarUrl,
        persona: { ...member.persona },
        provider: 'codex',
        preferredModel: 'astra',
      }, 'setup');
    }
    const changes = upgradeTeamSkillRules(rt, 'system');
    expect(changes.filter((change) => change.skill === ANTISLOP_SKILL_NAME).map((change) => change.agent).sort())
      .toEqual([...FRONTEND_UX_DESIGN_AGENTS].sort());
    expect(upgradeTeamSkillRules(rt, 'system').filter((change) => change.skill === ANTISLOP_SKILL_NAME)).toEqual([]);
  });

  it('exports localized catalog package and agent dependencies in English, Hungarian and German', () => {
    const catalog = buildBuiltinCatalog();
    const pkg = catalog.find(({ bundle }) => bundle.package.id === 'orqestria-skill-anti-slop');
    expect(pkg).toBeDefined();
    for (const locale of ['en', 'hu', 'de'] as const) {
      expect(pkg!.editorial[locale].name).toBe(m.skills_anti_slop_name({}, { locale }));
      expect(pkg!.editorial[locale].description).toBe(m.skills_anti_slop_description({}, { locale }));
      expect(pkg!.editorial[locale].readme).toContain(m.skills_anti_slop_readme({}, { locale }));
      expect(pkg!.editorial[locale].readme).toContain('https://github.com/miqdadbadjuber/anti-slop/blob/9504989f162a92b1996853eccbb3d8a86e73df68/skills/antislop/SKILL.md');
    }
    for (const name of FRONTEND_UX_DESIGN_AGENTS) {
      const agentPkg = catalog.find(({ bundle }) => bundle.package.id === `orqestria-agent-${name.toLowerCase()}`)!;
      expect(agentPkg.bundle.entities.skills.map((skill) => skill.name), name).toContain(ANTISLOP_SKILL_NAME);
    }
  });

  it('embeds showcase README architecture and differential testing harness rules across skills and specialist personas', () => {
    const devDoc = readFileSync(join(SHIPPED, 'developer-documentation/SKILL.md'), 'utf8');
    expect(devDoc).toContain('hero banner');
    expect(devDoc).toContain('quick-navigation');
    expect(devDoc).toContain('user-visible gaps');
    expect(devDoc).toContain('2-column');

    const factCheck = readFileSync(join(SHIPPED, 'doc-fact-checking/SKILL.md'), 'utf8');
    expect(factCheck).toContain('differential harness');
    expect(factCheck).toContain('user-visible gaps');

    const docVerify = readFileSync(join(SHIPPED, 'doc-verification/SKILL.md'), 'utf8');
    expect(docVerify).toContain('quick-navigation');
    expect(docVerify).toContain('badge');

    const docBlueprint = readFileSync(join(SHIPPED, 'documentation-blueprint/SKILL.md'), 'utf8');
    expect(docBlueprint).toContain('hero banner');
    expect(docBlueprint).toContain('quick-navigation');

    const visualBrief = readFileSync(join(SHIPPED, 'visual-asset-brief/SKILL.md'), 'utf8');
    expect(visualBrief).toContain('hero banner');
    expect(visualBrief).toContain('2-column');

    const testOracle = readFileSync(join(SHIPPED, 'test-oracle-generator-validation/SKILL.md'), 'utf8');
    expect(testOracle).toContain('Differential');
    expect(testOracle).toContain('user-visible gaps');

    const propTest = readFileSync(join(SHIPPED, 'property-based-testing/SKILL.md'), 'utf8');
    expect(propTest).toContain('differential');

    const statefulTest = readFileSync(join(SHIPPED, 'stateful-model-based-testing/SKILL.md'), 'utf8');
    expect(statefulTest).toContain('Differential');
    expect(statefulTest).toContain('twin');

    const charChecks = readFileSync(join(SHIPPED, 'characterization-regression-checks/SKILL.md'), 'utf8');
    expect(charChecks).toContain('Differential');
    expect(charChecks).toContain('user-visible gaps');

    const archMigration = readFileSync(join(SHIPPED, 'incremental-architecture-migration/SKILL.md'), 'utf8');
    expect(archMigration).toContain('differential');
    expect(archMigration).toContain('user-visible gaps');

    const protoSpec = readFileSync(join(SHIPPED, 'protocol-spec-reference-analysis/SKILL.md'), 'utf8');
    expect(protoSpec).toContain('Differential');

    const testingDiscipline = readFileSync(join(SHIPPED, 'testing-discipline/SKILL.md'), 'utf8');
    expect(testingDiscipline).toContain('differential');

    const codeReview = readFileSync(join(SHIPPED, 'code-review/SKILL.md'), 'utf8');
    expect(codeReview).toContain('differential');

    const byName = new Map(DEFAULT_TEAM.map((member) => [member.name, member]));
    expect(JSON.stringify(byName.get('Cleo')?.persona)).toContain('hero banner');
    expect(JSON.stringify(byName.get('Proof')?.persona)).toContain('differential');
    expect(JSON.stringify(byName.get('Quinn')?.persona)).toContain('differential');
    expect(JSON.stringify(byName.get('Atlas')?.persona)).toContain('differential');
    expect(JSON.stringify(byName.get('Orion')?.persona)).toContain('differential');
    expect(JSON.stringify(byName.get('Radar')?.persona)).toContain('differential');
  });
});
