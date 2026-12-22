import { describe, expect, it } from 'vitest';
import { buildBuiltinCatalog } from '../src/catalog/curated.ts';

describe('game studio skill catalog editorial', () => {
  it('explains each skill and its assigned roles in all three languages', () => {
    const packages = buildBuiltinCatalog();
    const expected = {
      'game-studio-systems-gdd': {
        en: 'Game systems & GDD production',
        hu: 'Játékrendszerek és GDD tervezés',
        de: 'Spielsysteme & GDD-Konzeption',
        roles: ['Tessa', 'Max', 'Jett', 'Soren'],
      },
      'game-studio-architecture': {
        en: 'Game architecture & Control Manifest',
        hu: 'Játékarchitektúra és vezérlési jegyzék',
        de: 'Spielarchitektur & Kontrollmanifest',
        roles: ['Max', 'Jett', 'Soren', 'Niko', 'Vega', 'Riff'],
      },
      'game-studio-art-ux': {
        en: 'Game Art Bible & HUD/UX direction',
        hu: 'Játék látványbiblia és HUD/UX irányzat',
        de: 'Spiel-Art-Bibel & HUD/UX-Konzeption',
        roles: ['Lumi', 'Tessa', 'Jett', 'Riff'],
      },
      'game-studio-qa-verification': {
        en: 'Game QA, Run-and-Observe & anti-tamper',
        hu: 'Játék QA, vizuális futásellenőrzés és csalásvédelem',
        de: 'Spiel-QA, Laufzeitbeobachtung & Manipulationsschutz',
        roles: ['Vega', 'Max', 'Jett', 'Lumi', 'Soren', 'Niko', 'Riff'],
      },
      'game-studio-release-liveops': {
        en: 'Game release, certification & live-ops',
        hu: 'Játékkiadás, platformtanúsítás és élő üzemeltetés',
        de: 'Spielveröffentlichung, Zertifizierung & Live-Betrieb',
        roles: ['Vega', 'Max', 'Tessa', 'Niko'],
      },
    };
    for (const [name, copy] of Object.entries(expected)) {
      const entry = packages.find(({ bundle }) => bundle.package.id === `orqestria-skill-${name}`)!;
      expect(entry, name).toBeDefined();
      for (const locale of ['en', 'hu', 'de'] as const) {
        const editorial = entry.editorial[locale];
        expect(editorial.name).toBe(copy[locale]);
        expect(editorial.description).not.toContain('Tessa');
        expect(editorial.readme).toContain(editorial.description);
        expect(editorial.readme).not.toContain('Use when ');
        for (const role of copy.roles) expect(editorial.readme).toContain(role);
        expect(editorial.readme).toContain('https://github.com/Donchitos/Claude-Code-Game-Studios/blob/05ad7c8a5b8aa2aa86bbd3439ae7cf7295cac418/');
        expect(editorial.readme).toContain('MIT');
      }
      expect(entry.editorial.hu.readme).not.toBe(entry.editorial.en.readme);
      expect(entry.editorial.de.readme).not.toBe(entry.editorial.en.readme);
    }
  });
});
