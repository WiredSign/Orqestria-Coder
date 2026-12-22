/**
 * The folders git keeps a checkout's repository in. A run that may write must not write them:
 * git runs the programs named there (a filter or merge driver, core.hooksPath, gpg.program in the
 * config, a hook, a filter set in info/attributes) when the orchestrator later commits, merges or
 * checks out, and when a person commits.
 */
import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { runProcess } from './process.ts';

/**
 * `<cwd>/.git` (a linked worktree's gitdir pointer, or a checkout's git dir), the worktree's own
 * gitdir and the repository's common dir, each also as its real path when that differs (a symlink
 * on the way). `<cwd>/.git` is listed even when git does not answer: replaced by a pointer to a
 * folder of the run's own, it would hand later git calls in the worktree a config of the run's.
 */
export async function gitDirsOf(cwd: string): Promise<string[]> {
  const dirs = [join(cwd, '.git')];
  // rev-parse runs no hook, filter or fsmonitor; the environment only keeps git from prompting.
  const run = await runProcess('git', ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir'], {
    cwd,
    timeoutMs: 20_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
  });
  if (run.exitCode === 0) {
    // Git for Windows answers with forward slashes: resolve() gives the platform's form, so a folder is listed once.
    const [top, gitDir, commonDir] = run.stdout.split('\n').map((line) => line.trim());
    if (top) dirs.push(join(resolve(top), '.git'));
    if (gitDir) dirs.push(resolve(gitDir));
    if (commonDir) dirs.push(resolve(commonDir));
  }
  const real = await Promise.all(dirs.map((dir) => realpath(dir).catch(() => dir)));
  // On Windows a short 8.3 name (RUNNER~1) and its long form are the same folder by both paths: both stay listed.
  return [...new Set([...dirs, ...real])];
}
