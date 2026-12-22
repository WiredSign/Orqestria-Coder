import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { git, gitText } from '../../src/git.ts';
import { exportRevision, hasUncommittedChanges, resolveRevision } from '../../src/publish/source.ts';
import { cleanup, makeRepo, scratchDir } from '../helpers.ts';

let dir: string;
let repo: string;

beforeEach(async () => {
  dir = scratchDir();
  repo = await makeRepo(dir);
});

afterEach(() => {
  cleanup(dir);
});

async function commit(file: string, text: string, message: string): Promise<void> {
  writeFileSync(join(repo, file), text);
  await git(repo, ['add', file]);
  await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
}

async function refusal(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

describe('resolveRevision', () => {
  it('resolveRevision returns the tip with subject and tree hash', async () => {
    await commit('index.html', '<h1>Shop</h1>\n', 'Add the shop page');

    const revision = await resolveRevision(repo, 'main');

    expect(revision).toEqual({
      sha: await gitText(repo, ['rev-parse', 'HEAD']),
      subject: 'Add the shop page',
      date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      treeHash: await gitText(repo, ['rev-parse', 'HEAD^{tree}']),
    });
  });

  it('a given commit is resolved to its full sha, also when it is not the tip', async () => {
    const first = await gitText(repo, ['rev-parse', 'HEAD']);
    await commit('index.html', '<h1>Shop</h1>\n', 'Add the shop page');

    const revision = await resolveRevision(repo, 'main', first.slice(0, 12));

    expect(revision).toMatchObject({ sha: first, subject: 'init' });
  });

  it('a branch without a commit fails with no_commit', async () => {
    await git(repo, ['checkout', '-q', '--orphan', 'empty']);

    expect(await refusal(resolveRevision(repo, 'empty'))).toMatchObject({ code: 'conflict', details: { reason: 'no_commit' } });
  });

  it('a commit that is not in the repository is refused', async () => {
    expect(await refusal(resolveRevision(repo, 'main', 'f'.repeat(40)))).toMatchObject({ code: 'conflict', details: { reason: 'unknown_commit' } });
    // Not a commit name at all: it never reaches git as an option.
    expect(await refusal(resolveRevision(repo, 'main', '--output=/tmp/x'))).toMatchObject({ code: 'conflict', details: { reason: 'unknown_commit' } });
  });
});

describe('hasUncommittedChanges', () => {
  it('is false for a clean checkout and true for a changed or a new file', async () => {
    expect(await hasUncommittedChanges(repo)).toBe(false);

    writeFileSync(join(repo, 'README.md'), '# changed\n');
    expect(await hasUncommittedChanges(repo)).toBe(true);

    await git(repo, ['checkout', '--', 'README.md']);
    writeFileSync(join(repo, 'notes.txt'), 'not added yet\n');
    expect(await hasUncommittedChanges(repo)).toBe(true);
  });
});

describe('exportRevision', () => {
  it('exportRevision writes the committed files only', async () => {
    await commit('index.html', '<h1>Shop</h1>\n', 'Add the shop page');
    const { sha } = await resolveRevision(repo, 'main');
    writeFileSync(join(repo, 'secret.txt'), 'API_TOKEN=not-for-the-host\n');
    writeFileSync(join(repo, 'index.html'), '<h1>Unsaved edit</h1>\n');
    const out = join(dir, 'work', 'run-1', 'src');

    await exportRevision(repo, sha, out);

    expect(readdirSync(out).sort()).toEqual(['README.md', 'index.html']);
    expect(readFileSync(join(out, 'index.html'), 'utf8')).toBe('<h1>Shop</h1>\n');
    expect(existsSync(join(out, 'secret.txt'))).toBe(false);
    // The archive it was unpacked from is gone too.
    expect(readdirSync(join(dir, 'work', 'run-1'))).toEqual(['src']);
  });

  it('a second export into the same folder leaves nothing of the first behind', async () => {
    const first = (await resolveRevision(repo, 'main')).sha;
    await commit('old.txt', 'old\n', 'Add old');
    const withOld = (await resolveRevision(repo, 'main')).sha;
    const out = join(dir, 'export');

    await exportRevision(repo, withOld, out);
    expect(existsSync(join(out, 'old.txt'))).toBe(true);
    await exportRevision(repo, first, out);

    expect(readdirSync(out)).toEqual(['README.md']);
  });

  it('refuses a folder that holds the repository or sits inside it', async () => {
    const { sha } = await resolveRevision(repo, 'main');

    await expect(exportRevision(repo, sha, repo)).rejects.toThrow(/repository/);
    await expect(exportRevision(repo, sha, join(repo, 'dist'))).rejects.toThrow(/repository/);
    await expect(exportRevision(repo, sha, dir)).rejects.toThrow(/repository/);
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('# test repository\n');
  });
});

describe('exportRevision and committed links (Ruling 99, M6)', () => {
  it('drops a link that leads outside the export, so a commit that links to the token never uploads it; a link inside stays', async () => {
    const outside = join(dir, 'home', 'token');
    mkdirSync(join(dir, 'home'), { recursive: true });
    writeFileSync(outside, 'the API token\n');
    await commit('index.html', '<h1>Shop</h1>\n', 'the page');
    symlinkSync(outside, join(repo, 'token-link'));
    symlinkSync('../../../../etc/hosts', join(repo, 'up-link'));
    symlinkSync('index.html', join(repo, 'inner-link'));
    mkdirSync(join(repo, 'nested'));
    symlinkSync('../index.html', join(repo, 'nested', 'back-up'));
    symlinkSync(join(dir, 'home'), join(repo, 'folder-link'));
    await git(repo, ['add', '-A']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'links']);
    const out = join(dir, 'export');

    await exportRevision(repo, await gitText(repo, ['rev-parse', 'HEAD']), out);

    expect(readdirSync(out).sort()).toEqual(['README.md', 'index.html', 'inner-link', 'nested']);
    expect(lstatSync(join(out, 'inner-link')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(out, 'inner-link'), 'utf8')).toBe('<h1>Shop</h1>\n');
    expect(readdirSync(join(out, 'nested'))).toEqual(['back-up']);
    expect(existsSync(outside)).toBe(true);
  });
});
