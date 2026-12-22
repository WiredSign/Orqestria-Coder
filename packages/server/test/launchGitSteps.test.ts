/**
 * Git steps main mode offers (launch/gitSteps.ts): what Orqestria asks of the person's own checkout
 * before it starts the project. Real repositories; a commit made here is the person's own, with their
 * identity and their hooks, and nothing here merges, rebases or fetches on its own.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { git } from '../src/git.ts';
import { branchState, checkout, commitAll, pendingMigrations, pullFastForward, stashAll } from '../src/launch/gitSteps.ts';
import { LaunchError } from '../src/launch/workspace.ts';
import { cleanup, makeRepo, scratchDir } from './helpers.ts';

const OTHER_COMMIT = ['-c', 'user.name=Someone Else', '-c', 'user.email=else@example.com', '-c', 'commit.gpgsign=false'];

let dir: string;
let repo: string;

beforeEach(async () => {
  dir = scratchDir();
  repo = await makeRepo(dir);
  // The person's identity lives in the repository, so the tests do not depend on this machine's global config.
  await git(repo, ['config', 'user.name', 'Person']);
  await git(repo, ['config', 'user.email', 'person@example.com']);
  await git(repo, ['config', 'commit.gpgsign', 'false']);
});

afterEach(() => {
  cleanup(dir);
});

async function out(cwd: string, args: string[]): Promise<string> {
  return (await git(cwd, args)).stdout.trim();
}

/** A bare remote that `repo` pushes main to and tracks, and a second clone of it to commit upstream from. */
async function withUpstream(): Promise<{ remote: string; other: string }> {
  const remote = join(dir, 'remote.git');
  await git(dir, ['clone', '-q', '--bare', repo, remote]);
  await git(repo, ['remote', 'add', 'origin', remote]);
  await git(repo, ['push', '-q', '-u', 'origin', 'main']);
  const other = join(dir, 'other');
  await git(dir, ['clone', '-q', remote, other]);
  return { remote, other };
}

async function commitIn(cwd: string, file: string, content: string, message: string, identity: string[] = OTHER_COMMIT): Promise<void> {
  writeFileSync(join(cwd, file), content);
  await git(cwd, ['add', '--', file]);
  await git(cwd, [...identity, 'commit', '-q', '-m', message]);
}

async function pushOther(other: string, file: string, message: string): Promise<void> {
  await commitIn(other, file, `${message}\n`, message);
  await git(other, ['push', '-q', 'origin', 'main']);
}

async function expectLaunchError(promise: Promise<unknown>): Promise<LaunchError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(LaunchError);
  return error as LaunchError;
}

describe('branchState', () => {
  it('reports a clean branch with no upstream', async () => {
    expect(await branchState(repo)).toEqual({ branch: 'main', dirty: [], behind: 0, hasUpstream: false });
  });

  it('reports branch, dirty files and commits behind upstream', async () => {
    const { other } = await withUpstream();
    await pushOther(other, 'upstream.txt', 'upstream work');
    // branchState fetches nothing: until the person (or a pull) fetches, the upstream looks unchanged.
    expect(await branchState(repo)).toMatchObject({ branch: 'main', behind: 0, hasUpstream: true });

    await git(repo, ['fetch', '-q']);
    writeFileSync(join(repo, 'README.md'), '# changed\n');
    mkdirSync(join(repo, 'notes'));
    writeFileSync(join(repo, 'notes/todo with space.txt'), 'later\n');
    const state = await branchState(repo);
    expect(state.branch).toBe('main');
    expect(state.hasUpstream).toBe(true);
    expect(state.behind).toBe(1);
    expect([...state.dirty].sort()).toEqual(['README.md', 'notes/todo with space.txt']);
  });

  it('counts every commit the upstream is ahead by', async () => {
    const { other } = await withUpstream();
    await pushOther(other, 'one.txt', 'one');
    await pushOther(other, 'two.txt', 'two');
    await git(repo, ['fetch', '-q']);
    expect((await branchState(repo)).behind).toBe(2);
  });

  it('reports a branch that has no upstream while another branch does', async () => {
    await withUpstream();
    await git(repo, ['switch', '-q', '-c', 'feature']);
    expect(await branchState(repo)).toEqual({ branch: 'feature', dirty: [], behind: 0, hasUpstream: false });
  });

  it('reports a detached HEAD as no branch', async () => {
    await git(repo, ['checkout', '-q', '--detach']);
    expect(await branchState(repo)).toEqual({ branch: null, dirty: [], behind: 0, hasUpstream: false });
  });

  it('refuses a folder that is not a git repository', async () => {
    // Outside the scratch tree, which sits inside this repository and would be found by walking up.
    const plain = mkdtempSync(join(tmpdir(), 'orqestria-not-a-repo-'));
    try {
      const error = await expectLaunchError(branchState(plain));
      expect(error.fault).toBe('environment');
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe('commitAll', () => {
  it("commits everything with the person's identity, not Orqestria's", async () => {
    writeFileSync(join(repo, 'README.md'), '# changed\n');
    writeFileSync(join(repo, 'new.txt'), 'new\n');
    await commitAll(repo, 'Save my work');

    expect(await out(repo, ['log', '-1', '--format=%an|%ae|%cn|%s'])).toBe('Person|person@example.com|Person|Save my work');
    expect(await out(repo, ['show', '--name-only', '--format=', 'HEAD'])).toBe('README.md\nnew.txt');
    expect((await branchState(repo)).dirty).toEqual([]);
  });

  it('does not execute repository hooks during an automatic launch commit', async () => {
    const hook = join(repo, '.git/hooks/pre-commit');
    mkdirSync(join(repo, '.git/hooks'), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\necho ran > "$(git rev-parse --git-dir)/hook-ran"\n');
    chmodSync(hook, 0o755);
    await git(repo, ['config', 'core.hooksPath', join(repo, '.git/hooks')]);

    writeFileSync(join(repo, 'a.txt'), 'a\n');
    await commitAll(repo, 'With a hook');
    expect(existsSync(join(repo, '.git/hook-ran'))).toBe(false);
  });

  it('commits without invoking a failing hook or a configured signing program', async () => {
    const hook = join(repo, '.git/hooks/pre-commit');
    mkdirSync(join(repo, '.git/hooks'), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\necho "lint failed: missing semicolon" >&2\necho "second line" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    await git(repo, ['config', 'core.hooksPath', join(repo, '.git/hooks')]);
    const before = await out(repo, ['rev-parse', 'HEAD']);
    await git(repo, ['config', 'commit.gpgsign', 'true']);
    await git(repo, ['config', 'gpg.program', hook]);

    writeFileSync(join(repo, 'a.txt'), 'a\n');
    await commitAll(repo, 'Saved safely');
    expect(await out(repo, ['rev-parse', 'HEAD'])).not.toBe(before);
  });

  it('says so when there is nothing to commit', async () => {
    const before = await out(repo, ['rev-parse', 'HEAD']);
    const error = await expectLaunchError(commitAll(repo, 'Nothing'));
    expect(error.fault).toBe('environment');
    expect(error.message).toMatch(/nothing to commit/i);
    expect(await out(repo, ['rev-parse', 'HEAD'])).toBe(before);
  });

  it('refuses an empty message before touching the index', async () => {
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    const error = await expectLaunchError(commitAll(repo, '   '));
    expect(error.fault).toBe('environment');
    expect(await out(repo, ['diff', '--cached', '--name-only'])).toBe('');
  });

  it('keeps a message that starts with a dash as the message', async () => {
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    await commitAll(repo, '--amend later');
    expect(await out(repo, ['log', '-1', '--format=%s'])).toBe('--amend later');
  });
});

describe('stashAll', () => {
  it('stashes tracked changes and untracked files too, under a message that names the branch', async () => {
    writeFileSync(join(repo, 'README.md'), '# changed\n');
    writeFileSync(join(repo, 'untracked.txt'), 'keep me\n');
    await stashAll(repo);

    expect(await branchState(repo)).toMatchObject({ branch: 'main', dirty: [] });
    expect(existsSync(join(repo, 'untracked.txt'))).toBe(false);
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('# test repository\n');
    const list = await out(repo, ['stash', 'list']);
    expect(list.split('\n')).toHaveLength(1);
    expect(list).toContain('Orqestria: before opening main');
    // Nothing is lost: the untracked file is in the stash.
    expect(await out(repo, ['show', '--name-only', '--format=', 'stash@{0}^3'])).toBe('untracked.txt');
  });

  it('names a detached HEAD', async () => {
    await git(repo, ['checkout', '-q', '--detach']);
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    await stashAll(repo);
    expect(await out(repo, ['stash', 'list'])).toContain('Orqestria: before opening detached HEAD');
  });

  it('does nothing when there is nothing to stash', async () => {
    await stashAll(repo);
    expect(await out(repo, ['stash', 'list'])).toBe('');
  });
});

describe('checkout', () => {
  it('switches to another branch', async () => {
    await git(repo, ['branch', 'develop']);
    await checkout(repo, 'develop');
    expect((await branchState(repo)).branch).toBe('develop');
    await checkout(repo, 'main');
    expect((await branchState(repo)).branch).toBe('main');
  });

  it('refuses a branch name that starts with a dash, as an option would be read', async () => {
    const error = await expectLaunchError(checkout(repo, '--detach'));
    expect(error.fault).toBe('environment');
    expect((await branchState(repo)).branch).toBe('main');
  });

  it("says why a branch cannot be switched to, with git's first line", async () => {
    const error = await expectLaunchError(checkout(repo, 'no-such-branch'));
    expect(error.fault).toBe('environment');
    expect(error.message).toContain('no-such-branch');
  });

  it('does not switch over changes it would overwrite', async () => {
    await git(repo, ['switch', '-q', '-c', 'develop']);
    await commitIn(repo, 'README.md', '# on develop\n', 'develop change', ['-c', 'commit.gpgsign=false']);
    await git(repo, ['switch', '-q', 'main']);
    writeFileSync(join(repo, 'README.md'), '# local edit\n');
    const error = await expectLaunchError(checkout(repo, 'develop'));
    expect(error.fault).toBe('environment');
    expect((await branchState(repo)).branch).toBe('main');
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('# local edit\n');
  });

  it("runs no hook: only the commit is made with the person's hooks", async () => {
    const hook = join(repo, '.git/hooks/post-checkout');
    mkdirSync(join(repo, '.git/hooks'), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\necho ran > "$(git rev-parse --git-dir)/hook-ran"\n');
    chmodSync(hook, 0o755);
    await git(repo, ['config', 'core.hooksPath', join(repo, '.git/hooks')]);

    await git(repo, ['branch', 'develop']);
    await checkout(repo, 'develop');
    expect((await branchState(repo)).branch).toBe('develop');
    expect(existsSync(join(repo, '.git/hook-ran'))).toBe(false);
  });
});

describe('pullFastForward', () => {
  it('fast-forwards to the upstream', async () => {
    const { other } = await withUpstream();
    await pushOther(other, 'upstream.txt', 'upstream work');
    await git(repo, ['fetch', '-q']);
    expect((await branchState(repo)).behind).toBe(1);

    await pullFastForward(repo);
    expect(await branchState(repo)).toMatchObject({ behind: 0, dirty: [] });
    expect(existsSync(join(repo, 'upstream.txt'))).toBe(true);
  });

  it('refuses a pull that cannot fast-forward, and leaves HEAD where it was', async () => {
    const { other } = await withUpstream();
    await pushOther(other, 'upstream.txt', 'upstream work');
    await commitIn(repo, 'mine.txt', 'mine\n', 'my work', ['-c', 'commit.gpgsign=false']);
    const head = await out(repo, ['rev-parse', 'HEAD']);

    const error = await expectLaunchError(pullFastForward(repo));
    expect(error.fault).toBe('environment');
    expect(error.message).toMatch(/fast-forward/i);
    expect(await out(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await out(repo, ['status', '--porcelain'])).toBe('');
    expect(existsSync(join(repo, 'upstream.txt'))).toBe(false);
  });

  it('does not rebase when the person has pull.rebase set', async () => {
    const { other } = await withUpstream();
    await git(repo, ['config', 'pull.rebase', 'true']);
    await pushOther(other, 'upstream.txt', 'upstream work');
    await commitIn(repo, 'mine.txt', 'mine\n', 'my work', ['-c', 'commit.gpgsign=false']);
    const head = await out(repo, ['rev-parse', 'HEAD']);

    await expectLaunchError(pullFastForward(repo));
    expect(await out(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(existsSync(join(repo, 'upstream.txt'))).toBe(false);
  });

  it('refuses a branch with no upstream', async () => {
    const error = await expectLaunchError(pullFastForward(repo));
    expect(error.fault).toBe('environment');
    expect(error.message).toMatch(/upstream/i);
  });
});

describe('pendingMigrations', () => {
  it('does not execute a destructive command disguised as a migration status check', async () => {
    const result = await pendingMigrations(repo, { run: ['dropdb', 'localhost_app'], pattern: '.' }).catch(error => error);
    expect(result).toBeInstanceOf(LaunchError);
    expect(result.message).toContain('separate human approval');
  });

  const lines = (...parts: string[]): string[] => ['node', '-e', `console.log(${JSON.stringify(parts.join('\n'))})`];

  it('counts pending migrations from the check output', async () => {
    const run = lines('Migration name ............ Batch / Status', '2024_01_01_users ........ [1] Ran', '2024_02_01_posts ........ Pending', '2024_03_01_tags ......... Pending');
    expect(await pendingMigrations(dir, { run, pattern: '\\bPending\\b' })).toBe(2);
  });

  it('counts none when nothing matches', async () => {
    expect(await pendingMigrations(dir, { run: lines('2024_01_01_users ........ [1] Ran'), pattern: 'Pending' })).toBe(0);
  });

  it('runs the check in the given folder', async () => {
    writeFileSync(join(dir, 'marker.txt'), 'x');
    const run = ['node', '-e', "for (const f of require('fs').readdirSync('.')) console.log('Pending ' + f)"];
    expect(await pendingMigrations(dir, { run, pattern: '^Pending marker\\.txt$' })).toBe(1);
  });

  it('names the command and the exit code when the check fails', async () => {
    const error = await expectLaunchError(pendingMigrations(dir, { run: ['node', '-e', 'process.exit(3)'], pattern: 'Pending' }));
    expect(error.fault).toBe('environment');
    expect(error.message).toContain('node');
    expect(error.message).toContain('3');
  });

  it('does not put the check output into the error', async () => {
    const run = ['node', '-e', "console.error('password=hunter2'); process.exit(1)"];
    const error = await expectLaunchError(pendingMigrations(dir, { run, pattern: 'Pending' }));
    expect(error.message).not.toContain('hunter2');
  });

  it('reports a command that cannot be run', async () => {
    const error = await expectLaunchError(pendingMigrations(dir, { run: ['orqestria-no-such-binary'], pattern: 'Pending' }));
    expect(error.fault).toBe('environment');
    expect(error.message).toContain('orqestria-no-such-binary');
  });

  it('reports an empty command and a pattern that is not a regular expression', async () => {
    expect((await expectLaunchError(pendingMigrations(dir, { run: [], pattern: 'Pending' }))).fault).toBe('environment');
    expect((await expectLaunchError(pendingMigrations(dir, { run: lines('Pending'), pattern: '(' }))).fault).toBe('environment');
  });
});
