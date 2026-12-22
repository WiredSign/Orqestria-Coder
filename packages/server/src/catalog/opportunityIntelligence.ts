import { presentTeamCatalog } from './teamIdentity.ts';
/** Portable research profiles; no default-team mutation, runtime data or network access. */
import { readFileSync } from 'node:fs';
import { m, type Locale } from '@orqestria/i18n';
import { digest, validateBundle, type Bundle } from './bundle.ts';
import { type CuratedPackage } from './curated.ts';

const content = new URL('../../catalog-content/opportunity-intelligence/', import.meta.url);
const locales = ['en', 'hu', 'de'] as const;
const roleSkills = {
  Horizon: 'horizon-research-direction', Scout: 'scout-problem-discovery',
  Nexus: 'nexus-solution-design', Signal: 'signal-market-evidence',
  Valen: 'valen-opportunity-economics', Veto: 'veto-hypothesis-challenge',
} as const;
const references = {
  Horizon: ['decision-and-report.md'], Scout: ['problem-card.md'],
  Nexus: ['hypothesis-matrix.md'], Signal: ['techniques.md', 'signal-report.md'],
  Valen: ['economic-assessment.md'], Veto: ['red-team-record.md'],
} as const;
function text(key: string, locale: Locale): string {
  return (m as unknown as Record<string, (inputs: {}, options: { locale: Locale }) => string>)[key]!({}, { locale });
}
export function buildOpportunityCatalog(): CuratedPackage[] {
  const profiles = JSON.parse(readFileSync(new URL('profiles.json', content), 'utf8')) as Bundle['entities']['agents'][number]['profile'][];
  const blobs: Record<string, string> = {};
  const blob = (path: URL) => { const bytes = readFileSync(path), hash = digest(bytes); blobs[hash] = bytes.toString('base64'); return hash; };
  const skill = { id: 'skill-opportunity-intelligence-protocol', origin: 'orqestria-opportunity-skill', version: '1.0.0', name: 'opportunity-intelligence-protocol',
    files: ['SKILL.md', 'RESEARCH-BRIEF.md'].map(path => ({ path, blob: blob(new URL(path, content)), executable: false })) };
  const specialistSkills = profiles.map(profile => {
    const name = profile.name as keyof typeof roleSkills;
    const folder = roleSkills[name];
    return { id: 'skill-opportunity-' + folder, origin: 'orqestria-' + folder, version: '1.0.0', name: folder,
      files: ['SKILL.md', ...references[name].map(file => 'references/' + file)]
        .map(path => ({ path, blob: blob(new URL('skills/' + folder + '/' + path, content)), executable: false })) };
  });
  // A neutral product icon avoids borrowing another named agent's portrait.
  const avatar = { blob: blob(new URL('../../../ui/assets/brand/icon-512.png', import.meta.url)), mediaType: 'image/png' as const };
  const agents = profiles.map(profile => ({ id: `agent-opportunity-${profile.name.toLowerCase()}`, origin: `orqestria-opportunity-${profile.name.toLowerCase()}`, version: '1.1.0', profile, avatar, skills: [{ skillId: skill.id, mode: 'mandatory' as const }, { skillId: 'skill-opportunity-' + roleSkills[profile.name as keyof typeof roleSkills], mode: 'mandatory' as const }] }));
  const team = { id: 'team-opportunity-intelligence', origin: 'orqestria-opportunity-team', version: '1.1.0', name: text('opportunity_team_name', 'en'), description: text('opportunity_team_description', 'en'), agentIds: agents.map(a => a.id) };
  return presentTeamCatalog([...agents, team].map(root => {
    const isTeam = root === team, members = isTeam ? agents : agents.filter(a => a.id === root.id);
    const name = isTeam ? team.name : members[0]!.profile.name;
    const key = isTeam ? 'opportunity_team_description' : `opportunity_${name.toLowerCase()}_description`;
    const editorial = Object.fromEntries(locales.map(locale => {
      const description = text(key, locale);
      return [locale, { name, description, readme: `# ${name}\n\n${description}\n\n${text('opportunity_readme', locale) + '\n\n' + text('opportunity_skills', locale)}`, requirements: [text('opportunity_requirements', locale)] }];
    })) as CuratedPackage['editorial'];
    const skills = [skill, ...specialistSkills.filter(candidate => members.some(a => a.skills.some(s => s.skillId === candidate.id)))];
    const requiredBlobs = new Set([avatar.blob, ...skills.flatMap(s => s.files.map(f => f.blob))]);
    const bundle: Bundle = { format: 'orqestria.bundle', schemaVersion: 1,
      package: { id: isTeam ? 'orqestria-team-opportunity-intelligence' : `orqestria-agent-${name.toLowerCase()}`, version: '1.1.0', kind: isTeam ? 'team' : 'agent', root: root.id, ...editorial.en },
      entities: { agents: members, skills, teams: isTeam ? [team] : [], workflows: [], projects: [] }, blobs: Object.fromEntries([...requiredBlobs].map(hash => [hash, blobs[hash]!])) };
    return { bundle: validateBundle(bundle), editorial };
  }), '1.1.1');
}
