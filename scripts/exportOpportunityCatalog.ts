/** Export only the six opportunity agents and their team for the existing curated importer. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildOpportunityCatalog } from '../packages/server/src/catalog/opportunityIntelligence.ts';
import { curatedJson, type CuratedManifest } from '../packages/server/src/catalog/curated.ts';
import { digest } from '../packages/server/src/catalog/bundle.ts';
const out = resolve(process.argv[2] ?? '.scratch/opportunity-catalog-1.1.1');
mkdirSync(out, { recursive: true });
const packages = buildOpportunityCatalog().map(({ bundle, editorial }) => {
  const file = `${bundle.package.id}.orqestria.json`, bytes = curatedJson(bundle) + '\n';
  writeFileSync(resolve(out, file), bytes);
  return { file, sha256: digest(bytes), editorial };
});
const manifest: CuratedManifest = { format: 'orqestria.curated', version: 1, packages };
const bytes = curatedJson(manifest) + '\n';
writeFileSync(resolve(out, 'manifest.json'), bytes);
process.stdout.write(JSON.stringify({ directory: out, packages: packages.length, manifestSha256: digest(bytes) }) + '\n');
