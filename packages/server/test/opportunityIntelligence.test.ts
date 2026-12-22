import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildOpportunityCatalog } from '../src/catalog/opportunityIntelligence.ts';
import { validateBundle } from '../src/catalog/bundle.ts';
import { DEFAULT_TEAM } from '../src/defaultTeam.ts';
import { makeRuntime, scratchDir } from './helpers.ts';

describe('Opportunity Intelligence catalog', () => {
  it('exports six unique agents and a complete reusable team with localized membership', () => {
    const entries = buildOpportunityCatalog();
    expect(entries).toHaveLength(7);
    const team = entries.find(e => e.bundle.package.kind === 'team')!;
    expect(team.bundle.entities.agents.map(a => a.profile.name)).toEqual(['Alden', 'Sabina', 'Tobias', 'Estelle', 'Valen', 'Odette']);
    for (const a of team.bundle.entities.agents) expect(DEFAULT_TEAM.some(old => old.name.toLowerCase() === a.profile.name.toLowerCase())).toBe(false);
    for (const entry of entries) {
      expect(validateBundle(entry.bundle)).toEqual(entry.bundle);
      for (const locale of ['en','hu','de'] as const) expect(entry.editorial[locale].description).toContain('Opportunity Intelligence Team');
      expect(entry.bundle.entities.skills).toHaveLength(entry.bundle.package.kind === 'team' ? 7 : 2);
      expect(entry.bundle.package.version).toBe('1.1.1');
      for (const a of entry.bundle.entities.agents) {
        expect(a).toEqual(team.bundle.entities.agents.find(b => b.id === a.id));
        expect(a.skills).toHaveLength(2);
        expect(a.skills[1]!.skillId).toContain(a.profile.role.match(/\(([^)]+)\)$/)![1]!.toLowerCase());
        expect(a.profile.provider).toBe('codex');
        expect(a.profile.preferredModel).toBe('astra');
        expect(a.profile.modelSelection).toBeUndefined();
        expect(a.profile.fallbackEngines).toEqual([]);
      }
    }
    expect(buildOpportunityCatalog()).toEqual(entries);
  });
  it('installs individual then team without duplicate agents or skills; preserves profiles and team membership', async () => {
    const rt = makeRuntime(scratchDir()); // Preserve the database fixture; never delete/reset test data.
    try {
      const entries = buildOpportunityCatalog();
      const install = async (bundle: typeof entries[number]['bundle']) => {
        const preview = await rt.catalog.preview({ bundle });
        return rt.catalog.install({ previewId: preview.previewId, confirm: true }, 'test');
      };
      const single = await install(entries[0]!.bundle);
      const team = entries.find(e => e.bundle.package.kind === 'team')!;
      const first = await install(team.bundle);
      const repeated = await install(team.bundle);
      expect(first.mappedIds.agents).toEqual(repeated.mappedIds.agents);
      expect(first.mappedIds.agents[entries[0]!.bundle.package.root]).toBe(single.root);
      expect(Object.keys(first.mappedIds.agents)).toHaveLength(6);
      expect(Object.keys(first.mappedIds.skills)).toHaveLength(7);
      expect(rt.catalog.library().teams.find(t => t.id === first.root)?.agentIds).toEqual(team.bundle.entities.teams[0]!.agentIds.map(id => first.mappedIds.agents[id]));
      for (const a of team.bundle.entities.agents) {
        const installed = rt.agents.get(first.mappedIds.agents[a.id]!);
        expect(installed.persona).toEqual(a.profile.persona);
        expect(installed.provider).toBe('codex');
        expect(installed.preferredModel).toBe('astra');
        expect(installed.modelSelection).toBeNull();
        expect(installed.fallbackEngines).toEqual([]);
        expect(rt.skills.assignments({ agentId: installed.id }).map(s => [s.skillId, s.mode])).toEqual(
          a.skills.map(s => [first.mappedIds.skills[s.skillId], s.mode]));
      }
      for (const skill of team.bundle.entities.skills) {
        const installed = rt.skills.get(first.mappedIds.skills[skill.id]!);
        expect(installed.trust).toBe('untrusted');
        for (const file of skill.files) expect(readFileSync(join(dirname(installed.originPath!), file.path)))
          .toEqual(Buffer.from(team.bundle.blobs[file.blob]!, 'base64'));
      }
    } finally { rt.close(); }
  });
});
