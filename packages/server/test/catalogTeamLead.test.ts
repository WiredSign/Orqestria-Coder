import { expect, it } from 'vitest';
import { catalogTeamLead } from '../src/catalog/teamLead.ts';
import { buildAiResearchLabCatalog } from '../src/catalog/aiResearchLab.ts';
import { buildCompetitiveWarRoomCatalog } from '../src/catalog/competitiveWarRoom.ts';
import { buildScientificDiscoveryCatalog } from '../src/catalog/scientificDiscovery.ts';
import { buildVentureStudioCatalog } from '../src/catalog/ventureStudio.ts';
import { buildOpportunityCatalog } from '../src/catalog/opportunityIntelligence.ts';
import { validateBundle } from '../src/catalog/bundle.ts';

it.each([
  [buildAiResearchLabCatalog, 'agent-lab-director'],
  [buildCompetitiveWarRoomCatalog, 'agent-ci-sentinel'],
  [buildScientificDiscoveryCatalog, 'agent-science-principal'],
  [buildVentureStudioCatalog, 'agent-studio-venture'],
  [buildOpportunityCatalog, 'agent-opportunity-horizon'],
] as const)('resolves the designated leader of a published team', (build, expected) => {
  const bundle = build().find(entry => entry.bundle.package.kind === 'team')!.bundle;
  expect(catalogTeamLead(bundle)).toBe(expected);
  expect(bundle.entities.agents.some(agent => agent.id === expected)).toBe(true);
  const team = bundle.entities.teams.find(team => team.id === bundle.package.root)!;
  team.leadAgentId = null;
  expect(catalogTeamLead(validateBundle(bundle))).toBeUndefined();
  team.leadAgentId = 'missing-agent';
  expect(() => validateBundle(bundle)).toThrow();
});
