import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { gitDirsOf } from '../src/gitDirs.ts';

// realpath: on macOS the temp folder is reached through the /var -> /private/var link; the native one
// also gives Windows' long name for a short 8.3 one (RUNNER~1), as git and realpath() answer.
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'orq-gitdirs-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();

function repoWithWorktree(name: string) {
  const repo = join(root, name, 'repo');
  const worktree = join(root, name, 'worktree');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-q', '-m', 'init');
  git(repo, 'worktree', 'add', '-q', '-b', 'task', worktree);
  return { repo, worktree };
}

describe('gitDirsOf', () => {
  it("a linked worktree: its .git pointer, its gitdir and the repository's common dir", async () => {
    const { repo, worktree } = repoWithWorktree('linked');
    expect(await gitDirsOf(worktree)).toEqual([join(worktree, '.git'), join(repo, '.git', 'worktrees', 'worktree'), join(repo, '.git')]);
  });

  it('a checkout: its .git folder, once', async () => {
    const { repo } = repoWithWorktree('checkout');
    expect(await gitDirsOf(repo)).toEqual([join(repo, '.git')]);
  });

  it('a subfolder of a worktree: the top-level .git too', async () => {
    const { repo, worktree } = repoWithWorktree('sub');
    mkdirSync(join(worktree, 'src'));
    expect(await gitDirsOf(join(worktree, 'src'))).toEqual([
      join(worktree, 'src', '.git'), join(worktree, '.git'), join(repo, '.git', 'worktrees', 'worktree'), join(repo, '.git'),
    ]);
  });

  it('a folder git does not know: still its .git, so the run cannot plant one', async () => {
    const plain = join(root, 'plain');
    mkdirSync(plain);
    expect(await gitDirsOf(plain)).toEqual([join(plain, '.git')]);
  });

  it('a worktree reached through a symlink: each folder by both paths', async () => {
    const { repo, worktree } = repoWithWorktree('linkto');
    const link = join(root, 'link');
    symlinkSync(join(root, 'linkto'), link);
    const viaLink = join(link, 'worktree');
    const dirs = await gitDirsOf(viaLink);
    expect(dirs).toEqual(expect.arrayContaining([join(viaLink, '.git'), join(worktree, '.git'), join(repo, '.git')]));
    expect(new Set(dirs).size).toBe(dirs.length);
  });
});
