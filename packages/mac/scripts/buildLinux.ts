/**
 * Builds the Linux app of a release: one AppImage per processor (`Orqestria-<version>-x64.AppImage`
 * and `Orqestria-<version>-arm64.AppImage`) from the same Electron shell as the Mac and Windows apps,
 * with the same hardening fuses (scripts/fuses.ts), the release's runtime and the official Linux
 * Node for that processor (scripts/node.ts) in its resources. It runs from a double click, with no
 * terminal and nothing to install. Linux has no standard code signature, so nothing is signed: each
 * AppImage's SHA-256 goes into release/<version>/linux-manifest.json, which publishing puts in the
 * Linux feed, and the app checks a downloaded update against it (src/linuxUpdate.ts).
 *
 * electron-builder makes AppImages on a Mac as well, so a release needs no Linux machine. They use the
 * static AppImage runtime, so they open with FUSE 3 alone, as current desktops have it.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Arch, build, Platform } from 'electron-builder';
import { bundleShell, checkRuntimeModules, ELECTRON_VERSION } from './build.ts';
import { assertAppFuses, ELECTRON_FUSES } from './fuses.ts';
import { linuxNode, NODE_VERSION } from './node.ts';

const THIS_REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const APP_ID = 'com.orqestria.app';
const ICON = 'packages/ui/assets/brand/icon-512.png';
const EXECUTABLE = 'orqestria';
type LinuxArch = 'x64' | 'arm64';
const ARCHES: readonly LinuxArch[] = ['x64', 'arm64'];

export interface LinuxReleaseManifest {
  version: string;
  commit: string;
  linux: Record<LinuxArch, { file: string; sha256: string }>;
}

export function linuxAppImageFileName(version: string, arch: LinuxArch): string {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid release version: ${version}`); // i18n-ignore
  return `Orqestria-${version}-${arch}.AppImage`;
}

/** The manifest of both AppImages; each must carry the name its version and processor give it. */
export function buildLinuxReleaseManifest(o: { version: string; commit: string; x64: string; arm64: string }): LinuxReleaseManifest {
  const entry = (arch: LinuxArch, path: string) => {
    const file = linuxAppImageFileName(o.version, arch);
    if (basename(path) !== file) throw new Error(`Expected ${file}, got ${basename(path)}`); // i18n-ignore
    if (!existsSync(path)) throw new Error(`Missing Linux AppImage: ${path}`); // i18n-ignore
    return { file, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
  };
  return { version: o.version, commit: o.commit, linux: { x64: entry('x64', o.x64), arm64: entry('arm64', o.arm64) } };
}

/**
 * `repo` is the checkout whose shell is built (the release's fresh clone); `scratch` holds the work
 * folders and the downloaded Node, kept between releases. Writes both AppImages and linux-manifest.json to `out`.
 */
export async function buildLinuxRelease(o: { version: string; commit: string; runtimeDir: string; out: string; repo?: string; scratch?: string }): Promise<{ x64: string; arm64: string; manifestPath: string }> {
  const repo = o.repo ?? THIS_REPO;
  const scratch = o.scratch ?? join(THIS_REPO, '.scratch');
  const work = join(scratch, `linux-${o.version}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(o.out, { recursive: true });
  const built: Record<LinuxArch, string> = { x64: '', arm64: '' };
  try {
    for (const arch of ARCHES) {
      const fileName = linuxAppImageFileName(o.version, arch);
      const archWork = join(work, arch);
      const appDir = join(archWork, 'app');
      mkdirSync(appDir, { recursive: true });
      await bundleShell(repo, appDir);
      // desktopName: the window's app id, so the desktop links the window to the app's own entry and icon.
      writeFileSync(join(appDir, 'package.json'), `${JSON.stringify({ name: 'orqestria', productName: 'Orqestria', desktopName: `${EXECUTABLE}.desktop`, version: o.version, commit: o.commit, main: 'main.mjs', private: true }, null, 2)}\n`);
      const node = await linuxNode({ version: NODE_VERSION, arch, workDir: join(scratch, 'linux-node', NODE_VERSION) });
      await build({
        publish: 'never',
        projectDir: appDir,
        targets: Platform.LINUX.createTarget(['AppImage'], arch === 'arm64' ? Arch.arm64 : Arch.x64),
        config: {
          appId: APP_ID,
          productName: 'Orqestria',
          executableName: EXECUTABLE,
          protocols: [{ name: 'Orqestria catalog', schemes: ['orqestria'] }],
          electronVersion: ELECTRON_VERSION,
          directories: { output: join(archWork, 'out'), app: appDir },
          files: ['main.mjs', 'preload.cjs', 'problemReportPreload.cjs', 'assets/**', 'package.json'],
          // electron-builder never copies a copied folder's root node_modules: the runtime's modules go in on their own.
          extraResources: [{ from: o.runtimeDir, to: 'runtime' }, { from: join(o.runtimeDir, 'node_modules'), to: 'runtime/node_modules' }, { from: node, to: 'node/node' }],
          extraMetadata: { version: o.version },
          npmRebuild: false,
          // The same hardening fuses as the Mac and Windows apps (scripts/fuses.ts).
          electronFuses: ELECTRON_FUSES,
          linux: { icon: join(repo, ICON), category: 'Development', synopsis: 'Orqestria', artifactName: fileName, syncDesktopName: true },
          appImage: { artifactName: fileName },
          // The static AppImage runtime: the legacy one needs libfuse2, which Ubuntu 22.04 and later lack,
          // and its arm64 build links an unversioned libz.so that no desktop has, so it would not open.
          toolsets: { appimage: '1.0.3' },
        },
      });
      const unpacked = join(archWork, 'out', arch === 'x64' ? 'linux-unpacked' : 'linux-arm64-unpacked');
      await assertAppFuses(join(unpacked, EXECUTABLE));
      checkRuntimeModules(o.runtimeDir, join(unpacked, 'resources'));
      const target = join(o.out, fileName);
      rmSync(target, { force: true });
      renameSync(join(archWork, 'out', fileName), target);
      built[arch] = target;
      rmSync(archWork, { recursive: true, force: true });
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const manifestPath = join(o.out, 'linux-manifest.json');
  writeFileSync(manifestPath, `${JSON.stringify(buildLinuxReleaseManifest({ version: o.version, commit: o.commit, ...built }), null, 2)}\n`);
  return { ...built, manifestPath };
}
