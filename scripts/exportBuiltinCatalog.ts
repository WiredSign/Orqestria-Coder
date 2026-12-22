import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest } from '../packages/server/src/catalog/bundle.ts';
import { buildBuiltinCatalog, curatedJson, type CuratedManifest } from '../packages/server/src/catalog/curated.ts';
import { buildWorkflowCatalog } from '../packages/server/src/catalog/workflowPackages.ts';
import { buildProjectFoundations } from '../packages/server/src/catalog/projectFoundations.ts';
import { buildTechnologyStarters } from '../packages/server/src/catalog/technologyStarters.ts';

/** Writes only the requested build directory; source data never comes from a person's installation. */
export function exportBuiltinCatalog(outputDirectory: string): CuratedManifest {
  const directory = resolve(outputDirectory);
  mkdirSync(directory, { recursive: true });
  const builtin = buildBuiltinCatalog();
  const packages = [...builtin.filter(({ bundle }) => bundle.package.kind !== 'workflow'), ...buildWorkflowCatalog(builtin), ...buildProjectFoundations(builtin), ...buildTechnologyStarters(builtin)].map(({ bundle, editorial }) => {
    const file = `${bundle.package.id}.orqestria.json`, bytes = curatedJson(bundle) + '\n';
    writeFileSync(resolve(directory, file), bytes);
    return { file, sha256: digest(bytes), editorial };
  });
  const manifest: CuratedManifest = { format: 'orqestria.curated', version: 1, packages };
  writeFileSync(resolve(directory, 'manifest.json'), curatedJson(manifest) + '\n');
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const output = resolve(process.argv[2] ?? '.scratch/builtin-catalog');
  const manifest = exportBuiltinCatalog(output);
  process.stdout.write(JSON.stringify({ directory: output, packages: manifest.packages.length }) + '\n');
}
