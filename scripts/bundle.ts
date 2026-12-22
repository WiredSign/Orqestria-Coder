/**
 * Bundles the runtime into minified JavaScript for a release (Mac app design, "Code protection"):
 * no TypeScript, no comments, no source maps in what ships. The bundle and the files it needs sit
 * in one folder, laid out as packages/server/src/layout.ts `bundleLayout` expects:
 *
 *   runtime/orqestria.mjs        the CLI (`start`, `doctor`, `version`, …)
 *   runtime/agy-bridge.mjs       what agy starts for the image tool
 *   runtime/ssh-agy-bridge.mjs   what agy starts for the scoped SSH broker
 *   runtime/chunk-*.mjs          shared code, beside the entries so import.meta.dirname is the same
 *   runtime/ui/ skills/ notifier/ brand/icon-512.png brand/cortex-telegram.jpg
 *   runtime/node_modules/playwright-core   loaded at run time, not bundled
 *
 * Source maps go to a separate folder that is kept with the release and never shipped.
 */
import { cpSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { thirdPartyNotices } from './thirdPartyNotices.ts';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rolldown } from 'rolldown';
import { assertAgentPortraitAssets } from './agentPortraitAssets.ts';

// All desktop installers include this runtime directory. The CLI archive
// also needs these beside its README so the relative links work.
export const RELEASE_NOTICES = ['LICENSE', 'LICENSING.md', 'TRADEMARKS.md'] as const;

export interface BundleVersion {
  version: string;
  commit: string;
  /** The UTC day of the build (YYYY-MM-DD): a perpetual licence covers the builds up to its support date. */
  date: string;
}

export async function bundleRuntime(o: { repo: string; outDir: string; sourcemapDir: string; version: BundleVersion }): Promise<void> {
  rmSync(o.outDir, { recursive: true, force: true });
  mkdirSync(o.outDir, { recursive: true });
  const bundle = await rolldown({
    input: {
      orqestria: join(o.repo, 'packages/server/src/cli.ts'),
      'agy-bridge': join(o.repo, 'packages/server/src/images/agyBridge.ts'),
      'ssh-agy-bridge': join(o.repo, 'packages/server/src/publish/ssh/agyBridge.ts'),
      'document-worker': join(o.repo, 'packages/server/src/documents/compilerWorker.ts'),
    },
    platform: 'node',
    external: [/^node:/, /^@myriaddreamin\//, 'pdfjs-dist', 'playwright-core', 'ssh2'],
    transform: {
      define: {
        __ORQESTRIA_BUNDLED__: 'true',
        __ORQESTRIA_VERSION__: JSON.stringify(o.version),
      },
    },
  });
  try {
    await bundle.write({
      dir: o.outDir,
      format: 'esm',
      minify: true,
      comments: false,
      sourcemap: 'hidden',
      entryFileNames: '[name].mjs',
      chunkFileNames: 'chunk-[hash].mjs',
    });
  } finally {
    await bundle.close();
  }

  mkdirSync(o.sourcemapDir, { recursive: true });
  for (const file of readdirSync(o.outDir)) {
    if (file.endsWith('.map')) renameSync(join(o.outDir, file), join(o.sourcemapDir, file));
  }

  const copy = (from: string, to: string) => cpSync(join(o.repo, from), join(o.outDir, to), { recursive: true });
  for (const notice of RELEASE_NOTICES) copy(notice, notice);
  writeFileSync(join(o.outDir, 'THIRD-PARTY-NOTICES.txt'), thirdPartyNotices(o.repo));
  copy('packages/server/skills', 'skills');
  copy('packages/ui/dist', 'ui');
  copy('packages/remote-ui/dist-phone', 'phone');
  // The source clone's roster must match the UI files actually put into this release.
  // Looking only at source assets would miss a stale dist/ with new agent records but no portraits.
  const { DEFAULT_TEAM } = await import(pathToFileURL(join(o.repo, 'packages/server/src/defaultTeam.ts')).href) as typeof import('../packages/server/src/defaultTeam.ts');
  assertAgentPortraitAssets({ repo: o.repo, uiDir: join(o.outDir, 'ui'), members: DEFAULT_TEAM });
  copy('packages/server/src/notifier', 'notifier');
  copy('packages/ui/assets/brand/icon-512.png', 'brand/icon-512.png');
  copy('packages/ui/assets/brand/cortex-telegram.jpg', 'brand/cortex-telegram.jpg');
  copy('node_modules/playwright-core', 'node_modules/playwright-core');
  copy('packages/server/src/documents/assets', 'document-assets');
  // Portable WASM compiler and browser PDF renderer: keep their relative resource/worker URLs intact.
  for (const dependency of ['@myriaddreamin/typst.ts', '@myriaddreamin/typst-ts-web-compiler', 'idb', 'pdfjs-dist']) copy(`node_modules/${dependency}`, `node_modules/${dependency}`);
  copy('packages/server/src/publish/ssh/assets/runner.py', 'ssh-runner.py');
  copy('packages/server/src/projectStatus/assets/orqestria-metrics.mjs', 'orqestria-metrics.mjs');
  // SSH remains a vendor module; its optional native accelerators are not portable between release targets.
  for (const dependency of ['ssh2', 'asn1', 'bcrypt-pbkdf', 'safer-buffer', 'tweetnacl']) copy(`node_modules/${dependency}`, `node_modules/${dependency}`);
  rmSync(join(o.outDir, 'node_modules/ssh2/lib/protocol/crypto/build'), { recursive: true, force: true });
}
