import { chmodSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { git, safeCommitConfig } from '../src/git.ts';
import { commitIdentity } from '../src/commitIdentity.ts';
import { cleanup, makeRepo, scratchDir } from './helpers.ts';

let dir: string;
beforeEach(() => {
  dir = scratchDir();
});
afterEach(() => cleanup(dir));

describe('git', () => {
  it('adds core.longpaths on win32', async () => {
    // Worktree paths start with two UUIDs, which gets long on Windows (260 characters).
    const win = await git(dir, ['config', '--get', 'core.longpaths'], { platform: 'win32', allowFailure: true });
    expect(win.stdout.trim()).toBe('true');
  });

  // A Git on Windows may be set up with long paths by its own installer or the machine's config.
  it.skipIf(process.platform === 'win32')('adds nothing on the other platforms', async () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const out = await git(dir, ['config', '--get', 'core.longpaths'], { platform, allowFailure: true });
      expect(out.stdout.trim()).not.toBe('true');
    }
  });

  it('keeps the arguments of a failed command in the error, without the added option', async () => {
    await expect(git(dir, ['rev-parse', '--verify', 'no-such-ref'], { platform: 'win32' })).rejects.toMatchObject({
      code: 'git_error',
      details: { args: ['rev-parse', '--verify', 'no-such-ref'] },
    });
  });
});

describe('the environment of a git command', () => {
  const savedPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = savedPath;
  });

  it('is read at each call: Git put on PATH after the server started is found', async () => {
    // As on a PC where the setup assistant installs Git while Orqestria runs: git.ts is loaded
    // while Git is not on PATH, then refreshSystemPath puts it on the server's own PATH.
    vi.resetModules();
    process.env.PATH = join(dir, 'no-git-here');
    const loaded = await import('../src/git.ts');
    process.env.PATH = savedPath;
    const result = await loaded.git(dir, ['--version']);
    expect(result.stdout).toMatch(/^git version /);
  });
});

describe('git errors', () => {
  it.skipIf(process.platform === 'win32')('preserves the root diagnostic before a generic final failure', async () => {
    const binary = join(dir, 'git');
    writeFileSync(binary, '#!/bin/sh\nprintf "error: unable to write object: No space left on device\nfatal: adding files failed\n" >&2\nexit 128\n');
    chmodSync(binary, 0o755);
    await expect(git(dir, ['rev-parse'], { env: { PATH: dir } })).rejects.toThrow('unable to write object: No space left on device');
    await expect(git(dir, ['rev-parse'], { env: { PATH: dir } })).rejects.toThrow('fatal: adding files failed');
  });

  it('say the folder is gone, not that git is, when the folder a command runs in no longer exists', async () => {
    // A project on an unplugged drive, a deleted checkout, a removed worktree: the person's to put back, not a fault to report.
    const gone = join(dir, 'unplugged-drive', 'project');
    await expect(git(gone, ['for-each-ref', 'refs/heads'])).rejects.toMatchObject({ code: 'not_found', message: `No such folder: ${gone}` });
    // A caller that classifies failures itself still gets the result.
    await expect(git(gone, ['for-each-ref', 'refs/heads'], { allowFailure: true })).resolves.toMatchObject({ stdout: '' });
  });

  it('name the command after its -c options', async () => {
    await expect(git(dir, ['-c', 'core.fsmonitor=false', 'rev-parse', '--verify', 'no-such-ref'])).rejects.toThrow(/^git rev-parse failed: /);
  });
});

describe('safeCommitConfig', () => {
  it('turns hooks off with /dev/null on POSIX', () => {
    expect(safeCommitConfig(dir, 'darwin')).toEqual(['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false']);
    expect(safeCommitConfig(dir, 'linux')).toEqual(['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false']);
    expect(existsSync(join(dir, 'hooks-empty'))).toBe(false);
  });

  it('points hooks at an empty folder in the data folder on win32', () => {
    const config = safeCommitConfig(dir, 'win32');
    const hooks = join(dir, 'hooks-empty');
    expect(config).toEqual(['-c', `core.hooksPath=${hooks}`, '-c', 'commit.gpgsign=false']);
    expect(readdirSync(hooks)).toEqual([]);
    // Asking again is harmless.
    expect(safeCommitConfig(dir, 'win32')).toEqual(config);
  });

  it('keeps a repository hook from running with that folder', async () => {
    const repo = await makeRepo(dir);
    const hook = join(repo, '.git', 'hooks', 'post-commit');
    writeFileSync(hook, '#!/bin/sh\ntouch hook-ran\n');
    chmodSync(hook, 0o755);
    // runHooks: without it git() switches hooks off for every call by itself.
    const commit = (config: string[], message: string) => git(repo, [...commitIdentity(), ...config, 'commit', '--allow-empty', '-q', '--no-verify', '-m', message], { runHooks: true });

    await commit(safeCommitConfig(join(dir, 'data'), 'win32'), 'without hooks');
    expect(existsSync(join(repo, 'hook-ran'))).toBe(false);
    await commit([], 'with hooks'); // the hook does run when nothing turns it off
    expect(existsSync(join(repo, 'hook-ran'))).toBe(true);
  });
});
