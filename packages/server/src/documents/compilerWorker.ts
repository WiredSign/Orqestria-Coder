/** Trusted worker wrapper; untrusted Typst runs only in WASM over an explicit in-memory file map. */
// entry-point: documents/engine.ts starts this file as a worker thread
import { workerData, parentPort } from 'node:worker_threads';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTypstCompiler, CompileFormatEnum } from '@myriaddreamin/typst.ts/compiler';
import { loadFonts, withAccessModel, withPackageRegistry } from '@myriaddreamin/typst.ts/options.init';
import type { DocumentInput } from './engine.ts';

const { input, assetsDir } = workerData as { input: DocumentInput; assetsDir: string };
try {
  const files = new Map<string, Uint8Array>();
  for (const [name, data] of Object.entries(input.sources)) files.set(`/@memory/document/${name}`, new TextEncoder().encode(data));
  for (const [name, data] of Object.entries(input.assets ?? {})) files.set(`/@memory/document/${name}`, data);
  const readTree = async (dir: string, prefix: string): Promise<void> => {
    for (const file of await readdir(dir, { withFileTypes: true })) {
      if (file.isDirectory()) await readTree(join(dir, file.name), `${prefix}/${file.name}`);
      else if (file.isFile()) files.set(`${prefix}/${file.name}`, await readFile(join(dir, file.name)));
    }
  };
  await readTree(join(assetsDir, 'packages'), '/@memory/packages');
  const fonts = await Promise.all((await readdir(join(assetsDir, 'fonts'))).filter(name => /\.(ttf|otf)$/.test(name)).map(name => readFile(join(assetsDir, 'fonts', name))));
  const wasm = await readFile(fileURLToPath(import.meta.resolve('@myriaddreamin/typst-ts-web-compiler/wasm')));
  // Even a future upstream default must not silently download fonts/packages.
  globalThis.fetch = async () => { throw new Error('Document compiler network access is disabled'); };
  const compiler = createTypstCompiler();
  await compiler.init({ getModule: () => wasm, beforeBuild: [
    loadFonts(fonts, { assets: false }),
    withAccessModel({ readAll: path => files.get(path), getMTime: path => files.has(path) ? new Date(0) : undefined, getRealPath: path => files.has(path) ? path : undefined, isFile: path => files.has(path) }),
    withPackageRegistry({ resolve: spec => {
      const path = `/@memory/packages/${spec.namespace}/${spec.name}/${spec.version}`;
      return files.has(`${path}/typst.toml`) ? path : undefined;
    } }),
  ] });
  const result = await compiler.compile({ mainFilePath: `/@memory/document/${input.entry}`, root: '/@memory/document', format: CompileFormatEnum.pdf, diagnostics: 'full', inputs: {} });
  parentPort!.postMessage({ pdf: result.result, diagnostics: result.diagnostics ?? [] });
} catch (error) {
  parentPort!.postMessage({ error: error instanceof Error ? error.message : String(error) });
}
