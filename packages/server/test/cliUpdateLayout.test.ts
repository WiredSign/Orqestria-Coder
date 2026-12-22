import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { restorableLayout, restoreSnapshot, type Snapshot } from '../src/cliUpdate/layout.ts';

/** A disk that fills up during a copy: the destination is left cut short, with or without an error. */
const disk = vi.hoisted(() => ({ fails: null as 'loudly' | 'silently' | null }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    copyFile: async (from: string, to: string, mode?: number) => {
      if (!disk.fails) return real.copyFile(from, to, mode);
      await real.writeFile(to, 'cu');
      if (disk.fails === 'loudly') throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    },
  };
});

// The installers' layouts are symlinks under a POSIX home; Windows has no restore and needs a privilege to link.
describe.skipIf(process.platform === 'win32')('restorable CLI install layouts', () => {
  let root: string;
  let home: string;
  let keepDir: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'orq-cli-layout-')));
    home = join(root, 'home');
    keepDir = join(root, 'data', 'keep');
    await mkdir(join(home, '.local', 'bin'), { recursive: true });
  });
  afterEach(async () => {
    disk.fails = null;
    await chmod(keepDir, 0o755).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  const bin = (name: string) => join(home, '.local', 'bin', name);
  const options = (platform: NodeJS.Platform = 'darwin') => ({ home, keepDir, platform });
  const program = async (path: string, content: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, { mode: 0o755 });
  };
  const relink = async (link: string, target: string) => {
    await rm(link, { force: true });
    await symlink(target, link);
  };
  /** A snapshot is stored as JSON and may be restored by a later runtime. */
  const stored = (snapshot: Snapshot) => JSON.parse(JSON.stringify(snapshot)) as Snapshot;

  async function claude() {
    const versions = join(home, '.local', 'share', 'claude', 'versions');
    const older = join(versions, '2.1.1');
    const newer = join(versions, '2.1.2');
    await program(older, 'claude 2.1.1');
    await symlink(older, bin('claude'));
    const update = async () => {
      await program(newer, 'claude 2.1.2');
      await relink(bin('claude'), newer);
    };
    return { older, newer, update };
  }

  async function codex() {
    const standalone = join(home, '.codex', 'packages', 'standalone');
    const older = join(standalone, 'releases', '0.1.0-aarch64-apple-darwin');
    const newer = join(standalone, 'releases', '0.2.0-aarch64-apple-darwin');
    const current = join(standalone, 'current');
    const hostThroughCurrent = join(current, 'bin', 'codex-code-mode-host');
    await program(join(older, 'bin', 'codex'), 'codex 0.1.0');
    await program(join(older, 'bin', 'codex-code-mode-host'), 'host 0.1.0');
    await program(join(older, 'codex-path', 'rg'), 'rg 0.1.0');
    await symlink(join('bin', 'codex'), join(older, 'codex'));
    await symlink(older, current);
    await symlink(join(current, 'bin', 'codex'), bin('codex'));
    await symlink(hostThroughCurrent, bin('codex-code-mode-host'));
    const update = async () => {
      await program(join(newer, 'bin', 'codex'), 'codex 0.2.0');
      await program(join(newer, 'bin', 'codex-code-mode-host'), 'host 0.2.0');
      await relink(current, newer);
    };
    return { standalone, older, newer, current, hostThroughCurrent, update };
  }

  async function snapshotOf(provider: 'claude-code' | 'codex' | 'antigravity', name: string): Promise<Snapshot> {
    const layout = await restorableLayout(provider, bin(name), options());
    expect(layout).not.toBeNull();
    return stored(await layout!.snapshot());
  }

  it('brings back the claude version the updater replaced', async () => {
    const { older, update } = await claude();
    const snapshot = await snapshotOf('claude-code', 'claude');
    await update();

    await restoreSnapshot(snapshot);

    expect(await readlink(bin('claude'))).toBe(older);
    expect(await readFile(bin('claude'), 'utf8')).toBe('claude 2.1.1');
    expect(await readdir(dirname(bin('claude')))).toEqual(['claude']);
  });

  it('restores a claude version the updater pruned from the copy it kept', async () => {
    const { older, update } = await claude();
    const snapshot = await snapshotOf('claude-code', 'claude');
    await update();
    await rm(older);

    await restoreSnapshot(snapshot);

    expect(await readFile(bin('claude'), 'utf8')).toBe('claude 2.1.1');
    expect((await stat(older)).mode & 0o111).not.toBe(0);
    expect(await readdir(dirname(older))).toEqual(['2.1.1', '2.1.2']);
  });

  it('keeps only the latest claude version, and can snapshot the same one again', async () => {
    const { update } = await claude();
    await snapshotOf('claude-code', 'claude');
    await snapshotOf('claude-code', 'claude');
    expect(await readdir(join(keepDir, 'claude-code'))).toEqual(['2.1.1']);
    await update();
    await snapshotOf('claude-code', 'claude');
    expect(await readdir(join(keepDir, 'claude-code'))).toEqual(['2.1.2']);
  });

  it('points codex back at the release that was current', async () => {
    const { older, current, update } = await codex();
    const snapshot = await snapshotOf('codex', 'codex');
    await update();

    await restoreSnapshot(snapshot);

    expect(await readlink(current)).toBe(older);
    expect((await lstat(current)).isSymbolicLink()).toBe(true);
    expect(await readFile(bin('codex'), 'utf8')).toBe('codex 0.1.0');
    expect((await readdir(dirname(current))).sort()).toEqual(['current', 'releases']);
  });

  it('gives codex back its command links when the update moved one and removed the other', async () => {
    const { newer, current, hostThroughCurrent, update } = await codex();
    const snapshot = await snapshotOf('codex', 'codex');
    await update();
    await program(join(newer, 'cli', 'codex'), 'codex 0.2.0');
    await relink(bin('codex'), join(current, 'cli', 'codex'));
    await rm(bin('codex-code-mode-host'));

    await restoreSnapshot(snapshot);

    expect(await readlink(bin('codex'))).toBe(join(current, 'bin', 'codex'));
    expect(await readFile(bin('codex'), 'utf8')).toBe('codex 0.1.0');
    expect(await readlink(bin('codex-code-mode-host'))).toBe(hostThroughCurrent);
    expect(await readFile(bin('codex-code-mode-host'), 'utf8')).toBe('host 0.1.0');
  });

  it.each([
    ['was pruned', ''],
    ['lost its program', join('bin', 'codex')],
    ['lost a helper', join('codex-path', 'rg')],
  ])('restores a codex release that %s from the copy it kept', async (_what, lost) => {
    const { standalone, older, update } = await codex();
    const snapshot = await snapshotOf('codex', 'codex');
    await update();
    await rm(join(older, lost), { recursive: true });

    await restoreSnapshot(snapshot);

    expect(await readFile(bin('codex'), 'utf8')).toBe('codex 0.1.0');
    expect(await readFile(join(older, 'codex-path', 'rg'), 'utf8')).toBe('rg 0.1.0');
    expect(await readlink(join(older, 'codex'))).toBe(join('bin', 'codex'));
    expect((await stat(join(older, 'bin', 'codex'))).mode & 0o111).not.toBe(0);
    expect((await readdir(join(standalone, 'releases'))).sort()).toEqual(['0.1.0-aarch64-apple-darwin', '0.2.0-aarch64-apple-darwin']);
  });

  it.each([
    ['is gone', ''],
    ['lost its program', join('bin', 'codex')],
  ])('leaves codex as it is when the old release %s and nothing was kept', async (_what, lost) => {
    const { older, newer, current, update } = await codex();
    const snapshot = await snapshotOf('codex', 'codex');
    await update();
    await rm(join(older, lost), { recursive: true });
    await rm(keepDir, { recursive: true });

    await expect(restoreSnapshot(snapshot)).rejects.toThrow();
    expect(await readlink(current)).toBe(newer);
  });

  it('keeps only the latest codex release', async () => {
    const { update } = await codex();
    await snapshotOf('codex', 'codex');
    await snapshotOf('codex', 'codex');
    await update();
    await snapshotOf('codex', 'codex');
    expect(await readdir(join(keepDir, 'codex'))).toEqual(['0.2.0-aarch64-apple-darwin']);
  });

  it('restores claude from the copy it kept when the old version was written anew', async () => {
    const { older, update } = await claude();
    const snapshot = await snapshotOf('claude-code', 'claude');
    await update();
    await rm(older);
    await program(older, 'claude 9.9.9');

    await restoreSnapshot(snapshot);

    expect(await readFile(bin('claude'), 'utf8')).toBe('claude 2.1.1');
  });

  it('uses the old claude version itself when the kept copy is gone', async () => {
    const { update } = await claude();
    const snapshot = await snapshotOf('claude-code', 'claude');
    await update();
    await rm(keepDir, { recursive: true });

    await restoreSnapshot(snapshot);

    expect(await readFile(bin('claude'), 'utf8')).toBe('claude 2.1.1');
  });

  it('refuses a claude version that was cut short in place', async () => {
    const { older, newer, update } = await claude();
    const snapshot = await snapshotOf('claude-code', 'claude');
    await update();
    await writeFile(older, 'cla');

    await expect(restoreSnapshot(snapshot)).rejects.toThrow();
    expect(await readlink(bin('claude'))).toBe(newer);
  });

  it('leaves antigravity untouched when its kept copy is gone', async () => {
    await program(bin('agy'), 'agy 1.0.0');
    const snapshot = await snapshotOf('antigravity', 'agy');
    await writeFile(bin('agy'), 'agy 1.1.0');
    await rm(keepDir, { recursive: true });

    await expect(restoreSnapshot(snapshot)).rejects.toThrow();
    expect(await readFile(bin('agy'), 'utf8')).toBe('agy 1.1.0');
    expect(await readdir(dirname(bin('agy')))).toEqual(['agy']);
  });

  it.each(['loudly', 'silently'] as const)('leaves no partial file when a copy fails %s', async (how) => {
    await program(bin('agy'), 'agy 1.0.0');
    const layout = await restorableLayout('antigravity', bin('agy'), options());
    disk.fails = how;
    await expect(layout!.snapshot()).rejects.toThrow();
    expect(await readdir(join(keepDir, 'antigravity'))).toEqual([]);

    disk.fails = null;
    const snapshot = stored(await layout!.snapshot());
    await writeFile(bin('agy'), 'agy 1.1.0');
    disk.fails = how;
    await expect(restoreSnapshot(snapshot)).rejects.toThrow();
    expect(await readFile(bin('agy'), 'utf8')).toBe('agy 1.1.0');
    expect(await readdir(dirname(bin('agy')))).toEqual(['agy']);
  });

  it('puts back the antigravity program an update overwrote in place', async () => {
    await program(bin('agy'), 'agy 1.0.0');
    const snapshot = await snapshotOf('antigravity', 'agy');
    await writeFile(bin('agy'), 'agy 1.1.0');

    await restoreSnapshot(snapshot);

    expect(await readFile(bin('agy'), 'utf8')).toBe('agy 1.0.0');
    expect((await stat(bin('agy'))).mode & 0o111).not.toBe(0);
    expect(await readdir(dirname(bin('agy')))).toEqual(['agy']);
    // The kept copy stays its own file: the next in-place overwrite must not change it.
    await writeFile(bin('agy'), 'agy 1.2.0');
    await restoreSnapshot(snapshot);
    expect(await readFile(bin('agy'), 'utf8')).toBe('agy 1.0.0');
  });

  it('does not manage an install it cannot restore', async () => {
    await claude();
    await codex();
    await program(bin('agy'), 'agy 1.0.0');
    expect(await restorableLayout('antigravity', '/opt/homebrew/bin/agy', options())).toBeNull();
    expect(await restorableLayout('claude-code', '/opt/homebrew/bin/claude', options())).toBeNull();
    for (const [provider, name] of [['claude-code', 'claude'], ['codex', 'codex'], ['antigravity', 'agy']] as const) {
      expect(await restorableLayout(provider, bin(name), options('win32'))).toBeNull();
    }
  });

  it('does not manage a program at the installer path that is laid out another way', async () => {
    const elsewhere = join(root, 'npm', 'cli.js');
    await program(elsewhere, 'npm install');
    for (const [provider, name] of [['claude-code', 'claude'], ['codex', 'codex'], ['antigravity', 'agy']] as const) {
      expect(await restorableLayout(provider, bin(name), options())).toBeNull();
      await symlink(elsewhere, bin(name));
      expect(await restorableLayout(provider, bin(name), options())).toBeNull();
    }
  });

  it.each([
    ['claude-code', 'claude', claude],
    ['codex', 'codex', codex],
  ] as const)('does not snapshot %s once its install stops being recognised', async (provider, name, install) => {
    await install();
    const layout = await restorableLayout(provider, bin(name), options());
    await rm(bin(name));
    await expect(layout!.snapshot()).rejects.toThrow();
  });

  // Root writes into a read-only folder, so the refusal cannot be staged for it.
  it.skipIf(process.getuid?.() === 0).each([
    ['claude-code', 'claude'],
    ['antigravity', 'agy'],
  ] as const)('rejects when %s cannot be copied into the keep folder', async (provider, name) => {
    if (provider === 'claude-code') await claude();
    else await program(bin(name), 'agy 1.0.0');
    await mkdir(keepDir, { recursive: true });
    await chmod(keepDir, 0o500);
    const layout = await restorableLayout(provider, bin(name), options());
    await expect(layout!.snapshot()).rejects.toThrow();
  });
});
