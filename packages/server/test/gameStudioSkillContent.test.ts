import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILTIN_SKILL_DIR, DYNAMIC_CHARS, loadSkillCatalog, parseSkillFile } from '../src/skills.ts';
import { makeRuntime, scratchDir } from './helpers.ts';

const NAMES = [
  'game-studio-systems-gdd',
  'game-studio-architecture',
  'game-studio-art-ux',
  'game-studio-qa-verification',
  'game-studio-release-liveops',
] as const;
const COMMIT = '05ad7c8a5b8aa2aa86bbd3439ae7cf7295cac418';

describe('shipped game studio production skills', () => {
  it.each(NAMES)('ships %s once and limits default use to assigned game agents without altering unrelated templates', (name) => {
    const catalog = loadSkillCatalog(BUILTIN_SKILL_DIR);
    expect(catalog.defaults.filter((entry) => entry === name)).toEqual([name]);
    expect(catalog.assignedOnly?.filter((entry) => entry === name)).toEqual([name]);
    expect(catalog.templates.flatMap((template) => template.skills).filter((skill) => skill.name === name)).toEqual([]);
  });

  it('discovers all five skills as usable, trusted, assigned-only builtins with no executable files', async () => {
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

  it.each(NAMES)('retains the pinned source, MIT licence, upstream provenance and valid relative references for %s', (name) => {
    const folder = join(BUILTIN_SKILL_DIR, name);
    const text = readFileSync(join(folder, 'SKILL.md'), 'utf8');
    const { frontmatter, body } = parseSkillFile(text);
    expect(frontmatter).toMatchObject({
      name,
      license: 'MIT',
    });
    expect(String(frontmatter.source)).toContain(`https://github.com/Donchitos/Claude-Code-Game-Studios/blob/${COMMIT}/`);
    expect(frontmatter.description).toMatch(/^Use when /);
    expect(body).toMatch(/Modified for Orqestria/);
    expect(readFileSync(join(folder, 'LICENSE'), 'utf8')).toContain('Copyright (c) 2026 Donchitos');
    expect(readFileSync(join(folder, 'UPSTREAM.md'), 'utf8')).toContain(COMMIT);
    expect(text.length).toBeLessThanOrEqual(DYNAMIC_CHARS);
    expect(text).not.toMatch(/\$ARGUMENTS|@\$1|CLAUDE_PLUGIN_ROOT/);
    const links = [...text.matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1]!.split('#')[0]!).filter((target) => target && !/^[a-z]+:\/\//i.test(target));
    expect(links.some((target) => target.startsWith('references/'))).toBe(true);
    for (const target of links) {
      expect(isAbsolute(target)).toBe(false);
      expect(existsSync(resolve(folder, target)), `Missing skill dependency: ${target}`).toBe(true);
    }
  });
});
