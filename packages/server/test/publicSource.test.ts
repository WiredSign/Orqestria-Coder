import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { preparePublicSource } from '../../../scripts/publicSource.ts';

let root: string;
let remote: string;
let work: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (dir: string, files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
};
/** A release's source archive, packed as scripts/correspondingSource.ts does. */
function archive(version: string, files: Record<string, string>): string {
  const top = `Orqestria-${version}`;
  write(join(root, 'pack', version, top), files);
  const target = join(root, `${top}-source.tar.gz`);
  execFileSync('tar', ['-czf', target, '-C', join(root, 'pack', version), top]);
  return target;
}
function commitPublic(files: Record<string, string>, tag?: string): void {
  write(work, files);
  git(work, 'add', '-A', '-f');
  git(work, 'commit', '-qm', 'public change');
  if (tag) git(work, 'tag', tag);
  git(work, 'push', '-q', 'origin', 'HEAD:main', '--tags');
}
const show = (path: string, ref = 'main') => git(remote, 'show', `${ref}:${path}`);
const first = { 'README.md': 'one\n', 'src/a.ts': 'a1\n', 'src/old.ts': 'old\n', '.gitignore': 'dist\n' };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orqestria-public-source-'));
  remote = join(root, 'remote.git');
  work = join(root, 'work');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'init', '-q', '-b', 'main', work);
  git(work, 'remote', 'add', 'origin', remote);
  commitPublic(first, 'v0.5.1');
});
const prepare = (version: string, next: string) =>
  preparePublicSource({ version, archive: next, remote, previousArchive: async (previous) => archive(previous, first) });

describe('the public repository after a release', () => {
  it('gets one commit and the tag, and keeps what was changed or added there', async () => {
    // Merged there before the last release was tagged too, yet never part of an archive.
    commitPublic({ 'README.md': 'one, improved there\n', 'CONTRIBUTING.md': 'guide\n' });
    const push = await prepare('0.5.2', archive('0.5.2', { 'README.md': 'one\n', 'src/a.ts': 'a2\n', '.gitignore': 'dist\n', 'dist/kept.txt': 'x\n' }));
    expect(show('src/a.ts')).toBe('a1');
    push!();
    expect(show('src/a.ts')).toBe('a2');
    expect(show('dist/kept.txt')).toBe('x');
    expect(show('README.md')).toBe('one, improved there');
    expect(show('CONTRIBUTING.md')).toBe('guide');
    expect(() => show('src/old.ts')).toThrow();
    expect(git(remote, 'rev-parse', 'v0.5.2')).toBe(git(remote, 'rev-parse', 'main'));
    expect(git(remote, 'rev-list', '--count', 'main')).toBe('3');
    expect(git(remote, 'log', '-1', '--format=%an <%ae> %s', 'main')).toBe('Orqestria <noreply@orqestria.com> Orqestria 0.5.2');
  });

  it('compares with the last released archive, not with the tag, so an outside change survives the release after', async () => {
    commitPublic({ 'src/outside.ts': 'contributed\n' }, 'v0.5.2');
    const push = await prepare('0.5.3', archive('0.5.3', { ...first, 'src/a.ts': 'a3\n' }));
    push!();
    expect(show('src/outside.ts')).toBe('contributed');
    expect(show('src/a.ts')).toBe('a3');
  });

  it('stops on a conflict and changes nothing there', async () => {
    commitPublic({ 'src/a.ts': 'theirs\n' });
    const before = git(remote, 'rev-parse', 'main');
    await expect(prepare('0.5.2', archive('0.5.2', { ...first, 'src/a.ts': 'ours\n' }))).rejects.toThrow('src/a.ts');
    expect(git(remote, 'rev-parse', 'main')).toBe(before);
    expect(git(remote, 'tag')).toBe('v0.5.1');
  });

  it('has nothing to do when the tag is there, and refuses a branch that moved meanwhile', async () => {
    expect(await prepare('0.5.1', archive('0.5.1', first))).toBeNull();
    const push = await prepare('0.5.2', archive('0.5.2', { ...first, 'src/a.ts': 'a2\n' }));
    commitPublic({ 'src/b.ts': 'b\n' });
    expect(() => push!()).toThrow();
    expect(git(remote, 'tag')).toBe('v0.5.1');
  });
});
