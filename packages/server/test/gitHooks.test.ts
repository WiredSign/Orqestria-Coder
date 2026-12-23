/**
 * Orqestria's own git commands run no hook, fsmonitor program or textconv program of the repository:
 * hooks are switched off (git.ts, noHooksConfig) on every command that is not read-only, fsmonitor on
 * every command (git(), `core.fsmonitor=false`), textconv on the patches it reads (`--no-textconv`).
 * Each test plants such code so that it writes a marker, runs a path of Orqestria that ends in the
 * command, and expects no marker; a plain git call afterwards shows the planted code does run when
 * nothing turns it off. The last block reads the server source (gitSource.ts), so a new call cannot
 * forget the hooks config.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir, unsavedEditInMergedFile } from './helpers.ts';
import { gitCalls, mask, problems } from './gitSource.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false'];
const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const writer: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase}\n`);
  return { answer: `${req.phase} done` };
};

/** A path with forward slashes only: Git for Windows runs hooks with its own sh. */
const slashes = (path: string) => path.replaceAll('\\', '/');

/** A hook of the repository that records that it ran. */
function plantHook(repo: string, name: string, marker: string): void {
  const hook = join(repo, '.git', 'hooks', name);
  writeFileSync(hook, `#!/bin/sh\necho ran >> "${slashes(marker)}"\n`);
  chmodSync(hook, 0o755);
}

async function setup() {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script: writer }) });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo }, 'test');
  for (const [name, provider] of [['Leo', 'claude-code'], ['Maya', 'codex'], ['Nova', 'antigravity']] as const) {
    rt.agents.create({ name, role: name === 'Leo' ? 'Lead developer' : 'Reviewer', provider }, 'test');
  }
  return { rt, project, repo, marker: join(dir, 'hook-ran') };
}

async function finishedItem(rt: Runtime, projectId: string) {
  const item = rt.workItems.create({ projectId, type: 'subtask', title: 'Feature' }, 'gabor');
  await rt.orchestrator.start(item.id, 'gabor');
  await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('done');
  return item;
}

describe('reference-transaction hook (every ref update runs it)', () => {
  it('does not run when integration moves the default branch with update-ref', async () => {
    const { rt, project, repo, marker } = await setup();
    const item = await finishedItem(rt, project.id);
    await git(repo, ['checkout', '-q', '-b', 'side']);
    plantHook(repo, 'reference-transaction', marker);
    const result = await rt.integration.integrate(item.id, 'gabor');
    expect(result).toMatchObject({ state: 'completed', details: { method: 'ref update' } });
    expect(existsSync(marker)).toBe(false);
    // The hook does run when nothing turns it off.
    await git(repo, ['branch', 'plain'], { runHooks: true });
    expect(existsSync(marker)).toBe(true);
  });

  it('does not run when integration keeps the merge on a branch (branch -f)', async () => {
    const { rt, project, repo, marker } = await setup();
    const item = await finishedItem(rt, project.id);
    await unsavedEditInMergedFile(rt, repo, item.id);
    plantHook(repo, 'reference-transaction', marker);
    const result = await rt.integration.integrate(item.id, 'gabor');
    expect(result.state).toBe('checkout_dirty');
    expect(typeof result.details.keptOnBranch).toBe('string');
    expect(existsSync(marker)).toBe(false);
    await git(repo, ['branch', 'plain'], { runHooks: true });
    expect(existsSync(marker)).toBe(true);
  });

  it('does not run when a worktree is undone after a dependency conflict (merge --abort, branch -D)', async () => {
    const { rt, project, repo, marker } = await setup();
    // `dep` and main both change README.md.
    await git(repo, ['checkout', '-q', '-b', 'dep']);
    writeFileSync(join(repo, 'README.md'), '# the dependency\n');
    await git(repo, [...IDENTITY, 'commit', '-qam', 'dependency']);
    await git(repo, ['checkout', '-q', 'main']);
    writeFileSync(join(repo, 'README.md'), '# main moved on\n');
    await git(repo, [...IDENTITY, 'commit', '-qam', 'main']);
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Needs dep' }, 'test');
    plantHook(repo, 'reference-transaction', marker);
    await expect(rt.worktrees.create(item.id, { actor: 'test', mergeRefs: ['dep'] })).rejects.toMatchObject({ code: 'conflict' });
    expect(existsSync(marker)).toBe(false);
    await git(repo, ['branch', 'plain'], { runHooks: true });
    expect(existsSync(marker)).toBe(true);
  });
});

describe('post-index-change hook (every index write runs it)', () => {
  it('does not run when a checkpoint stages the worktree (git add)', async () => {
    const { rt, project, repo, marker } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Checkpoint' }, 'test');
    const wt = await rt.worktrees.create(item.id, { actor: 'test' });
    plantHook(repo, 'post-index-change', marker);
    writeFileSync(join(wt.path, 'feature.txt'), 'hello\n');
    expect(await rt.worktrees.checkpoint(wt.id, { actor: 'leo', message: 'Add feature file' })).toMatchObject({ files: 1 });
    expect(existsSync(marker)).toBe(false);
    writeFileSync(join(wt.path, 'plain.txt'), 'hello\n');
    await git(wt.path, ['add', '--all'], { runHooks: true });
    expect(existsSync(marker)).toBe(true);
  });
});

describe('post-index-change hook and a file whose stat data is stale', () => {
  /**
   * A tracked file whose mtime is not the one the index recorded: what a touch, a checkout of another tool or a
   * clock change leaves behind. Git compares whole seconds, so each call must name another hour.
   */
  function makeStale(path: string, hoursAgo = 1): void {
    const old = new Date(Date.now() - hoursAgo * 3_600_000);
    utimesSync(path, old, old);
  }

  it('does not run when Orqestria lists the unmerged files (git diff with no revision refreshes and writes the index)', async () => {
    const { rt, project, repo, marker } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Unmerged' }, 'test');
    const wt = await rt.worktrees.create(item.id, { actor: 'test' });
    plantHook(repo, 'post-index-change', marker);
    makeStale(join(wt.path, 'README.md'));
    expect(await rt.worktrees.unmergedFiles(wt.id)).toEqual([]);
    expect(existsSync(marker)).toBe(false);
    // The hook does run when nothing turns it off (the stat data is stale again).
    makeStale(join(wt.path, 'README.md'), 2);
    execFileSync('git', ['diff', '--name-only', '--diff-filter=U', '-z'], { cwd: wt.path, stdio: 'ignore' });
    expect(existsSync(marker)).toBe(true);
  });

  it('does not run for the other reads of a worktree (each one finds the stat data stale)', async () => {
    const { rt, project, repo, marker } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Reads' }, 'test');
    const wt = await rt.worktrees.create(item.id, { actor: 'test' });
    writeFileSync(join(wt.path, 'feature.txt'), 'hello\n');
    const cp = (await rt.worktrees.checkpoint(wt.id, { actor: 'leo', message: 'Add feature file' }))!;
    plantHook(repo, 'post-index-change', marker);
    const reads: Array<[string, () => Promise<unknown>]> = [
      ['status', () => rt.worktrees.status(wt.id)],
      ['diff', () => rt.worktrees.diff(wt.id)],
      ['diffBetween', () => rt.worktrees.diffBetween(wt.id, wt.baseSha, cp.sha)],
      ['commitDiff', () => rt.worktrees.commitDiff(wt.id, cp.sha)],
      ['resolutionDiff', () => rt.worktrees.resolutionDiff(wt.id)],
      ['files', () => rt.worktrees.files(wt.id)],
      ['commits', () => rt.worktrees.commits(wt.id)],
    ];
    for (const [index, [name, read]] of reads.entries()) {
      makeStale(join(wt.path, 'README.md'), index + 1);
      await read();
      expect([name, existsSync(marker)]).toEqual([name, false]);
    }
  });
});

describe('textconv program of the repository', () => {
  it('does not run for the patches Orqestria reads (diff, diff between commits, one commit, a resolution)', async () => {
    const { rt, project, repo, marker } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Textconv' }, 'test');
    const wt = await rt.worktrees.create(item.id, { actor: 'test' });
    writeFileSync(join(wt.path, 'data.dat'), 'one\n');
    const first = (await rt.worktrees.checkpoint(wt.id, { actor: 'leo', message: 'Add data' }))!;
    writeFileSync(join(wt.path, 'data.dat'), 'two\n');
    const second = (await rt.worktrees.checkpoint(wt.id, { actor: 'leo', message: 'Change data' }))!;
    writeFileSync(join(wt.path, 'data.dat'), 'three\n');

    // A driver for *.dat whose program records that it ran, named in the repository's own config and attributes.
    const program = join(dir!, 'textconv.sh');
    writeFileSync(program, `#!/bin/sh\necho ran >> "${slashes(marker)}"\ncat "$1"\n`);
    chmodSync(program, 0o755);
    await git(repo, ['config', 'diff.probe.textconv', slashes(program)]);
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    writeFileSync(join(repo, '.git', 'info', 'attributes'), '*.dat diff=probe\n');

    expect((await rt.worktrees.diff(wt.id)).patch).toContain('data.dat');
    expect(await rt.worktrees.diffBetween(wt.id, first.sha, second.sha)).toContain('data.dat');
    expect((await rt.worktrees.commitDiff(wt.id, second.sha)).patch).toContain('data.dat');
    expect((await rt.worktrees.resolutionDiff(wt.id)).combined).toContain('data.dat');
    expect(existsSync(marker)).toBe(false);
    // The program does run for a git that is not told otherwise.
    execFileSync('git', ['diff', first.sha, second.sha], { cwd: wt.path, stdio: 'ignore' });
    expect(existsSync(marker)).toBe(true);
  });
});

describe('fsmonitor program of the repository', () => {
  it('does not run for Orqestria\'s git status', async () => {
    const { rt, project, repo, marker } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Status' }, 'test');
    const wt = await rt.worktrees.create(item.id, { actor: 'test' });
    const program = join(dir!, 'fsmonitor.sh');
    writeFileSync(program, `#!/bin/sh\necho ran >> "${slashes(marker)}"\n`);
    chmodSync(program, 0o755);
    await git(repo, ['config', 'core.fsmonitor', slashes(program)]);
    writeFileSync(join(wt.path, 'new.txt'), 'x\n');

    expect((await rt.worktrees.status(wt.id)).changes).toEqual([{ status: '??', path: 'new.txt' }]);
    expect((await git(wt.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])).stdout).toContain('new.txt');
    expect(existsSync(marker)).toBe(false);
    // The program does run for a git that is not pinned.
    execFileSync('git', ['status', '--porcelain'], { cwd: wt.path, stdio: 'ignore' });
    expect(existsSync(marker)).toBe(true);
  });
});

// ------------------------------------------------------------------ the source

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../src');

function sourceFiles(dirPath: string): string[] {
  return readdirSync(dirPath, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sourceFiles(join(dirPath, e.name)) : e.name.endsWith('.ts') ? [join(dirPath, e.name)] : []));
}

describe('every git call in the server source', () => {
  const files = sourceFiles(SRC).filter((f) => basename(f) !== 'git.ts');

  it('goes through git(), which turns hooks off, and asks for no repository hook', () => {
    expect(files.flatMap((f) => problems(f, readFileSync(f, 'utf8'), { hooksOffByDefault: true }))).toEqual([]);
  });

  it('reads a call that asks for the repository hooks even under git()\'s default', () => {
    const run = "await git(cwd, ['commit', '-m', msg], { runHooks: true });";
    expect(problems('x.ts', run, { hooksOffByDefault: true })).toEqual(['x.ts:1 git commit can run a hook and does not turn hooks off']);
    expect(problems('x.ts', "await git(cwd, ['commit', '-m', msg]);", { hooksOffByDefault: true })).toEqual([]);
    expect(problems('x.ts', "execFileSync('git', ['status']);", { hooksOffByDefault: true })).toHaveLength(1);
  });

  it('is read as it should be (the check itself)', () => {
    const all = files.flatMap((f) => gitCalls(f, readFileSync(f, 'utf8')));
    expect(all.length).toBeGreaterThan(60);
    // The commands that must turn hooks off are the ones the code really uses them for.
    const guarded = new Set(all.filter((c) => !c.readOnly).map((c) => c.command));
    for (const command of ['add', 'branch', 'checkout', 'commit', 'diff', 'merge', 'update-ref', 'worktree add']) expect(guarded).toContain(command);
    // Brackets and quotes balance in every file, so the masking did not lose its place.
    for (const f of files) {
      const masked = mask(readFileSync(f, 'utf8'));
      for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']] as const) expect([f, masked.split(open).length]).toEqual([f, masked.split(close).length]);
    }
  });

  it('keeps the run guard\'s own pin that its dynamic calls rely on', () => {
    const source = readFileSync(join(SRC, 'runGuard.ts'), 'utf8');
    expect(source).toMatch(/const safe = \['-c', 'core\.fsmonitor=false', \.\.\.noHooksConfig\(/);
  });

  describe('is found wanting when', () => {
    const wanting = (code: string, file = 'x.ts') => problems(file, code);
    it('a command that can run a hook forgot the config', () => {
      expect(wanting("await git(cwd, ['checkout', '--', ...files]);")).toEqual(['x.ts:1 git checkout can run a hook and does not turn hooks off']);
      expect(wanting("await git(cwd, [...noHooksConfig(home), 'checkout', '--', ...files]);")).toEqual([]);
      expect(wanting("await gitText(cwd, [...commitIdentity(db), ...safeCommitConfig(home), 'commit', '-m', msg]);")).toEqual([]);
    });
    it('the config is only mentioned: in a comment, a string, or as something other than a spread', () => {
      expect(wanting("// ...noHooksConfig(home)\nawait git(cwd, ['merge', '--abort']);")).toHaveLength(1);
      expect(wanting("await git(cwd, ['merge', '--abort'], { note: '...noHooksConfig(home)' }); /* ...noHooksConfig(home) */")).toHaveLength(1);
      expect(wanting("await git(cwd, [noHooksConfig(home), 'merge', '--abort']);")).toHaveLength(1);
      expect(wanting("await git(cwd, ['merge', '--abort', ...noHooksConfig(home)]);")).toHaveLength(1);
    });
    it('the config is spread but then cut or changed before it reaches the arguments', () => {
      expect(wanting("await git(cwd, [...noHooksConfig(home).slice(2), 'merge', '--abort']);")).toHaveLength(1);
      expect(wanting("await git(cwd, [...noHooksConfig(home).filter((a) => a !== '-c'), 'merge', '--abort']);")).toHaveLength(1);
      expect(wanting("await git(cwd, [...(cond ? noHooksConfig(home) : []), 'merge', '--abort']);")).toHaveLength(1);
      expect(wanting("await git(cwd, [...noHooksConfig(home, 'win32'), 'merge', '--abort']);")).toEqual([]);
    });
    it('the command is one it does not know', () => {
      expect(wanting("await git(cwd, ['clean', '-fd']);")).toEqual(['x.ts:1 git clean can run a hook and does not turn hooks off']);
      expect(wanting("await git(cwd, ['stash', 'push']);")).toHaveLength(1);
      expect(wanting("await git(cwd, ['worktree', 'add', path]);")).toEqual(['x.ts:1 git worktree add can run a hook and does not turn hooks off']);
      expect(wanting("await git(cwd, ['worktree']);")).toHaveLength(1);
    });
    it('a read-only command is called in a form that writes', () => {
      expect(wanting("await git(cwd, ['diff', '--name-only', '--diff-filter=U', '-z']);")).toHaveLength(1);
      expect(wanting("await git(cwd, ['diff', '--stat', base]);")).toHaveLength(1);
      // A diff is never read-only: whether it has a working-tree side is not something a reader of the arguments can tell.
      expect(wanting("await git(cwd, ['diff', '--stat', 'HEAD^1', 'HEAD']);")).toHaveLength(1);
      expect(wanting("await git(cwd, ['diff', '--no-color', from, to]);")).toHaveLength(1);
      expect(wanting("await git(cwd, ['diff', '--stat', base, 'src/x.ts']);")).toHaveLength(1);
      expect(wanting("await git(cwd, ['diff', '--diff-filter', 'U', rev]);")).toHaveLength(1);
      expect(wanting("await git(cwd, [...noHooksConfig(home), 'diff', '--stat', 'HEAD^1', 'HEAD']);")).toEqual([]);
      expect(wanting("await git(cwd, ['symbolic-ref', 'HEAD', 'refs/heads/x']);")).toHaveLength(1);
      expect(wanting("await git(cwd, ['symbolic-ref', '-d', ref]);")).toHaveLength(1);
      expect(wanting("await git(cwd, ['symbolic-ref', '--delete', ref]);")).toHaveLength(1);
      expect(wanting("await git(cwd, ['symbolic-ref', '-m', 'why', 'HEAD', ref]);")).toHaveLength(1);
      expect(wanting("await git(cwd, ['symbolic-ref', ...options, ref]);")).toHaveLength(1);
      expect(wanting("await git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);")).toEqual([]);
      expect(wanting("await git(cwd, ['symbolic-ref', '-q', ref]);")).toEqual([]);
      expect(wanting("await git(cwd, ['config', '--unset', 'user.email']);")).toHaveLength(1);
      expect(wanting("await git(cwd, ['config', 'user.email', 'x@y']);")).toHaveLength(1);
      expect(wanting("await git(cwd, ['config', 'user.email']);")).toEqual([]);
      expect(wanting("await git(cwd, ['add', '-A']);")).toHaveLength(1);
      expect(wanting("await git(cwd, ['--git-dir', gitDir, '--work-tree', folder, 'add', '-A', '--dry-run']);")).toEqual([]);
    });
    it('git is reached in a way the check cannot follow', () => {
      const aliased = (code: string) => wanting(code);
      const alias = 'x.ts:1 imports git.ts with an alias, a namespace or a default import, so its calls cannot be checked';
      expect(aliased("import { git as run } from './git.ts';")).toEqual([alias]);
      expect(aliased("import { noHooksConfig, gitText as text } from '../git.ts';")).toEqual([alias]);
      expect(aliased("import * as g from './git.ts';")).toEqual([alias]);
      expect(aliased("import g from './git.ts';")).toEqual([alias]);
      expect(aliased("export { git as run } from './git.ts';")).toEqual([alias]);
      expect(aliased("export * from './git.ts';")).toEqual([alias]);
      expect(aliased("const { git: run } = await import('./git.ts');")).toEqual(['x.ts:1 imports git.ts dynamically, so its calls cannot be checked']);
      expect(aliased("import { git, noHooksConfig } from './git.ts';\nimport { git as run } from './other.ts';\nexport { git } from './git.ts';")).toEqual([]);
      expect(aliased("// import * as g from './git.ts';\nconst note = \"import * as g from './git.ts'\";")).toEqual([]);
      const direct = 'x.ts:1 starts git without git(), which pins fsmonitor and is the one the hooks check reads';
      expect(wanting("await runProcess('git', ['checkout', '-q', 'x'], { cwd });")).toEqual([direct]);
      expect(wanting('execFileSync("git", ["status"]);')).toEqual([direct]);
      expect(wanting("cp.spawn('git', args);")).toEqual([direct]);
      expect(wanting('execFile(`git`, args, cb);')).toEqual([direct]);
      expect(wanting("await runProcess('git.exe', args, { cwd });")).toEqual([direct]);
      expect(wanting("await runProcess(process.execPath, ['-e', 'git'], { cwd });")).toEqual([]);
    });
    it('the call cannot be read', () => {
      expect(wanting('await git(cwd, args);')).toEqual(['x.ts:1 cannot be read (the arguments are not an array literal)']);
      expect(wanting('await git(cwd, [command, "x"]);')).toEqual(['x.ts:1 cannot be read (the command is not a string)']);
      expect(wanting('await git(cwd, [...safe, ...args]);')).toEqual(['x.ts:1 cannot be read (the command is not a string)']);
      expect(wanting('await git(cwd, [...safe, ...args]);', 'runGuard.ts')).toEqual([]);
      expect(wanting('await git(cwd, [...other, ...args]);', 'runGuard.ts')).toHaveLength(1);
    });
    it('a string or a comment holds something that looks like a call', () => {
      expect(wanting("const text = \"git(cwd, ['checkout'])\"; // git(cwd, ['merge'])\nconst t = `${x} git(a, ['add'])`;")).toEqual([]);
      // ...and a call inside a template's `${}` is still a call.
      expect(wanting("const t = `a ${cond ? `b ${await git(cwd, ['checkout', 'x'])}` : ''}`; await git(cwd, ['merge', 'y']);")).toEqual([
        'x.ts:1 git checkout can run a hook and does not turn hooks off',
        'x.ts:1 git merge can run a hook and does not turn hooks off',
      ]);
      expect(wanting('private async git(): Promise<GitStatus> { return this.git(); }\nfunction git(cwd) {}')).toEqual([]);
    });
  });
});
