/**
 * Workspace preparation (launch/workspace.ts): what Orqestria writes into a task's worktree before
 * it starts the project (the `.env`, the dependency folders), how it keeps `git status` clean and
 * how it takes back only what it placed. Real repositories and real worktrees; the person's main
 * checkout must come out exactly as it went in.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verbatim } from '@orqestria/i18n';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { git } from '../src/git.ts';
import {
  LaunchError,
  cloneDependency,
  dependencyState,
  enforceClean,
  fileHash,
  isIgnored,
  parseDotenv,
  resolveDotenv,
  removePlaced,
  renderDotenv,
  snapshot,
  writeTaskEnv,
} from '../src/launch/workspace.ts';
import { cleanup, makeRepo, scratchDir } from './helpers.ts';

const MAIN_ENV = 'APP_URL=http://localhost\nDB_PASSWORD=secret\n# c\n';
const COMMIT = ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false'];

let dir: string;
let repo: string;
let wt: string;

beforeEach(async () => {
  dir = scratchDir();
  repo = await makeRepo(dir);
  writeFileSync(join(repo, '.gitignore'), '.env\nnode_modules/\nvendor/\n');
  await git(repo, ['add', '.gitignore']);
  await git(repo, [...COMMIT, 'commit', '-q', '-m', 'ignore']);
  writeFileSync(join(repo, '.env'), MAIN_ENV);
  mkdirSync(join(repo, 'node_modules/pkg'), { recursive: true });
  writeFileSync(join(repo, 'node_modules/pkg/index.js'), 'module.exports = 1;\n');
  mkdirSync(join(repo, 'vendor'), { recursive: true });
  writeFileSync(join(repo, 'vendor/a.txt'), 'vendor a\n');
  wt = join(dir, 'wt');
  await git(repo, ['worktree', 'add', '-q', wt, '-b', 'task/launch']);
});

afterEach(() => {
  cleanup(dir);
});

async function commitFile(path: string, content: string): Promise<void> {
  writeFileSync(join(wt, path), content);
  await git(wt, ['--literal-pathspecs', 'add', '--', path]);
  await git(wt, [...COMMIT, 'commit', '-q', '-m', `add ${path}`]);
}

describe('parseDotenv', () => {
  it('reads keys and values, skipping comments, blank lines and the export keyword', () => {
    const parsed = parseDotenv(['# comment', '', 'A=1', 'export B=two', 'C="quoted value"', "D='single'", 'E=', 'F=x # trailing', 'not a pair'].join('\n'));
    expect([...parsed]).toEqual([
      ['A', '1'],
      ['B', 'two'],
      ['C', 'quoted value'],
      ['D', 'single'],
      ['E', ''],
      ['F', 'x'],
    ]);
  });

  it('keeps a quoted value that runs over several lines as one value and the last duplicate wins', () => {
    const parsed = parseDotenv('KEY="line one\nOTHER=not a key\nline two"\nA=1\nA=2\n');
    expect(parsed.get('KEY')).toBe('line one\nOTHER=not a key\nline two');
    expect(parsed.has('OTHER')).toBe(false);
    expect(parsed.get('A')).toBe('2');
  });
});

describe('renderDotenv', () => {
  it('replaces existing keys in place, appends the rest and keeps comments', () => {
    expect(renderDotenv(MAIN_ENV, { APP_URL: 'http://localhost:4412', EXAMPLE_TOKEN: '' })).toBe(
      'APP_URL=http://localhost:4412\nDB_PASSWORD=secret\n# c\nEXAMPLE_TOKEN=\n',
    );
  });

  it('changes nothing else in the file', () => {
    const base = '# header\n\nexport KEEP = "a b"  \nA=1\n\n# tail\n';
    expect(renderDotenv(base, {})).toBe(base);
    expect(renderDotenv(base, { A: '2' })).toBe('# header\n\nexport KEEP = "a b"  \nA=2\n\n# tail\n');
  });

  it('replaces every copy of a duplicated key and keeps the export keyword', () => {
    expect(renderDotenv('export A=1\nB=x\nA=3\n', { A: 'z' })).toBe('export A=z\nB=x\nA=z\n');
  });

  it('replaces a value that runs over several lines as a whole', () => {
    expect(renderDotenv('KEY="one\ntwo"\nA=1\n', { KEY: 'x' })).toBe('KEY=x\nA=1\n');
  });

  it('quotes a value a dotenv reader would otherwise misread, so it cannot add a line', () => {
    const out = renderDotenv('', { A: 'two words', B: 'x # y', C: 'a\nINJECTED=1', D: 'say "hi"' });
    expect(out.split('\n')).toHaveLength(5); // four lines and the trailing newline
    expect([...parseDotenv(out)]).toEqual([
      ['A', 'two words'],
      ['B', 'x # y'],
      ['C', 'a\nINJECTED=1'],
      ['D', 'say "hi"'],
    ]);
  });

  it('keeps rendered values with dollars literal when double quoting is required', () => {
    const password = "can't-${UNDEFINED_TEST_SECRET}";
    expect(resolveDotenv(renderDotenv('', { DB_PASSWORD: password })).get('DB_PASSWORD')).toBe(password);
  });

  it('keeps CRLF line endings, starts a file that has none and ends with a newline when it appends', () => {
    expect(renderDotenv('A=1\r\nB=2\r\n', { A: '9', C: '3' })).toBe('A=9\r\nB=2\r\nC=3\r\n');
    expect(renderDotenv('', { A: '1' })).toBe('A=1\n');
    expect(renderDotenv('A=1', { B: '2' })).toBe('A=1\nB=2\n');
  });
});

describe('isIgnored', () => {
  it('asks git: an ignored path is true, a tracked or unknown one is false', async () => {
    expect(await isIgnored(wt, '.env')).toBe(true);
    expect(await isIgnored(wt, 'README.md')).toBe(false);
    expect(await isIgnored(wt, 'src/app.ts')).toBe(false);
  });

  it('does not call a tracked file ignored, even when a rule matches it', async () => {
    writeFileSync(join(wt, '.env'), 'TRACKED=1\n');
    await git(wt, ['add', '-f', '--', '.env']);
    expect(await isIgnored(wt, '.env')).toBe(false);
    const error = await writeTaskEnv({ cwd: wt, repoPath: repo, overrides: {} }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LaunchError);
    expect(readFileSync(join(wt, '.env'), 'utf8')).toBe('TRACKED=1\n');
  });
});

describe('writeTaskEnv', () => {
  it('writes the main .env with overrides into the worktree and never touches the main one', async () => {
    await writeTaskEnv({ cwd: wt, repoPath: repo, overrides: { APP_URL: 'http://localhost:4412', EXAMPLE_TOKEN: '' } });
    expect(readFileSync(join(wt, '.env'), 'utf8')).toBe('APP_URL=http://localhost:4412\nDB_PASSWORD=secret\n# c\nEXAMPLE_TOKEN=\n');
    expect(readFileSync(join(repo, '.env'), 'utf8')).toBe(MAIN_ENV);
    expect(readFileSync(join(repo, '.env'), 'utf8')).toContain('APP_URL=http://localhost\n');
    expect((await git(wt, ['status', '--porcelain'])).stdout).toBe('');
  });

  it('keeps the file private to the person', async () => {
    await writeTaskEnv({ cwd: wt, repoPath: repo, overrides: {} });
    expect(lstatSync(join(wt, '.env')).mode & 0o077).toBe(0);
  });

  it('refuses to write .env when git does not ignore it', async () => {
    writeFileSync(join(wt, '.gitignore'), 'node_modules/\n');
    const error = await writeTaskEnv({ cwd: wt, repoPath: repo, overrides: { A: '1' } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LaunchError);
    expect((error as LaunchError).fault).toBe('environment');
    expect((error as LaunchError).message).toContain('.gitignore');
    expect(existsSync(join(wt, '.env'))).toBe(false);
  });

  it('builds the task .env from the project template when the main repo has none', async () => {
    rmSync(join(repo, '.env'));
    writeFileSync(join(repo, '.env.example'), 'APP_KEY=\nAPP_URL=http://localhost\n');
    await writeTaskEnv({ cwd: wt, repoPath: repo, overrides: { APP_URL: 'http://localhost:4412' } });
    expect(readFileSync(join(wt, '.env'), 'utf8')).toBe('APP_KEY=\nAPP_URL=http://localhost:4412\n');
    expect(existsSync(join(repo, '.env'))).toBe(false);
  });

  it('builds the task .env from the task’s own template when the main repo has neither', async () => {
    // A project's first task: nothing is merged yet, so only the task folder can hold a template.
    rmSync(join(repo, '.env'));
    writeFileSync(join(wt, '.env.sample'), 'APP_URL=http://localhost\n');
    await writeTaskEnv({ cwd: wt, repoPath: repo, overrides: { APP_URL: 'http://localhost:4412' } });
    expect(readFileSync(join(wt, '.env'), 'utf8')).toBe('APP_URL=http://localhost:4412\n');
    expect(existsSync(join(repo, '.env'))).toBe(false);
  });

  it('writes the task’s values into its own .env when nothing else can be its source', async () => {
    rmSync(join(repo, '.env'));
    writeFileSync(join(wt, '.env'), 'APP_KEY=base64:own\nAPP_URL=http://localhost\n');
    await writeTaskEnv({ cwd: wt, repoPath: repo, overrides: { APP_URL: 'http://localhost:4412' } });
    expect(readFileSync(join(wt, '.env'), 'utf8')).toBe('APP_KEY=base64:own\nAPP_URL=http://localhost:4412\n');
    expect(existsSync(join(repo, '.env'))).toBe(false);
  });

  it('never reads a task template that is a link, which could lead outside the task folder', async () => {
    rmSync(join(repo, '.env'));
    const outside = join(repo, '..', 'outside-secret');
    writeFileSync(outside, 'HOST_SECRET=1\n');
    symlinkSync(outside, join(wt, '.env.example'));
    const error = await writeTaskEnv({ cwd: wt, repoPath: repo, overrides: {} }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LaunchError);
    expect(existsSync(join(wt, '.env'))).toBe(false);
  });

  it('never reads a main-checkout template that is a link: a merged commit could point it at any file', async () => {
    rmSync(join(repo, '.env'));
    const outside = join(repo, '..', 'outside-key');
    writeFileSync(outside, 'HOST_SECRET=1\n');
    symlinkSync(outside, join(repo, '.env.example'));
    await writeTaskEnv({ cwd: wt, repoPath: repo, overrides: {} }).catch(() => undefined);
    expect(existsSync(join(wt, '.env')) ? readFileSync(join(wt, '.env'), 'utf8') : '').not.toContain('HOST_SECRET');
  });

  it('refuses when the main repo has no .env nor template, naming the file', async () => {
    rmSync(join(repo, '.env'));
    const error = await writeTaskEnv({ cwd: wt, repoPath: repo, overrides: {} }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LaunchError);
    expect((error as LaunchError).fault).toBe('environment');
    expect((error as LaunchError).message).toContain(join(repo, '.env'));
    expect(existsSync(join(wt, '.env'))).toBe(false);
  });

  it('does not put a secret into the error', async () => {
    writeFileSync(join(wt, '.gitignore'), '');
    const error = await writeTaskEnv({ cwd: wt, repoPath: repo, overrides: { DB_PASSWORD: 'hunter2' } }).catch((e: unknown) => e);
    expect((error as LaunchError).message).not.toContain('hunter2');
    expect((error as LaunchError).message).not.toContain('secret');
  });

  it('replaces a .env that links to the main one instead of writing through the link', async () => {
    symlinkSync(join(repo, '.env'), join(wt, '.env'));
    await writeTaskEnv({ cwd: wt, repoPath: repo, overrides: { APP_URL: 'http://localhost:4412' } });
    expect(lstatSync(join(wt, '.env')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(wt, '.env'), 'utf8')).toContain('APP_URL=http://localhost:4412\n');
    expect(readFileSync(join(repo, '.env'), 'utf8')).toBe(MAIN_ENV);
  });

  it('replaces a .env the worktree already has', async () => {
    writeFileSync(join(wt, '.env'), 'OLD=1\n');
    await writeTaskEnv({ cwd: wt, repoPath: repo, overrides: { APP_URL: 'http://localhost:4412' } });
    expect(readFileSync(join(wt, '.env'), 'utf8')).toBe('APP_URL=http://localhost:4412\nDB_PASSWORD=secret\n# c\n');
  });

  it('refuses to rewrite the main checkout itself', async () => {
    const error = await writeTaskEnv({ cwd: repo, repoPath: repo, overrides: { APP_URL: 'x' } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LaunchError);
    expect((error as LaunchError).fault).toBe('environment');
    expect(readFileSync(join(repo, '.env'), 'utf8')).toBe(MAIN_ENV);
  });
});

describe('dependencyState', () => {
  it('tells a missing folder, a real one and a link apart', async () => {
    expect(await dependencyState(wt, 'node_modules')).toBe('missing');
    mkdirSync(join(wt, 'vendor'));
    expect(await dependencyState(wt, 'vendor')).toBe('present');
  });

  it('reports a symlinked node_modules and never clones over it', async () => {
    symlinkSync(join(repo, 'node_modules'), join(wt, 'node_modules'), 'dir');
    expect(await dependencyState(wt, 'node_modules')).toBe('symlink');
    const error = await cloneDependency(repo, wt, 'node_modules').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LaunchError);
    expect((error as LaunchError).fault).toBe('environment');
    expect(lstatSync(join(wt, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(wt, 'node_modules'))).toBe(join(repo, 'node_modules'));
    expect(readFileSync(join(repo, 'node_modules/pkg/index.js'), 'utf8')).toBe('module.exports = 1;\n');
  });

  it('calls a link whose target is gone a symlink too', async () => {
    symlinkSync(join(dir, 'nowhere'), join(wt, 'vendor'), 'dir');
    expect(await dependencyState(wt, 'vendor')).toBe('symlink');
  });

  it('refuses a folder outside the worktree', async () => {
    await expect(dependencyState(wt, '../outside')).rejects.toBeInstanceOf(LaunchError);
  });
});

describe('cloneDependency', () => {
  it('clones vendor from the main repo', async () => {
    const result = await cloneDependency(repo, wt, 'vendor');
    expect(['cloned', 'copied']).toContain(result);
    expect(readFileSync(join(wt, 'vendor/a.txt'), 'utf8')).toBe('vendor a\n');
    expect(lstatSync(join(wt, 'vendor')).isSymbolicLink()).toBe(false);
    expect(await dependencyState(wt, 'vendor')).toBe('present');
    expect((await git(wt, ['status', '--porcelain'])).stdout).toBe('');
  });

  it('copies on its own: a change in the clone leaves the main folder alone', async () => {
    await cloneDependency(repo, wt, 'vendor');
    writeFileSync(join(wt, 'vendor/a.txt'), 'changed in the worktree\n');
    writeFileSync(join(wt, 'vendor/new.txt'), 'new\n');
    expect(readFileSync(join(repo, 'vendor/a.txt'), 'utf8')).toBe('vendor a\n');
    expect(existsSync(join(repo, 'vendor/new.txt'))).toBe(false);
  });

  it('keeps the links inside a dependency folder as links', async () => {
    mkdirSync(join(repo, 'node_modules/.bin'));
    symlinkSync('../pkg/index.js', join(repo, 'node_modules/.bin/tool'));
    await cloneDependency(repo, wt, 'node_modules');
    expect(readlinkSync(join(wt, 'node_modules/.bin/tool'))).toBe('../pkg/index.js');
    expect(readFileSync(join(wt, 'node_modules/.bin/tool'), 'utf8')).toBe('module.exports = 1;\n');
  });

  it('falls back to a plain copy when the clone fails, without nesting it in what the failed clone left', async () => {
    // A `cp` that fails a clone (-c) after writing part of the folder, and is the real one otherwise.
    const result = await withFakeCp('if [ "$1" = "-c" ]; then mkdir -p "$4" && echo partial > "$4/partial.txt"; echo "cp: clone failed" >&2; exit 1; fi\nexec /bin/cp "$@"', () =>
      cloneDependency(repo, wt, 'vendor'),
    );
    expect(result).toBe('copied');
    expect(readFileSync(join(wt, 'vendor/a.txt'), 'utf8')).toBe('vendor a\n');
    expect(readdirNames(join(wt, 'vendor'))).toEqual(['a.txt']);
  });

  it('removes what a failed copy left and says why', async () => {
    const error = await withFakeCp('mkdir -p "$(for last; do :; done; echo "$last")"; echo "cp: no space left on device" >&2; exit 1', () =>
      cloneDependency(repo, wt, 'vendor').catch((e: unknown) => e),
    );
    expect(error).toBeInstanceOf(LaunchError);
    expect((error as LaunchError).fault).toBe('environment');
    expect((error as LaunchError).message).toContain('no space left on device');
    expect(existsSync(join(wt, 'vendor'))).toBe(false);
  });

  it('says when it is about to write the folder: before the copy, and not for a folder it refuses or does not have (M7)', async () => {
    const seen: boolean[] = [];
    const before = () => {
      seen.push(existsSync(join(wt, 'vendor')));
    };
    expect(['cloned', 'copied']).toContain(await cloneDependency(repo, wt, 'vendor', before));
    expect(seen).toEqual([false]);
    // There already: refused, nothing to record.
    await expect(cloneDependency(repo, wt, 'vendor', before)).rejects.toBeInstanceOf(LaunchError);
    expect(await cloneDependency(repo, wt, 'nothing-here', before)).toBe('absent');
    writeFileSync(join(wt, '.gitignore'), '.env\n');
    await expect(cloneDependency(repo, wt, 'node_modules', before)).rejects.toBeInstanceOf(LaunchError);
    expect(seen).toEqual([false]);
  });

  it('returns absent and does nothing when the main repo has no such folder', async () => {
    expect(await cloneDependency(repo, wt, 'nothing-here')).toBe('absent');
    expect(existsSync(join(wt, 'nothing-here'))).toBe(false);
  });

  it('refuses to clone a folder git does not ignore, and writes nothing', async () => {
    writeFileSync(join(wt, '.gitignore'), '.env\nnode_modules/\n'); // no vendor/
    const error = await cloneDependency(repo, wt, 'vendor').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LaunchError);
    expect((error as LaunchError).fault).toBe('environment');
    expect((error as LaunchError).message).toContain('.gitignore');
    expect((error as LaunchError).message).toContain('vendor');
    expect(existsSync(join(wt, 'vendor'))).toBe(false);
    expect(readFileSync(join(repo, 'vendor/a.txt'), 'utf8')).toBe('vendor a\n');
  });

  it('checks the folder where it would be written, so a nested one is judged by the rules for its own path', async () => {
    mkdirSync(join(repo, 'web/dist'), { recursive: true });
    writeFileSync(join(repo, 'web/dist/app.js'), 'app\n');
    mkdirSync(join(wt, 'web'));
    await expect(cloneDependency(repo, wt, 'web/dist')).rejects.toBeInstanceOf(LaunchError); // dist/ is not ignored
    expect(existsSync(join(wt, 'web/dist'))).toBe(false);
    writeFileSync(join(wt, '.gitignore'), '.env\nnode_modules/\nvendor/\ndist/\n'); // build output the project ignores
    expect(['cloned', 'copied']).toContain(await cloneDependency(repo, wt, 'web/dist'));
    expect(readFileSync(join(wt, 'web/dist/app.js'), 'utf8')).toBe('app\n');
  });

  it('says absent, not refused, for a folder the main repo does not have even when git would not ignore it', async () => {
    writeFileSync(join(wt, '.gitignore'), '');
    expect(await cloneDependency(repo, wt, 'vendor-missing')).toBe('absent');
  });

  it('does not count a file of that name as a folder', async () => {
    writeFileSync(join(repo, 'vendor-file'), 'x');
    expect(await cloneDependency(repo, wt, 'vendor-file')).toBe('absent');
    expect(existsSync(join(wt, 'vendor-file'))).toBe(false);
  });

  it('refuses when the folder already exists in the worktree, and leaves it as it is', async () => {
    mkdirSync(join(wt, 'vendor'));
    writeFileSync(join(wt, 'vendor/mine.txt'), 'mine\n');
    const error = await cloneDependency(repo, wt, 'vendor').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LaunchError);
    expect((error as LaunchError).fault).toBe('environment');
    expect(readdirNames(join(wt, 'vendor'))).toEqual(['mine.txt']);
  });

  it('clones a folder the main repo links to as a real folder, not as a link to the main one', async () => {
    const real = join(dir, 'shared-vendor');
    mkdirSync(real);
    writeFileSync(join(real, 'lib.txt'), 'lib\n');
    rmSync(join(repo, 'vendor'), { recursive: true });
    symlinkSync(real, join(repo, 'vendor'), 'dir');
    await cloneDependency(repo, wt, 'vendor');
    expect(lstatSync(join(wt, 'vendor')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(wt, 'vendor/lib.txt'), 'utf8')).toBe('lib\n');
  });

  it('clones a nested dependency folder into a folder the worktree has', async () => {
    mkdirSync(join(repo, 'web/node_modules'), { recursive: true });
    writeFileSync(join(repo, 'web/node_modules/x.js'), 'x\n');
    mkdirSync(join(wt, 'web'));
    await cloneDependency(repo, wt, 'web/node_modules');
    expect(readFileSync(join(wt, 'web/node_modules/x.js'), 'utf8')).toBe('x\n');
  });

  it('refuses a folder outside the worktree', async () => {
    await expect(cloneDependency(repo, wt, '../escape')).rejects.toBeInstanceOf(LaunchError);
    await expect(cloneDependency(repo, wt, '/etc')).rejects.toBeInstanceOf(LaunchError);
  });
});

describe('fileHash', () => {
  it('hashes the bytes of a file and gives null for one that is not there', () => {
    writeFileSync(join(dir, 'lock.json'), 'abc');
    expect(fileHash(join(dir, 'lock.json'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(fileHash(join(dir, 'missing.json'))).toBeNull();
  });

  it('changes with the content', () => {
    writeFileSync(join(dir, 'lock.json'), 'one');
    const first = fileHash(join(dir, 'lock.json'));
    writeFileSync(join(dir, 'lock.json'), 'two');
    expect(fileHash(join(dir, 'lock.json'))).not.toBe(first);
  });

  it('gives null for a folder', () => {
    expect(fileHash(dir)).toBeNull();
  });
});

describe('snapshot', () => {
  it('is empty for a clean worktree and lists "XY path" lines, sorted, otherwise', async () => {
    expect(await snapshot(wt)).toEqual([]);
    writeFileSync(join(wt, 'b.txt'), 'b');
    writeFileSync(join(wt, 'README.md'), 'changed');
    mkdirSync(join(wt, 'dir'));
    writeFileSync(join(wt, 'dir/a.txt'), 'a');
    expect(await snapshot(wt)).toEqual([' M README.md', '?? b.txt', '?? dir/a.txt']);
  });

  it('does not list what git ignores', async () => {
    await writeTaskEnv({ cwd: wt, repoPath: repo, overrides: {} });
    await cloneDependency(repo, wt, 'vendor');
    expect(await snapshot(wt)).toEqual([]);
  });
});

describe('when git cannot report the status', () => {
  /** A folder whose `.git` points nowhere, so git fails there instead of finding a repository above it. */
  function broken(): string {
    const folder = join(dir, 'broken');
    mkdirSync(folder);
    writeFileSync(join(folder, '.git'), 'gitdir: /nonexistent/place\n');
    return folder;
  }

  it('snapshot throws instead of answering "clean"', async () => {
    for (const cwd of [broken(), join(dir, 'vanished')]) {
      const error = await snapshot(cwd).catch((e: unknown) => e);
      expect(error, cwd).toBeInstanceOf(LaunchError);
      expect((error as LaunchError).fault).toBe('environment');
    }
  });

  it('enforceClean throws too', async () => {
    const error = await enforceClean(broken(), []).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LaunchError);
    expect((error as LaunchError).fault).toBe('environment');
  });

  it('never takes the person\'s own uncommitted work for the step\'s: a baseline that failed does not become an empty one', async () => {
    writeFileSync(join(wt, 'README.md'), 'my uncommitted work');
    const gitFile = readFileSync(join(wt, '.git'), 'utf8');
    writeFileSync(join(wt, '.git'), 'gitdir: /nonexistent/place\n');
    await expect(snapshot(wt)).rejects.toBeInstanceOf(LaunchError);
    writeFileSync(join(wt, '.git'), gitFile);
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).toBe('my uncommitted work');
    // git works again: the real baseline has the change, so nothing is restored over it
    const base = await snapshot(wt);
    expect(base).toEqual([' M README.md']);
    expect(await enforceClean(wt, base)).toEqual({ restored: [], strays: [], unrestored: [] });
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).toBe('my uncommitted work');
  });

  it('enforceClean with a broken git leaves every file as it is', async () => {
    writeFileSync(join(wt, 'README.md'), 'my uncommitted work');
    const base = await snapshot(wt);
    const gitFile = readFileSync(join(wt, '.git'), 'utf8');
    writeFileSync(join(wt, '.git'), 'gitdir: /nonexistent/place\n');
    await expect(enforceClean(wt, base)).rejects.toBeInstanceOf(LaunchError);
    writeFileSync(join(wt, '.git'), gitFile);
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).toBe('my uncommitted work');
  });
});

describe('enforceClean', () => {
  it('never restores a tracked database over application data', async () => {
    writeFileSync(join(wt, 'state.db'), 'original');
    await git(wt, ['add', 'state.db']);
    await git(wt, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'database fixture']);
    writeFileSync(join(wt, 'state.db'), 'new application data');
    expect(await enforceClean(wt, [])).toMatchObject({ restored: [], unrestored: ['state.db'] });
    expect(readFileSync(join(wt, 'state.db'), 'utf8')).toBe('new application data');
  });

  it('restores tracked files and lists strays after a step', async () => {
    const base = await snapshot(wt);
    writeFileSync(join(wt, 'README.md'), 'changed');
    writeFileSync(join(wt, 'stray.txt'), 'x');
    expect(await enforceClean(wt, base)).toEqual({ restored: ['README.md'], strays: ['stray.txt'], unrestored: [] });
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).not.toBe('changed');
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).toBe('# test repository\n');
  });

  it('does not delete a stray: only removePlaced does that, later', async () => {
    const base = await snapshot(wt);
    writeFileSync(join(wt, 'stray.txt'), 'x');
    await enforceClean(wt, base);
    expect(readFileSync(join(wt, 'stray.txt'), 'utf8')).toBe('x');
  });

  it('puts back a tracked file the step deleted', async () => {
    const base = await snapshot(wt);
    rmSync(join(wt, 'README.md'));
    expect(await enforceClean(wt, base)).toEqual({ restored: ['README.md'], strays: [], unrestored: [] });
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).toBe('# test repository\n');
  });

  it('leaves alone what was already there when the baseline was taken', async () => {
    writeFileSync(join(wt, 'old-stray.txt'), 'old');
    writeFileSync(join(wt, 'README.md'), 'edited before');
    const base = await snapshot(wt);
    expect(await enforceClean(wt, base)).toEqual({ restored: [], strays: [], unrestored: [] });
    expect(readFileSync(join(wt, 'old-stray.txt'), 'utf8')).toBe('old');
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).toBe('edited before');
  });

  it('restores a file whose status changed since the baseline', async () => {
    await commitFile('notes.txt', 'v1');
    writeFileSync(join(wt, 'notes.txt'), 'v2');
    const base = await snapshot(wt);
    expect(base).toEqual([' M notes.txt']);
    rmSync(join(wt, 'notes.txt'));
    expect(await enforceClean(wt, base)).toEqual({ restored: ['notes.txt'], strays: [], unrestored: [] });
    expect(readFileSync(join(wt, 'notes.txt'), 'utf8')).toBe('v1');
  });

  it('returns both lists sorted', async () => {
    await commitFile('b.txt', 'b');
    await commitFile('a.txt', 'a');
    const base = await snapshot(wt);
    writeFileSync(join(wt, 'b.txt'), 'x');
    writeFileSync(join(wt, 'a.txt'), 'x');
    writeFileSync(join(wt, 'z-stray'), 'x');
    writeFileSync(join(wt, 'm-stray'), 'x');
    expect(await enforceClean(wt, base)).toEqual({ restored: ['a.txt', 'b.txt'], strays: ['m-stray', 'z-stray'], unrestored: [] });
  });

  it('takes file names literally: one that git would read as pathspec magic is restored and does not stop the others', async () => {
    await commitFile(':(top)notes', 'v1');
    const base = await snapshot(wt);
    writeFileSync(join(wt, ':(top)notes'), 'v2');
    writeFileSync(join(wt, 'README.md'), 'changed');
    expect(await enforceClean(wt, base)).toEqual({ restored: [':(top)notes', 'README.md'], strays: [], unrestored: [] });
    expect(readFileSync(join(wt, ':(top)notes'), 'utf8')).toBe('v1');
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).toBe('# test repository\n');
  });

  it('reports a tracked change it could not undo apart, never as a stray that would be deleted', async () => {
    const base = await snapshot(wt);
    writeFileSync(join(wt, 'new.txt'), 'x');
    await git(wt, ['add', 'new.txt']); // staged: a checkout from the index keeps it
    writeFileSync(join(wt, 'README.md'), 'staged change');
    await git(wt, ['add', 'README.md']);
    writeFileSync(join(wt, 'stray.txt'), 'x');
    expect(await enforceClean(wt, base)).toEqual({ restored: [], strays: ['stray.txt'], unrestored: ['README.md', 'new.txt'] });
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).toBe('staged change');
    expect(readFileSync(join(wt, 'new.txt'), 'utf8')).toBe('x');
  });

  it('counts a file put back to its status at the baseline as restored', async () => {
    writeFileSync(join(wt, 'README.md'), 'staged before');
    await git(wt, ['add', 'README.md']);
    const base = await snapshot(wt);
    expect(base).toEqual(['M  README.md']);
    writeFileSync(join(wt, 'README.md'), 'changed by the step');
    expect(await enforceClean(wt, base)).toEqual({ restored: ['README.md'], strays: [], unrestored: [] });
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).toBe('staged before');
  });

  it('does nothing in a clean worktree', async () => {
    expect(await enforceClean(wt, await snapshot(wt))).toEqual({ restored: [], strays: [], unrestored: [] });
  });
});

describe('removePlaced', () => {
  it('retains database files and surrounding cleanup paths before removing anything', async () => {
    writeFileSync(join(wt, 'ordinary.txt'), 'keep on failed cleanup');
    mkdirSync(join(wt, 'runtime'));
    writeFileSync(join(wt, 'runtime/state.sqlite-wal'), 'data');
    await expect(removePlaced(wt, ['ordinary.txt', 'runtime'])).rejects.toBeInstanceOf(LaunchError);
    expect(readFileSync(join(wt, 'runtime/state.sqlite-wal'), 'utf8')).toBe('data');
    expect(existsSync(join(wt, 'ordinary.txt'))).toBe(true);
  });

  it('recognizes SQLite data without a database filename extension', async () => {
    writeFileSync(join(wt, 'state'), 'SQLite format 3\0valuable');
    await expect(removePlaced(wt, ['state'])).rejects.toBeInstanceOf(LaunchError);
    expect(readFileSync(join(wt, 'state'), 'utf8')).toBe('SQLite format 3\0valuable');
  });

  it('deletes only what Orqestria placed', async () => {
    await writeTaskEnv({ cwd: wt, repoPath: repo, overrides: {} });
    await cloneDependency(repo, wt, 'vendor');
    mkdirSync(join(wt, 'keep'));
    writeFileSync(join(wt, 'keep/mine.txt'), 'mine');
    await removePlaced(wt, ['.env', 'vendor']);
    expect(existsSync(join(wt, '.env'))).toBe(false);
    expect(existsSync(join(wt, 'vendor'))).toBe(false);
    expect(readFileSync(join(wt, 'keep/mine.txt'), 'utf8')).toBe('mine');
    expect(readFileSync(join(wt, 'README.md'), 'utf8')).toBe('# test repository\n');
    expect(readFileSync(join(repo, 'vendor/a.txt'), 'utf8')).toBe('vendor a\n');
    expect(readFileSync(join(repo, '.env'), 'utf8')).toBe(MAIN_ENV);
  });

  it('does not mind a path that is already gone, and an empty list', async () => {
    await removePlaced(wt, ['gone.txt', 'also/gone']);
    await removePlaced(wt, []);
    expect(existsSync(join(wt, 'README.md'))).toBe(true);
  });

  it('does nothing when the worktree folder itself is gone, as in teardown after git removed it', async () => {
    await writeTaskEnv({ cwd: wt, repoPath: repo, overrides: {} });
    await cloneDependency(repo, wt, 'vendor');
    await git(repo, ['worktree', 'remove', '--force', wt]);
    expect(existsSync(wt)).toBe(false);
    await expect(removePlaced(wt, ['.env', 'vendor'])).resolves.toBeUndefined();
    await expect(removePlaced(join(dir, 'never-existed'), ['.env'])).resolves.toBeUndefined();
    await expect(removePlaced(wt, [])).resolves.toBeUndefined();
    expect(readFileSync(join(repo, 'vendor/a.txt'), 'utf8')).toBe('vendor a\n');
    expect(readFileSync(join(repo, '.env'), 'utf8')).toBe(MAIN_ENV);
  });

  it('removes a link, not what it points to', async () => {
    symlinkSync(join(repo, 'node_modules'), join(wt, 'node_modules'), 'dir');
    await removePlaced(wt, ['node_modules']);
    expect(existsSync(join(wt, 'node_modules'))).toBe(false);
    expect(readFileSync(join(repo, 'node_modules/pkg/index.js'), 'utf8')).toBe('module.exports = 1;\n');
  });

  it('refuses a path outside the worktree and removes nothing at all', async () => {
    writeFileSync(join(dir, 'outside.txt'), 'outside');
    writeFileSync(join(wt, 'inside.txt'), 'inside');
    for (const bad of ['../outside.txt', join(dir, 'outside.txt'), '.', '', 'a/../../outside.txt']) {
      const error = await removePlaced(wt, ['inside.txt', bad]).catch((e: unknown) => e);
      expect(error, bad).toBeInstanceOf(LaunchError);
    }
    expect(readFileSync(join(dir, 'outside.txt'), 'utf8')).toBe('outside');
    expect(readFileSync(join(wt, 'inside.txt'), 'utf8')).toBe('inside');
    expect(existsSync(join(wt, 'README.md'))).toBe(true);
  });

  it('refuses a path that goes out through a link inside the worktree', async () => {
    writeFileSync(join(repo, 'vendor/a.txt'), 'main file');
    symlinkSync(repo, join(wt, 'link'), 'dir');
    const error = await removePlaced(wt, ['link/vendor/a.txt']).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LaunchError);
    expect(readFileSync(join(repo, 'vendor/a.txt'), 'utf8')).toBe('main file');
  });
});

describe('LaunchError', () => {
  it('is an Error that says whose fault it is, with a LocalizedString message', () => {
    const error = new LaunchError(verbatim('the .env is not ignored'), 'environment');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('LaunchError');
    expect(error.message).toBe('the .env is not ignored');
    expect(error.fault).toBe('environment');
    expect(new LaunchError(verbatim('x'), 'task').fault).toBe('task');
  });
});

function readdirNames(path: string): string[] {
  return readdirSync(path).sort();
}

/** Runs `run` with a `cp` of the given shell body first on the PATH; the real PATH comes back afterwards. */
async function withFakeCp<T>(body: string, run: () => Promise<T>): Promise<T> {
  const bin = join(dir, 'fake-bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'cp'), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, 'cp'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path ?? ''}`;
  try {
    return await run();
  } finally {
    process.env.PATH = path;
  }
}
