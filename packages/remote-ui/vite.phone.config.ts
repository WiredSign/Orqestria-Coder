import { resolve } from 'node:path';
import { defineConfig } from 'vite';

/**
 * The phone app: `index.html` plus hashed `/assets/*`, served by the desktop's HTTPS gateway under
 * `script-src 'self'`, so the build must not inline any script.
 */
export default defineConfig({
  root: import.meta.dirname,
  base: '/',
  build: {
    outDir: 'dist-phone',
    emptyOutDir: true,
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    rolldownOptions: {
      input: resolve(import.meta.dirname, 'index.html'),
    },
  },
});
