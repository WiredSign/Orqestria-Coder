/**
 * Windows Electron + WSL2 packaging and release manifest builder (Sections 3, 4 & 8 of
 * docs/superpowers/specs/2026-10-27-windows-electron-wsl2-design.hu.md).
 *
 * Produces separate signed x64 and ARM64 Windows installers (`Orqestria-Setup-<version>-x64.exe`
 * and `Orqestria-Setup-<version>-arm64.exe`) from the same source commit and records the SHA-256
 * hashes of the installer, staged Linux runtime bundle, and Debian 13 rootfs image for both
 * architectures.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Arch, build, Platform } from 'electron-builder';
import { rolldown } from 'rolldown';
import type { WindowsArch } from '../src/wslDistro.ts';
import { ELECTRON_VERSION } from './build.ts';

const THIS_REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const APP_ID = 'com.orqestria.app';
const ICON = 'packages/ui/assets/brand/icon-512.png';

/**
 * Authenticode from this Mac: jsign (`brew install jsign`) against Wiredsign Zrt.'s Azure Artifact Signing profile, with a
 * token from the `az login` session. Every exe electron-builder makes (app, uninstaller, installer) goes through it, and a
 * missing tool or login stops the build instead of shipping unsigned. The token reaches jsign only through its environment.
 */
const SIGN_TOKEN_ENV = 'ORQESTRIA_WIN_SIGN_TOKEN';

export function windowsSignArgs(file: string): string[] {
  return ['--storetype', 'TRUSTEDSIGNING', '--keystore', 'neu.codesigning.azure.net', '--storepass', `env:${SIGN_TOKEN_ENV}`, '--alias', 'wiredsign-signing/orqestria-public',
    '--alg', 'SHA-256', '--tsaurl', 'http://timestamp.acs.microsoft.com', '--tsmode', 'RFC3161', '--name', 'Orqestria', '--replace', file];
}

function signWindowsFile(file: string): void {
  const token = execFileSync('az', ['account', 'get-access-token', '--resource', 'https://codesigning.azure.net', '--query', 'accessToken', '-o', 'tsv'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  execFileSync('jsign', windowsSignArgs(file), { env: { ...process.env, [SIGN_TOKEN_ENV]: token }, stdio: ['ignore', 'inherit', 'inherit'] });
}

export interface WindowsArchArtifactPaths {
  installerPath: string;
  runtimeArchivePath: string;
  rootfsTarPath: string;
}

export interface WindowsArchManifestEntry {
  file: string;
  sha256: string;
  runtimeSha256: string;
  rootfsSha256: string;
}

export interface WindowsReleaseManifest {
  version: string;
  commit: string;
  debianRelease: '13';
  nodeMajor: 24;
  windows: {
    x64: WindowsArchManifestEntry;
    arm64: WindowsArchManifestEntry;
  };
}

export function windowsInstallerFileName(version: string, arch: WindowsArch): string {
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Invalid release version: ${version}`); // i18n-ignore
  }
  return `Orqestria-Setup-${version}-${arch}.exe`;
}

/** Every file under a folder, for finding one by name in an unpacked installer. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)]);
}

/**
 * Puts a WSL root image back where the build looks for it when it is gone (a disk clean-up of .scratch, 2026-12-17):
 * the newest earlier release whose installer for this architecture still lies in `releasesDir` carries the same image,
 * and it is taken only when its hash is the one that release's manifest names. Otherwise the build stops and says
 * how to make the image anew.
 */
export function recoverRootfs(target: string, arch: WindowsArch, releasesDir: string, workDir: string): void {
  if (existsSync(target)) return;
  const sevenZip = ['/opt/homebrew/bin/7zz', '/usr/local/bin/7zz', '/usr/bin/7zz'].find((path) => existsSync(path));
  const numeric = (version: string) => version.split('.').map(Number);
  const newer = (a: string, b: string) => { const x = numeric(a), y = numeric(b); for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0); return 0; };
  const releases = existsSync(releasesDir) ? readdirSync(releasesDir).filter((name) => /^\d+(\.\d+)+$/.test(name)).sort(newer) : [];
  for (const version of sevenZip ? releases : []) {
    const manifestPath = join(releasesDir, version, 'windows-manifest.json');
    if (!existsSync(manifestPath)) continue;
    const entry = (JSON.parse(readFileSync(manifestPath, 'utf8')) as { windows?: Partial<Record<WindowsArch, { file?: string; rootfsSha256?: string }>> }).windows?.[arch];
    const installer = entry?.file ? join(releasesDir, version, entry.file) : '';
    if (!entry?.rootfsSha256 || !installer || !existsSync(installer)) continue;
    const unpacked = join(workDir, `rootfs-${version}-${arch}`);
    rmSync(unpacked, { recursive: true, force: true });
    try {
      execFileSync(sevenZip!, ['x', '-y', `-o${unpacked}`, installer], { stdio: 'ignore' });
      // An NSIS installer keeps the app in an inner archive.
      for (const inner of filesUnder(unpacked).filter((file) => file.endsWith('.7z'))) execFileSync(sevenZip!, ['x', '-y', `-o${join(unpacked, 'inner')}`, inner], { stdio: 'ignore' });
      const image = filesUnder(unpacked).find((file) => file.endsWith(join('wsl', 'rootfs.tar')));
      if (!image || sha256File(image) !== entry.rootfsSha256) continue;
      mkdirSync(dirname(target), { recursive: true });
      renameSync(image, target);
      console.log(`Took the ${arch} WSL image back from ${basename(installer)}`); // i18n-ignore: build log
      return;
    } catch {
      continue;
    } finally {
      rmSync(unpacked, { recursive: true, force: true });
    }
  }
  throw new Error(`Missing ${target}, and no earlier release installer here carries it. Make it with: node packages/mac/scripts/buildWslRootfs.ts`); // i18n-ignore: build log
}

function sha256File(path: string): string {
  if (!existsSync(path)) {
    throw new Error(`Missing required Windows build artifact: ${path}`); // i18n-ignore
  }
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function buildWindowsReleaseManifest(o: {
  version: string;
  commit: string;
  x64: WindowsArchArtifactPaths;
  arm64: WindowsArchArtifactPaths;
}): WindowsReleaseManifest {
  const buildEntry = (arch: WindowsArch, paths: WindowsArchArtifactPaths): WindowsArchManifestEntry => {
    const expectedFile = windowsInstallerFileName(o.version, arch);
    const actualFile = basename(paths.installerPath);
    if (actualFile !== expectedFile) {
      throw new Error(`Expected ${expectedFile}, got ${actualFile}`); // i18n-ignore
    }
    return {
      file: expectedFile,
      sha256: sha256File(paths.installerPath),
      runtimeSha256: sha256File(paths.runtimeArchivePath),
      rootfsSha256: sha256File(paths.rootfsTarPath),
    };
  };

  return {
    version: o.version,
    commit: o.commit,
    debianRelease: '13',
    nodeMajor: 24,
    windows: {
      x64: buildEntry('x64', o.x64),
      arm64: buildEntry('arm64', o.arm64),
    },
  };
}

async function bundleWindowsShell(repo: string, appDir: string): Promise<void> {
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
  for (const file of ['splash.css', 'brand/orqestria-splash.png', 'brand/orqestria-name.png']) {
    cpSync(join(repo, 'packages', 'ui', 'assets', file), join(appDir, 'assets', file));
  }
}

export async function buildWindowsRelease(o: {
  version: string;
  commit: string;
  runtimeDir: string;
  runtimeArchivePath: string;
  out: string;
  repo?: string;
  scratch?: string;
  rootfsByArch?: Record<WindowsArch, string>;
  reuseExisting?: boolean;
}): Promise<{ x64Installer: string; arm64Installer: string; manifestPath: string }> {
  const repo = o.repo ?? THIS_REPO;
  const scratch = o.scratch ?? join(THIS_REPO, '.scratch');
  const work = join(scratch, `win-${o.version}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(o.out, { recursive: true });

  const installers: Record<WindowsArch, string> = { x64: '', arm64: '' };
  const rootfsPaths: Record<WindowsArch, string> = {
    x64: o.rootfsByArch?.x64 ?? join(scratch, 'wsl-rootfs', 'debian-13-x64.tar'),
    arm64: o.rootfsByArch?.arm64 ?? join(scratch, 'wsl-rootfs', 'debian-13-arm64.tar'),
  };

  for (const arch of ['x64', 'arm64'] as const) recoverRootfs(rootfsPaths[arch], arch, dirname(o.out), work);

  try {
    for (const arch of ['x64', 'arm64'] as const) {
      const fileName = windowsInstallerFileName(o.version, arch);
      const targetPath = join(o.out, fileName);
      if (o.reuseExisting && existsSync(targetPath)) {
        installers[arch] = targetPath;
        continue;
      }
      const archWork = join(work, arch);
      const appDir = join(archWork, 'app');
      const wslResDir = join(archWork, 'wsl');
      mkdirSync(appDir, { recursive: true });
      mkdirSync(wslResDir, { recursive: true });
      try {
        await bundleWindowsShell(repo, appDir);

        const rootfsPath = rootfsPaths[arch];
        const rootfsSha256 = sha256File(rootfsPath);
        writeFileSync(join(wslResDir, 'manifest.json'), `${JSON.stringify({ arch, debianRelease: '13', nodeMajor: 24, rootfsSha256 }, null, 2)}\n`);
        writeFileSync(
          join(appDir, 'package.json'),
          `${JSON.stringify({ name: 'orqestria', productName: 'Orqestria', version: o.version, commit: o.commit, main: 'main.mjs', private: true }, null, 2)}\n`,
        );

        await build({
          publish: 'never',
          projectDir: appDir,
          targets: Platform.WINDOWS.createTarget(['nsis'], arch === 'arm64' ? Arch.arm64 : Arch.x64),
          config: {
            appId: APP_ID,
            productName: 'Orqestria',
            protocols: [{ name: 'Orqestria catalog', schemes: ['orqestria'] }],
            electronVersion: ELECTRON_VERSION,
            directories: { output: join(archWork, 'out'), app: appDir },
            files: ['main.mjs', 'preload.cjs', 'problemReportPreload.cjs', 'assets/**', 'package.json'],
            extraResources: [
              { from: o.runtimeDir, to: 'runtime' },
              { from: join(o.runtimeDir, 'node_modules'), to: 'runtime/node_modules' },
              { from: wslResDir, to: 'wsl' },
              { from: rootfsPath, to: 'wsl/rootfs.tar' },
            ],
            extraMetadata: { version: o.version },
            npmRebuild: false,
            win: {
              icon: join(repo, ICON),
              artifactName: fileName,
              signtoolOptions: { signingHashAlgorithms: ['sha256'], sign: async (task) => signWindowsFile(task.path) },
            },
            nsis: {
              oneClick: false,
              perMachine: false,
              allowToChangeInstallationDirectory: false,
              artifactName: fileName,
            },
          },
        });

        rmSync(targetPath, { force: true });
        renameSync(join(archWork, 'out', fileName), targetPath);
        installers[arch] = targetPath;
      } finally {
        rmSync(archWork, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  const manifest = buildWindowsReleaseManifest({
    version: o.version,
    commit: o.commit,
    x64: {
      installerPath: installers.x64,
      runtimeArchivePath: o.runtimeArchivePath,
      rootfsTarPath: rootfsPaths.x64,
    },
    arm64: {
      installerPath: installers.arm64,
      runtimeArchivePath: o.runtimeArchivePath,
      rootfsTarPath: rootfsPaths.arm64,
    },
  });
  const manifestPath = join(o.out, 'windows-manifest.json');
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { x64Installer: installers.x64, arm64Installer: installers.arm64, manifestPath };
}
