import { resolve } from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    cssCodeSplit: false,
    lib: {
      entry: resolve(import.meta.dirname, 'src/index.ts'),
      name: 'OrqestriaRemoteUI',
      formats: ['es', 'iife'],
      fileName: (format) => (format === 'es' ? 'remote-ui.js' : 'remote-ui.iife.js'),
    },
    rolldownOptions: {
      output: {
        assetFileNames: 'remote-ui[extname]',
      },
    },
  },
});
