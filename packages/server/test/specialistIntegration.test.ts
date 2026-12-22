import { describe, expect, it } from 'vitest';
import { m } from '@orqestria/i18n';
import { buildBuiltinCatalog } from '../src/catalog/curated.ts';
import { recommendProjectAgentNames } from '../src/setupProject.ts';
import { recommendBuiltinTeamPresetIds } from '../src/catalog/presets.ts';

// These checks cover the specialist additions crossing the newer shared catalog/setup boundary.
describe('specialists in shared project and catalog flows', () => {
  it.each([
    [['crm'], ['Iris', 'Oren', 'Keir', 'Milan']],
    [['mobile-app'], ['Finn', 'Mira']],
    [['flutter', 'erp'], ['Finn', 'Axel', 'Meter']],
    [['desktop-app'], ['Dex', 'Patch']],
    [['landing-page'], ['Clara', 'Lexa']],
    [['ui-design'], ['Basil', 'Cora', 'Dorian']],
  ])('recommends the members the project kinds %j call for', (templateIds, names) => {
    expect(recommendProjectAgentNames({ templateIds })).toEqual(expect.arrayContaining(names));
  });

  it('reads no meaning into the project name or brief: the kinds decide, and without one the general web team starts', () => {
    expect(recommendBuiltinTeamPresetIds({ templateIds: [] })).toEqual(['webapp']);
    expect(recommendBuiltinTeamPresetIds({ templateIds: ['planning'] })).toEqual(['webapp']);
    expect(recommendBuiltinTeamPresetIds({ name: 'Star Runner', description: 'Unity platformer game with CRM and KI automation', templateIds: [] } as Parameters<typeof recommendBuiltinTeamPresetIds>[0])).toEqual(['webapp']);
  });

  it('exports personal introductions while preserving specialist skill benefits and team copy in every language', () => {
    const packages = buildBuiltinCatalog();
    const iris = packages.find(({ bundle }) => bundle.package.id === 'orqestria-agent-iris')!;
    const operatingModel = packages.find(({ bundle }) => bundle.package.id === 'orqestria-skill-company-operating-model-discovery')!;
    const discovery = packages.find(({ bundle }) => bundle.package.id === 'orqestria-team-discovery')!;
    expect(discovery.bundle.entities.agents.map((agent) => agent.profile.name)).toEqual(expect.arrayContaining(['Iris', 'Oren', 'Sable']));
    for (const locale of ['en', 'hu', 'de'] as const) {
      const benefit = m.specialists_crm_iris_description({}, { locale });
      expect(iris.editorial[locale].description).toBe(m.catalog_intro_iris_lead({}, { locale }));
      expect(iris.editorial[locale].readme).toContain(m.catalog_intro_iris_body({}, { locale }));
      expect(operatingModel.editorial[locale].description).toContain(benefit);
      expect(operatingModel.editorial[locale].description).not.toContain(iris.editorial[locale].description);
      expect(discovery.editorial[locale].name).toBe(m.specialist_team_discovery_title({}, { locale }));
      expect(discovery.editorial[locale].description).toBe(m.specialist_team_discovery_description({}, { locale }));
    }
  }, 30_000);
});
