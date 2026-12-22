import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILTIN_SKILL_DIR, DYNAMIC_CHARS, loadSkillCatalog, parseSkillFile } from '../src/skills.ts';
import { makeRuntime, scratchDir } from './helpers.ts';

const NAMES = ['design-critique', 'design-handoff'];
const COMMIT = '2d6f7e22dd25593f0f748010430ef86f19659735';
const TEMPLATES = ['ui-design', 'website', 'landing-page', 'mobile-app'];

describe('shipped design critique and handoff', () => {
  it.each(NAMES)('ships %s once and limits default use to assigned agents', (name) => {
    const catalog = loadSkillCatalog(BUILTIN_SKILL_DIR);
    expect(catalog.defaults.filter((entry) => entry === name)).toEqual([name]);
    expect(catalog.assignedOnly?.filter((entry) => entry === name)).toEqual([name]);
    expect(catalog.templates.filter((template) => template.skills.some((skill) => skill.name === name)).map((template) => template.id))
      .toEqual(TEMPLATES);
  });

  it('discovers both skills as usable, trusted, assigned-only builtins', async () => {
    const dir = scratchDir();
    const rt = makeRuntime(dir, { dbPath: ':memory:' }, { builtinSkillDir: BUILTIN_SKILL_DIR, skillHomeDir: join(dir, 'skill-home') });
    try {
      await rt.skills.discover('test');
      for (const name of NAMES) {
        expect(rt.skills.list().filter((skill) => skill.name === name)).toEqual([
          expect.objectContaining({ name, origin: 'builtin', usable: true, trust: 'trusted', agentScope: 'assigned', executable: [] }),
        ]);
      }
    } finally {
      rt.close();
    }
  });

  it.each(NAMES)('retains the pinned source, licence and modification notice for %s', (name) => {
    const folder = join(BUILTIN_SKILL_DIR, name);
    const text = readFileSync(join(folder, 'SKILL.md'), 'utf8');
    const { frontmatter, body } = parseSkillFile(text);
    expect(frontmatter).toMatchObject({
      name,
      source: `https://github.com/anthropics/knowledge-work-plugins/blob/${COMMIT}/design/skills/${name}/SKILL.md`,
      license: 'Apache-2.0',
    });
    expect(frontmatter.description).toMatch(/^Use when /);
    expect(body).toMatch(/Modified for Orqestria/);
    expect(readFileSync(join(folder, 'LICENSE'), 'utf8')).toContain('Version 2.0, January 2004');
    expect(text.length).toBeLessThanOrEqual(DYNAMIC_CHARS);
    expect(text).not.toMatch(/CONNECTORS\.md|\$ARGUMENTS|@\$1|~~|^# \/design-/m);
    for (const match of text.matchAll(/\]\(([^)]+)\)/g)) {
      const target = match[1]!.split('#')[0]!;
      if (!target || /^[a-z]+:\/\//i.test(target)) continue;
      expect(isAbsolute(target)).toBe(false);
      expect(existsSync(resolve(folder, target)), `Missing skill dependency: ${target}`).toBe(true);
    }
  });
});
