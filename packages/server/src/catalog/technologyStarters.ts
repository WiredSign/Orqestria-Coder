/** First-party runnable source packages. Static manifests also work inside the compiled runtime. */
import { m, type Locale } from '@orqestria/i18n';
import laravelSource from './starterSources/laravel.json' with { type: 'json' };
import nextjsSource from './starterSources/nextjs.json' with { type: 'json' };
import { digest, validateBundle, type Bundle } from './bundle.ts';
import { curatedJson, type CuratedEditorial, type CuratedPackage } from './curated.ts';

export const TECHNOLOGY_STARTERS = ['laravel', 'nextjs'] as const;
export type TechnologyStarter = typeof TECHNOLOGY_STARTERS[number];
const LOCALES = ['en', 'hu', 'de'] as const;
type SourceFiles = Record<string, { content: string; executable?: boolean }>;
type Message = (inputs: Record<string, string>, options: { locale: Locale }) => string;
const sources: Record<TechnologyStarter, SourceFiles> = { laravel: laravelSource, nextjs: nextjsSource };
const definitions = {
  laravel: {
    agents: ['Orion', 'Lara', 'Aria', 'Atlas'], // i18n-ignore: agent/product names and literal terminal commands are not translated.
    docs: 'https://laravel.com/docs/13.x',
    versions: 'Laravel 13.38.0 · PHPUnit 12.5.40', // i18n-ignore: agent/product names and literal terminal commands are not translated.
    setup: ['composer install --no-interaction --no-plugins --no-scripts --prefer-dist', // i18n-ignore: agent/product names and literal terminal commands are not translated.
      `php -r "file_exists('.env') || copy('.env.example', '.env');"`, // i18n-ignore: agent/product names and literal terminal commands are not translated.
      'php artisan key:generate', 'php artisan package:discover', 'php artisan serve --host=127.0.0.1 --port=8000'], // i18n-ignore: agent/product names and literal terminal commands are not translated.
    checks: ['php vendor/bin/phpunit'], // i18n-ignore: agent/product names and literal terminal commands are not translated.
    url: 'http://127.0.0.1:8000',
  },
  nextjs: {
    agents: ['Orion', 'Quinn', 'Aria', 'Atlas'], // i18n-ignore: agent/product names and literal terminal commands are not translated.
    docs: 'https://nextjs.org/docs',
    versions: 'Next.js 16.4.3 · React 19.3.1', // i18n-ignore: agent/product names and literal terminal commands are not translated.
    setup: ['npm ci', 'npm run dev'], // i18n-ignore: agent/product names and literal terminal commands are not translated.
    checks: ['npm run build', 'npm test'], // i18n-ignore: agent/product names and literal terminal commands are not translated.
    url: 'http://127.0.0.1:3000',
  },
} as const;
const uiKeys = ['eyebrow', 'title', 'language_label', 'footer', 'next_steps_title', 'step_customize', 'step_feature',
  'step_test', 'health_link', 'docs_link', 'not_found_title', 'not_found_body', 'home_link', 'language_en', 'language_hu', 'language_de'] as const;
const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const versionOf = (value: unknown) => `1.0.0+${digest(curatedJson(value)).slice(0, 24)}`;
const section = (title: string, body: string) => `## ${title}\n\n${body}`;
const commands = (lines: readonly string[]) => `\`\`\`sh\n${lines.join('\n')}\n\`\`\``;
function text(key: string, locale: Locale, inputs: Record<string, string> = {}): string {
  const message = (m as unknown as Record<string, Message>)[`catalog_starters_${key}`];
  if (!message) throw new Error(`Missing technology starter message: ${key}`); // i18n-ignore: build invariant.
  return message(inputs, { locale });
}

/** Standalone applications receive dictionaries generated from the shared three-language catalog. */
export function technologyStarterMessages(kind: TechnologyStarter, locale: Locale): Record<string, string> {
  return { ...Object.fromEntries(uiKeys.map((key) => [key, text(`ui_${key}`, locale)])),
    app_name: text(`${kind}_name`, locale), intro: text(`ui_${kind}_intro`, locale) };
}
const phpString = (value: string) => `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
function phpDictionary(messages: Record<string, string>): string {
  return `<?php\n\ndeclare(strict_types=1);\n\nreturn [\n${Object.entries(messages).map(([key, value]) => `    ${phpString(key)} => ${phpString(value)},`).join('\n')}\n];\n`;
}

/** No local installation, network, clock or user-authored state contributes to these package bytes. */
export function buildTechnologyStarters(builtinCatalog: readonly CuratedPackage[]): CuratedPackage[] {
  const agentPackages = new Map(builtinCatalog.filter(({ bundle }) => bundle.package.kind === 'agent').map(({ bundle }) => {
    const root = bundle.entities.agents.find((agent) => agent.id === bundle.package.root);
    if (!root) throw new Error(`Missing catalog agent root: ${bundle.package.id}`); // i18n-ignore: build invariant.
    return [root.profile.name, { bundle, root }] as const;
  }));
  return TECHNOLOGY_STARTERS.map((kind) => {
    const definition = definitions[kind];
    const agents = new Map<string, Bundle['entities']['agents'][number]>();
    const skills = new Map<string, Bundle['entities']['skills'][number]>();
    const blobs: Bundle['blobs'] = {};
    for (const name of definition.agents) {
      const source = agentPackages.get(name);
      if (!source) throw new Error(`Missing starter agent: ${name}`); // i18n-ignore: build invariant.
      agents.set(source.root.id, source.root);
      blobs[source.root.avatar.blob] = source.bundle.blobs[source.root.avatar.blob]!;
      for (const assignment of source.root.skills) {
        const skill = source.bundle.entities.skills.find((item) => item.id === assignment.skillId);
        if (!skill) throw new Error(`Missing starter skill: ${assignment.skillId}`); // i18n-ignore: build invariant.
        const prior = skills.get(skill.id);
        if (prior && curatedJson(prior) !== curatedJson(skill)) throw new Error(`Conflicting starter skill: ${skill.id}`); // i18n-ignore: build invariant.
        skills.set(skill.id, skill);
        for (const file of skill.files) blobs[file.blob] = source.bundle.blobs[file.blob]!;
      }
    }
    const entities: Bundle['entities'] = { agents: [...agents.values()].sort(byId), skills: [...skills.values()].sort(byId), teams: [], workflows: [], projects: [] }; // i18n-ignore: agent/product names and literal terminal commands are not translated.
    const files: Bundle['entities']['projects'][number]['files'] = [];
    const written = new Set<string>();
    const writeFile = (path: string, content: string, executable = false) => {
      if (written.has(path.toLowerCase())) throw new Error(`Duplicate starter file: ${path}`); // i18n-ignore: build invariant.
      written.add(path.toLowerCase());
      const bytes = Buffer.from(content), blob = digest(bytes);
      blobs[blob] = bytes.toString('base64');
      files.push({ path, blob, executable });
    };
    for (const [path, source] of Object.entries(sources[kind])) writeFile(path, source.content, source.executable ?? false);
    const editorial = Object.fromEntries(LOCALES.map((locale) => {
      const say = (key: string, inputs: Record<string, string> = {}) => text(key, locale, inputs);
      const name = say(`${kind}_name`), description = say(`${kind}_description`);
      const requirements = [m.catalog_content_requirement_app({}, { locale }), say('requirement_project'), say(`${kind}_requirement`), say('requirement_network')];
      const team = new Intl.ListFormat(locale, { type: 'conjunction' }).format([...definition.agents]);
      const readme = `# ${name}\n\n${description}\n\n` + [
        section(say('scope_title'), say('scope')),
        section(say('install_title'), say('install')),
        section(say('requirements_title'), requirements.map((line) => `- ${line}`).join('\n')),
        section(say('dependencies_title'), `${definition.versions}\n\n${say('dependencies')}`),
        section(say('start_title'), `${say('start')}\n\n${say(`${kind}_start`)}\n\n${commands(definition.setup)}\n\n${definition.url}\n\n${definition.url}/health`),
        section(say('checks_title'), `${say('checks')}\n\n${say(`${kind}_checks`)}\n\n${commands(definition.checks)}`),
        ...(kind === 'nextjs' ? [section(say('production_title'), `${say('production')}\n\n${commands(['npm run build', 'npm start'])}`)] : []), // i18n-ignore: agent/product names and literal terminal commands are not translated.
        section(say('next_title'), say('next')),
        section(say('team_title'), say('team', { agents: team })),
        section(say('future_title'), say('future')),
        section(say('catalog_title'), `${say('catalog')}\n\n[${say('catalog_link')}](https://orqestria.com/${locale}/catalog/collections)\n\n[${say('official_link')}](${definition.docs})`),
      ].join('\n\n');
      writeFile(locale === 'en' ? 'README.md' : `README.${locale}.md`, readme + '\n');
      const messages = technologyStarterMessages(kind, locale);
      writeFile(kind === 'laravel' ? `lang/${locale}/starter.php` : `messages/${locale}.json`,
        kind === 'laravel' ? phpDictionary(messages) : JSON.stringify(messages, null, 2) + '\n');
      return [locale, { name, description, readme, requirements } satisfies CuratedEditorial];
    })) as Record<Locale, CuratedEditorial>;
    files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const id = `orqestria-project-starter-${kind}`;
    const project = { id: `project-starter-${kind}`, origin: id, name: editorial.en.name, files,
      agentIds: definition.agents.map((name) => agentPackages.get(name)!.root.id),
      skillIds: [...new Set(entities.agents.flatMap((agent) => agent.skills.filter((skill) => skill.mode !== 'disabled').map((skill) => skill.skillId)))].sort(),
      workflowIds: [], readme: editorial.en.readme };
    entities.projects.push({ ...project, version: versionOf(project) });
    const metadata = { id, kind: 'project' as const, root: project.id, ...editorial.en };
    const bundle = validateBundle({ format: 'orqestria.bundle', schemaVersion: 1, entities, blobs,
      package: { ...metadata, version: versionOf({ metadata, editorial, entities }) } });
    return { bundle, editorial };
  });
}
