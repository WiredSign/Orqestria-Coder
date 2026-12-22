import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { mkdirSync, copyFileSync } from 'node:fs';
const output = '/tmp/orqestria-feature-demo';
export default defineConfig({
  root: import.meta.dirname, base: './', publicDir: false,
  build: { outDir: output, emptyOutDir: true, target: 'esnext' },
  // Resolve shared CSS assets inside this standalone, nested website bundle.
  resolve: { alias: { '/icons': resolve(import.meta.dirname, '../assets/icons'), '/brand': resolve(import.meta.dirname, '../assets/brand') } },
  plugins: [{ name: 'demo-brand-assets', closeBundle() {
    mkdirSync(resolve(output, 'brand'), { recursive: true });
    for (const file of ['orqestria-mark.png', 'orqestria-logo.png']) {
      copyFileSync(resolve(import.meta.dirname, '../assets/brand', file), resolve(output, 'brand', file));
    }
  } }],
});
