import { describe, expect, it } from 'vitest';
import { buildBuiltinCatalog } from '../src/catalog/curated.ts';

describe('design skill catalog editorial', () => {
  it('explains each skill and its assigned roles in all three languages', () => {
    const packages = buildBuiltinCatalog();
    const expected = {
      'design-critique': { en: 'Design critique', hu: 'Felülettervek értékelése', de: 'Designbewertung', roles: ['Aria', 'Clara', 'Mira', 'Prism', 'Pixel'] },
      'design-handoff': { en: 'Design handoff', hu: 'Tervátadás fejlesztőknek', de: 'Designübergabe', roles: ['Aria', 'Clara', 'Mira', 'Prism', 'Pixel', 'Vera', 'Ada', 'Finn'] },
    };
    for (const [name, copy] of Object.entries(expected)) {
      const entry = packages.find(({ bundle }) => bundle.package.id === `orqestria-skill-${name}`)!;
      for (const locale of ['en', 'hu', 'de'] as const) {
        const editorial = entry.editorial[locale];
        expect(editorial.name).toBe(copy[locale]);
        expect(editorial.description).not.toContain('Aria');
        expect(editorial.readme).toContain(editorial.description);
        expect(editorial.readme).not.toContain('Use when ');
        for (const role of copy.roles) expect(editorial.readme).toContain(role);
        expect(editorial.readme).toContain(`https://github.com/anthropics/knowledge-work-plugins/blob/2d6f7e22dd25593f0f748010430ef86f19659735/design/skills/${name}/SKILL.md`);
        expect(editorial.readme).toContain('Apache-2.0');
      }
      expect(entry.editorial.hu.readme).not.toBe(entry.editorial.en.readme);
      expect(entry.editorial.de.readme).not.toBe(entry.editorial.en.readme);
    }
  });
});
