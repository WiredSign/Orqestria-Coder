/** Keep PDF.js fonts and decoders local in both the dev server and the shipped bundle. */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

export function pdfResources(): Plugin {
  const root = dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json')));
  const files = new Map<string, Buffer>();
  for (const directory of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
    for (const name of readdirSync(join(root, directory))) files.set(`pdfjs/${directory}/${name}`, readFileSync(join(root, directory, name)));
  }
  files.set('pdfjs/LICENSE', readFileSync(join(root, 'LICENSE')));
  return {
    name: 'orqestria-pdf-resources',
    generateBundle() { for (const [fileName, source] of files) this.emitFile({ type: 'asset', fileName, source }); },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = req.url?.split('?')[0]?.slice(1) ?? '';
        const bytes = files.get(path);
        if (!bytes || !['GET', 'HEAD'].includes(req.method ?? '')) return next();
        res.setHeader('Content-Type', path.endsWith('.wasm') ? 'application/wasm' : path.endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
        res.end(req.method === 'HEAD' ? undefined : bytes);
      });
    },
  };
}
