import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILTIN_SKILL_DIR, DYNAMIC_CHARS, loadSkillCatalog, parseSkillFile } from '../src/skills.ts';

describe('Ponytail skills', () => {
  it('ship on in every project, with their pinned MIT source and license, within the dynamic budget', () => {
    const { defaults } = loadSkillCatalog(BUILTIN_SKILL_DIR);
    for (const name of ['ponytail', 'ponytail-review']) {
      expect(defaults).toContain(name);
      const raw = readFileSync(join(BUILTIN_SKILL_DIR, name, 'SKILL.md'), 'utf8');
      expect(raw.length).toBeLessThanOrEqual(DYNAMIC_CHARS);
      const { frontmatter, body } = parseSkillFile(raw);
      expect(frontmatter).toMatchObject({ name, license: 'MIT' });
      expect(String(frontmatter.source)).toMatch(/^https:\/\/github\.com\/DietrichGebert\/ponytail\/blob\/[0-9a-f]{40}\//);
      expect(body).toContain('Licensed under [MIT](LICENSE).');
      expect(readFileSync(join(BUILTIN_SKILL_DIR, name, 'LICENSE'), 'utf8')).toContain('Copyright (c) 2026 DietrichGebert');
    }
  });
});
