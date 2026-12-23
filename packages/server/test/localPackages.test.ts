import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { useLocalPackages } from '../src/launch/localPackages.ts';
import { cloneDependency } from '../src/launch/workspace.ts';

let root: string;
let repo: string;
let store: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orq-local-packages-')));
  repo = join(root, 'external');
  store = join(root, 'home', 'local');
  mkdirSync(join(root, 'home'));
  mkdirSync(join(repo, 'vendor', 'acme'), { recursive: true });
  writeFileSync(join(repo, 'vendor', 'acme', 'lib.php'), 'one');
  useLocalPackages(store, { sameVolume: async (a, b) => a.startsWith(repo) === b.startsWith(repo) });
});
afterEach(() => {
  useLocalPackages(null);
  rmSync(root, { recursive: true, force: true });
});

function worktree(name: string): string {
  const cwd = join(root, name);
  mkdirSync(cwd);
  execFileSync('git', ['init', '-q'], { cwd });
  writeFileSync(join(cwd, '.gitignore'), 'vendor/\n');
  return cwd;
}
const copies = () => readdirSync(store).flatMap((source) => readdirSync(join(store, source)).map((name) => join(store, source, name)));
const placed = (cwd: string) => readFileSync(join(cwd, 'vendor', 'acme', 'lib.php'), 'utf8');

it('keeps one local copy of packages on another volume and clones later worktrees from it', async () => {
  const [a, b] = [worktree('a'), worktree('b')];
  // Two starts at once share the slow copy.
  expect(await Promise.all([cloneDependency(repo, a, 'vendor'), cloneDependency(repo, b, 'vendor')])).toEqual(['cloned', 'cloned']);
  expect(copies()).toHaveLength(1);
  expect([placed(a), placed(b)]).toEqual(['one', 'one']);

  // The next worktree gets the kept copy: a mark only it has arrives.
  writeFileSync(join(copies()[0]!, 'mark'), '');
  const c = worktree('c');
  await cloneDependency(repo, c, 'vendor');
  expect(existsSync(join(c, 'vendor', 'mark'))).toBe(true);
  // A worktree's changes never reach the kept copy.
  writeFileSync(join(c, 'vendor', 'acme', 'lib.php'), 'changed by the task');
  expect(readFileSync(join(copies()[0]!, 'acme', 'lib.php'), 'utf8')).toBe('one');
});

it('copies again when any package file changed, and drops the outdated copy', async () => {
  await cloneDependency(repo, worktree('a'), 'vendor');
  const [old] = copies();
  writeFileSync(join(repo, 'vendor', 'acme', 'lib.php'), 'two');
  utimesSync(join(repo, 'vendor', 'acme', 'lib.php'), new Date(), new Date(Date.now() + 5_000));
  const b = worktree('b');
  await cloneDependency(repo, b, 'vendor');
  expect(placed(b)).toBe('two');
  expect(copies()).toHaveLength(1);
  expect(copies()[0]).not.toBe(old);
});

it('does not copy again for a tool cache, and clears what a stopped copy left', async () => {
  await cloneDependency(repo, worktree('a'), 'vendor');
  const [kept] = copies();
  mkdirSync(join(repo, 'vendor', '.cache'));
  writeFileSync(join(repo, 'vendor', '.cache', 'x'), 'x');
  await cloneDependency(repo, worktree('b'), 'vendor');
  expect(copies()).toEqual([kept]);

  mkdirSync(`${kept}.part-dead`);
  writeFileSync(join(repo, 'vendor', 'acme', 'more.php'), 'more');
  await cloneDependency(repo, worktree('c'), 'vendor');
  expect(copies()).toHaveLength(1);
  expect(copies()[0]).not.toContain('.part-');
});

it('places packages straight from the project when a local copy cannot be kept', async () => {
  writeFileSync(store, 'a file where the store should be');
  const a = worktree('a');
  await cloneDependency(repo, a, 'vendor');
  expect(placed(a)).toBe('one');
});

it('keeps no copy when the packages are on the same volume', async () => {
  useLocalPackages(store);
  const a = worktree('a');
  await cloneDependency(repo, a, 'vendor');
  expect(placed(a)).toBe('one');
  expect(existsSync(store)).toBe(false);
});
