import { readFileSync } from 'node:fs';
import { buildAiResearchLabCatalog } from '../src/catalog/aiResearchLab.ts';
import { TEAM_IDENTITIES, withTeamMemberPackages } from '../src/catalog/teamIdentity.ts';
import { it, expect } from 'vitest';
import { buildScientificDiscoveryCatalog } from '../src/catalog/scientificDiscovery.ts';
import { buildOpportunityCatalog } from '../src/catalog/opportunityIntelligence.ts';
import { buildVentureStudioCatalog } from '../src/catalog/ventureStudio.ts';
import { buildCompetitiveWarRoomCatalog } from '../src/catalog/competitiveWarRoom.ts';
import { builtinAvatar } from '../src/catalog/builtins.ts';
import { DEFAULT_TEAM } from '../src/defaultTeam.ts';
it('assigns distinct unused portraits to all 30 team members and preserves individual exports', () => {
 const entries = [...buildOpportunityCatalog(), ...buildVentureStudioCatalog(), ...buildCompetitiveWarRoomCatalog(), ...buildScientificDiscoveryCatalog(), ...buildAiResearchLabCatalog()];
 const agents = entries.filter(e => e.bundle.package.kind === 'team').flatMap(e => e.bundle.entities.agents);
 expect(agents).toHaveLength(30);
 expect(new Set(agents.map(a => a.avatar.blob)).size).toBe(30);
 const used = new Set(DEFAULT_TEAM.map(a => builtinAvatar(a).avatar.blob));
 for (const a of agents) expect(used.has(a.avatar.blob)).toBe(false);
 for (const {bundle} of entries) for (const a of bundle.entities.agents) {
  expect(bundle.blobs[a.avatar.blob]).toBeTruthy();
  expect(a.avatar).toEqual(agents.find(member => member.id === a.id)!.avatar);
 }
});

it('retains complete specialist personas, stable role identities and matching individual pages', () => {
 const builders = [buildOpportunityCatalog, buildVentureStudioCatalog, buildCompetitiveWarRoomCatalog, buildScientificDiscoveryCatalog, buildAiResearchLabCatalog];
 const packs = ['opportunity-intelligence', 'startup-venture-studio', 'competitive-war-room', 'scientific-discovery', 'ai-research-lab'];
 for (const [i, build] of builders.entries()) {
  const entries = build();
  const team = entries.find(e => e.bundle.package.kind === 'team')!;
  const source = JSON.parse(readFileSync(new URL('../catalog-content/' + packs[i] + '/profiles.json', import.meta.url), 'utf8'));
  for (const [j, agent] of team.bundle.entities.agents.entries()) {
   const original = source[j], identity = TEAM_IDENTITIES[original.name]!;
   expect(agent.profile.name).toBe(identity.name);
   expect(agent.profile.role).toContain('(' + original.name + ')');
   expect(agent.profile.persona).toEqual(original.persona);
   expect(agent.profile.provider).toBe(original.provider);
   expect(agent.profile.preferredModel).toBe(original.preferredModel);
   for (const locale of ['en','hu','de'] as const) {
    expect(team.editorial[locale].readme).toContain(identity.content[locale].description);
    expect(team.editorial[locale].readme).toContain(identity.content[locale].role);
   }
  }
  const exported = withTeamMemberPackages(entries);
  expect(exported).toHaveLength(7);
  for (const e of exported.filter(e => e.bundle.package.kind === 'agent'))
   expect(e.bundle.entities.agents[0]).toEqual(team.bundle.entities.agents.find(a => a.id === e.bundle.package.root));
 }
});
