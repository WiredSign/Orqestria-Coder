import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { git, gitText } from '../src/git.ts';
import { commitsSince, repoFacts, repoGlance } from '../src/hubRepo.ts';
import { cleanup, makeRepo, scratchDir } from './helpers.ts';

let dir: string;
let repo: string;

beforeEach(async () => {
  dir = scratchDir();
  repo = await makeRepo(dir);
});

afterEach(() => cleanup(dir));

const IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false'];

/** Writes the files, commits everything (an empty commit is fine) and returns the new commit's sha. */
async function commit(cwd: string, message: string, files: Record<string, string> = {}): Promise<string> {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), content);
  }
  await git(cwd, ['add', '-A']);
  await git(cwd, [...IDENTITY, 'commit', '-q', '--allow-empty', '-m', message]);
  return gitText(cwd, ['rev-parse', 'HEAD']);
}

describe('repoFacts', () => {
  it('a repository with only a README counts as empty', async () => {
    const first = await repoFacts(repo);
    expect(first).toMatchObject({ empty: true, headSha: await gitText(repo, ['rev-parse', 'HEAD']) });

    await commit(repo, 'Add the usual files', { '.github/workflows/ci.yml': 'name: ci\n', LICENSE: 'MIT\n', 'docs/intro.md': '# Intro\n' });
    expect((await repoFacts(repo)).empty).toBe(true);

    const head = await commit(repo, 'Add the first code', { 'src/index.ts': 'export {};\n' });
    expect(await repoFacts(repo)).toMatchObject({ empty: false, headSha: head });
  });

  it('counts dot-files, Markdown and licence texts as no code, whatever their case', async () => {
    await commit(repo, 'Housekeeping', { '.editorconfig': 'root = true\n', 'CHANGELOG.markdown': '# Changes\n', 'Licence.txt': 'MIT\n', COPYING: 'GPL\n', 'NOTES.MD': 'notes\n', 'a/.hidden/b.ts': 'export {};\n' });
    expect((await repoFacts(repo)).empty).toBe(true);
    await commit(repo, 'A script', { 'build.sh': 'echo hi\n' });
    expect((await repoFacts(repo)).empty).toBe(false);
  });

  it('a repository without commits is empty and has no head', async () => {
    const bare = join(dir, 'no-commits');
    mkdirSync(bare);
    await git(bare, ['init', '-q', '-b', 'main']);
    expect(await repoFacts(bare)).toEqual({ headSha: null, empty: true, recentCommits: [] });
  });

  it('lists the last 20 commit subjects, newest first', async () => {
    for (let i = 1; i <= 21; i++) await commit(repo, `change ${i}`);
    const { recentCommits } = await repoFacts(repo);
    expect(recentCommits).toHaveLength(20);
    expect(recentCommits[0]).toEqual({ date: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/), subject: 'change 21' });
    expect(recentCommits[19]?.subject).toBe('change 2');
  });

  it('a folder that is not a repository throws a git error', async () => {
    // Outside the scratch tree, which sits inside this repository and would be found by walking up.
    const plain = mkdtempSync(join(tmpdir(), 'orqestria-not-a-repo-'));
    try {
      await expect(repoFacts(plain)).rejects.toMatchObject({ code: 'git_error' });
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe('commitsSince', () => {
  it('counts commits since a sha', async () => {
    const base = await gitText(repo, ['rev-parse', 'HEAD']);
    expect(await commitsSince(repo, base)).toBe(0);
    for (const n of [1, 2, 3]) await commit(repo, `after ${n}`);
    expect(await commitsSince(repo, base)).toBe(3);
  });

  it('is Infinity for no sha, an unknown one or one that is not a commit id', async () => {
    expect(await commitsSince(repo, null)).toBe(Infinity);
    expect(await commitsSince(repo, '0123456789abcdef0123456789abcdef01234567')).toBe(Infinity);
    expect(await commitsSince(repo, '--all')).toBe(Infinity);
  });

  it('is Infinity in a repository without commits', async () => {
    const bare = join(dir, 'no-commits');
    mkdirSync(bare);
    await git(bare, ['init', '-q', '-b', 'main']);
    expect(await commitsSince(bare, '0123456789abcdef0123456789abcdef01234567')).toBe(Infinity);
  });
});

describe('repoGlance', () => {
  /** The lines of one section of the glance, from its heading to the blank line after it. */
  function section(glance: string, heading: string): string[] {
    const start = glance.indexOf(`${heading}\n`);
    expect(start, heading).toBeGreaterThanOrEqual(0);
    const body = glance.slice(start + heading.length + 1);
    const end = body.indexOf('\n\n');
    return (end === -1 ? body : body.slice(0, end)).split('\n');
  }

  it('starts with the head of the README, up to 4 000 characters', async () => {
    await commit(repo, 'A long README', { 'README.md': `# Mugs\n${'x'.repeat(5000)}` });
    const glance = await repoGlance(repo);
    expect(glance.startsWith('README.md (cut at 4000 characters):\n# Mugs\n')).toBe(true);
    expect(glance).toContain('x'.repeat(4000 - '# Mugs\n'.length));
    expect(glance).not.toContain('x'.repeat(4000 - '# Mugs\n'.length + 1));
  });

  it('takes a readme of another name, and leaves the section out without one', async () => {
    await commit(repo, 'Rename the README', { 'readme.txt': 'Plain text readme.\n' });
    await git(repo, ['rm', '-q', 'README.md']);
    await commit(repo, 'Drop the Markdown one');
    expect((await repoGlance(repo)).startsWith('readme.txt:\nPlain text readme.\n\n')).toBe(true);
    await git(repo, ['rm', '-q', 'readme.txt']);
    await commit(repo, 'No README at all', { 'src/index.ts': 'export {};\n' });
    const glance = await repoGlance(repo);
    expect(glance.toLowerCase()).not.toContain('readme');
    expect(glance.startsWith('Tracked files')).toBe(true);
  });

  it('reads what git keeps for the README, never a file a link points to', async () => {
    writeFileSync(join(dir, 'secret.txt'), 'SECRET outside the repository\n');
    rmSync(join(repo, 'README.md'));
    symlinkSync(join(dir, 'secret.txt'), join(repo, 'README.md'));
    await commit(repo, 'The README is a link');
    const glance = await repoGlance(repo);
    expect(glance).not.toContain('SECRET');
    // Not even where the link points.
    expect(glance).not.toContain(dir);
    expect(glance.startsWith('Tracked files')).toBe(true);
  });

  it('groups the tracked paths to two folder levels with a count each', async () => {
    await commit(repo, 'Code', {
      'package.json': '{}\n', 'src/index.ts': 'export {};\n', 'src/lib/a.ts': '', 'src/lib/b.ts': '', 'src/lib/deep/c.ts': '',
      'packages/server/package.json': '{}\n', 'packages/server/src/main.ts': '', 'packages/ui/index.ts': '',
    });
    writeFileSync(join(repo, 'untracked.ts'), '');
    expect(section(await repoGlance(repo), 'Tracked files, grouped to two folder levels:')).toEqual([
      'README.md', 'package.json', 'packages/server/ (2 files)', 'packages/ui/ (1 file)', 'src/ (1 file)', 'src/lib/ (3 files)',
    ]);
  });

  it('lists at most 120 lines of paths, keeping the folders with the most files', async () => {
    const files: Record<string, string> = { 'zz/a.ts': '', 'zz/b.ts': '', 'zz/c.ts': '' };
    for (let i = 1; i <= 130; i++) files[`d${String(i).padStart(3, '0')}/f.ts`] = '';
    await commit(repo, 'Many folders', files);
    const lines = section(await repoGlance(repo), 'Tracked files, grouped to two folder levels:');
    expect(lines).toHaveLength(120);
    expect(lines).toContain('zz/ (3 files)');
    expect(lines.at(-1)).toBe('… and 13 more folders or files');
  });

  it('cuts a path line at 200 characters and the whole glance at 8 000', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 60; i++) files[`${String(i).padStart(2, '0')}${'a'.repeat(150)}/${'b'.repeat(150)}/f.ts`] = '';
    await commit(repo, 'Long paths', files);
    const glance = await repoGlance(repo);
    expect(glance.length).toBeLessThanOrEqual(8000);
    const lines = section(glance, 'Tracked files, grouped to two folder levels:');
    expect(lines.length).toBeGreaterThan(10);
    for (const line of lines) expect(Array.from(line).length).toBeLessThanOrEqual(200);
    expect(lines[0]).toBe(`00${'a'.repeat(150)}/${'b'.repeat(150)}/`.slice(0, 200));
    // The glance ends on a whole line.
    expect(glance.endsWith(lines.at(-1)!)).toBe(true);
    expect(lines.at(-1)).toHaveLength(200);
  });

  it('names the package manifests it finds', async () => {
    await commit(repo, 'Manifests', {
      'package.json': '{}\n', 'packages/server/package.json': '{}\n', 'tools/go.mod': 'module tools\n', 'app/build.gradle.kts': '', 'api/requirements.txt': '', 'Gemfile': '', 'src/notes.json': '{}\n',
    });
    expect(section(await repoGlance(repo), 'Package manifests:')).toEqual([
      'Gemfile', 'package.json', 'api/requirements.txt', 'app/build.gradle.kts', 'tools/go.mod', 'packages/server/package.json',
    ]);
    await git(repo, ['rm', '-q', '-r', 'package.json', 'packages', 'tools', 'app', 'api', 'Gemfile']);
    await commit(repo, 'No manifests');
    expect(await repoGlance(repo)).not.toContain('Package manifests:');
  });
});
