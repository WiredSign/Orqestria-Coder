/** Disposable catalog-runtime import proof. No real provider, project, account or network call. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { CatalogManifestEntry, SpecialistBundle } from './specialistCatalogBundles.ts';

const options: Record<string, string> = {};
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index]!, value = process.argv[index + 1];
  assert(['--runtime-root', '--catalog-dir'].includes(key) && value && !value.startsWith('--'), 'catalog_verification_arguments');
  options[key] = value;
}
assert(options['--runtime-root'], 'catalog_verification_runtime_required');
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runtimeRoot = resolve(options['--runtime-root']);
const catalogDir = resolve(options['--catalog-dir'] ?? join(repo, '.scratch/specialist-catalog'));
const manifest = JSON.parse(readFileSync(join(catalogDir, 'manifest.json'), 'utf8')) as { packages: CatalogManifestEntry[] };
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('catalog_verification_network_forbidden'); }; // i18n-ignore: operational assertion code.
const { makeRuntime } = await import(pathToFileURL(join(runtimeRoot, 'packages/server/test/helpers.ts')).href);
mkdirSync(join(repo, '.scratch'), { recursive: true });
const scratch = mkdtempSync(join(repo, '.scratch/catalog-specialist-import-'));
const runtime = makeRuntime(scratch);
const proofs: Array<Record<string, unknown>> = [];
try {
  assert.equal(runtime.agents.list().length, 0);
  let crmAgentMappings: Record<string, string> = {};
  for (const slug of ['orqestria-specialists-crm', 'orqestria-business-specialists']) {
    const entry = manifest.packages.find((item) => item.slug === slug);
    assert(entry, `catalog_missing_package:${slug}`);
    const bytes = readFileSync(join(catalogDir, entry.file));
    assert.equal(digest(bytes), entry.sha256);
    const bundle = JSON.parse(bytes.toString('utf8')) as SpecialistBundle;
    const before = runtime.agents.list().length;
    const preview = await runtime.catalog.preview({ bundle });
    assert.equal(runtime.agents.list().length, before);
    const receipt = await runtime.catalog.install({ previewId: preview.previewId, confirm: true }, 'specialist-catalog-verification');
    assert.equal(Object.keys(receipt.mappedIds.agents).length, bundle.entities.agents.length);
    for (const agent of bundle.entities.agents) {
      const installed = runtime.agents.get(receipt.mappedIds.agents[agent.id]);
      const { name, role, persona, provider, preferredModel, preferredEffort, fallbackModels, fallbackEngines } = installed;
      assert.deepEqual({ name, role, persona, provider, preferredModel, preferredEffort, fallbackModels, fallbackEngines }, agent.profile);
      const portrait = await runtime.avatars.read(installed.avatarUrl.slice('/avatars/'.length));
      assert(portrait);
      assert.equal(digest(portrait.bytes), agent.avatar.blob);
      const expected = agent.skills.map((rule) => [receipt.mappedIds.skills[rule.skillId], rule.mode]).sort();
      const actual = runtime.skills.assignments({ agentId: installed.id }).map((rule: { skillId: string; mode: string }) => [rule.skillId, rule.mode]).sort();
      assert.equal(actual.length, 7);
      assert.deepEqual(actual, expected);
    }
    for (const skill of bundle.entities.skills) {
      const installed = runtime.skills.get(receipt.mappedIds.skills[skill.id]);
      assert.equal(installed.trust, 'untrusted');
      assert(installed.originPath);
      for (const file of skill.files) assert.equal(digest(readFileSync(join(dirname(installed.originPath), file.path))), file.blob);
    }
    const repeatedPreview = await runtime.catalog.preview({ bundle });
    const repeated = await runtime.catalog.install({ previewId: repeatedPreview.previewId, confirm: true }, 'specialist-catalog-verification');
    assert.equal(repeated.id, receipt.id);
    assert.deepEqual(repeated.mappedIds, receipt.mappedIds);
    if (slug.endsWith('-crm')) crmAgentMappings = receipt.mappedIds.agents;
    else {
      for (const [entity, local] of Object.entries(crmAgentMappings)) assert.equal(receipt.mappedIds.agents[entity], local);
      assert.equal(runtime.agents.list().length, 40);
      assert.equal(runtime.skills.list().length, bundle.entities.skills.length);
    }
    proofs.push({ slug, sha256: entry.sha256, agents: bundle.entities.agents.length, skills: bundle.entities.skills.length,
      previewWasReadOnly: true, profilesAndFallbacksPreserved: true, sevenRulesAndModesPreserved: true,
      portraitHashesPreserved: true, allSkillFilesPreserved: true, importedSkillsUntrusted: true,
      repeatedImportDeduplicated: true, crmReusedByCompleteTeam: slug === 'orqestria-business-specialists' });
  }
  const result = { runtimeRoot, packages: proofs, totalInstalledAgents: runtime.agents.list().length, externalCalls: 0 };
  writeFileSync(join(catalogDir, 'runtime-import-verification.json'), `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(result)}\n`);
} finally {
  runtime.close();
  globalThis.fetch = realFetch;
  rmSync(scratch, { recursive: true, force: true });
}
