import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { exportBuiltinCatalog } from '../../../scripts/exportBuiltinCatalog.ts';
import { DEFAULT_TEAM } from '../src/defaultTeam.ts';
import { GAME_ENGINE_SKILL_NAMES } from '../src/specialists/gameEngines.ts';
import { BUILT_IN_KEYS, builtInWorkflow } from '../src/workflow/steps.ts';
import { digest, validateBundle, type Bundle } from '../src/catalog/bundle.ts';
import { builtinAgentProfile, builtinAgentSkills, builtinAvatar, builtinSkillFiles, builtinSkillNames, verifiedBuiltinEntities } from '../src/catalog/builtins.ts';
import { buildBuiltinCatalog, curatedJson } from '../src/catalog/curated.ts';
import { BUILTIN_TEAM_PRESETS } from '../src/catalog/presets.ts';

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

describe('shipped public catalog export', () => {
  it('introduces every agent in their own voice without installation or model boilerplate', () => {
    const agents = buildBuiltinCatalog().filter(({ bundle }) => bundle.package.kind === 'agent');
    for (const { bundle, editorial } of agents) {
      const name = bundle.entities.agents[0]!.profile.name;
      for (const locale of ['en', 'hu', 'de'] as const) {
        const intro = editorial[locale];
        expect(intro.description).toContain(name);
        expect(intro.description).toMatch(locale === 'en' ? /^I(?:'|’)m / : locale === 'hu' ? /^[^.!?]+ vagyok[,\.] / : /^Ich bin /);
        expect(intro.readme).toContain(intro.description);
        expect(intro.readme).not.toMatch(/Primary engine:|Elsődleges motor:|Primäre Engine:|claude-code \/|antigravity:/);
        expect(intro.readme.length).toBeLessThan(1200);
      }
    }
  }, 30_000);

  it('covers every agent, skill, team and workflow with complete verified portable dependencies and localized benefits', () => {
    const packages = buildBuiltinCatalog();
    const grouped = (kind: string) => packages.filter(({ bundle }) => bundle.package.kind === kind);
    expect(grouped('agent')).toHaveLength(DEFAULT_TEAM.length);
    // Agent-private skills are embedded dependencies, never standalone public packages.
    expect(grouped('skill').map(({ bundle }) => bundle.entities.skills[0]!.name)).toEqual(builtinSkillNames().filter(name => !GAME_ENGINE_SKILL_NAMES.has(name)));
    expect(grouped('team')).toHaveLength(BUILTIN_TEAM_PRESETS.length);
    expect(grouped('workflow')).toHaveLength(BUILT_IN_KEYS.length);
    const entityBytes = new Map<string, string>();
    for (const { bundle, editorial } of packages) {
      expect(validateBundle(bundle)).toEqual(bundle);
      const entities = Object.values(bundle.entities).flat();
      expect(verifiedBuiltinEntities(bundle).size).toBe(entities.length);
      for (const entity of entities) {
        expect(entity.version).toMatch(/^1\.0\.0\+[a-f0-9]{24}$/);
        const previous = entityBytes.get(entity.id);
        if (previous) expect(curatedJson(entity)).toBe(previous);
        entityBytes.set(entity.id, curatedJson(entity));
      }
      for (const locale of ['en', 'hu', 'de'] as const) {
        expect(editorial[locale].name).toBeTruthy();
        expect(editorial[locale].description.length).toBeGreaterThan(40);
        expect(editorial[locale].readme).toContain(editorial[locale].description);
        expect(editorial[locale].requirements.length).toBeGreaterThan(0);
      }
      expect(editorial.hu.description).not.toBe(editorial.en.description);
      expect(editorial.de.description).not.toBe(editorial.en.description);
      expect(bundle.package.name).toBe(editorial.en.name);
    }
    const embeddedPrivateSkills = new Set<string>();
    for (const member of DEFAULT_TEAM) {
      const bundle = grouped('agent').find(({ bundle }) => bundle.package.id === `orqestria-agent-${member.name.toLowerCase()}`)!.bundle;
      const agent = bundle.entities.agents[0]!;
      expect(agent.profile).toEqual(builtinAgentProfile(member));
      expect(agent.skills).toEqual(builtinAgentSkills(member));
      expect(agent.avatar).toEqual(builtinAvatar(member).avatar);
      for (const skill of bundle.entities.skills) {
        if (!GAME_ENGINE_SKILL_NAMES.has(skill.name)) continue;
        embeddedPrivateSkills.add(skill.name);
        expect(skill.agentScope).toBe('assigned');
        expect(skill.files).toEqual(builtinSkillFiles(skill.name).files);
      }
      expect(bundle.entities.skills.map((skill) => skill.name).sort()).toEqual([...new Set(member.skills.map((skill) => skill.name))].sort());
    }
    expect(embeddedPrivateSkills).toEqual(GAME_ENGINE_SKILL_NAMES);
    for (const { bundle } of grouped('skill')) {
      const skill = bundle.entities.skills[0]!;
      const shipped = builtinSkillFiles(skill.name);
      expect(skill.files).toEqual(shipped.files);
      expect(bundle.blobs).toEqual(shipped.blobs);
      expect(skill.files.some((file) => file.path === 'SKILL.md')).toBe(true);
    }
    for (const preset of BUILTIN_TEAM_PRESETS) {
      const bundle = grouped('team').find(({ bundle }) => bundle.package.id === `orqestria-team-${preset.id}`)!.bundle;
      expect(bundle.entities.agents.map((agent) => agent.profile.name).sort()).toEqual([...preset.agentNames].sort());
    }
    for (const key of BUILT_IN_KEYS) {
      const bundle = grouped('workflow').find(({ bundle }) => bundle.package.id === `orqestria-workflow-${key}`)!.bundle;
      expect(bundle.entities.workflows[0]!.definition).toEqual({ ...builtInWorkflow(key), defaultFor: [] });
    }
  }, 30_000);

  it('writes byte-identical bundles and manifests across independent exports, with hashes of the actual bytes', () => {
    const first = mkdtempSync(join(tmpdir(), 'orqestria-curated-first-'));
    const second = mkdtempSync(join(tmpdir(), 'orqestria-curated-second-'));
    directories.push(first, second);
    const one = exportBuiltinCatalog(first), two = exportBuiltinCatalog(second);
    expect(one).toEqual(two);
    expect(readFileSync(join(first, 'manifest.json')).equals(readFileSync(join(second, 'manifest.json')))).toBe(true);
    for (const entry of one.packages) {
      const bytes = readFileSync(join(first, entry.file));
      expect(digest(bytes)).toBe(entry.sha256);
      expect(bytes.equals(readFileSync(join(second, entry.file)))).toBe(true);
      const bundle = JSON.parse(bytes.toString('utf8')) as Bundle;
      expect(bundle.package.id + '.orqestria.json').toBe(entry.file);
      // Planning packs remain documents; technology starters also carry runnable source.
      if (bundle.package.kind === 'project') {
        expect(bundle.package.id).toMatch(/^orqestria-project-(?:foundation|starter)-/);
        expect(bundle.entities.projects).toHaveLength(1);
        if (bundle.package.id.startsWith('orqestria-project-foundation-')) {
          expect(bundle.entities.projects[0]!.files.every((file) => file.path.endsWith('.md') && !file.executable)).toBe(true);
        } else {
          expect(bundle.entities.projects[0]!.files.some((file) => file.path === 'composer.lock' || file.path === 'package-lock.json')).toBe(true);
        }
      } else expect(bundle.entities.projects).toEqual([]);
      for (const entity of [...bundle.entities.skills, ...bundle.entities.agents, ...bundle.entities.teams]) expect(entity.origin).toMatch(/^orqestria-builtin-/);
      for (const workflow of bundle.entities.workflows) expect(workflow.origin).toMatch(/^orqestria-curated-workflow-/);
    }
  }, 30_000);
});
