/**
 * Builds Orqestria.app and its dmg for one release (Mac app design, "Building and releasing"):
 *
 *   1. the shell (src/main.ts, src/preload.ts, src/problemReportPreload.ts) bundled and minified with rolldown;
 *   2. electron-builder makes a universal Orqestria.app with the release's runtime/ and a universal
 *      Node (scripts/node.ts) in its Resources;
 *   3. with the company's Developer ID in the keychain (scripts/signing.ts), electron-builder signs every
 *      binary with the hardened runtime and V8's entitlements; without it the whole bundle is signed
 *      ad hoc, so Apple Silicon runs it. Either way it is checked, and the app's own runtime must start
 *      on the app's own Node (checkAppRuntime). A signed app is then notarized and stapled;
 *   4. the dmg (packDmg) opens on a window with the app, an arrow and a link to Applications, to drag
 *      it across. A signed dmg is signed, notarized and stapled too: `Orqestria-<version>.dmg`.
 *
 * Without the Developer ID every build is a test build: `Orqestria-<version>-test.dmg`.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Arch, build, Platform } from 'electron-builder';
import { rolldown } from 'rolldown';
import { m } from '@orqestria/i18n';
import { NODE_VERSION, universalNode } from './node.ts';
import { checkNotaryProfile, dmgName, ENTITLEMENTS, notarizeAndStaple, notaryLabel, signingFromKeychain, type MacSigning } from './signing.ts';
import { assertAppFuses, ELECTRON_FUSES } from './fuses.ts';

const THIS_REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const ELECTRON_VERSION = '44.13.3';
const APP_ID = 'com.orqestria.app';
const ICON = 'packages/ui/assets/brand/icon-512.png';
/** Icon centres in the dmg window: the arrow in dmg/background.svg is drawn between them. */
const DMG_APP = { x: 170, y: 180 };
const DMG_APPLICATIONS = { x: 470, y: 180 };

/** The shell's bundled code and assets in `appDir`, as every desktop build packs them. */
export async function bundleShell(repo: string, appDir: string): Promise<void> {
  const pkg = join(repo, 'packages', 'mac');
  for (const [entry, file, format] of [['main', 'main.mjs', 'esm'], ['preload', 'preload.cjs', 'cjs'], ['problemReportPreload', 'problemReportPreload.cjs', 'cjs']] as const) {
    const bundle = await rolldown({ input: join(pkg, 'src', `${entry}.ts`), platform: 'node', external: ['electron', /^node:/] });
    try {
      await bundle.write({ file: join(appDir, file), format, minify: true, comments: false });
    } finally {
      await bundle.close();
    }
  }
  cpSync(join(pkg, 'assets'), join(appDir, 'assets'), { recursive: true });
  // The start screen (assets/splash.html) is the app page's own, shown before the runtime runs.
  for (const file of ['splash.css', 'brand/orqestria-splash.png', 'brand/orqestria-name.png']) cpSync(join(repo, 'packages', 'ui', 'assets', file), join(appDir, 'assets', file));
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

/**
 * `repo` is the checkout whose shell is built: the release's fresh clone, so the dmg ships that commit.
 * `scratch` holds the work folders and the downloaded Node, kept between releases (default: this checkout's .scratch).
 * `signing` defaults to what this Mac's keychain holds (scripts/signing.ts).
 */
/**
 * The native app helper (server/native/macos/AppHelper.swift, used by launch/nativeApp.ts), built
 * for both Mac architectures: the runtime finds it beside its Node and never compiles it there.
 */
function universalAppHelper(repo: string, work: string): string {
  const source = join(repo, 'packages/server/native/macos/AppHelper.swift');
  const dir = join(work, 'app-helper');
  mkdirSync(dir, { recursive: true });
  const parts = (['arm64', 'x86_64'] as const).map((arch) => {
    const out = join(dir, `orqestria-app-helper-${arch}`);
    execFileSync('xcrun', ['swiftc', '-O', '-target', `${arch}-apple-macos13.5`, '-o', out, source], { stdio: 'inherit' });
    return out;
  });
  const helper = join(dir, 'orqestria-app-helper');
  execFileSync('lipo', ['-create', '-output', helper, ...parts], { stdio: 'inherit' });
  return helper;
}

export async function buildDmg(o: { version: string; commit?: string; runtimeDir: string; out: string; repo?: string; scratch?: string; signing?: MacSigning }): Promise<string> {
  const signing = o.signing ?? signingFromKeychain();
  if (signing.kind === 'developer-id') checkNotaryProfile(signing);
  console.log(signing.kind === 'developer-id' ? `Signing as ${signing.identity}, notarizing with ${notaryLabel(signing)}` : 'No Developer ID in the keychain: building an unsigned test build');
  const repo = o.repo ?? THIS_REPO;
  const scratch = o.scratch ?? join(THIS_REPO, '.scratch');
  const work = join(scratch, `mac-${o.version}`);
  rmSync(work, { recursive: true, force: true });
  const appDir = join(work, 'app');
  mkdirSync(appDir, { recursive: true });
  await bundleShell(repo, appDir);
  // The commit, for the About panel (src/main.ts `appCommit`).
  writeFileSync(join(appDir, 'package.json'), `${JSON.stringify({ name: 'orqestria', productName: 'Orqestria', version: o.version, ...(o.commit ? { commit: o.commit } : {}), main: 'main.mjs', private: true }, null, 2)}\n`);
  const node = await universalNode({ version: NODE_VERSION, workDir: join(scratch, 'mac-node', NODE_VERSION) });
  const appHelper = universalAppHelper(repo, work);

  await build({
    publish: 'never',
    projectDir: appDir,
    targets: Platform.MAC.createTarget(['dir'], Arch.universal),
    config: {
      appId: APP_ID,
      productName: 'Orqestria',
      protocols: [{ name: 'Orqestria catalog', schemes: ['orqestria'] }],
      electronVersion: ELECTRON_VERSION,
      directories: { output: join(work, 'out'), app: appDir },
      files: ['main.mjs', 'preload.cjs', 'problemReportPreload.cjs', 'assets/**', 'package.json'],
      // electron-builder never copies the node_modules at the root of a copied folder (app-builder-lib
      // out/util/filter.js), so the runtime's third-party modules go in as a folder of their own.
      extraResources: [{ from: o.runtimeDir, to: 'runtime' }, { from: join(o.runtimeDir, 'node_modules'), to: 'runtime/node_modules' }, { from: node, to: 'node/node' }, { from: appHelper, to: 'app-helper/orqestria-app-helper' }],
      afterPack: async (context) => {
        const resources = join(context.appOutDir, 'Orqestria.app', 'Contents', 'Resources');
        for (const locale of ['en', 'hu', 'de'] as const) {
          const folder = join(resources, `${locale}.lproj`);
          mkdirSync(folder, { recursive: true });
          writeFileSync(join(folder, 'InfoPlist.strings'), `"NSMicrophoneUsageDescription" = ${JSON.stringify(m.live_poc_microphone_usage({}, { locale }))};\n`);
        }
      },
      extraMetadata: { version: o.version },
      npmRebuild: false,
      // Hardening fuses, flipped into the Electron binary before signing (scripts/fuses.ts).
      electronFuses: ELECTRON_FUSES,
      mac: {
        extendInfo: { NSMicrophoneUsageDescription: m.live_poc_microphone_usage({}, { locale: 'en' }) },
        ...(signing.kind === 'developer-id'
          ? { identity: signing.identity.replace(/^Developer ID Application: /, ''), hardenedRuntime: true, entitlements: ENTITLEMENTS, entitlementsInherit: ENTITLEMENTS, gatekeeperAssess: false, notarize: false }
          : { identity: null, hardenedRuntime: false }),
        minimumSystemVersion: '13.5',
        category: 'public.app-category.developer-tools',
        icon: join(repo, ICON),
        // Already universal in both halves: take it as it is.
        x64ArchFiles: '{Contents/Resources/node/node,Contents/Resources/app-helper/orqestria-app-helper}',
      },
    },
  });

  const app = join(work, 'out', 'mac-universal', 'Orqestria.app');
  if (signing.kind === 'test') execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  await assertAppFuses(app);
  if (signing.kind === 'developer-id') checkSignedBinary(join(app, 'Contents/Resources/node/node'), signing);
  if (signing.kind === 'developer-id') checkSignedBinary(join(app, 'Contents/Resources/app-helper/orqestria-app-helper'), signing);
  const archs = execFileSync('lipo', ['-archs', join(app, 'Contents/Resources/node/node')], { encoding: 'utf8' }).trim();
  if (archs.split(/\s+/).sort().join(' ') !== 'arm64 x86_64') throw new Error(`the app's node has ${archs}`);
  const readable = walk(join(app, 'Contents/Resources/runtime')).filter((f) => !f.includes('/node_modules/') && (f.endsWith('.ts') || f.endsWith('.map')));
  if (readable.length) throw new Error(`readable source in the app: ${readable.slice(0, 3).join(', ')}`);
  await checkAppRuntime({ app, runtimeDir: o.runtimeDir, scratch });
  if (signing.kind === 'developer-id') {
    notarizeAndStaple(app, signing);
    execFileSync('spctl', ['--assess', '--type', 'execute', '--verbose=2', app], { stdio: 'inherit' });
  }

  const dmg = await packDmg({ app, version: o.version, out: o.out, repo, scratch, signing });
  rmSync(work, { recursive: true, force: true });
  return dmg;
}

/** The app's own Node is signed by the team, with the hardened runtime and V8's JIT entitlement. */
function checkSignedBinary(path: string, signing: Extract<MacSigning, { kind: 'developer-id' }>): void {
  // codesign --display writes the signature's details to stderr.
  const details = spawnSync('codesign', ['--display', '--verbose=2', path], { encoding: 'utf8' }).stderr;
  const entitlements = execFileSync('codesign', ['--display', '--entitlements', '-', '--xml', path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (!details.includes(`TeamIdentifier=${signing.team}`) || !/flags=0x\w*\(runtime\)/.test(details) || !entitlements.includes('com.apple.security.cs.allow-jit')) {
    throw new Error(`${path} is not signed by team ${signing.team} with the hardened runtime and allow-jit:\n${details}`);
  }
}

/** Every third-party module of the release's runtime is in the app's resources. */
export function checkRuntimeModules(runtimeDir: string, resources: string): void {
  const missing = readdirSync(join(runtimeDir, 'node_modules')).filter((name) => !existsSync(join(resources, 'runtime/node_modules', name)));
  if (missing.length) throw new Error(`modules missing from the app's runtime: ${missing.join(', ')}`);
}

/**
 * The built app's own Node starts the app's own runtime (on a free port, with a throwaway data folder and
 * no update address), and every third-party module of the release's runtime is in the app: a module
 * loaded only when used, like playwright-core, would otherwise go missing unseen.
 */
export async function checkAppRuntime(o: { app: string; runtimeDir: string; scratch: string }): Promise<void> {
  const resources = join(o.app, 'Contents/Resources');
  checkRuntimeModules(o.runtimeDir, resources);
  mkdirSync(o.scratch, { recursive: true });
  const home = mkdtempSync(join(o.scratch, 'mac-check-'));
  const port = await new Promise<number>((done) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
  const env = { ...process.env, ORQESTRIA_HOME: home, ORQESTRIA_UPDATE_URL: 'http://127.0.0.1:9/latest.json' };
  const child = spawn(join(resources, 'node/node'), [join(resources, 'runtime/orqestria.mjs'), 'start', '--port', String(port), '--scripted'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = '';
  child.stderr.on('data', (chunk: Buffer) => (errors += chunk));
  try {
    for (let i = 0; i < 60 && child.exitCode === null; i++) {
      if (await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false)) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`the app's runtime did not start${errors.trim() ? `:\n${errors.trim()}` : ''}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
    // Verification can create a real database. Keep it for recovery, on success and failure.
    console.log(m.srv_core_release_verification_data_preserved({ path: home }));
  }
}

/**
 * The dmg around a built, signed Orqestria.app. Finder opens it on a 640×400 window: the app on the left,
 * an arrow, the Applications link on the right (dmg/background.svg, with a 2x copy for Retina), and the
 * app's icon on the mounted volume. ULFO (LZFSE) is smaller and opens faster than zlib.
 */
export async function packDmg(o: { app: string; version: string; out: string; repo?: string; scratch?: string; signing?: MacSigning }): Promise<string> {
  const signing = o.signing ?? { kind: 'test' };
  const repo = o.repo ?? THIS_REPO;
  const work = join(o.scratch ?? join(THIS_REPO, '.scratch'), `dmg-${o.version}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  // electron-builder wants a project; the app is `prepackaged`, so nothing in it is packed or signed again.
  writeFileSync(join(work, 'package.json'), `${JSON.stringify({ name: 'orqestria', productName: 'Orqestria', version: o.version, private: true }, null, 2)}\n`);
  const name = dmgName(o.version, signing);
  await build({
    publish: 'never',
    projectDir: work,
    prepackaged: o.app,
    targets: Platform.MAC.createTarget(['dmg'], Arch.universal),
    config: {
      appId: APP_ID,
      productName: 'Orqestria',
      electronVersion: ELECTRON_VERSION,
      directories: { output: join(work, 'out') },
      mac: { identity: null, icon: join(repo, ICON) },
      dmg: {
        title: 'Orqestria',
        background: join(repo, 'packages/mac/dmg/background.png'),
        iconSize: 128,
        contents: [{ ...DMG_APP, type: 'file' }, { ...DMG_APPLICATIONS, type: 'link', path: '/Applications' }],
        format: 'ULFO',
        artifactName: name,
        writeUpdateInfo: false,
      },
    },
  });
  mkdirSync(o.out, { recursive: true });
  const dmg = join(o.out, name);
  rmSync(dmg, { force: true });
  renameSync(join(work, 'out', name), dmg);
  rmSync(work, { recursive: true, force: true });
  if (signing.kind === 'developer-id') {
    execFileSync('codesign', ['--sign', signing.identity, '--timestamp', dmg], { stdio: 'inherit' });
    notarizeAndStaple(dmg, signing);
    execFileSync('spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', '--verbose=2', dmg], { stdio: 'inherit' });
  }
  return dmg;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [version, runtimeDir, out] = process.argv.slice(2);
  if (!version || !runtimeDir || !out) throw new Error('usage: npm run dist -w @orqestria/mac -- <version> <release runtime dir> <out dir>');
  console.log(await buildDmg({ version, runtimeDir: resolve(runtimeDir), out: resolve(out) }));
}
