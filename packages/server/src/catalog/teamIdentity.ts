/** Authored identities are selected once; exports never randomize an installed agent's identity. */
import { readFileSync } from 'node:fs';
import { digest, validateBundle, type Bundle } from './bundle.ts';
import type { CuratedPackage } from './curated.ts';

type Identity = { name: string; portrait: string; content: Record<'en' | 'hu' | 'de', { role: string; description: string }> };
export const TEAM_IDENTITIES = JSON.parse(readFileSync(new URL('../../catalog-content/team-identities.json', import.meta.url), 'utf8')) as Record<string, Identity>;
const previousEditorial = JSON.parse(readFileSync(new URL('../../catalog-content/team-editorial.json', import.meta.url), 'utf8')) as Record<string, CuratedPackage['editorial']>;
const locales = ['en', 'hu', 'de'] as const;

/** Preserve origin IDs, all persona fields, skills, models and workflow role references. */
export function presentTeamCatalog(entries: CuratedPackage[], version: string): CuratedPackage[] {
  return entries.map(original => {
    const { bundle, editorial } = structuredClone(original);
    const aliases = new Map(bundle.entities.agents.map(a => [a.id, a.profile.name]));
    const oldAvatars = new Set(bundle.entities.agents.map(a => a.avatar.blob));
    for (const agent of bundle.entities.agents) {
      const alias = aliases.get(agent.id)!;
      const identity = TEAM_IDENTITIES[alias];
      if (!identity) throw new Error('catalog_identity_missing:' + alias); // i18n-ignore: export diagnostic.
      const bytes = readFileSync(new URL('../../../ui/assets/agents/portraits/' + identity.portrait, import.meta.url));
      const hash = digest(bytes);
      bundle.blobs[hash] = bytes.toString('base64');
      agent.avatar = { blob: hash, mediaType: identity.portrait.endsWith('.png') ? 'image/png' : identity.portrait.endsWith('.webp') ? 'image/webp' : 'image/jpeg' };
      agent.profile.name = identity.name;
      agent.profile.role = identity.content.en.role + ' (' + alias + ')';
      agent.version = version;
    }
    for (const team of bundle.entities.teams) team.version = version;
    const used = new Set([...bundle.entities.agents.map(a => a.avatar.blob), ...bundle.entities.skills.flatMap(s => s.files.map(f => f.blob))]);
    for (const hash of oldAvatars) if (!used.has(hash)) delete bundle.blobs[hash];
    for (const locale of locales) {
      const previous = previousEditorial[bundle.package.id]?.[locale];
      if (previous) Object.assign(editorial[locale], previous);
      if (bundle.package.kind === 'agent') {
        const agent = bundle.entities.agents[0]!;
        const identity = TEAM_IDENTITIES[aliases.get(agent.id)!]!;
        editorial[locale].name = identity.name;
        editorial[locale].description = identity.content[locale].role + '. ' + identity.content[locale].description + '\n\n' + editorial[locale].description;
      }
      // Explicit role aliases connect personal names to the unchanged detailed protocols.
      const roster = bundle.entities.agents.map(agent => {
        const alias = aliases.get(agent.id)!, identity = TEAM_IDENTITIES[alias]!, content = identity.content[locale];
        return '### ' + identity.name + ' — ' + content.role + ' (' + alias + ')\n\n' + content.description;
      }).join('\n\n');
      editorial[locale].readme += '\n\n' + roster;
    }
    Object.assign(bundle.package, editorial.en, { version });
    return { bundle: validateBundle(bundle), editorial };
  });
}

/** Individual profiles use exactly the same agent identity and skills as their team. */
export function withTeamMemberPackages(entries: CuratedPackage[]): CuratedPackage[] {
  const result = [...entries];
  const singles = new Set(entries.filter(e => e.bundle.package.kind === 'agent').map(e => e.bundle.package.root));
  for (const { bundle, editorial } of entries.filter(e => e.bundle.package.kind === 'team')) {
    for (const agent of bundle.entities.agents) {
      if (singles.has(agent.id)) continue;
      const alias = Object.keys(TEAM_IDENTITIES).find(key => TEAM_IDENTITIES[key]!.name === agent.profile.name)!;
      const identity = TEAM_IDENTITIES[alias]!;
      const localized = Object.fromEntries(locales.map(locale => [locale, {
        name: identity.name,
        description: identity.content[locale].role + '. ' + identity.content[locale].description + ' — ' + editorial[locale].name,
        readme: '# ' + identity.name + ' — ' + identity.content[locale].role + ' (' + alias + ')\n\n' + identity.content[locale].description + '\n\n' + editorial[locale].readme,
        requirements: editorial[locale].requirements,
      }])) as CuratedPackage['editorial'];
      const skills = bundle.entities.skills.filter(s => agent.skills.some(a => a.skillId === s.id));
      const hashes = new Set([agent.avatar.blob, ...skills.flatMap(s => s.files.map(f => f.blob))]);
      const single: Bundle = {
        format: bundle.format, schemaVersion: bundle.schemaVersion,
        package: { id: 'orqestria-' + agent.id, version: bundle.package.version, kind: 'agent', root: agent.id, ...localized.en },
        entities: { agents: [agent], skills, teams: [], workflows: [], projects: [] },
        blobs: Object.fromEntries([...hashes].map(hash => [hash, bundle.blobs[hash]!])),
      };
      result.push({ bundle: validateBundle(single), editorial: localized });
      singles.add(agent.id);
    }
  }
  return result;
}
