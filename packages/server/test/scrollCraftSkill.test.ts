import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { m } from '@orqestria/i18n';
import { buildBuiltinCatalog } from '../src/catalog/curated.ts';
import { DEFAULT_TEAM, seedDefaultTeam } from '../src/defaultTeam.ts';
import { SCROLL_CRAFT_SKILL_NAME, SCROLL_CRAFT_SKILL_RULES } from '../src/designSkills.ts';
import type { Runtime } from '../src/runtime.ts';
import { DYNAMIC_CHARS, loadSkillCatalog, parseSkillFile } from '../src/skills.ts';
import { upgradeTeamSkillRules } from '../src/teamSkillUpgrade.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const SHIPPED = resolve(dirname(fileURLToPath(import.meta.url)), '../skills');
const UPSTREAM_COMMIT = '75d81f74e83692add18cd7a8a8e078b8a887a579';
const UPSTREAM_SOURCE = `https://github.com/nateherkai/scroll-craft/tree/${UPSTREAM_COMMIT}/plugins/nateherk-design/skills/scroll-craft`;
const LANDING_HOMEPAGE_AGENTS = [
  'Aria', 'Clara', 'Mira', 'Pixel', 'Prism', 'Vera', 'Ada', 'A11y',
] as const;

const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
});

describe('scroll-craft skill integration', () => {
  it('ships scroll-craft with engine, references, scripts, templates, pinned MIT source, and size within dynamic budget', () => {
    const dir = join(SHIPPED, SCROLL_CRAFT_SKILL_NAME);
    const skillPath = join(dir, 'SKILL.md');
    const licensePath = join(dir, 'LICENSE');
    expect(existsSync(skillPath)).toBe(true);
    expect(existsSync(licensePath)).toBe(true);
    for (const rel of [
      'UPSTREAM.md',
      'CHANGELOG.md',
      'engine/scrollcraft.js',
      'engine/scrollcraft.css',
      'references/orqestria.md',
      'references/upstream-skill.md',
      'references/approved-collection.md',
      'references/assets.md',
      'references/device-diag.html',
      'references/devices.md',
      'references/feel.md',
      'references/hero-depth.md',
      'references/taste.md',
      'references/template.html',
      'references/uniqueness.md',
      'references/verify.md',
      'references/worldflight.md',
      'references/worlds.md',
      'scripts/doctor.mjs',
      'scripts/encode.sh',
      'scripts/kie.mjs',
      'scripts/serve.mjs',
      'scripts/shoot.mjs',
      'scripts/workspace.mjs',
      'scripts/worldflight-assert.mjs',
      'templates/FINGERPRINTS.md',
    ]) {
      expect(existsSync(join(dir, rel)), rel).toBe(true);
    }

    const raw = readFileSync(skillPath, 'utf8');
    expect(raw.length).toBeLessThanOrEqual(DYNAMIC_CHARS);
    const parsed = parseSkillFile(raw);
    expect(parsed.frontmatter).toMatchObject({
      name: 'scroll-craft',
      source: UPSTREAM_SOURCE,
      license: 'MIT',
    });
    expect(parsed.body).toContain('Modified for Orqestria');
    expect(parsed.body).toContain('references/orqestria.md');
    expect(parsed.body).toContain('references/upstream-skill.md');
    expect(parsed.body).toContain('engine/scrollcraft.js');
    expect(parsed.body).toContain('engine/scrollcraft.css');
    expect(parsed.body).toContain('prefers-reduced-motion');

    const license = readFileSync(licensePath, 'utf8');
    expect(license).toContain('MIT License');
    expect(license).toContain('Copyright (c) 2026 Nate Herk');
  });

  it('assigns scroll-craft to all landing-page and homepage design/frontend agents and excludes unrelated backend agents', async () => {
    expect(Object.keys(SCROLL_CRAFT_SKILL_RULES).sort()).toEqual([...LANDING_HOMEPAGE_AGENTS].sort());
    const catalog = loadSkillCatalog(SHIPPED);
    expect(catalog.defaults).toContain(SCROLL_CRAFT_SKILL_NAME);
    expect(catalog.assignedOnly).toContain(SCROLL_CRAFT_SKILL_NAME);
    for (const templateId of ['ui-design', 'website', 'landing-page']) {
      const tpl = catalog.templates.find((entry) => entry.id === templateId);
      expect(tpl?.skills.map((entry) => entry.name), templateId).toContain(SCROLL_CRAFT_SKILL_NAME);
    }

    const dir = scratchDir();
    const rt = makeRuntime(dir, { dbPath: ':memory:' }, { builtinSkillDir: SHIPPED, skillHomeDir: join(dir, 'home') });
    runtimes.push(rt);
    await rt.skills.discover('test');
    const seeded = seedDefaultTeam(rt, 'test');
    const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Landing page scroll craft' }, 'test');
    const skillId = rt.skills.builtinIdByName(SCROLL_CRAFT_SKILL_NAME)!;
    expect(rt.skills.get(skillId)).toMatchObject({ agentScope: 'assigned', usable: true });

    for (const name of LANDING_HOMEPAGE_AGENTS) {
      const agent = seeded.find((candidate) => candidate.name === name)!;
      const selected = rt.skills.select({
        agentId: agent.id,
        projectId: project.id,
        phase: 'design',
        skillIds: [skillId],
      });
      const hit = selected.selected.find((entry) => entry.name === SCROLL_CRAFT_SKILL_NAME);
      expect(hit, `${name} should select scroll-craft`).toBeDefined();
      expect(hit?.body).not.toContain('[… truncated]');
    }

    const leo = seeded.find((candidate) => candidate.name === 'Leo')!;
    const backendSelected = rt.skills.select({
      agentId: leo.id,
      projectId: project.id,
      phase: 'design',
      skillIds: [skillId],
      pinnedSkillIds: [skillId],
    });
    expect(backendSelected.selected.some((entry) => entry.name === SCROLL_CRAFT_SKILL_NAME)).toBe(false);
    expect(backendSelected.skipped).toContainEqual(expect.objectContaining({
      skillId,
      reason: expect.stringContaining('limited to its assigned agents'),
    }));
  });

  it('upgrades existing default landing-page and homepage agents once without overwriting custom or removed rules', async () => {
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
      'team.antiSlopSkills20261108',
    ]) {
      rt.skills.runOnce(key, () => undefined);
    }
    for (const name of LANDING_HOMEPAGE_AGENTS) {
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
    expect(changes.filter((change) => change.skill === SCROLL_CRAFT_SKILL_NAME).map((change) => change.agent).sort())
      .toEqual([...LANDING_HOMEPAGE_AGENTS].sort());
    expect(upgradeTeamSkillRules(rt, 'system').filter((change) => change.skill === SCROLL_CRAFT_SKILL_NAME)).toEqual([]);
  });

  it('exports localized catalog package and agent dependencies in English, Hungarian and German', () => {
    const catalog = buildBuiltinCatalog();
    const pkg = catalog.find(({ bundle }) => bundle.package.id === 'orqestria-skill-scroll-craft');
    expect(pkg).toBeDefined();
    const paths = pkg!.bundle.entities.skills[0]!.files.map((file) => file.path);
    for (const path of ['SKILL.md', 'LICENSE', 'UPSTREAM.md', 'references/orqestria.md', 'references/upstream-skill.md', 'engine/scrollcraft.js', 'engine/scrollcraft.css', 'templates/FINGERPRINTS.md']) {
      expect(paths).toContain(path);
    }
    for (const locale of ['en', 'hu', 'de'] as const) {
      expect(pkg!.editorial[locale].name).toBe(m.skills_scroll_craft_name({}, { locale }));
      expect(pkg!.editorial[locale].description).toBe(m.skills_scroll_craft_description({}, { locale }));
      expect(pkg!.editorial[locale].readme).toContain(m.skills_scroll_craft_readme({}, { locale }));
      expect(pkg!.editorial[locale].readme).toContain(UPSTREAM_SOURCE);
    }
    for (const name of LANDING_HOMEPAGE_AGENTS) {
      const agentPkg = catalog.find(({ bundle }) => bundle.package.id === `orqestria-agent-${name.toLowerCase()}`)!;
      expect(agentPkg.bundle.entities.skills.map((skill) => skill.name), name).toContain(SCROLL_CRAFT_SKILL_NAME);
    }
  });
});
