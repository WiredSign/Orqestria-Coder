import { describe, expect, it } from 'vitest';
import { buildBuiltinCatalog, curatedJson } from '../src/catalog/curated.ts';
import { buildProjectFoundations } from '../src/catalog/projectFoundations.ts';
import { validateBundle } from '../src/catalog/bundle.ts';

const expected = ['godot', 'babylonjs', 'phaser', 'threejs', 'raylib', 'colyseus', 'rapier', 'bevy', 'libgdx', 'playcanvas', 'monogame', 'nakama', 'love', 'stride'];

describe('game project planning packages', () => {
  it('exports all fourteen foundations with localized engine-specific documents and genuine portable dependencies', () => {
    const builtin = buildBuiltinCatalog();
    const packages = buildProjectFoundations(builtin).filter(({ bundle }) => bundle.package.id.startsWith('orqestria-project-foundation-game-'));
    expect(packages.map(({ bundle }) => bundle.package.id)).toEqual(expected.map(slug => `orqestria-project-foundation-game-${slug}`));
    const originals = new Map(builtin.flatMap(({ bundle }) => [...bundle.entities.agents, ...bundle.entities.skills]).map(entity => [entity.id, curatedJson(entity)]));
    for (const { bundle, editorial } of packages) {
      expect(validateBundle(bundle)).toEqual(bundle);
      expect(bundle.entities.projects).toHaveLength(1);
      const project = bundle.entities.projects[0]!;
      expect(project.files).toHaveLength(15);
      expect(project.workflowIds).toEqual([]);
      expect(bundle.entities.agents.map(agent => agent.profile.name)).toContain('Tessa');
      for (const entity of [...bundle.entities.agents, ...bundle.entities.skills]) expect(curatedJson(entity)).toBe(originals.get(entity.id));
      for (const locale of ['en', 'hu', 'de'] as const) {
        const guide = project.files.find(file => file.path === `planning/${locale}/foundation-selection.md`)!;
        expect(guide).toBeDefined();
        expect(guide.executable).toBe(false);
        const body = Buffer.from(bundle.blobs[guide.blob]!, 'base64').toString();
        expect(body).toContain('https://github.com/');
        expect(body).toContain(new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date('2026-10-26T00:00:00Z')));
        expect(body).not.toMatch(/\/Users\/|\/private\/tmp/);
        expect(editorial[locale].readme).toContain('/catalog/collections/game-');
        expect(editorial[locale].readme.length).toBeLessThan(20_000);
        const acceptanceFile = project.files.find(file => file.path === `planning/${locale}/acceptance.md`)!;
        expect(Buffer.from(bundle.blobs[acceptanceFile.blob]!, 'base64').toString().match(/^- \[ \]/gm)).toHaveLength(7);
      }
      expect(editorial.hu.readme).not.toBe(editorial.en.readme);
      expect(editorial.de.readme).not.toBe(editorial.en.readme);
    }
  });
});
