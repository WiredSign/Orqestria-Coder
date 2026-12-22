import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSpecialistBundle, CATALOG_LOCALES, type CatalogSpecialist, type PackagePlan, specialistPackagePlans, specialistEditorial } from '../../../scripts/specialistCatalogBundles.ts';

const REPO = resolve(import.meta.dirname, '../../..');
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const repo = mkdtempSync(join(tmpdir(), 'orqestria-specialist-catalog-'));
  dirs.push(repo);
  const skills = Array.from({ length: 7 }, (_, index) => ({ name: `fixture-skill-${index}`, mode: index === 0 ? 'mandatory' as const : 'dynamic' as const, when: `Condition ${index}` }));
  for (const skill of skills) {
    const dir = join(repo, 'packages/server/skills', skill.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${skill.name}\ndescription: Fixture\n---\nApply ${skill.when}.\n`);
  }
  const first = join(repo, 'packages/server/skills', skills[0]!.name);
  mkdirSync(join(first, 'scripts'));
  mkdirSync(join(first, 'assets'));
  writeFileSync(join(first, 'scripts/check.sh'), '#!/bin/sh\nprintf fixture\n');
  chmodSync(join(first, 'scripts/check.sh'), 0o755);
  writeFileSync(join(first, 'assets/input.txt'), 'fixture bytes\n');
  writeFileSync(join(first, 'LICENSE.txt'), 'Fixture license\n');
  const images = join(repo, 'packages/ui/assets/agents/portraits');
  mkdirSync(images, { recursive: true });
  cpSync(join(REPO, 'packages/ui/assets/agents/portraits/143.png'), join(images, '143.png'));
  const member: CatalogSpecialist = {
    definition: { id: 'fixture', name: 'Fixture', portrait: '143.png', group: 'crm', provider: 'codex', preferredModel: 'astra',
      role: 'Fixture role', description: 'Fixture description', persona: { thinkingDna: 'Principles, not impersonation.' }, skills, sources: ['https://example.test/source'] },
    profile: { name: 'Fixture', role: 'Fixture role', provider: 'codex', preferredModel: 'astra', persona: { thinkingDna: 'Principles, not impersonation.' }, fallbackModels: [], fallbackEngines: [], preferredEffort: 'high' },
  };
  const messages = Object.fromEntries(CATALOG_LOCALES.map((locale) => [locale, {
    ...JSON.parse(readFileSync(join(REPO, 'packages/i18n/messages/specialist-catalog', `${locale}.json`), 'utf8')),
    specialists_crm_fixture_role: `${locale} role`, specialists_crm_fixture_description: `${locale} description`,
    catalog_intro_fixture_lead: `${locale} first-person lead`, catalog_intro_fixture_body: `${locale} first-person body`,
  }])) as Parameters<typeof buildSpecialistBundle>[0]['messages'];
  const plan: PackagePlan = { slug: 'orqestria-specialist-fixture', members: [member] };
  return { repo, plan, version: '1.0.0', messages, first };
}

describe('specialist catalog bundles', () => {
  it('provides a short localized introduction for the website separately from portable package documentation', () => {
    const { plan, messages } = fixture();
    for (const locale of CATALOG_LOCALES) {
      const copy = specialistEditorial(plan, messages, locale);
      expect(copy.description).toBe(`${locale} first-person lead`);
      expect(copy.readme).toBe(`# Fixture\n\n${locale} first-person lead\n\n${locale} first-person body`);
      const team = specialistEditorial({ ...plan, group: 'crm' }, messages, locale);
      expect(team.readme).toBeUndefined();
    }
    delete messages.hu.catalog_intro_fixture_body;
    expect(() => specialistEditorial(plan, messages, 'hu')).toThrow('catalog_missing_translation');
  });

  it('embeds exact portraits and complete support files with modes, triggers, persona and three-language descriptions', () => {
    const input = fixture();
    const bundle = buildSpecialistBundle(input);
    expect(bundle.package.kind).toBe('agent');
    expect(bundle.package.name).toBe('Fixture');
    expect(bundle.package.root).toBe(bundle.entities.agents[0]!.id);
    expect(bundle.entities.agents[0]!.profile).toEqual(input.plan.members[0]!.profile);
    expect(bundle.entities.agents[0]!.skills.map((skill) => skill.mode)).toEqual(['mandatory', ...Array(6).fill('dynamic')]);
    expect(bundle.entities.skills).toHaveLength(7);
    const first = bundle.entities.skills.find((skill) => skill.name === 'fixture-skill-0')!;
    expect(first.files.map((file) => [file.path, file.executable])).toEqual([
      ['LICENSE.txt', false], ['SKILL.md', false], ['assets/input.txt', false], ['scripts/check.sh', true],
    ]);
    for (const file of first.files) expect(Buffer.from(bundle.blobs[file.blob]!, 'base64')).toEqual(readFileSync(join(input.first, file.path)));
    const image = bundle.entities.agents[0]!.avatar;
    expect(Buffer.from(bundle.blobs[image.blob]!, 'base64')).toEqual(readFileSync(join(input.repo, 'packages/ui/assets/agents/portraits/143.png')));
    for (const locale of CATALOG_LOCALES) expect(bundle.package.readme).toContain(`${locale} description`);
    expect(bundle.package.readme).toContain('Condition 6');
    expect(bundle.package.readme).toContain('Principles, not impersonation.');
    expect(bundle.package.readme).toContain('https://example.test/source');
  });

  it('uses identical stable agent and skill identities across individual and team packages and reproduces byte-for-byte', () => {
    const input = fixture(), individual = buildSpecialistBundle(input);
    const team = buildSpecialistBundle({ ...input, plan: { ...input.plan, slug: 'orqestria-specialists-crm', group: 'crm' } });
    expect(team.entities.agents).toEqual(individual.entities.agents);
    expect(team.entities.skills).toEqual(individual.entities.skills);
    expect(team.entities.teams[0]!.agentIds).toEqual([individual.entities.agents[0]!.id]);
    expect(JSON.stringify(buildSpecialistBundle(input))).toBe(JSON.stringify(individual));
  });

  it('fails closed on a missing translation, escaping file link or invalid portrait dimensions', () => {
    const input = fixture();
    delete input.messages.de.specialists_crm_fixture_description;
    expect(() => buildSpecialistBundle(input)).toThrow('catalog_missing_translation');
    input.messages.de.specialists_crm_fixture_description = 'de description';
    symlinkSync('/etc/hosts', join(input.first, 'outside.txt'));
    expect(() => buildSpecialistBundle(input)).toThrow('catalog_skill_symlink');
    rmSync(join(input.first, 'outside.txt'));
    const portrait = join(input.repo, 'packages/ui/assets/agents/portraits/143.png');
    const bytes = readFileSync(portrait);
    bytes.writeUInt32BE(575, 16);
    writeFileSync(portrait, bytes);
    expect(() => buildSpecialistBundle(input)).toThrow('catalog_expected_576_png');
  });

  it('refuses secrets, missing required skill files and malformed versions', () => {
    const input = fixture();
    writeFileSync(join(input.first, '.env'), 'SECRET=value');
    expect(() => buildSpecialistBundle(input)).toThrow('catalog_unsafe_skill_path');
    rmSync(join(input.first, '.env'));
    expect(() => buildSpecialistBundle({ ...input, version: '01.0.0' })).toThrow('catalog_invalid_identity');
    expect(() => buildSpecialistBundle({ ...input, version: '1.0.0\n' })).toThrow('catalog_invalid_identity');
    rmSync(join(input.first, 'SKILL.md'));
    expect(() => buildSpecialistBundle(input)).toThrow('catalog_missing_skill_body');
  });

  it('requires forty unique specialists and plans individual, six focused and complete team packages', () => {
    const { plan } = fixture();
    expect(() => specialistPackagePlans(plan.members)).toThrow('catalog_expected_40_unique_specialists');
    const members = Array.from({ length: 40 }, (_, index) => ({ ...plan.members[0]!, definition: { ...plan.members[0]!.definition, id: `fixture-${index}` } }));
    const plans = specialistPackagePlans(members);
    expect(plans).toHaveLength(47);
    expect(plans.filter((entry) => !entry.group)).toHaveLength(40);
    expect(plans.at(-1)!.members).toHaveLength(40);
    expect(new Set(plans.map((entry) => entry.slug)).size).toBe(47);
  });
});
