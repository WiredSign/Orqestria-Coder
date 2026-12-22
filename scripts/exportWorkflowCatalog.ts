import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest } from '../packages/server/src/catalog/bundle.ts';
import { buildBuiltinCatalog, curatedJson, type CuratedManifest } from '../packages/server/src/catalog/curated.ts';
import { buildWorkflowCatalog } from '../packages/server/src/catalog/workflowPackages.ts';

/** Writes only the requested build directory; source data never comes from a person's installation. */
export function exportWorkflowCatalog(outputDirectory: string): CuratedManifest {
  const directory = resolve(outputDirectory);
  mkdirSync(directory, { recursive: true });
  const builtin = buildBuiltinCatalog();
  const workflows = buildWorkflowCatalog(builtin);
  const memberIds = new Set(workflows.flatMap(({ bundle }) => bundle.entities.agents.map(agent => agent.id)));
  // Exact companion profiles make every portrait link resolvable on a fresh catalog too.
  const profiles = builtin.filter(({ bundle }) => bundle.package.kind === 'agent' && memberIds.has(bundle.package.root));
  const packages = [...workflows, ...profiles].map(({ bundle, editorial }) => {
    const file = `${bundle.package.id}.orqestria.json`, bytes = curatedJson(bundle) + '\n';
    writeFileSync(resolve(directory, file), bytes);
    return { file, sha256: digest(bytes), editorial };
  });
  const manifest: CuratedManifest = { format: 'orqestria.curated', version: 1, packages };
  writeFileSync(resolve(directory, 'manifest.json'), curatedJson(manifest) + '\n');
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const output = resolve(process.argv[2] ?? '.scratch/workflow-catalog');
  const manifest = exportWorkflowCatalog(output);
  process.stdout.write(JSON.stringify({ directory: output, packages: manifest.packages.length }) + '\n');
}
