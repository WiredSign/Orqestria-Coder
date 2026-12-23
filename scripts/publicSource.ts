/**
 * The public repository after a release: one commit with what changed since the last released source archive,
 * and the tag v<version>. The archive never overwrites the tree there, so a change merged in public stays;
 * one that touches the same lines stops the release until it is in this repository too. Private history never goes there.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareVersions } from '../packages/server/src/version.ts';

export const PUBLIC_REPOSITORY = 'git@github.com:WiredSign/Orqestria-Coder.git';
const AUTHOR = {
  GIT_AUTHOR_NAME: 'Orqestria', GIT_AUTHOR_EMAIL: 'noreply@orqestria.com',
  GIT_COMMITTER_NAME: 'Orqestria', GIT_COMMITTER_EMAIL: 'noreply@orqestria.com',
};

/** Prepares the commit in a temporary clone; the returned function pushes it. Null: the release is already there. */
export async function preparePublicSource(o: {
  version: string;
  archive: string;
  remote?: string;
  /** The source archive of an earlier release, on this disk. */
  previousArchive: (version: string) => Promise<string>;
}): Promise<(() => void) | null> {
  const scratch = mkdtempSync(join(tmpdir(), 'orqestria-public-'));
  process.once('exit', () => rmSync(scratch, { recursive: true, force: true }));
  const repo = join(scratch, 'repo.git');
  const git = (args: string[], env: Record<string, string> = {}) =>
    execFileSync('git', args, { cwd: scratch, encoding: 'utf8', maxBuffer: 16 * 1024 ** 2, env: { ...process.env, ...AUTHOR, GIT_DIR: repo, ...env } }).trim();
  execFileSync('git', ['clone', '-q', '--bare', o.remote ?? PUBLIC_REPOSITORY, repo]);

  const tag = `v${o.version}`;
  const released = git(['tag', '--merged', 'main']).split('\n').filter((name) => /^v\d+\.\d+\.\d+$/.test(name)).map((name) => name.slice(1));
  if (released.includes(o.version)) return null;
  const previous = released.sort((a, b) => compareVersions(b, a) ?? 0)[0];
  if (!previous) throw new Error('the public repository has no release tag to compare with'); // i18n-ignore release tooling diagnostic

  const tree = (version: string, archive: string) => {
    const dir = join(scratch, version);
    mkdirSync(dir);
    execFileSync('tar', ['-xzf', archive, '-C', dir]);
    const env = { GIT_WORK_TREE: join(dir, `Orqestria-${version}`), GIT_INDEX_FILE: join(scratch, `${version}.index`) };
    // -f: the archive holds tracked files that a .gitignore names.
    execFileSync('git', ['add', '-A', '-f', '.'], { cwd: env.GIT_WORK_TREE, env: { ...process.env, GIT_DIR: repo, ...env } });
    return git(['write-tree'], env);
  };
  // Stand-in commits give the merge its base; only the merged tree is published.
  const base = git(['commit-tree', tree(previous, await o.previousArchive(previous)), '-m', 'base']);
  const ours = git(['commit-tree', 'main^{tree}', '-p', base, '-m', 'public']);
  const theirs = git(['commit-tree', tree(o.version, o.archive), '-p', base, '-m', 'release']);
  let merged: string;
  try {
    merged = git(['merge-tree', '--write-tree', '--name-only', '--no-messages', ours, theirs]);
  } catch (error) {
    const files = String((error as { stdout?: string }).stdout ?? '').trim().split('\n').slice(1).join(', ');
    throw new Error(`the public repository changed what this release changes too (${files || (error as Error).message}); bring that change into this repository first`, { cause: error }); // i18n-ignore release tooling diagnostic
  }
  const commit = git(['commit-tree', merged, '-p', 'main', '-m', `Orqestria ${o.version}`]);
  // Atomic and never forced: the branch and its tag go together, or a branch that moved refuses both.
  return () => { git(['push', '-q', '--atomic', 'origin', `${commit}:refs/heads/main`, `${commit}:refs/tags/${tag}`]); };
}
