/** Portable planning documents with exact dependencies from the shipped catalog. */
import { m, type Locale } from '@orqestria/i18n';
import { digest, validateBundle, type Bundle } from './bundle.ts';
import { curatedJson, type CuratedEditorial, type CuratedPackage } from './curated.ts';
import { FOUNDATION_REPOSITORIES, FOUNDATION_SOURCE_DATE, PROJECT_FOUNDATIONS } from './projectFoundationDefinitions.ts';
import { GAME_PROJECT_FOUNDATIONS, GAME_REPOSITORIES } from './gameFoundationDefinitions.ts';

const LOCALES = ['en', 'hu', 'de'] as const;
type Message = (inputs: Record<string, string>, options: { locale: Locale }) => string;
function text(key: string, locale: Locale, inputs: Record<string, string> = {}): string {
  const message = (m as unknown as Record<string, Message>)[key];
  if (!message) throw new Error(`Missing project foundation message: ${key}`); // i18n-ignore: build invariant.
  return message(inputs, { locale });
}
const versionOf = (value: unknown): string => `1.0.0+${digest(curatedJson(value)).slice(0, 24)}`;
const byId = (a: { id: string }, b: { id: string }): number => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const section = (title: string, body: string): string => `## ${title}\n\n${body}`;
const REPOSITORIES = { ...FOUNDATION_REPOSITORIES, ...GAME_REPOSITORIES };
const GAME_MESSAGES = new Set(['description', 'guide', 'snapshot', 'scenario_title', 'records_title', 'repositories_title', 'task_scope',
  'task_compare_title', 'task_compare', 'task_records_title', 'task_records', 'task_prototype', 'task_operations_title',
  'task_operations', 'acceptance_choice', 'acceptance_permissions', 'acceptance_validation', 'acceptance_restore', 'acceptance_upgrade']);

/** No network, local installation, clock or temporary research file is consulted during export. */
export function buildProjectFoundations(builtinCatalog: readonly CuratedPackage[]): CuratedPackage[] {
  const agentPackages = new Map(builtinCatalog.filter(({ bundle }) => bundle.package.kind === 'agent').map((entry) => {
    const root = entry.bundle.entities.agents.find((agent) => agent.id === entry.bundle.package.root);
    if (!root) throw new Error(`Missing catalog agent root: ${entry.bundle.package.id}`); // i18n-ignore: build invariant.
    return [root.profile.name, { bundle: entry.bundle, root }] as const;
  }));

  return [...PROJECT_FOUNDATIONS, ...GAME_PROJECT_FOUNDATIONS].map((foundation) => {
    const starter = 'focus' in foundation && foundation.focus === 'starter';
    const game = 'focus' in foundation && foundation.focus === 'game';
    const collectionId = 'collectionId' in foundation ? foundation.collectionId : foundation.id;
    const checkedAt = 'checkedAt' in foundation ? foundation.checkedAt : FOUNDATION_SOURCE_DATE;
    const agents = new Map<string, Bundle['entities']['agents'][number]>();
    const skills = new Map<string, Bundle['entities']['skills'][number]>();
    const blobs: Bundle['blobs'] = {};
    for (const name of foundation.agents) {
      const source = agentPackages.get(name);
      if (!source) throw new Error(`Missing foundation agent: ${name}`); // i18n-ignore: build invariant.
      agents.set(source.root.id, source.root);
      blobs[source.root.avatar.blob] = source.bundle.blobs[source.root.avatar.blob]!;
      for (const assignment of source.root.skills) {
        const skill = source.bundle.entities.skills.find((entry) => entry.id === assignment.skillId);
        if (!skill) throw new Error(`Missing foundation skill: ${assignment.skillId}`); // i18n-ignore: build invariant.
        const prior = skills.get(skill.id);
        if (prior && curatedJson(prior) !== curatedJson(skill)) throw new Error(`Conflicting foundation skill: ${skill.id}`); // i18n-ignore: build invariant.
        skills.set(skill.id, skill);
        for (const file of skill.files) blobs[file.blob] = source.bundle.blobs[file.blob]!;
      }
    }
    const entities: Bundle['entities'] = {
      agents: [...agents.values()].sort(byId), skills: [...skills.values()].sort(byId),
      teams: [], workflows: [], projects: [],
    };
    const files: Bundle['entities']['projects'][number]['files'] = [];
    const writeDocument = (path: string, content: string) => {
      const bytes = Buffer.from(content + '\n'), blob = digest(bytes);
      blobs[blob] = bytes.toString('base64');
      files.push({ path, blob, executable: false });
    };
    const editorial = Object.fromEntries(LOCALES.map((locale) => {
      const say = (key: string, inputs: Record<string, string> = {}) => text(`catalog_foundations_${game && GAME_MESSAGES.has(key) ? 'game_' : ''}${key}`, locale, inputs);
      const category = (field: string) => say(`${foundation.id.replaceAll('-', '_')}_${field}`);
      const name = say('name', { category: category('title') });
      const description = say(starter ? 'starter_description' : 'description', { category: category('title') });
      const scenario = category('scenario'), records = category('records');
      const team = new Intl.ListFormat(locale, { type: 'conjunction' }).format([...foundation.agents]);
      const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' })
        .format(new Date(`${checkedAt}T00:00:00Z`));
      const repositories = foundation.repositoryIds.map((id) => {
        const source = REPOSITORIES[id];
        return `- [${source.name}](${source.url}) · [${say('repository_link')}](https://orqestria.com/${locale}/catalog/repositories/${id})`;
      }).join('\n');
      const officialSources = game ? foundation.repositoryIds.flatMap((id) => {
        const source = REPOSITORIES[id];
        return 'sources' in source ? source.sources.map((url) => `- ${url}`) : [];
      }).join('\n') : '';
      const recommendations = `[${say('collection_link')}](https://orqestria.com/${locale}/catalog/collections/${collectionId})`
        + `\n\n${repositories}\n\n${say('snapshot', { date })}`;
      const selectionTitle = game ? say('game_selection_title') : say('starter_selection_title');
      const selection = starter || game ? section(selectionTitle, category('selection') + (game ? `\n\n${officialSources}\n\n${say('snapshot', { date })}` : '')) : '';
      const brief = `# ${say('brief_title')}\n\n${name}\n\n${category('intro')}\n\n`
        + [section(say('scenario_title'), scenario), section(say('records_title'), records),
          section(say('team_title'), team), section(say('repositories_title'), recommendations),
          section(say('decision_title'), say('decision'))].join('\n\n')
        + (starter || game ? `\n\n${selection}` : '');
      const tasks = `# ${say('tasks_title')}\n\n${say('task_proposals')}\n\n`
        + ['scope', 'compare', 'verify', 'records', 'prototype', 'operations'].map((key) =>
          section(say(`task_${key}_title`), say(`task_${key}`, { scenario, records }))).join('\n\n');
      const acceptance = `# ${say('acceptance_title')}\n\n${say('acceptance_intro')}\n\n`
        + ['scenario', 'choice', 'permissions', 'validation', 'restore', 'upgrade']
          .map((key) => `- [ ] ${say(`acceptance_${key}`, { scenario })}`).join('\n')
        + (starter || game ? `\n- [ ] ${category('delivery')}` : '');
      const documents = [['brief_title', 'brief'], ['tasks_title', 'proposed-tasks'], ['acceptance_title', 'acceptance']]
        .concat(game ? [['game_selection_title', 'foundation-selection']] : starter ? [['starter_selection_title', 'starter-selection']] : [])
        .map(([key, file]) => `- ${say(key!)}: \`planning/${locale}/${file}.md\``).join('\n');
      const readme = `# ${name}\n\n${description}\n\n${say('scope')}\n\n${category('intro')}\n\n`
        + [section(say('scenario_title'), scenario), section(say('records_title'), records), section(say('team_title'), team),
          section(say('documents_section_title'), `${say('guide')}\n\n${documents}`), section(say('repositories_title'), recommendations),
          tasks.replace(/^#{1,2} /gm, (heading) => `#${heading}`), acceptance.replace(/^# /, '## ')].join('\n\n')
        + (starter || game ? `\n\n${selection}` : '');
      writeDocument(locale === 'en' ? 'README.md' : `README.${locale}.md`, readme);
      writeDocument(`planning/${locale}/brief.md`, brief);
      writeDocument(`planning/${locale}/proposed-tasks.md`, tasks);
      writeDocument(`planning/${locale}/acceptance.md`, acceptance);
      if (starter) writeDocument(`planning/${locale}/starter-selection.md`, `# ${say('starter_selection_title')}\n\n${category('selection')}`);
      if (game) writeDocument(`planning/${locale}/foundation-selection.md`, selection + `\n\n${say('guide')}`);
      const requirements = [text('catalog_content_requirement_app', locale), say('requirement_project'), text('catalog_content_requirement_provider', locale)];
      return [locale, { name, description, readme, requirements } satisfies CuratedEditorial];
    })) as Record<Locale, CuratedEditorial>;
    files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const id = `orqestria-project-foundation-${foundation.id}`;
    const project = {
      id: `project-foundation-${foundation.id}`, origin: id, name: editorial.en.name, files,
      agentIds: foundation.agents.map((name) => agentPackages.get(name)!.root.id),
      skillIds: [...new Set(entities.agents.flatMap((agent) => agent.skills.filter((skill) => skill.mode !== 'disabled').map((skill) => skill.skillId)))].sort(),
      workflowIds: [], readme: editorial.en.readme,
    };
    entities.projects.push({ ...project, version: versionOf(project) });
    const metadata = { id, kind: 'project' as const, root: project.id, ...editorial.en };
    const bundle = validateBundle({ format: 'orqestria.bundle', schemaVersion: 1, entities, blobs,
      package: { ...metadata, version: versionOf({ metadata, editorial, entities }) } });
    return { bundle, editorial };
  });
}
