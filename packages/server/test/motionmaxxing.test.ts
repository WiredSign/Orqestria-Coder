import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildBuiltinCatalog } from '../src/catalog/curated.ts';
import { DEFAULT_TEAM } from '../src/defaultTeam.ts';
import { BUILTIN_SKILL_DIR, DYNAMIC_CHARS, loadSkillCatalog, parseSkillFile } from '../src/skills.ts';
import { builtinAgentProfile } from '../src/catalog/builtins.ts';
import { upgradeTeamSkillRules } from '../src/teamSkillUpgrade.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

describe('motionmaxxing integration', () => {
  it('adds the skill to an existing default Pixel while preserving disabled rules', async () => {
    const dir = scratchDir();
    const rt = makeRuntime(dir, { dbPath: ':memory:' }, { builtinSkillDir: BUILTIN_SKILL_DIR, skillHomeDir: join(dir, 'home') });
    try {
      await rt.skills.discover('test');
      const pixel = rt.agents.create(builtinAgentProfile(DEFAULT_TEAM.find(agent => agent.name === 'Pixel')!), 'test');
      const skillId = rt.skills.builtinIdByName('motionmaxxing')!;
      expect(rt.skills.get(skillId).usable).toBe(true);
      upgradeTeamSkillRules(rt, 'test');
      expect(rt.skills.assignments({ agentId: pixel.id })).toContainEqual(expect.objectContaining({ skillId, mode: 'dynamic' }));
      const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Motion test' }, 'test');
      const selected = rt.skills.select({ agentId: pixel.id, projectId: project.id, phase: 'implementation', skillIds: [skillId] });
      expect(selected.selected.find(skill => skill.name === 'motionmaxxing')?.body).toContain('references/orqestria.md');
      expect(selected.selected.find(skill => skill.name === 'motionmaxxing')?.body).not.toContain('[… truncated]');
      rt.skills.assign({ agentId: pixel.id, skillId, mode: 'disabled' }, 'person');
      upgradeTeamSkillRules(rt, 'test');
      expect(rt.skills.assignments({ agentId: pixel.id }).filter(rule => rule.skillId === skillId)).toEqual([expect.objectContaining({ mode: 'disabled' })]);
    } finally { rt.close(); }
  });
  it('does not restore a previously removed motion rule', async () => {
    const dir = scratchDir();
    const rt = makeRuntime(dir, { dbPath: ':memory:' }, { builtinSkillDir: BUILTIN_SKILL_DIR, skillHomeDir: join(dir, 'home') });
    try {
      await rt.skills.discover('test');
      const pixel = rt.agents.create(builtinAgentProfile(DEFAULT_TEAM.find(agent => agent.name === 'Pixel')!), 'test');
      const skillId = rt.skills.builtinIdByName('motionmaxxing')!;
      const assignment = rt.skills.assign({ agentId: pixel.id, skillId, mode: 'dynamic' }, 'person');
      rt.skills.unassign(assignment.id, 'person');
      upgradeTeamSkillRules(rt, 'test');
      expect(rt.skills.assignments({ agentId: pixel.id }).some(rule => rule.skillId === skillId)).toBe(false);
    } finally { rt.close(); }
  });
  it('ships the renderer and its dependencies in the portable localized catalog', () => {
    const entry = buildBuiltinCatalog().find(({ bundle }) => bundle.package.id === 'orqestria-skill-motionmaxxing');
    expect(entry).toBeDefined();
    const paths = entry!.bundle.entities.skills[0]!.files.map(file => file.path);
    for (const path of ['SKILL.md', 'LICENSE', 'NOTICE', 'UPSTREAM.md', 'references/orqestria.md', 'references/upstream-skill.md', 'scripts/render.mjs', 'scripts/_cdp.mjs', 'scripts/look.py', 'scripts/lint.mjs', 'runtime/motion.js', 'templates/film.html']) expect(paths).toContain(path);
    expect(paths).not.toContain('runtime/vendor/gsap.min.js'); // not open source: fetched per project
    for (const locale of ['en', 'hu', 'de'] as const) {
      expect(entry!.editorial[locale].name).toBe('Motionmaxxing');
      expect(entry!.editorial[locale].readme).toContain('Gemini');
      expect(entry!.editorial[locale].readme).toContain('Flow');
      expect(entry!.editorial[locale].readme).not.toContain('skills_motionmaxxing');
      expect(entry!.editorial[locale].readme).not.toContain('Anthropic');
      expect(entry!.editorial[locale].readme).toContain('https://github.com/Tejashmakwana/motionmaxxing/tree/8c8ec0f2a6f6c9a0da15cd24f7b1298ab298368c');
    }
    expect(entry!.editorial.hu.description).not.toBe(entry!.editorial.en.description);
    expect(entry!.editorial.de.description).not.toBe(entry!.editorial.en.description);
  });

  it('makes the complete entry prompt available to Pixel without truncation', () => {
    expect(loadSkillCatalog(BUILTIN_SKILL_DIR).defaults).toContain('motionmaxxing');
    expect(DEFAULT_TEAM.find(agent => agent.name === 'Pixel')!.skills).toContainEqual({ name: 'motionmaxxing', mode: 'dynamic' });
    const text = readFileSync(join(BUILTIN_SKILL_DIR, 'motionmaxxing/SKILL.md'), 'utf8');
    expect(text.length).toBeLessThanOrEqual(DYNAMIC_CHARS);
    const parsed = parseSkillFile(text);
    expect(parsed.frontmatter.source).toContain('8c8ec0f2a6f6c9a0da15cd24f7b1298ab298368c');
    expect(parsed.body).toContain('references/orqestria.md');
    expect(parsed.body).toContain('references/upstream-skill.md');
  });
});
