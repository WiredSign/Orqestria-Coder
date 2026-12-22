/** Reproducible public packages made exclusively from application-owned definitions and assets. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { m, type Locale } from '@orqestria/i18n';
import { DEFAULT_TEAM } from '../defaultTeam.ts';
import { GAME_ENGINE_SPECIALISTS, GAME_ENGINE_SKILL_NAMES } from '../specialists/gameEngines.ts';
import { CRM_SPECIALISTS } from '../specialists/crm.ts';
import { ENGINEERING_SPECIALISTS } from '../specialists/engineering.ts';
import { DOMAIN_SPECIALISTS } from '../specialists/domain.ts';
import { layout } from '../layout.ts';
import { parseSkillFile } from '../skills.ts';
import { BUILT_IN_KEYS, builtInWorkflow } from '../workflow/steps.ts';
import { digest, validateBundle, type Bundle, type Kind } from './bundle.ts';
import { BUSINESS_FOUNDATIONS_SKILL } from '../businessFoundations.ts';
import { ALL_DESIGN_SKILL_NAMES } from '../designSkills.ts';
import { GAME_STUDIO_SKILL_NAMES } from '../gameStudioSkills.ts';
import { builtinAgentProfile, builtinAgentSkills, builtinAgentSlug, builtinAvatar, builtinSkillFiles, builtinSkillNames } from './builtins.ts';
import { BUILTIN_TEAM_PRESETS } from './presets.ts';
import { builtinSkillAssignedOnly } from './builtins.ts';

export interface CuratedEditorial { name: string; description: string; readme: string; requirements: string[] }
export interface CuratedPackage { bundle: Bundle; editorial: Record<Locale, CuratedEditorial> }
export interface CuratedManifest {
  format: 'orqestria.curated';
  version: 1;
  packages: Array<{ file: string; sha256: string; editorial: Record<Locale, CuratedEditorial> }>;
}
const LOCALES = ['en', 'hu', 'de'] as const;
type Message = (inputs: Record<string, string>, options: { locale: Locale }) => string;
function text(key: string, locale: Locale, inputs: Record<string, string> = {}): string {
  const message = (m as unknown as Record<string, Message>)[key];
  if (!message) throw new Error(`Missing catalog editorial message: ${key}`); // i18n-ignore: build invariant.
  return message(inputs, { locale });
}
const specialistBenefits = new Map([
  ...DOMAIN_SPECIALISTS.map((member) => [builtinAgentSlug(member.name), `specialists_domain_${member.id.replaceAll('-', '_')}_description`] as const),
  ...GAME_ENGINE_SPECIALISTS.map((member) => [builtinAgentSlug(member.name), `game_experts_${member.id.replaceAll('-', '_')}_description`] as const),
  ...CRM_SPECIALISTS.map((member) => [builtinAgentSlug(member.name), `specialists_crm_${member.id.replaceAll('-', '_')}_description`] as const),
  ...ENGINEERING_SPECIALISTS.map((member) => [builtinAgentSlug(member.name), `specialists_engineering_${member.id.replaceAll('-', '_')}_description`] as const),
]);
const agentBenefit = (key: string, locale: Locale): string => text(specialistBenefits.get(key) ?? `catalog_content_agent_${key}`, locale);
function teamText(key: string, field: 'title' | 'desc', locale: Locale): string {
  const preset = BUILTIN_TEAM_PRESETS.find((entry) => entry.id === key)!;
  const messageKey = 'titleKey' in preset ? (field === 'title' ? preset.titleKey : preset.descriptionKey) : `setup_team_preset_${key}_${field}`;
  return text(messageKey, locale);
}
/** Object keys and traversal order are fixed, independent of filesystem or host locale. */
export function curatedJson(value: unknown): string {
  return JSON.stringify(value, (_key, child: unknown) => child && typeof child === 'object' && !Array.isArray(child)
    ? Object.fromEntries(Object.entries(child).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : child);
}
const versionOf = (value: unknown): string => `1.0.0+${digest(curatedJson(value)).slice(0, 24)}`;
const withVersion = <T extends object>(value: T): T & { version: string } => ({ ...value, version: versionOf(value) });
const emptyEntities = (): Bundle['entities'] => ({ skills: [], agents: [], teams: [], workflows: [], projects: [] });
const kindGroup = (kind: Exclude<Kind, 'project'>) => `${kind}s` as 'skills' | 'agents' | 'teams' | 'workflows';

/**
 * No runtime, user home, database, network or provider is involved. Agent/persona text and skill
 * sources are authored model input; every editorial sentence uses the three-language catalog.
 */
export function buildBuiltinCatalog(): CuratedPackage[] {
  const all = emptyEntities(), allBlobs: Record<string, string> = {}, sources = new Map<string, string>(), sourceUrls = new Map<string, string>();
  for (const name of builtinSkillNames()) {
    const { files, blobs } = builtinSkillFiles(name);
    Object.assign(allBlobs, blobs);
    all.skills.push(withVersion({ id: `skill-${name}`, origin: `orqestria-builtin-skill-${name}`, name, files, ...(builtinSkillAssignedOnly(name) ? { agentScope: 'assigned' as const } : {}) }));
    const parsed = parseSkillFile(readFileSync(join(layout.builtinSkillDir, name, 'SKILL.md'), 'utf8'));
    sources.set(name, typeof parsed.frontmatter.description === 'string' ? parsed.frontmatter.description : parsed.body);
    if (typeof parsed.frontmatter.source === 'string') sourceUrls.set(name, parsed.frontmatter.source);
  }
  for (const member of DEFAULT_TEAM) {
    const slug = builtinAgentSlug(member.name), { avatar, blobs } = builtinAvatar(member);
    Object.assign(allBlobs, blobs);
    all.agents.push(withVersion({ id: `agent-${slug}`, origin: `orqestria-builtin-agent-${slug}`,
      profile: builtinAgentProfile(member), avatar, skills: builtinAgentSkills(member) }));
  }
  for (const preset of BUILTIN_TEAM_PRESETS) all.teams.push(withVersion({
    id: `team-${preset.id}`, origin: `orqestria-builtin-team-${preset.id}`,
    name: teamText(preset.id, 'title', 'en'),
    description: teamText(preset.id, 'desc', 'en'),
    agentIds: preset.agentNames.map((name) => `agent-${builtinAgentSlug(name)}`),
  }));
  for (const key of BUILT_IN_KEYS) all.workflows.push(withVersion({ id: `workflow-${key}`,
    origin: `orqestria-builtin-workflow-${key}`, definition: { ...builtInWorkflow(key), defaultFor: [] } }));

  // Every skill has a domain-specific benefit in all languages, and its original exact scope below.
  const skillDomains = new Map<string, string>();
  for (const member of DEFAULT_TEAM) for (const skill of member.skills)
    if (!skillDomains.has(skill.name)) skillDomains.set(skill.name, builtinAgentSlug(member.name));
  for (const [name, domain] of Object.entries({
    astryx: 'finn', 'codeigniter4-conventions': 'leo', 'mobile-release-checklist': 'finn', 'onboarding-activation': 'inno',
    'php-quality': 'leo', 'product-analytics-experiments': 'inno', 'pwa-essentials': 'finn',
    'seo-basics': 'aria', 'wordpress-development': 'leo', 'wordpress-security': 'permit',
  })) skillDomains.set(name, domain);
  // Skills no member names take the benefit of the skill they extend.
  for (const [name, like] of Object.entries({ ponytail: 'minimal-complete-solution-design', 'ponytail-review': 'contextual-code-review' }))
    skillDomains.set(name, skillDomains.get(like)!);

  const result: CuratedPackage[] = [];
  for (const kind of ['agent', 'team', 'skill', 'workflow'] as const) {
    for (const root of all[kindGroup(kind)]) {
      // Agent-private skills travel only inside their owner's package, never as public standalone skills.
      if (kind === 'skill' && GAME_ENGINE_SKILL_NAMES.has(root.id.slice(6))) continue;
      const key = root.id.slice(kind.length + 1), entities = emptyEntities();
      const addSkill = (id: string) => {
        if (entities.skills.some((skill) => skill.id === id)) return;
        const skill = all.skills.find((entry) => entry.id === id);
        if (!skill) throw new Error(`Missing shipped skill dependency: ${id}`); // i18n-ignore: build invariant.
        entities.skills.push(skill);
      };
      const addAgent = (id: string) => {
        if (entities.agents.some((agent) => agent.id === id)) return;
        const agent = all.agents.find((entry) => entry.id === id);
        if (!agent) throw new Error(`Missing shipped agent dependency: ${id}`); // i18n-ignore: build invariant.
        entities.agents.push(agent);
        for (const skill of agent.skills) addSkill(skill.skillId);
      };
      if (kind === 'skill') addSkill(root.id);
      if (kind === 'agent') addAgent(root.id);
      if (kind === 'team') {
        const team = all.teams.find((entry) => entry.id === root.id)!;
        entities.teams.push(team);
        for (const id of team.agentIds) addAgent(id);
      }
      if (kind === 'workflow') entities.workflows.push(all.workflows.find((entry) => entry.id === root.id)!);
      for (const group of Object.values(entities)) group.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

      const editorial = Object.fromEntries(LOCALES.map((locale) => {
        const count = (value: number) => new Intl.NumberFormat(locale).format(value);
        let name: string, description: string, detail: string;
        if (kind === 'agent') {
          const agent = entities.agents[0]!;
          name = agent.profile.name;
          description = text(`catalog_intro_${key}_lead`, locale);
          detail = text(`catalog_intro_${key}_body`, locale);
        } else if (kind === 'team') {
          name = teamText(key, 'title', locale);
          description = teamText(key, 'desc', locale);
          detail = text('catalog_content_team_includes', locale, {
            agents: new Intl.ListFormat(locale, { type: 'conjunction' }).format(entities.agents.map((agent) => agent.profile.name)), count: count(entities.skills.length) });
        } else if (kind === 'workflow') {
          name = text(`workflow_builtin_${key}`, locale);
          description = text(`catalog_content_workflow_${key}`, locale);
          detail = text('catalog_content_workflow_includes', locale, { count: count(entities.workflows[0]!.definition.steps.length) });
        } else if (['reklamfilm', 'cinematic-ad-director', 'media-studio-film'].includes(key)) {
          const prefix = `skills_${key.replaceAll('-', '_')}`;
          name = text(`${prefix}_name`, locale);
          description = text(`${prefix}_description`, locale);
          detail = text(`${prefix}_readme`, locale);
        } else if (key === 'motionmaxxing'
          || ALL_DESIGN_SKILL_NAMES.some((skill) => skill === key)
          || GAME_STUDIO_SKILL_NAMES.some((skill) => skill === key)) {
          const prefix = `skills_${key.replaceAll('-', '_')}`;
          const source = sourceUrls.get(key);
          if (!source) throw new Error(`Missing design skill source: ${key}`); // i18n-ignore: build invariant.
          name = text(`${prefix}_name`, locale);
          description = text(`${prefix}_description`, locale);
          const sourceKey = key === 'motionmaxxing'
            ? 'skills_motionmaxxing_source'
            : key === 'anti-slop'
              ? 'skills_anti_slop_source'
              : key === 'scroll-craft'
                ? 'skills_scroll_craft_source'
                : GAME_STUDIO_SKILL_NAMES.some((skill) => skill === key)
                  ? 'skills_game_studio_source'
                  : 'skills_design_source';
          detail = text(`${prefix}_readme`, locale) + '\n\n'
            + text(sourceKey, locale, { source });
        } else {
          name = key === BUSINESS_FOUNDATIONS_SKILL ? text('skills_business_foundations_name', locale) : key;
          const domain = skillDomains.get(key);
          if (!domain) throw new Error(`Missing catalog skill benefit domain: ${key}`); // i18n-ignore: build invariant.
          description = key === BUSINESS_FOUNDATIONS_SKILL ? text('skills_business_foundations_description', locale)
            : text('catalog_content_skill_benefit', locale, { name, benefit: agentBenefit(domain, locale) });
          detail = text('catalog_content_skill_includes', locale, { count: count(entities.skills[0]!.files.length) })
            + '\n\n' + text('catalog_content_source_description', locale) + '\n\n' + sources.get(key);
        }
        const requirements = [text('catalog_content_requirement_app', locale)];
        if (kind !== 'skill') requirements.push(text('catalog_content_requirement_provider', locale));
        const readme = `# ${name}\n\n${description}\n\n${detail}`
          + (kind === 'agent' ? '' : `\n\n${text(`catalog_content_use_${kind}`, locale)}`);
        return [locale, { name, description, readme, requirements }];
      })) as Record<Locale, CuratedEditorial>;
      const blobs: Record<string, string> = {};
      for (const skill of entities.skills) for (const file of skill.files) blobs[file.blob] = allBlobs[file.blob]!;
      for (const agent of entities.agents) blobs[agent.avatar.blob] = allBlobs[agent.avatar.blob]!;
      const metadata = { id: `orqestria-${kind}-${key}`, kind, root: root.id, ...editorial.en };
      // Editorial in all languages affects the package version; shared entity versions stay identical.
      const bundle: Bundle = { format: 'orqestria.bundle', schemaVersion: 1,
        package: { ...metadata, version: versionOf({ metadata, editorial, entities }) }, entities, blobs };
      result.push({ bundle: validateBundle(bundle), editorial });
    }
  }
  return result;
}
