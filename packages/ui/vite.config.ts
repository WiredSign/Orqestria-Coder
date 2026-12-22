import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import { pdfResources } from './pdfResources';

/** The runtime's data folder, chosen as packages/server/src/config.ts does (~/.codersai from before the rename). */
function defaultHome(): string {
  const home = join(homedir(), '.orqestria');
  const legacy = join(homedir(), '.codersai');
  return !existsSync(home) && existsSync(legacy) ? legacy : home;
}

const runtimeHome = process.env.ORQESTRIA_HOME ?? defaultHome();
const runtimePort = process.env.ORQESTRIA_PORT ?? '4317';

/**
 * Dev only: puts the runtime's API token into the app page, as the runtime itself does when it
 * serves the built app. The token never appears in a URL.
 */
function devToken(): Plugin {
  return {
    name: 'orqestria-dev-token',
    apply: 'serve',
    transformIndexHtml(html) {
      let token = '';
      try {
        token = readFileSync(join(runtimeHome, 'token'), 'utf8').trim();
      } catch {
        token = '';
      }
      return html.replace('%ORQESTRIA_TOKEN%', token);
    },
  };
}

const i18nBuild = resolve(import.meta.dirname, '../i18n/src/build.ts');
const i18nMessages = resolve(import.meta.dirname, '../i18n/messages');
const compileArgs = ['--disable-warning=ExperimentalWarning', i18nBuild, '--silent'];

/**
 * Keeps @orqestria/i18n's compiled messages current: compiled before a build or the dev server
 * starts, and in dev again whenever a catalog under packages/i18n/messages changes (then the page
 * reloads). A child process, so the compiler never gets bundled into this config.
 */
function i18nCatalogs(): Plugin {
  return {
    name: 'orqestria-i18n',
    buildStart() {
      execFileSync(process.execPath, compileArgs, { stdio: 'inherit' });
    },
    configureServer(server) {
      server.watcher.add(i18nMessages);
      server.watcher.on('change', (file) => {
        if (!file.startsWith(i18nMessages)) return;
        execFile(process.execPath, compileArgs, (error, _stdout, stderr) => {
          if (error) server.config.logger.error(`[i18n] ${stderr || error.message}`);
          else server.ws.send({ type: 'full-reload' });
        });
      });
    },
  };
}

export default defineConfig({
  root: '.',
  publicDir: 'assets',
  plugins: [devToken(), i18nCatalogs(), pdfResources()],
  server: {
    port: 5178,
    strictPort: true,
    proxy: { '/api': { target: `http://127.0.0.1:${runtimePort}`, changeOrigin: true } },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        app: resolve(import.meta.dirname, 'app/index.html'),
        demo: resolve(import.meta.dirname, 'demo/index.html'),
      },
    },
  },
});
