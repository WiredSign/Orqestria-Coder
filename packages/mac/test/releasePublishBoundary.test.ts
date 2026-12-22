import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { packageBuild } = vi.hoisted(() => ({ packageBuild: vi.fn() }));
vi.mock('electron-builder', async (original) => ({
  ...await original<typeof import('electron-builder')>(),
  build: packageBuild,
}));
vi.mock('rolldown', () => ({ rolldown: async () => ({ write: async () => {}, close: async () => {} }) }));
vi.mock('../scripts/node.ts', () => ({ NODE_VERSION: '24.21.0', universalNode: async () => '/synthetic/node', linuxNode: async () => '/synthetic/node' }));

import { buildDmg, packDmg } from '../scripts/build.ts';
import { buildLinuxRelease } from '../scripts/buildLinux.ts';
import { buildWindowsRelease } from '../scripts/buildWindows.ts';

beforeEach(() => { packageBuild.mockReset(); });

describe('local packaging never publishes', () => {
  it.each(['app', 'dmg', 'appimage', 'windows'] as const)('disables implicit publishing for the %s builder even under npm release', async (kind) => {
    const repo = mkdtempSync(join(tmpdir(), 'orqestria-package-boundary-'));
    mkdirSync(join(repo, 'packages/mac/assets'), { recursive: true });
    mkdirSync(join(repo, 'packages/ui/assets/brand'), { recursive: true });
    for (const file of ['splash.css', 'brand/orqestria-splash.png', 'brand/orqestria-name.png']) {
      writeFileSync(join(repo, 'packages/ui/assets', file), 'synthetic packaging fixture');
    }
    // The app's native helper is compiled before the builder runs (build.ts universalAppHelper).
    mkdirSync(join(repo, 'packages/server/native/macos'), { recursive: true });
    writeFileSync(join(repo, 'packages/server/native/macos/AppHelper.swift'), '');
    // Stop at the real external-builder boundary: no download, signature, process or
    // publication is performed. The fixture never contains a database.
    const stop = new Error('external builder boundary reached');
    packageBuild.mockRejectedValue(stop);
    vi.stubEnv('npm_lifecycle_event', 'release');
    try {
      const rootfs = join(repo, 'synthetic-rootfs.tar');
      writeFileSync(rootfs, 'synthetic rootfs');
      const options = { version: '0.0.1', out: join(repo, 'out'), repo, scratch: join(repo, 'scratch'), signing: { kind: 'test' } as const };
      const result = kind === 'app'
        ? buildDmg({ ...options, runtimeDir: join(repo, 'runtime') })
        : kind === 'appimage'
          ? buildLinuxRelease({ ...options, commit: 'abc1234', runtimeDir: join(repo, 'runtime') })
          : kind === 'windows'
            ? buildWindowsRelease({ ...options, commit: 'abc1234', runtimeDir: join(repo, 'runtime'), runtimeArchivePath: join(repo, 'runtime.tar.gz'), rootfsByArch: { x64: rootfs, arm64: rootfs } })
            : packDmg({ ...options, app: join(repo, 'Orqestria.app') });
      await expect(result).rejects.toBe(stop);
      expect(packageBuild).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ publish: 'never' }));
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
