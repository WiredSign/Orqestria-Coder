/** Scoped exports for the fourteen game-technology specialists; no runtime or user data is read. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { GAME_ENGINE_SPECIALISTS } from '../packages/server/src/specialists/gameEngines.ts';
import { digest } from '../packages/server/src/catalog/bundle.ts';
import { buildBuiltinCatalog, curatedJson, type CuratedManifest } from '../packages/server/src/catalog/curated.ts';

const out = resolve(process.argv[2] ?? '.scratch/game-engine-catalog');
const names = new Set(GAME_ENGINE_SPECIALISTS.map((member) => member.name));
const entries = buildBuiltinCatalog().filter(({ bundle }) => bundle.package.kind === 'agent' && names.has(bundle.package.name));
if (entries.length !== names.size || entries.some(({ bundle }) => bundle.entities.agents.length !== 1
  || bundle.entities.skills.length !== 7 || bundle.entities.skills.some((skill) => skill.agentScope !== 'assigned')))
  throw new Error('game_engine_catalog_invalid_scope'); // i18n-ignore: build invariant, not runtime copy.
mkdirSync(out, { recursive: true });
const packages = entries.map(({ bundle, editorial }) => {
  const file = `${bundle.package.id}.orqestria.json`, bytes = curatedJson(bundle) + '\n';
  writeFileSync(resolve(out, file), bytes);
  return { file, sha256: digest(bytes), editorial };
});
const manifest: CuratedManifest = { format: 'orqestria.curated', version: 1, packages };
writeFileSync(resolve(out, 'manifest.json'), curatedJson(manifest) + '\n');
process.stdout.write(JSON.stringify({ directory: out, packages: packages.length,
  manifestSha256: digest(readFileSync(resolve(out, 'manifest.json'))) }) + '\n');
