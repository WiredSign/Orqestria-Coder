import { withTeamMemberPackages } from '../packages/server/src/catalog/teamIdentity.ts';
/** Deterministic catalog export; no publication or live provider access. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildAiResearchLabCatalog } from '../packages/server/src/catalog/aiResearchLab.ts';
import { curatedJson, type CuratedManifest } from '../packages/server/src/catalog/curated.ts';
import { digest } from '../packages/server/src/catalog/bundle.ts';

const entries = withTeamMemberPackages(buildAiResearchLabCatalog());
const out = resolve(process.argv[2] ?? '.scratch/ai-research-lab-' + entries[0]!.bundle.package.version);
mkdirSync(out, { recursive: true });
function immutable(file: string, bytes: string): void {
  const path = resolve(out, file);
  if (existsSync(path) && readFileSync(path, 'utf8') !== bytes) throw new Error('lab_export_version_conflict:' + file);
  if (!existsSync(path)) writeFileSync(path, bytes, { flag: 'wx' });
}
const packages = entries.map(({ bundle, editorial }) => {
  const file = bundle.package.id + '.orqestria.json', bytes = curatedJson(bundle) + '\n';
  immutable(file, bytes);
  return { file, sha256: digest(bytes), editorial };
});
const manifest: CuratedManifest = { format: 'orqestria.curated', version: 1, packages };
const bytes = curatedJson(manifest) + '\n';
immutable('manifest.json', bytes);
immutable('manifest.sha256', digest(bytes) + '\n');
process.stdout.write(JSON.stringify({ directory: out, packages: packages.length, manifestSha256: digest(bytes) }) + '\n');
