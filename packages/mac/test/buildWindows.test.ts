import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildWindowsReleaseManifest,
  recoverRootfs,
  windowsInstallerFileName,
  windowsSignArgs,
} from '../scripts/buildWindows.ts';

describe('Windows dual-architecture build and manifest helper', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('produces architecture-specific installer filenames and verifies both x64 and arm64 artifacts before emitting a release manifest', () => {
    expect(windowsInstallerFileName('0.5.810', 'x64')).toBe('Orqestria-Setup-0.5.810-x64.exe');
    expect(windowsInstallerFileName('0.5.810', 'arm64')).toBe('Orqestria-Setup-0.5.810-arm64.exe');

    const dir = mkdtempSync(join(tmpdir(), 'orq-win-build-'));
    dirs.push(dir);

    const x64Installer = join(dir, 'Orqestria-Setup-0.5.810-x64.exe');
    const arm64Installer = join(dir, 'Orqestria-Setup-0.5.810-arm64.exe');
    const x64Runtime = join(dir, 'runtime-x64.tar.gz');
    const arm64Runtime = join(dir, 'runtime-arm64.tar.gz');
    const x64Rootfs = join(dir, 'debian13-x64.tar');
    const arm64Rootfs = join(dir, 'debian13-arm64.tar');

    writeFileSync(x64Installer, 'x64-exe');
    writeFileSync(arm64Installer, 'arm64-exe');
    writeFileSync(x64Runtime, 'x64-rt');
    writeFileSync(arm64Runtime, 'arm64-rt');
    writeFileSync(x64Rootfs, 'x64-rootfs');
    writeFileSync(arm64Rootfs, 'arm64-rootfs');

    const sha = (buf: string) => createHash('sha256').update(buf).digest('hex');

    const manifest = buildWindowsReleaseManifest({
      version: '0.5.810',
      commit: '1234abc',
      x64: {
        installerPath: x64Installer,
        runtimeArchivePath: x64Runtime,
        rootfsTarPath: x64Rootfs,
      },
      arm64: {
        installerPath: arm64Installer,
        runtimeArchivePath: arm64Runtime,
        rootfsTarPath: arm64Rootfs,
      },
    });

    expect(manifest).toEqual({
      version: '0.5.810',
      commit: '1234abc',
      debianRelease: '13',
      nodeMajor: 24,
      windows: {
        x64: {
          file: 'Orqestria-Setup-0.5.810-x64.exe',
          sha256: sha('x64-exe'),
          runtimeSha256: sha('x64-rt'),
          rootfsSha256: sha('x64-rootfs'),
        },
        arm64: {
          file: 'Orqestria-Setup-0.5.810-arm64.exe',
          sha256: sha('arm64-exe'),
          runtimeSha256: sha('arm64-rt'),
          rootfsSha256: sha('arm64-rootfs'),
        },
      },
    });
  });

  // 2026-12-17: a disk clean-up took the WSL images out of .scratch, and the release stopped. The installers of an
  // earlier release carry the same image; one whose hash matches its manifest is taken back.
  const sevenZip = ['/opt/homebrew/bin/7zz', '/usr/local/bin/7zz'].find((path) => existsSync(path));
  it.skipIf(!sevenZip)('takes a missing WSL image back from an earlier release installer whose manifest names its hash', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orq-rootfs-')); dirs.push(dir);
    const image = Buffer.from('a debian root image');
    const stage = join(dir, 'stage'); mkdirSync(join(stage, 'resources', 'wsl'), { recursive: true });
    writeFileSync(join(stage, 'resources', 'wsl', 'rootfs.tar'), image);
    // An NSIS installer keeps the app in an inner 7z archive.
    const outer = join(dir, 'outer'); mkdirSync(join(outer, '$PLUGINSDIR'), { recursive: true });
    execFileSync(sevenZip!, ['a', join(outer, '$PLUGINSDIR', 'app-64.7z'), 'resources'], { cwd: stage, stdio: 'ignore' });
    const releases = join(dir, 'release'); const earlier = join(releases, '0.5.10'); mkdirSync(earlier, { recursive: true });
    execFileSync(sevenZip!, ['a', join(earlier, 'Orqestria-Setup-0.5.10-x64.exe'), '$PLUGINSDIR'], { cwd: outer, stdio: 'ignore' });
    const hash = createHash('sha256').update(image).digest('hex');
    const manifest = (rootfsSha256: string) => writeFileSync(join(earlier, 'windows-manifest.json'), JSON.stringify({ version: '0.5.10', windows: { x64: { file: 'Orqestria-Setup-0.5.10-x64.exe', rootfsSha256 } } }));
    const target = join(dir, 'scratch', 'wsl-rootfs', 'debian-13-x64.tar');

    manifest('0'.repeat(64));
    expect(() => recoverRootfs(target, 'x64', releases, join(dir, 'work'))).toThrow(/buildWslRootfs/);
    expect(existsSync(target)).toBe(false);

    manifest(hash);
    recoverRootfs(target, 'x64', releases, join(dir, 'work'));
    expect(readFileSync(target)).toEqual(image);
  });

  it('signs with the Wiredsign Artifact Signing profile through jsign, the token only from the environment', () => {
    const args = windowsSignArgs('/out/Orqestria-Setup-0.5.810-x64.exe');
    expect(args).toEqual(expect.arrayContaining(['--storetype', 'TRUSTEDSIGNING', '--keystore', 'neu.codesigning.azure.net', '--alias', 'wiredsign-signing/orqestria-public', '--storepass', 'env:ORQESTRIA_WIN_SIGN_TOKEN']));
    expect(args.at(-1)).toBe('/out/Orqestria-Setup-0.5.810-x64.exe');
  });
});
