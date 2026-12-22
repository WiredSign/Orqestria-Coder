/**
 * Reproducible, offline catalog exports from the same definitions used by the installed team.
 * Reads the source i18n catalogs at build time; neither a runtime database nor credentials are used.
 * Usage: node scripts/specialistCatalogBundles.ts [--out DIR] [--version 1.0.1]
 *   [--runtime-validator /path/to/catalog/bundle.ts] [--account-root /path/to/orqestria-account]
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AgentInput } from '../packages/server/src/agents.ts';
import type { SpecialistDefinition } from '../packages/server/src/specialists/types.ts';

export const CATALOG_LOCALES = ['en', 'hu', 'de'] as const;
export const CATALOG_GROUPS = ['crm', 'discovery', 'opensource', 'frontend', 'ai', 'recovery'] as const;
const LIMITS = { encoded: 64 * 1024 ** 2, decoded: 48 * 1024 ** 2, blob: 8 * 1024 ** 2, entities: 500, files: 5000 };
const NUMBER = '(?:0|[1-9][0-9]*)';
const PRE = '(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
const SEMVER = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-${PRE}(?:\\.${PRE})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?![\\s\\S])`);
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
type Locale = (typeof CATALOG_LOCALES)[number];
type Group = (typeof CATALOG_GROUPS)[number] | 'all';
type Messages = Record<Locale, Record<string, string>>;
type Profile = Omit<AgentInput, 'avatarUrl' | 'active'>;
export interface CatalogSpecialist { definition: SpecialistDefinition; profile: Profile }
interface FileRef { path: string; blob: string; executable: boolean }
interface Entity { id: string; version: string; origin: string }
interface SkillEntity extends Entity { name: string; files: FileRef[] }
interface AgentEntity extends Entity { profile: Profile; avatar: { blob: string; mediaType: 'image/png' }; skills: { skillId: string; mode: 'mandatory' | 'dynamic' }[] }
interface TeamEntity extends Entity { name: string; description: string; agentIds: string[] }
export interface SpecialistBundle {
  format: 'orqestria.bundle'; schemaVersion: 1;
  package: { id: string; version: string; kind: 'agent' | 'team'; root: string; name: string; description: string; readme: string; requirements: string[] };
  entities: { skills: SkillEntity[]; agents: AgentEntity[]; teams: TeamEntity[]; workflows: never[]; projects: never[] };
  blobs: Record<string, string>;
}
export interface PackagePlan { slug: string; group?: Group; members: CatalogSpecialist[] }
interface Editorial { name: string; description: string; readme?: string; requirements: string[] }
export interface CatalogManifestEntry {
  slug: string; version: string; kind: 'agent' | 'team'; file: string; sha256: string; bytes: number;
  decodedBytes: number; agents: number; skills: number; files: number;
  editorial: Record<Locale, Editorial>;
}
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
function fail(code: string, detail = ''): never { throw new Error(`${code}${detail ? `: ${detail}` : ''}`); } // i18n-ignore: machine-readable build diagnostics, not runtime/UI copy.
const stableId = (kind: 'agent' | 'skill' | 'team', slug: string) => `${kind}-${hash(`orqestria-specialists:${kind}:${slug}`).slice(0, 24)}`;
const origin = (kind: 'agent' | 'skill' | 'team', slug: string) => `orqestria-${kind}-${slug}`;
const snake = (value: string) => value.replace(/([a-z])([A-Z])/g, '$1_$2').replaceAll('-', '_').toLowerCase();

/** All person-facing package copy is sourced from the repository's EN/HU/DE i18n catalogs. */
export function loadCatalogMessages(repo: string): Messages {
  return Object.fromEntries(CATALOG_LOCALES.map((locale) => [locale, Object.assign({}, ...[
    'specialist-catalog', 'specialists-crm', 'specialists-engineering', 'catalog-intro',
  ].map((namespace) => JSON.parse(readFileSync(join(repo, 'packages/i18n/messages', namespace, `${locale}.json`), 'utf8'))))])) as Messages;
}

function copy(messages: Messages, locale: Locale, key: string, inputs: Record<string, string> = {}): string {
  const value = messages[locale][key];
  if (typeof value !== 'string' || !value.trim()) fail('catalog_missing_translation', `${locale}:${key}`);
  return value.replace(/\{(\w+)\}/g, (_match, name: string) => inputs[name] ?? fail('catalog_missing_input', `${key}:${name}`));
}
function text(messages: Messages, locale: Locale, key: string, inputs?: Record<string, string>): string {
  return copy(messages, locale, `specialist_catalog_${key}`, inputs);
}
function localized(messages: Messages, locale: Locale, definition: SpecialistDefinition, field: 'role' | 'description'): string {
  const suffix = `${snake(definition.id)}_${field}`;
  const prefix = messages.en[`specialists_crm_${suffix}`] ? 'specialists_crm' : 'specialists_engineering';
  return copy(messages, locale, `${prefix}_${suffix}`);
}
function requirements(messages: Messages, locale: Locale): string[] {
  return ['app', 'provider', 'access', 'review'].map((key) => text(messages, locale, `requirement_${key}`));
}
export function specialistEditorial(plan: PackagePlan, messages: Messages, locale: Locale): Editorial {
  const member = plan.members[0]!.definition;
  const introKey = `catalog_intro_${member.name.toLowerCase()}`;
  const description = plan.group ? text(messages, locale, `group_${plan.group}_description`) : copy(messages, locale, `${introKey}_lead`);
  return {
    name: plan.group ? text(messages, locale, `group_${plan.group}_name`) : text(messages, locale, 'agent_title', { name: member.name, role: localized(messages, locale, member, 'role') }),
    description,
    ...(!plan.group ? { readme: `# ${member.name}\n\n${description}\n\n${copy(messages, locale, `${introKey}_body`)}` } : {}),
    requirements: requirements(messages, locale),
  };
}
const tableCell = (value: string) => value.replaceAll('|', '\\|').replace(/\r?\n/g, '<br>');

function readme(plan: PackagePlan, messages: Messages): string {
  const out: string[] = [];
  for (const locale of CATALOG_LOCALES) {
    const summary = specialistEditorial(plan, messages, locale);
    out.push(`# ${summary.name}`, '', summary.description, '', text(messages, locale, 'readme_intro'), '',
      `## ${text(messages, locale, 'readme_requirements')}`, '', ...summary.requirements.map((value) => `- ${value}`), '',
      text(messages, locale, 'readme_artifact_notice'), '', text(messages, locale, 'readme_selection_notice'), '',
      text(messages, locale, 'readme_scope_notice'), '', `## ${text(messages, locale, 'readme_roster')}`, '');
    for (const { definition } of plan.members) {
      out.push(`### ${definition.name} — ${localized(messages, locale, definition, 'role')}`, '', localized(messages, locale, definition, 'description'), '',
        `#### ${text(messages, locale, 'readme_skills')}`, '',
        `| ${text(messages, locale, 'readme_skill')} | ${text(messages, locale, 'readme_mode')} | ${text(messages, locale, 'readme_trigger')} |`, '| --- | --- | --- |',
        ...definition.skills.map((skill) => `| ${tableCell(skill.name)} | ${text(messages, locale, skill.mode)} | ${tableCell(skill.when)} |`), '');
    }
  }
  out.push(`## ${CATALOG_LOCALES.map((locale) => text(messages, locale, 'readme_instructions')).join(' / ')}`, '');
  for (const { definition, profile } of plan.members) {
    out.push(`### ${definition.name}`, '');
    for (const [key, value] of Object.entries(profile.persona ?? {})) {
      if (value) out.push(`#### ${text(messages, 'en', `persona_${snake(key)}`)}`, '', value, '');
    }
    out.push(`#### ${text(messages, 'en', 'readme_sources')}`, '', ...definition.sources.map((source) => `- ${source}`), '');
  }
  return out.join('\n');
}

function safeRelative(path: string): boolean {
  return path.length > 0 && path === path.normalize('NFC') && !isAbsolute(path) && !/[\\\x00-\x1f\x7f:]/.test(path)
    && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && !/[. ]$/.test(part)
      && !/^(?:\.git|\.orqestria|\.codex|\.claude|\.agents|node_modules|\.env(?:\..*)?|\.DS_Store)$/i.test(part));
}
function validSlug(value: string): boolean { return value.length <= 80 && SLUG.test(value); }

export function specialistPackagePlans(members: CatalogSpecialist[]): PackagePlan[] {
  if (members.length !== 40 || new Set(members.map((member) => member.definition.id)).size !== 40) fail('catalog_expected_40_unique_specialists');
  return [
    ...members.map((member) => ({ slug: `orqestria-specialist-${member.definition.id}`, members: [member] })),
    ...CATALOG_GROUPS.map((group) => ({ slug: `orqestria-specialists-${group}`, group, members: members.filter((member) => member.definition.group === group) })),
    { slug: 'orqestria-business-specialists', group: 'all', members },
  ];
}

/** Copies complete skill directories, preserving support-file bytes and executable flags. */
export function buildSpecialistBundle(options: { repo: string; plan: PackagePlan; version: string; messages: Messages }): SpecialistBundle {
  const { repo, plan, version, messages } = options;
  if (!validSlug(plan.slug) || !SEMVER.test(version) || version.length > 100) fail('catalog_invalid_identity', `${plan.slug}@${version}`);
  if (!plan.members.length || (!plan.group && plan.members.length !== 1)) fail('catalog_invalid_members', plan.slug);
  const translated = specialistEditorial(plan, messages, 'en');
  const bundle: SpecialistBundle = {
    format: 'orqestria.bundle', schemaVersion: 1,
    package: { id: plan.slug, version, kind: plan.group ? 'team' : 'agent', root: '', ...translated, name: plan.group ? translated.name : plan.members[0]!.definition.name, readme: readme(plan, messages) },
    entities: { skills: [], agents: [], teams: [], workflows: [], projects: [] }, blobs: {},
  };
  let decoded = 0, fileCount = 0;
  const blob = (bytes: Buffer) => {
    if (bytes.length > LIMITS.blob) fail('catalog_blob_too_large');
    const digest = hash(bytes);
    if (!bundle.blobs[digest]) decoded += bytes.length;
    if (decoded > LIMITS.decoded) fail('catalog_decoded_limit');
    bundle.blobs[digest] = bytes.toString('base64');
    return digest;
  };
  const skillNames = [...new Set(plan.members.flatMap(({ definition }) => definition.skills.map((skill) => skill.name)))].sort();
  for (const name of skillNames) {
    if (!validSlug(name)) fail('catalog_invalid_skill_name', name);
    const root = join(repo, 'packages/server/skills', name);
    if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) fail('catalog_invalid_skill_directory', name);
    const files: FileRef[] = [];
    const walk = (directory: string, prefix = '') => {
      for (const entry of readdirSync(directory).sort()) {
        const path = `${prefix}${entry}`;
        if (!safeRelative(path)) fail('catalog_unsafe_skill_path', `${name}/${path}`);
        const absolute = join(directory, entry), stat = lstatSync(absolute);
        if (stat.isSymbolicLink()) fail('catalog_skill_symlink', `${name}/${path}`);
        if (stat.isDirectory()) { walk(absolute, `${path}/`); continue; }
        if (!stat.isFile()) fail('catalog_skill_special_file', `${name}/${path}`);
        if (++fileCount > LIMITS.files) fail('catalog_file_limit');
        files.push({ path, blob: blob(readFileSync(absolute)), executable: Boolean(stat.mode & 0o111) });
      }
    };
    walk(root);
    if (!files.some((file) => file.path === 'SKILL.md')) fail('catalog_missing_skill_body', name);
    if (new Set(files.map((file) => file.path.toLowerCase())).size !== files.length) fail('catalog_case_collision', name);
    bundle.entities.skills.push({ id: stableId('skill', name), version, origin: origin('skill', name), name, files });
  }
  for (const { definition, profile } of plan.members) {
    if (!validSlug(definition.id) || !/^\d+(?:-w)?\.png$/.test(definition.portrait)) fail('catalog_invalid_specialist', definition.id);
    if (definition.skills.length !== 7 || new Set(definition.skills.map((skill) => skill.name)).size !== 7) fail('catalog_expected_7_unique_skills', definition.id);
    if (!definition.skills.some((skill) => skill.mode === 'mandatory') || !definition.skills.some((skill) => skill.mode === 'dynamic')) fail('catalog_expected_both_skill_modes', definition.id);
    if (definition.skills.some((skill) => !skill.when.trim())) fail('catalog_missing_skill_trigger', definition.id);
    if (profile.name !== definition.name || profile.role !== definition.role || profile.provider !== definition.provider) fail('catalog_profile_mismatch', definition.id);
    const imagePath = join(repo, 'packages/ui/assets/agents/portraits', definition.portrait);
    if (!lstatSync(imagePath).isFile() || lstatSync(imagePath).isSymbolicLink()) fail('catalog_invalid_portrait', definition.portrait);
    const bytes = readFileSync(imagePath);
    if (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || bytes.readUInt32BE(16) !== 576 || bytes.readUInt32BE(20) !== 576) fail('catalog_expected_576_png', definition.portrait);
    bundle.entities.agents.push({
      id: stableId('agent', definition.id), version, origin: origin('agent', definition.id), profile,
      avatar: { blob: blob(bytes), mediaType: 'image/png' },
      skills: definition.skills.map((skill) => ({ skillId: stableId('skill', skill.name), mode: skill.mode })),
    });
  }
  if (plan.group) {
    const id = stableId('team', plan.slug);
    bundle.entities.teams.push({ id, version, origin: origin('team', plan.slug), name: translated.name, description: translated.description, agentIds: bundle.entities.agents.map((agent) => agent.id) });
    bundle.package.root = id;
  } else bundle.package.root = bundle.entities.agents[0]!.id;
  const entities = Object.values(bundle.entities).flat();
  if (entities.length > LIMITS.entities || new Set(entities.map((entity) => entity.id)).size !== entities.length) fail('catalog_entity_limit_or_duplicate');
  if (Buffer.byteLength(JSON.stringify(bundle)) + 1 > LIMITS.encoded) fail('catalog_encoded_limit');
  return bundle;
}

export function writeSpecialistCatalog(options: { repo: string; out: string; members: CatalogSpecialist[]; version: string }): CatalogManifestEntry[] {
  const messages = loadCatalogMessages(options.repo);
  const entries: CatalogManifestEntry[] = [];
  mkdirSync(options.out, { recursive: true });
  for (const plan of specialistPackagePlans(options.members)) {
    const bundle = buildSpecialistBundle({ ...options, plan, messages });
    const bytes = `${JSON.stringify(bundle)}\n`;
    const file = `${plan.slug}-${options.version}.orqestria.json`;
    writeFileSync(join(options.out, file), bytes);
    const metadata: CatalogManifestEntry = {
      slug: plan.slug, version: options.version, kind: bundle.package.kind, file, sha256: hash(bytes), bytes: Buffer.byteLength(bytes),
      decodedBytes: Object.values(bundle.blobs).reduce((sum, value) => sum + Buffer.from(value, 'base64').length, 0),
      agents: bundle.entities.agents.length, skills: bundle.entities.skills.length, files: bundle.entities.skills.reduce((sum, skill) => sum + skill.files.length, 0),
      editorial: Object.fromEntries(CATALOG_LOCALES.map((locale) => [locale, specialistEditorial(plan, messages, locale)])) as Record<Locale, Editorial>,
    };
    entries.push(metadata);
  }
  const manifest = `${JSON.stringify({ format: 'orqestria.specialist-catalog-manifest', version: options.version, packages: entries }, null, 2)}\n`;
  writeFileSync(join(options.out, 'manifest.json'), manifest);
  writeFileSync(join(options.out, 'manifest.sha256'), `${hash(manifest)}  manifest.json\n`);
  writeFileSync(join(options.out, 'profiles.json'), `${JSON.stringify(options.members.map(({ definition, profile }) => ({
    id: definition.id, group: definition.group, portrait: definition.portrait, profile,
    skills: definition.skills, sources: definition.sources,
    localized: Object.fromEntries(CATALOG_LOCALES.map((locale) => [locale, { role: localized(messages, locale, definition, 'role'), description: localized(messages, locale, definition, 'description') }])),
  })), null, 2)}\n`);
  return entries;
}

async function cli() {
  const args = process.argv.slice(2), values: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]!, value = args[index + 1];
    if (!['--out', '--version', '--runtime-validator', '--account-root'].includes(key) || !value || value.startsWith('--')) fail('catalog_invalid_arguments');
    values[key] = value;
  }
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const out = resolve(values['--out'] ?? join(repo, '.scratch/specialist-catalog'));
  const version = values['--version'] ?? '1.0.1';
  const { SPECIALISTS, specialistMember } = await import('../packages/server/src/specialists/index.ts');
  const members = SPECIALISTS.map((definition) => {
    const { avatarUrl: _avatar, skills: _skills, ...profile } = specialistMember(definition);
    return { definition, profile };
  });
  const entries = writeSpecialistCatalog({ repo, out, version, members });
  const verification: { packages: number; runtime: boolean; account: boolean } = { packages: entries.length, runtime: false, account: false };
  if (values['--runtime-validator']) {
    const validator = await import(pathToFileURL(resolve(values['--runtime-validator'])).href) as { validateBundle(value: unknown): unknown };
    for (const entry of entries) validator.validateBundle(JSON.parse(readFileSync(join(out, entry.file), 'utf8')));
    verification.runtime = true;
  }
  if (values['--account-root']) {
    // The publication validator only: no application boot, database, authentication or network access.
    const php = `require $argv[1].'/vendor/autoload.php'; $manifest=json_decode(file_get_contents($argv[2]),true,512,JSON_THROW_ON_ERROR); foreach($manifest['packages'] as $entry) { $bytes=file_get_contents(dirname($argv[2]).'/'.$entry['file']); if(hash('sha256',$bytes)!==$entry['sha256']) throw new RuntimeException('hash_mismatch'); (new App\\Catalog\\BundleValidator())->validate($bytes); } echo count($manifest['packages']);`;
    const result = execFileSync('php', ['-r', php, resolve(values['--account-root']), join(out, 'manifest.json')], { encoding: 'utf8' });
    if (result.trim() !== String(entries.length)) fail('catalog_account_validation_incomplete');
    verification.account = true;
  }
  writeFileSync(join(out, 'verification.json'), `${JSON.stringify(verification, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ ...verification, output: relative(repo, out) || out, manifestSha256: hash(readFileSync(join(out, 'manifest.json'))), totalBytes: entries.reduce((sum, entry) => sum + entry.bytes, 0) })}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await cli();
