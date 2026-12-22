import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DomainError } from '../src/errors.ts';
import { git, gitText } from '../src/git.ts';
import {
  commitFilePatch,
  commitFiles,
  existingCommits,
  independentTips,
  isCommit,
  parseFolderStatus,
  parseLog,
  readLog,
  readRefs,
  readTips,
  workingFilePatch,
} from '../src/gitLog.ts';
import { cleanup, makeRepo, plainGit, scratchDir } from './helpers.ts';

let dir: string;
let repo: string;

beforeEach(async () => {
  dir = scratchDir();
  repo = await makeRepo(dir);
});

afterEach(() => cleanup(dir));

const IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false'];

/** Runs git with a fixed identity and no signing, so fixture commits do not depend on the machine's config. */
const gitAs = (cwd: string, args: string[]) => git(cwd, [...IDENTITY, ...args]);

/** Writes the files, commits everything (empty commits allowed) and returns the new commit's sha. */
async function commit(cwd: string, message: string, files: Record<string, string> = {}): Promise<string> {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), content);
  }
  await git(cwd, ['add', '-A']);
  await gitAs(cwd, ['commit', '-q', '--allow-empty', '-m', message]);
  return gitText(cwd, ['rev-parse', 'HEAD']);
}

/** One `git log` record in the format readLog asks for. */
function record(fields: { sha: string; parents?: string[]; author?: string; email?: string; date?: string; subject: string; body?: string }): string {
  const { sha, parents = [], author = 'Ada', email = 'ada@example.com', date = '2026-10-19T10:00:00+02:00', subject, body = '' } = fields;
  return `\x1e${[sha, parents.join(' '), author, email, date, subject, body].join('\x1f')}\n`;
}

describe('parseLog', () => {
  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);
  const c = 'c'.repeat(40);

  it('reads parents, trailers of both prefixes and co-authors', () => {
    const text = [
      record({
        sha: a,
        parents: [b, c],
        author: 'Gábor',
        email: 'gabor@example.com',
        subject: 'Merge the login work',
        body: 'Orqestria-Work-Item: wi-1\nOrqestria-Actor: Leo\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\n',
      }),
      record({ sha: b, parents: [c], subject: 'Old trailers', body: 'CodersAI-Work-Item: wi-2\nCodersAI-Actor: Mira\n' }),
      record({ sha: c, subject: 'Root commit' }),
    ].join('');

    const [merge, old, root] = parseLog(text);
    expect(merge).toEqual({
      sha: a,
      parents: [b, c],
      refs: [],
      author: 'Gábor',
      authorEmail: 'gabor@example.com',
      date: '2026-10-19T10:00:00+02:00',
      subject: 'Merge the login work',
      workItemId: 'wi-1',
      actor: 'Leo',
      coAuthors: ['Claude Opus 5.5'],
    });
    expect(old).toMatchObject({ sha: b, parents: [c], workItemId: 'wi-2', actor: 'Mira', coAuthors: [] });
    expect(root).toMatchObject({ sha: c, parents: [], workItemId: null, actor: null, coAuthors: [] });
  });

  it('reads several co-authors, with or without an email, in any letter case', () => {
    const body = 'Why\n\nco-authored-by: Ada Lovelace <ada@example.com>\nCo-Authored-By: Grace\r\nCo-authored-by: Linus T <l@example.com>\n';
    const [only] = parseLog(record({ sha: a, subject: 'x', body }));
    expect(only?.coAuthors).toEqual(['Ada Lovelace', 'Grace', 'Linus T']);
  });

  it('keeps a body that contains the field separator and ignores empty input', () => {
    const [only] = parseLog(record({ sha: a, subject: 'x', body: 'one\x1ftwo\nOrqestria-Work-Item: wi-9' }));
    expect(only?.workItemId).toBe('wi-9');
    expect(parseLog('')).toEqual([]);
  });
});

describe('readLog', () => {
  it('pages with hasMore', async () => {
    for (const n of [2, 3, 4, 5]) await commit(repo, `commit ${n}`);
    const tips = await readTips(repo, []);

    const first = await readLog(repo, tips, { limit: 2, skip: 0 });
    expect(first.commits.map((c) => c.subject)).toEqual(['commit 5', 'commit 4']);
    expect(first.hasMore).toBe(true);

    const exact = await readLog(repo, tips, { limit: 2, skip: 3 });
    expect(exact.commits.map((c) => c.subject)).toEqual(['commit 2', 'init']);
    expect(exact.hasMore).toBe(false);

    const last = await readLog(repo, tips, { limit: 2, skip: 4 });
    expect(last.commits.map((c) => c.subject)).toEqual(['init']);
    expect(last.hasMore).toBe(false);

    const none = await readLog(repo, tips, { limit: 2, skip: 5 });
    expect(none).toEqual({ commits: [], hasMore: false });
  });

  it('lists children before parents across a --no-ff merge', async () => {
    await git(repo, ['checkout', '-q', '-b', 'feature']);
    await commit(repo, 'feature one');
    await commit(repo, 'feature two');
    await git(repo, ['checkout', '-q', 'main']);
    await commit(repo, 'main one');
    await gitAs(repo, ['merge', '--no-ff', '-q', 'feature', '-m', 'Merge feature']);

    const { commits } = await readLog(repo, await readTips(repo, []), { limit: 50, skip: 0 });
    expect(commits.map((c) => c.subject).sort()).toEqual(['Merge feature', 'feature one', 'feature two', 'init', 'main one']);
    const position = new Map(commits.map((c, i) => [c.sha, i]));
    for (const c of commits) {
      for (const parent of c.parents) expect(position.get(parent)!).toBeGreaterThan(position.get(c.sha)!);
    }
    const merge = commits.find((c) => c.subject === 'Merge feature')!;
    expect(merge.parents).toHaveLength(2);
    expect(commits[0]).toBe(merge);
  });

  it('reads trailers, co-authors and the author date from real commits', async () => {
    await commit(repo, 'Teach the agent\n\nOrqestria-Work-Item: wi-7\nOrqestria-Actor: Leo\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>');
    const { commits } = await readLog(repo, await readTips(repo, []), { limit: 10, skip: 0 });
    expect(commits[0]).toMatchObject({
      subject: 'Teach the agent',
      author: 'test',
      authorEmail: 'test@localhost',
      workItemId: 'wi-7',
      actor: 'Leo',
      coAuthors: ['Claude Opus 5.5'],
    });
    expect(commits[0]?.date).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/);
    expect(commits[1]).toMatchObject({ subject: 'init', workItemId: null, actor: null });
  });

  it('reads the trailers only: a long body does not cut a page, and a mention in the text is no trailer', async () => {
    const body = `${'A long explanation. '.repeat(6000)}\n\nIt mentions Orqestria-Work-Item: not-this-one in passing.`;
    await commit(repo, `Explain everything\n\n${body}\n\nOrqestria-Work-Item: wi-3\nOrqestria-Actor: Leo\nCo-Authored-By: Claude <noreply@anthropic.com>`);
    await commit(repo, 'Mention it\n\nThis is about Orqestria-Work-Item: wi-4 but names no development.');
    const { commits, hasMore } = await readLog(repo, await readTips(repo, []), { limit: 10, skip: 0, maxBytes: 64 * 1024 });
    expect(commits.map((c) => [c.subject, c.workItemId, c.actor, c.coAuthors])).toEqual([
      ['Mention it', null, null, []],
      ['Explain everything', 'wi-3', 'Leo', ['Claude']],
      ['init', null, null, []],
    ]);
    expect(hasMore).toBe(false);
  });

  it('ends a page early, with more to load, when git printed more than the bound', async () => {
    const init = await gitText(repo, ['rev-parse', 'HEAD']);
    const tree = await gitText(repo, ['rev-parse', 'HEAD^{tree}']);
    const subject = 'x'.repeat(1000);
    const tips: string[] = [];
    for (let batch = 0; batch < 4; batch++) {
      tips.push(...await Promise.all(Array.from({ length: 25 }, (_, i) => gitText(repo, [...IDENTITY, 'commit-tree', tree, '-p', init, '-m', `${batch * 25 + i} ${subject}`]))));
    }
    const whole = await readLog(repo, tips, { limit: 200, skip: 0 });
    expect(whole).toMatchObject({ hasMore: false, commits: { length: 101 } });

    const cut = await readLog(repo, tips, { limit: 200, skip: 0, maxBytes: 20_000 });
    expect(cut.hasMore).toBe(true);
    expect(cut.commits.length).toBeGreaterThan(0);
    expect(cut.commits.length).toBeLessThan(101);
    // Every commit on the page is whole: its subject, and its parent.
    expect(cut.commits).toEqual(whole.commits.slice(0, cut.commits.length));
  });

  it('names the local branches that point at each commit', async () => {
    const tip = await commit(repo, 'second');
    await git(repo, ['branch', 'feature']);
    const { commits } = await readLog(repo, await readTips(repo, []), { limit: 10, skip: 0 });
    expect(commits.find((c) => c.sha === tip)?.refs).toEqual(['feature', 'main']);
    expect(commits.find((c) => c.subject === 'init')?.refs).toEqual([]);
  });

  it('returns nothing, and does not call git, when there are no tips', async () => {
    expect(await readLog(join(dir, 'does-not-exist'), [], { limit: 10, skip: 0 })).toEqual({ commits: [], hasMore: false });
  });

  it('refuses a tip that is not a commit id, so it can never act as an option', async () => {
    await expect(readLog(repo, ['--output=/tmp/x'], { limit: 10, skip: 0 })).rejects.toBeInstanceOf(DomainError);
  });
});

describe('readTips', () => {
  it('lists each branch tip once, then the extra heads, without duplicates', async () => {
    const first = await gitText(repo, ['rev-parse', 'HEAD']);
    await git(repo, ['branch', 'same-as-main']);
    await git(repo, ['checkout', '-q', '-b', 'other']);
    const second = await commit(repo, 'other work');
    await git(repo, ['checkout', '-q', 'main']);

    const tips = await readTips(repo, []);
    expect(tips).toHaveLength(2);
    expect(new Set(tips)).toEqual(new Set([first, second]));

    const extra = 'f'.repeat(40);
    expect(await readTips(repo, [extra, first, extra])).toEqual([...tips, extra]);
  });

  it('includes a worktree HEAD that no branch points to', async () => {
    const wt = join(dir, 'detached');
    await git(repo, ['worktree', 'add', '-q', '--detach', wt]);
    const head = await commit(wt, 'work in a detached worktree');

    expect(await readTips(repo, [])).not.toContain(head);
    const tips = await readTips(repo, [head]);
    expect(tips).toContain(head);
    expect((await readLog(repo, tips, { limit: 10, skip: 0 })).commits.map((c) => c.subject)).toEqual(['work in a detached worktree', 'init']);
    expect((await readLog(repo, await readTips(repo, []), { limit: 10, skip: 0 })).commits.map((c) => c.subject)).toEqual(['init']);
  });
});

describe('independentTips', () => {
  it('keeps only the tips no other tip reaches', async () => {
    const root = await gitText(repo, ['rev-parse', 'HEAD']);
    await git(repo, ['checkout', '-q', '-b', 'side']);
    const side = await commit(repo, 'side work');
    await git(repo, ['checkout', '-q', 'main']);
    const main = await commit(repo, 'main work');
    expect(new Set(await independentTips(repo, [root, side, main, side]))).toEqual(new Set([side, main]));
    expect(await independentTips(repo, [])).toEqual([]);
    await expect(independentTips(repo, ['--all'])).rejects.toBeInstanceOf(DomainError);
  });
});

describe('existingCommits', () => {
  it('returns the full shas of the ids that name a commit, in order, and leaves out the rest', async () => {
    const root = await gitText(repo, ['rev-parse', 'HEAD']);
    const second = await commit(repo, 'second');
    const blob = await gitText(repo, ['rev-parse', 'HEAD:README.md']);
    expect(await existingCommits(repo, [second, 'f'.repeat(40), blob, root.slice(0, 7), 'fffffff'])).toEqual([second, root]);
    expect(await existingCommits(repo, [])).toEqual([]);
    await expect(existingCommits(repo, ['HEAD'])).rejects.toBeInstanceOf(DomainError);
  });
});

describe('readRefs', () => {
  it('maps a sha to its local branch names, and ignores a tag with the same name', async () => {
    const head = await gitText(repo, ['rev-parse', 'HEAD']);
    await git(repo, ['branch', 'feature/login']);
    await git(repo, ['tag', 'main']);
    const second = await commit(repo, 'second');
    const refs = await readRefs(repo);
    expect(refs.get(head)).toEqual(['feature/login']);
    expect(refs.get(second)).toEqual(['main']);
    expect(refs.size).toBe(2);
  });
});

describe('parseFolderStatus', () => {
  const sha = 'a'.repeat(40);
  const modes = `100644 100644 100644 ${sha} ${sha}`;
  /** `git status --porcelain=v2 --branch -z` output: the headers, then the records, each NUL-terminated. */
  const v2 = (...records: string[]) => records.map((r) => `${r}\0`).join('');

  it('reads HEAD and the branch, and each entry with the two letters of porcelain v1, keeping the rename source', () => {
    const text = v2(
      `# branch.oid ${sha}`, '# branch.head main', '# branch.upstream origin/main', '# branch.ab +1 -0',
      `2 R. N... ${modes} R100 new.md`, 'old.md',
      `1 .M N... ${modes} src/a b.ts`,
      `1 A. N... 000000 100644 100644 ${'0'.repeat(40)} ${sha} b.ts`,
      `1 .D N... ${modes} gone.ts`,
      `2 C. N... ${modes} C75 copy.md`, 'orig.md',
      `2 .R N... ${modes} R100 moved.md`, 'was.md',
      `1 .M S.M. 160000 160000 160000 ${sha} ${sha} lib`,
      `u UU N... 100644 100644 100644 100644 ${sha} ${sha} ${sha} both.ts`,
      '? a b.md',
      '? nested/',
      '! ignored.log',
    );
    expect(parseFolderStatus(text)).toEqual({
      head: sha,
      branch: 'main',
      files: [
        { status: 'R ', path: 'new.md', from: 'old.md' },
        { status: ' M', path: 'src/a b.ts' },
        { status: 'A ', path: 'b.ts' },
        { status: ' D', path: 'gone.ts' },
        { status: 'C ', path: 'copy.md', from: 'orig.md' },
        { status: ' R', path: 'moved.md', from: 'was.md' },
        { status: ' M', path: 'lib' },
        { status: 'UU', path: 'both.ts' },
        { status: '??', path: 'a b.md' },
        { status: '??', path: 'nested/' },
      ],
    });
  });

  it('leaves out a last entry that was cut short', () => {
    expect(parseFolderStatus(`${v2('# branch.head main', '? a.txt')}? src/gen`)).toEqual({ head: null, branch: 'main', files: [{ status: '??', path: 'a.txt' }] });
    expect(parseFolderStatus(v2('? a.txt', `2 R. N... ${modes} R100 new.md`))).toEqual({ head: null, branch: null, files: [{ status: '??', path: 'a.txt' }] });
    expect(parseFolderStatus(`${v2('? a.txt', `2 R. N... ${modes} R100 new.md`)}ol`)).toEqual({ head: null, branch: null, files: [{ status: '??', path: 'a.txt' }] });
  });

  it('reads no HEAD before the first commit, no branch when detached, and an empty status', () => {
    expect(parseFolderStatus(v2('# branch.oid (initial)', '# branch.head main'))).toEqual({ head: null, branch: 'main', files: [] });
    expect(parseFolderStatus(v2(`# branch.oid ${sha}`, '# branch.head (detached)'))).toEqual({ head: sha, branch: null, files: [] });
    expect(parseFolderStatus('')).toEqual({ head: null, branch: null, files: [] });
  });

  it('agrees with what git prints, and names the branch even where a tag has its name', async () => {
    await git(repo, ['tag', 'main']);
    await git(repo, ['mv', 'README.md', 'docs.md']);
    writeFileSync(join(repo, 'new file.txt'), 'x');
    const raw = (await git(repo, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'])).stdout;
    expect(parseFolderStatus(raw)).toEqual({
      head: await gitText(repo, ['rev-parse', 'HEAD']),
      branch: 'main',
      files: [{ status: 'R ', path: 'docs.md', from: 'README.md' }, { status: '??', path: 'new file.txt' }],
    });
  });
});

describe('commitFiles', () => {
  it('lists the files of the first commit as added', async () => {
    const root = await gitText(repo, ['rev-parse', 'HEAD']);
    expect(await commitFiles(repo, root)).toEqual([{ status: 'A', path: 'README.md' }]);
  });

  it('lists adds, modifications, deletions and renames with the old path', async () => {
    await commit(repo, 'base', { 'keep.txt': 'one\n', 'drop.txt': 'bye\n', 'old name.txt': 'some content that stays the same\nwith a second line\n' });
    await git(repo, ['rm', '-q', 'drop.txt']);
    await git(repo, ['mv', 'old name.txt', 'new name.txt']);
    const sha = await commit(repo, 'change things', { 'keep.txt': 'one\ntwo\n', 'added.txt': 'new\n' });

    const files = await commitFiles(repo, sha);
    expect(files).toHaveLength(4);
    expect(files).toEqual(
      expect.arrayContaining([
        { status: 'A', path: 'added.txt' },
        { status: 'M', path: 'keep.txt' },
        { status: 'D', path: 'drop.txt' },
        { status: 'R', path: 'new name.txt', from: 'old name.txt' },
      ]),
    );
  });

  it('of a merge lists changes against the first parent', async () => {
    await git(repo, ['checkout', '-q', '-b', 'feature']);
    await commit(repo, 'feature work', { 'feature.txt': 'from the feature\n' });
    await git(repo, ['checkout', '-q', 'main']);
    await commit(repo, 'main work', { 'main.txt': 'from main\n' });
    await gitAs(repo, ['merge', '--no-ff', '-q', 'feature', '-m', 'Merge feature']);
    const merge = await gitText(repo, ['rev-parse', 'HEAD']);

    expect(await commitFiles(repo, merge)).toEqual([{ status: 'A', path: 'feature.txt' }]);
  });

  it('is empty for a commit that changes nothing', async () => {
    expect(await commitFiles(repo, await commit(repo, 'nothing'))).toEqual([]);
  });

  it('refuses a value that is not a commit id', async () => {
    await expect(commitFiles(repo, '--output=x')).rejects.toBeInstanceOf(DomainError);
  });
});

describe('commitFilePatch', () => {
  it('returns the patch of one file only', async () => {
    const sha = await commit(repo, 'two files', { 'a.txt': 'alpha\n', 'b.txt': 'beta\n' });
    const { patch, truncated } = await commitFilePatch(repo, sha, 'a.txt');
    expect(truncated).toBe(false);
    expect(patch).toContain('+++ b/a.txt');
    expect(patch).toContain('+alpha');
    expect(patch).not.toContain('b.txt');
  });

  it('truncates a large patch to 512 KiB and says so', async () => {
    const sha = await commit(repo, 'big file', { 'big.txt': `${'y'.repeat(79)}\n`.repeat(8000) }); // 640000 bytes
    const { patch, truncated } = await commitFilePatch(repo, sha, 'big.txt');
    expect(truncated).toBe(true);
    expect(Buffer.byteLength(patch)).toBeLessThanOrEqual(512 * 1024);
    expect(Buffer.byteLength(patch)).toBeGreaterThan(500 * 1024);
  });

  it('never cuts a multi-byte character in half', async () => {
    const sha = await commit(repo, 'accents', { 'hu.txt': `${'árvíztűrő tükörfúrógép '.repeat(40)}\n` });
    const whole = await commitFilePatch(repo, sha, 'hu.txt', 1_000_000);
    expect(whole.truncated).toBe(false);
    for (let maxBytes = 300; maxBytes < 312; maxBytes++) {
      const cut = await commitFilePatch(repo, sha, 'hu.txt', maxBytes);
      expect(cut.truncated).toBe(true);
      expect(Buffer.byteLength(cut.patch)).toBeLessThanOrEqual(maxBytes);
      expect(cut.patch).not.toContain('�');
      expect(whole.patch.startsWith(cut.patch)).toBe(true);
    }
  });

  it('reads a path with spaces and with a leading dash as a path, not an option', async () => {
    const sha = await commit(repo, 'odd names', { 'a b.txt': 'spaced\n', '--stat': 'dashed\n' });
    expect((await commitFilePatch(repo, sha, 'a b.txt')).patch).toContain('+spaced');
    expect((await commitFilePatch(repo, sha, '--stat')).patch).toContain('+dashed');
  });

  it('reads a path with glob characters literally', async () => {
    const sha = await commit(repo, 'route files', { 'app/[id].tsx': 'bracketed\n', 'app/d.tsx': 'plain\n' });
    const { patch } = await commitFilePatch(repo, sha, 'app/[id].tsx');
    expect(patch).toContain('+bracketed');
    expect(patch).not.toContain('+plain');
  });

  it('shows a renamed file as a rename when given its old path', async () => {
    await commit(repo, 'base', { 'old name.txt': 'some content that stays the same\nwith a second line\n' });
    await git(repo, ['mv', 'old name.txt', 'new name.txt']);
    const sha = await commit(repo, 'rename');
    const [renamed] = await commitFiles(repo, sha);
    const { patch } = await commitFilePatch(repo, sha, renamed!.path, undefined, renamed!.from);
    expect(patch).toContain('rename from old name.txt');
    expect(patch).toContain('rename to new name.txt');
    expect(patch).not.toContain('+some content');
  });

  it('never runs a textconv filter from the repository config', async () => {
    writeFileSync(join(repo, '.git', 'info', 'attributes'), '*.txt diff=shout\n');
    await git(repo, ['config', 'diff.shout.textconv', 'tr a-z A-Z <']);
    const sha = await commit(repo, 'quiet text', { 'a.txt': 'alpha\n' });
    const { patch } = await commitFilePatch(repo, sha, 'a.txt');
    expect(patch).toContain('+alpha');
    expect(patch).not.toContain('ALPHA');
  });

  it('refuses a value that is not a commit id', async () => {
    await expect(commitFilePatch(repo, '--output=x', 'a.txt')).rejects.toBeInstanceOf(DomainError);
  });
});

describe('workingFilePatch', () => {
  const status = async (cwd: string) => parseFolderStatus((await git(cwd, ['status', '--porcelain=v2', '-z', '--untracked-files=all'])).stdout).files;
  /** A folder in no repository, inside one whose config would show in a diff made there (longer object ids). */
  let host: string;
  let noRepoDir: string;
  beforeEach(async () => {
    host = join(dir, 'host');
    noRepoDir = join(host, 'no-repo');
    mkdirSync(noRepoDir, { recursive: true });
    await git(host, ['init', '-q']);
    await git(host, ['config', 'core.abbrev', '12']);
  });

  it('diffs an untracked file from a folder in no repository, named as git names it in the folder', async () => {
    // The ceiling is what keeps git from finding the repository around that folder.
    expect((await git(noRepoDir, ['rev-parse', '--git-dir'], { allowFailure: true })).exitCode).toBe(0);
    expect((await git(noRepoDir, ['rev-parse', '--git-dir'], { allowFailure: true, env: { GIT_CEILING_DIRECTORIES: host } })).exitCode).not.toBe(0);
    const odd = await makeRepo(dir, 'ügyfél repó');
    for (const [cwd, path] of [[repo, 'notes.txt'], [odd, 'a b.txt'], [odd, 'új jegyzet.md'], [odd, 'tab\tand "quote".txt'], [odd, 'bin.png']] as const) {
      writeFileSync(join(cwd, path), path === 'bin.png' ? Buffer.from([0x89, 0x50, 0, 0, 1]) : 'first line\n');
      const asGitPrintsIt = plainGit(cwd, ['diff', '--no-index', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--', '/dev/null', path]).stdout;
      expect(asGitPrintsIt, path).toMatch(path === 'bin.png' ? /Binary files/ : /\+first line/);
      expect(await workingFilePatch(cwd, { status: '??', path }, { noRepoDir }), path).toEqual({ patch: asGitPrintsIt, truncated: false });
    }
  });

  it('shows an untracked file as added, a modified one against HEAD, and a staged rename as a rename', async () => {
    await commit(repo, 'base', { 'app/[id].tsx': 'bracketed\n', 'app/d.tsx': 'plain\n', 'old name.txt': 'some content that stays the same\nwith a second line\n' });
    writeFileSync(join(repo, 'notes.txt'), 'first line\nsecond line\n');
    writeFileSync(join(repo, 'app/[id].tsx'), 'bracketed, edited\n');
    writeFileSync(join(repo, 'app/d.tsx'), 'plain, edited\n');
    await git(repo, ['mv', 'old name.txt', 'new name.txt']);
    const changes = await status(repo);
    const find = (path: string) => changes.find((c) => c.path === path)!;

    const untracked = await workingFilePatch(repo, find('notes.txt'), { noRepoDir });
    expect(untracked).toEqual({ patch: expect.stringContaining('+first line\n+second line'), truncated: false });
    const edited = (await workingFilePatch(repo, find('app/[id].tsx'), { noRepoDir })).patch;
    expect(edited).toContain('-bracketed\n+bracketed, edited');
    expect(edited).not.toContain('plain');
    const renamed = (await workingFilePatch(repo, find('new name.txt'), { noRepoDir })).patch;
    expect(renamed).toContain('rename from old name.txt');
    expect(renamed).not.toContain('+some content');
  });

  it('cuts a large untracked file to the bound', async () => {
    writeFileSync(join(repo, 'big.txt'), `${'y'.repeat(79)}\n`.repeat(8000));
    const { patch, truncated } = await workingFilePatch(repo, { status: '??', path: 'big.txt' }, { noRepoDir });
    expect(truncated).toBe(true);
    expect(Buffer.byteLength(patch)).toBeLessThanOrEqual(512 * 1024);
  });
});

describe('isCommit', () => {
  it('rejects non-hex and unknown shas', async () => {
    const full = await gitText(repo, ['rev-parse', 'HEAD']);
    const blob = await gitText(repo, ['rev-parse', 'HEAD:README.md']);
    expect(await isCommit(repo, full)).toBe(true);
    expect(await isCommit(repo, full.slice(0, 7))).toBe(true);
    for (const bad of ['', 'HEAD', 'main', '--help', 'zzzzzzz', full.slice(0, 6), `${full}0`, full.toUpperCase(), '0'.repeat(40), blob]) {
      expect(await isCommit(repo, bad), bad).toBe(false);
    }
  });
});
