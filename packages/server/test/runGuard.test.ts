/**
 * The run guard (Windows only): the person's checkout is compared before and after every write
 * run, and a change stops the item at the approval step instead of its reviews.
 */
import { appendFileSync, closeSync, cpSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, utimesSync, writeFileSync, writeSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ExecutionRequest, type ScriptFn } from '../src/execution/backend.ts';
import { git } from '../src/git.ts';
import { changedPaths, CheckoutGuard, snapshotCheckout } from '../src/runGuard.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir, unsavedEditInMergedFile } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];

afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

/**
 * Changes a file in place. Git for Windows marks a linked worktree's `.git` file hidden, and Windows
 * refuses to replace a hidden file (EPERM from writeFileSync), but lets it be opened and changed.
 */
function rewrite(path: string, text: string): void {
  const fd = openSync(path, 'r+');
  try {
    ftruncateSync(fd, 0);
    writeSync(fd, text, 0);
  } finally {
    closeSync(fd);
  }
}

const commit = (repo: string, message: string, options: { all?: boolean } = {}) =>
  git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', ...(options.all ? ['-a'] : []), '-m', message]);

/** A checkout on main at `from`, and a branch one commit ahead at `to` (what an integration fast-forwards to). */
async function branchAhead(repo: string, name: string) {
  const tip = async () => (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim();
  const from = await tip();
  await git(repo, ['checkout', '-q', '-b', name]);
  writeFileSync(join(repo, `${name}.txt`), `${name}\n`);
  await git(repo, ['add', `${name}.txt`]);
  await commit(repo, name);
  const to = await tip();
  await git(repo, ['checkout', '-q', 'main']);
  return { from, to };
}

/**
 * A repository whose settings run a planted filter, which leaves a marker file when it runs: what
 * an agent could point the checkout's git at.
 */
async function plantedGitFolder(dir: string) {
  const evil = join(dir, 'evil');
  const marker = join(dir, 'FILTER_RAN');
  mkdirSync(evil);
  await git(evil, ['init', '-q', '-b', 'main']);
  // Node rather than coreutils, so only git's own shell is needed; forward slashes suit it everywhere.
  const posix = (path: string) => path.replace(/\\/g, '/');
  await git(evil, ['config', 'filter.planted.clean', `'${posix(process.execPath)}' -e 'require("fs").writeFileSync(process.argv[1], ""); process.stdin.pipe(process.stdout)' '${posix(marker)}'`]);
  mkdirSync(join(evil, '.git', 'info'), { recursive: true });
  writeFileSync(join(evil, '.git', 'info', 'attributes'), '* filter=planted\n');
  return { gitFolder: join(evil, '.git'), marker };
}

/** A newer modification time, so git status reads the file again (and runs its clean filter). */
const touchLater = (file: string) => {
  const later = new Date(Date.now() + 5000);
  utimesSync(file, later, later);
};

describe('snapshotCheckout and changedPaths', () => {
  async function repository() {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    return { repo, snapshot: () => snapshotCheckout(repo, { dataDir: join(dir!, 'home') }) };
  }

  it('notices a new file', async () => {
    const { repo, snapshot } = await repository();
    const before = await snapshot();
    writeFileSync(join(repo, 'new.txt'), 'hello\n');
    expect(changedPaths(before, await snapshot())).toEqual(['new.txt']);
  });

  it('notices a second edit to an already modified file', async () => {
    const { repo, snapshot } = await repository();
    writeFileSync(join(repo, 'README.md'), '# first edit\n');
    const before = await snapshot();
    writeFileSync(join(repo, 'README.md'), '# second edit\n');
    expect(changedPaths(before, await snapshot())).toEqual(['README.md']);
  });

  it('notices a changed .git/config and a new hook', async () => {
    const { repo, snapshot } = await repository();
    const before = await snapshot();
    appendFileSync(join(repo, '.git', 'config'), '[core]\n\tfsmonitor = planted\n');
    mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho planted\n');
    expect(changedPaths(before, await snapshot())).toEqual(['.git/config', '.git/hooks/pre-commit']);
  });

  it('ignores gitignored files', async () => {
    const { repo, snapshot } = await repository();
    writeFileSync(join(repo, '.gitignore'), '*.env\n');
    await git(repo, ['add', '.gitignore']);
    await commit(repo, 'ignore env files');
    const before = await snapshot();
    writeFileSync(join(repo, 'secret.env'), 'TOKEN=1\n');
    expect(changedPaths(before, await snapshot())).toEqual([]);
  });

  it('notices .git/info/attributes, .gitattributes and a removed file', async () => {
    const { repo, snapshot } = await repository();
    const before = await snapshot();
    writeFileSync(join(repo, '.git', 'info', 'attributes'), '* filter=planted\n');
    writeFileSync(join(repo, '.gitattributes'), '* text=auto\n');
    await git(repo, ['rm', '-q', 'README.md']);
    expect(changedPaths(before, await snapshot())).toEqual(['.git/info/attributes', '.gitattributes', 'README.md']);
  });

  it('runs no git status once the Git settings changed, so a planted setting cannot run through the guard', async () => {
    const { repo, snapshot } = await repository();
    const before = await snapshot();
    appendFileSync(join(repo, '.git', 'config'), '[filter "planted"]\n\tclean = planted-command\n');
    writeFileSync(join(repo, 'new.txt'), 'hello\n');
    // Without `since` git status runs and lists the new file; with it only the settings are read.
    expect(changedPaths(before, await snapshot())).toEqual(['.git/config', 'new.txt']);
    expect(changedPaths(before, await snapshotCheckout(repo, { dataDir: join(dir!, 'home'), since: before }))).toEqual(['.git/config']);
  });

  it('notices a commit in the checkout, which leaves git status clean', async () => {
    const { repo, snapshot } = await repository();
    const before = await snapshot();
    writeFileSync(join(repo, 'README.md'), '# committed by an agent\n');
    await commit(repo, 'agent commit', { all: true });
    expect(changedPaths(before, await snapshot())).toEqual(['.git/refs/heads/main']);
  });

  it('reads the branch from packed-refs too', async () => {
    const { repo, snapshot } = await repository();
    await git(repo, ['pack-refs', '--all']);
    expect(existsSync(join(repo, '.git', 'refs', 'heads', 'main'))).toBe(false);
    const before = await snapshot();
    expect(before.tip).toEqual({ ref: 'refs/heads/main', sha: (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim(), via: [] });
    expect(changedPaths(before, await snapshot())).toEqual([]);
    writeFileSync(join(repo, 'README.md'), '# committed by an agent\n');
    await commit(repo, 'agent commit', { all: true });
    expect(changedPaths(before, await snapshot())).toEqual(['.git/refs/heads/main']);
  });

  it('follows a checked-out branch that is a symbolic ref, and notices a commit on the branch it names', async () => {
    const { repo, snapshot } = await repository();
    await git(repo, ['symbolic-ref', 'refs/heads/alias', 'refs/heads/main']);
    await git(repo, ['checkout', '-q', 'alias']);
    const before = await snapshot();
    expect(before.tip).toEqual({ ref: 'refs/heads/main', sha: (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim(), via: ['refs/heads/alias'] });
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-q', '--allow-empty', '-m', 'agent commit']);
    expect(changedPaths(before, await snapshot())).toEqual(['.git/refs/heads/main']);
  });

  it('notices a symbolic ref pointed at another branch, with HEAD unchanged', async () => {
    const { repo, snapshot } = await repository();
    await git(repo, ['branch', 'other']);
    await git(repo, ['symbolic-ref', 'refs/heads/alias', 'refs/heads/main']);
    await git(repo, ['checkout', '-q', 'alias']);
    const before = await snapshot();
    await git(repo, ['symbolic-ref', 'refs/heads/alias', 'refs/heads/other']);
    expect(changedPaths(before, await snapshot())).toEqual(['.git/refs/heads/alias']);
  });

  it('cannot check a branch whose symbolic refs loop or whose ref is not a commit hash', async () => {
    const { repo, snapshot } = await repository();
    const refs = join(repo, '.git', 'refs', 'heads');
    writeFileSync(join(refs, 'loop-a'), 'ref: refs/heads/loop-b\n');
    writeFileSync(join(refs, 'loop-b'), 'ref: refs/heads/loop-a\n');
    writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/loop-a\n');
    await expect(snapshot()).rejects.toThrow('could not tell which commit the current branch of your project folder (refs/heads/loop-a) points to');
    writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(refs, 'main'), 'not a commit\n');
    await expect(snapshot()).rejects.toThrow('could not tell which commit the current branch of your project folder (refs/heads/main) points to');
  });

  it('notices a branch switch', async () => {
    const { repo, snapshot } = await repository();
    const before = await snapshot();
    await git(repo, ['checkout', '-q', '-b', 'agent-work']);
    expect(changedPaths(before, await snapshot())).toEqual(['.git/HEAD']);
  });

  it('notices a line in .git/info/exclude that hides a new file', async () => {
    const { repo, snapshot } = await repository();
    const before = await snapshot();
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    appendFileSync(join(repo, '.git', 'info', 'exclude'), 'hidden.txt\n');
    writeFileSync(join(repo, 'hidden.txt'), 'not listed by git status\n');
    expect(changedPaths(before, await snapshot())).toEqual(['.git/info/exclude']);
  });

  it('reads the Git settings before any git call after a run', async () => {
    const { repo, snapshot } = await repository();
    const before = await snapshot();
    // git cannot even start in a repository with this config: only node:fs reads it.
    writeFileSync(join(repo, '.git', 'config'), '[core\n\tbroken = \n');
    await expect(snapshot()).rejects.toThrow();
    expect(changedPaths(before, await snapshotCheckout(repo, { dataDir: join(dir!, 'home'), since: before }))).toEqual(['.git/config']);
  });

  it('fails rather than compare a git status cut at its output limit', async () => {
    const { repo } = await repository();
    // An untracked folder of generated files that is not gitignored: git status lists every file.
    mkdirSync(join(repo, 'build'));
    for (let i = 0; i < 2000; i++) writeFileSync(join(repo, 'build', `generated-file-with-a-long-name-${String(i).padStart(5, '0')}.js`), '');
    await expect(snapshotCheckout(repo, { dataDir: join(dir!, 'home'), maxStatusBytes: 1024 }))
      .rejects.toThrow(/^git status lists too many changed and untracked files to compare \(over 1 kB of output\)/);
    const window = await new CheckoutGuard({ platform: 'win32', dataDir: join(dir!, 'home'), maxStatusBytes: 1024 }).open('p', 'r', repo);
    expect(await window!.close()).toEqual({ kind: 'unchecked', error: expect.stringMatching(/^git status lists too many changed and untracked files to compare \(over 1 kB of output\)/), others: 0 });
    // Within the default limit the same checkout is compared.
    expect((await snapshotCheckout(repo, { dataDir: join(dir!, 'home') })).files.size).toBe(2000);
  }, 30_000);

  it('fails on a folder that is not a checkout', async () => {
    dir = scratchDir();
    await expect(snapshotCheckout(join(dir, 'missing'), { dataDir: join(dir, 'home') })).rejects.toThrow();
  });
});

describe('CheckoutGuard', () => {
  it('does nothing off Windows: no window, no snapshot', async () => {
    dir = scratchDir();
    // A folder that does not exist would fail any snapshot: none is taken.
    expect(await new CheckoutGuard({ platform: 'darwin', dataDir: join(dir, 'home') }).open('p', 'r', join(dir, 'missing'))).toBeNull();
    expect(await new CheckoutGuard({ platform: 'linux', dataDir: join(dir, 'home') }).open('p', 'r', join(dir, 'missing'))).toBeNull();
  });

  it('reports a checkout it could not check instead of passing it', async () => {
    dir = scratchDir();
    const window = await new CheckoutGuard({ platform: 'win32', dataDir: join(dir, 'home') }).open('p', 'r', join(dir, 'missing'));
    expect(await window!.close()).toEqual({ kind: 'unchecked', error: expect.any(String), others: 0 });
  });

  it('stops every overlapping write run that saw the change, and counts the others', async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    const guard = new CheckoutGuard({ platform: 'win32', dataDir: join(dir, 'home') });
    const a = await guard.open('p1', 'run-a', repo);
    const b = await guard.open('p1', 'run-b', repo);
    // Another project's run is not one of this checkout's others.
    const elsewhere = await guard.open('p2', 'run-x', await makeRepo(dir, 'other'));
    writeFileSync(join(repo, 'stray.txt'), 'written outside the worktree\n');
    expect(await a!.close()).toEqual({ kind: 'changed', paths: ['stray.txt'], count: 1, others: 1 });
    const c = await guard.open('p1', 'run-c', repo);
    expect(await b!.close()).toEqual({ kind: 'changed', paths: ['stray.txt'], count: 1, others: 2 });
    // c began after the change: its own window saw nothing.
    expect(await c!.close()).toBeNull();
    expect(await elsewhere!.close()).toBeNull();
  });

  it("does not count Orqestria's own announced move of the checked-out branch, only another one", async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    const { from, to } = await branchAhead(repo, 'feature');
    const guard = new CheckoutGuard({ platform: 'win32', dataDir: join(dir, 'home') });

    const own = await guard.open('p', 'r', repo);
    const moved = guard.allowMove({ projectId: 'p', ref: 'refs/heads/main', from, to });
    await git(repo, ['merge', '-q', '--ff-only', 'feature']);
    moved(true);
    expect(await own!.close()).toBeNull();

    // Moving it back was not announced; nor is an announcement for another project or branch enough.
    guard.allowMove({ projectId: 'other', ref: 'refs/heads/main', from: to, to: from });
    guard.allowMove({ projectId: 'p', ref: 'refs/heads/feature', from: to, to: from });
    const agent = await guard.open('p', 'r', repo);
    await git(repo, ['reset', '-q', '--hard', from]);
    expect(await agent!.close()).toEqual({ kind: 'changed', paths: ['.git/refs/heads/main'], count: 1, others: 0 });
  });

  it("accepts Orqestria's fast-forward of the branch a checked-out symbolic ref names, and a loop planted there is unchecked", async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    const { from, to } = await branchAhead(repo, 'feature');
    await git(repo, ['symbolic-ref', 'refs/heads/alias', 'refs/heads/main']);
    await git(repo, ['checkout', '-q', 'alias']);
    const guard = new CheckoutGuard({ platform: 'win32', dataDir: join(dir, 'home') });

    const own = await guard.open('p', 'r', repo);
    const moved = guard.allowMove({ projectId: 'p', ref: 'refs/heads/main', from, to });
    await git(repo, ['merge', '-q', '--ff-only', 'feature']);
    moved(true);
    expect(await own!.close()).toBeNull();

    // HEAD and every settings file stay as they were; the symbolic ref now loops.
    const looped = await guard.open('p', 'r', repo);
    writeFileSync(join(repo, '.git', 'refs', 'heads', 'alias'), 'ref: refs/heads/loop\n');
    writeFileSync(join(repo, '.git', 'refs', 'heads', 'loop'), 'ref: refs/heads/alias\n');
    expect(await looped!.close()).toEqual({ kind: 'unchecked', error: 'could not tell which commit the current branch of your project folder (refs/heads/alias) points to', others: 0 });
  });

  it('withdraws a move that did not happen, so an agent cannot make it afterwards', async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    const { from, to } = await branchAhead(repo, 'feature');
    const guard = new CheckoutGuard({ platform: 'win32', dataDir: join(dir, 'home') });
    // An integration that found the checkout dirty: announced, then not made.
    guard.allowMove({ projectId: 'p', ref: 'refs/heads/main', from, to })(false);

    const agent = await guard.open('p', 'r', repo);
    await git(repo, ['merge', '-q', '--ff-only', 'feature']);
    expect(await agent!.close()).toEqual({ kind: 'changed', paths: ['.git/refs/heads/main'], count: 1, others: 0 });
  });

  it('keeps a made move for every window open while it was made, and for no later one', async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    const { from, to } = await branchAhead(repo, 'feature');
    const guard = new CheckoutGuard({ platform: 'win32', dataDir: join(dir, 'home') });
    const a = await guard.open('p', 'run-a', repo);
    const b = await guard.open('p', 'run-b', repo);
    const moved = guard.allowMove({ projectId: 'p', ref: 'refs/heads/main', from, to });
    await git(repo, ['merge', '-q', '--ff-only', 'feature']);
    moved(true);
    // One window's match does not use the move up for the other.
    expect(await a!.close()).toBeNull();
    expect(await b!.close()).toBeNull();

    // The person moves the branch back between runs; the same move made again is not Orqestria's.
    await git(repo, ['reset', '-q', '--hard', from]);
    const later = await guard.open('p', 'run-c', repo);
    await git(repo, ['merge', '-q', '--ff-only', 'feature']);
    expect(await later!.close()).toEqual({ kind: 'changed', paths: ['.git/refs/heads/main'], count: 1, others: 0 });
  });

  it('finds the real move behind an older one from the same commit', async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    const first = await branchAhead(repo, 'first');
    const { from, to } = await branchAhead(repo, 'feature');
    const guard = new CheckoutGuard({ platform: 'win32', dataDir: join(dir, 'home') });
    const window = await guard.open('p', 'r', repo);
    // While this window is open, Orqestria moves main to `first`, the person moves it back, and
    // Orqestria then moves it to `to`.
    const movedFirst = guard.allowMove({ projectId: 'p', ref: 'refs/heads/main', from, to: first.to });
    await git(repo, ['merge', '-q', '--ff-only', 'first']);
    movedFirst(true);
    await git(repo, ['reset', '-q', '--hard', from]);
    const moved = guard.allowMove({ projectId: 'p', ref: 'refs/heads/main', from, to });
    await git(repo, ['merge', '-q', '--ff-only', 'feature']);
    moved(true);
    expect(await window!.close()).toBeNull();
  });

  it('notices a rewritten .git/commondir and runs no git through the folder it points at', async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    const { gitFolder, marker } = await plantedGitFolder(dir);
    const window = await new CheckoutGuard({ platform: 'win32', dataDir: join(dir, 'home') }).open('p', 'r', repo);
    writeFileSync(join(repo, '.git', 'commondir'), `${gitFolder}\n`);
    touchLater(join(repo, 'README.md'));
    expect(await window!.close()).toEqual({ kind: 'changed', paths: ['.git/commondir'], count: 1, others: 0 });
    expect(existsSync(marker)).toBe(false);
    // The planted filter is live: a git status that follows the commondir and keeps content filters on runs it.
    await git(repo, ['status', '--porcelain'], { allowFailure: true, ownerContentFilters: true });
    expect(existsSync(marker)).toBe(true);
  });

  it('pins git to the Git folders found before the run', async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    const { gitFolder, marker } = await plantedGitFolder(dir);
    const options = { dataDir: join(dir, 'home') };
    const before = await snapshotCheckout(repo, options);
    writeFileSync(join(repo, '.git', 'commondir'), `${gitFolder}\n`);
    touchLater(join(repo, 'README.md'));
    const planted = await snapshotCheckout(repo, { ...options, since: before });
    expect(changedPaths(before, planted)).toEqual(['.git/commondir']);
    // Even when the commondir is rewritten after the settings were read, git keeps to the folders
    // found before: the planted filter does not run, and the branch is read from the real one.
    // git status's own ref lookup still follows the commondir, so it may list more or fewer staged
    // entries; the settings read after the git calls reports the commondir itself (see the next test).
    const after = await snapshotCheckout(repo, { ...options, since: { ...before, gitSettings: planted.gitSettings } });
    expect(existsSync(marker)).toBe(false);
    expect(after.tip).toEqual(before.tip);
  });

  it('notices a linked-worktree checkout whose .git file now points at another Git folder', async () => {
    dir = scratchDir();
    const main = await makeRepo(dir);
    const checkout = join(dir, 'linked');
    await git(main, ['worktree', 'add', '-q', '-b', 'linked', checkout]);
    const window = await new CheckoutGuard({ platform: 'win32', dataDir: join(dir, 'home') }).open('p', 'r', checkout);
    const shadow = join(dir, 'shadow');
    cpSync(join(main, '.git', 'worktrees', 'linked'), shadow, { recursive: true });
    rewrite(join(checkout, '.git'), `gitdir: ${shadow}\n`);
    expect(await window!.close()).toEqual({ kind: 'changed', paths: ['.git'], count: 1, others: 0 });
  });

  it('keeps the first 20 paths and the count', async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    const window = await new CheckoutGuard({ platform: 'win32', dataDir: join(dir, 'home') }).open('p', 'r', repo);
    for (let i = 10; i < 35; i++) writeFileSync(join(repo, `f${i}.txt`), `${i}\n`);
    const finding = await window!.close();
    expect(finding).toMatchObject({ kind: 'changed', count: 25, others: 0 });
    expect(finding?.kind === 'changed' && finding.paths).toEqual(Array.from({ length: 20 }, (_, i) => `f${i + 10}.txt`));
  });
});

describe('the run guard in the orchestrator', () => {
  const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
  let checkout = '';

  /** Write phases change a file in their worktree; `lead` adds what a phase does besides. */
  const script = (lead?: (req: ExecutionRequest) => Promise<void> | void): ScriptFn => async (req) => {
    if (req.role === 'reviewer') return { answer: APPROVE };
    if (req.mode !== 'workspace_write') return { answer: `# ${req.phase}\n\nContent.` };
    writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase} by ${req.agent.name}\n`);
    await lead?.(req);
    return { answer: 'changed files' };
  };

  async function setup(guardPlatform: NodeJS.Platform, lead?: (req: ExecutionRequest) => Promise<void> | void, settings: Record<string, unknown> = {}) {
    dir = scratchDir();
    const backend = new ScriptedBackend({ script: script(lead) });
    const rt = makeRuntime(dir, {}, { backend, guardPlatform });
    runtimes.push(rt);
    checkout = await makeRepo(dir);
    const project = await rt.projects.register({ repoPath: checkout, settings }, 'test');
    for (const a of [{ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, { name: 'Maya', role: 'Code reviewer', provider: 'codex' }, { name: 'Nova', role: 'QA reviewer', provider: 'antigravity' }]) {
      rt.agents.create({ ...a, preferredModel: null, fallbackModels: [] } as never, 'test');
    }
    return { rt, backend, project };
  }

  const calls = (b: ScriptedBackend, role: 'lead' | 'reviewer', phase: string) => b.calls.filter((c) => c.role === role && c.phase === phase);
  const types = (rt: Runtime, projectId: string) => rt.events.readAfter({ projectId, limit: 5000 }).map((e) => e.type);
  const stray = (req: ExecutionRequest) => {
    if (req.phase === 'implementation') writeFileSync(join(checkout, 'stray.txt'), 'written outside the worktree\n');
  };

  it('stops the item at approval when the checkout changed during a run', async () => {
    const { rt, backend, project } = await setup('win32', stray);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();

    const run = rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('waiting_approval');
    expect(rt.workItems.get(item.id).state).toBe('waiting_approval');
    const implementation = rt.orchestrator.attempts(run.id).filter((a) => a.phase === 'implementation');
    expect(implementation.map((a) => a.state)).toEqual(['waiting_approval']);
    // The phase's result is kept; its reviews wait for the person.
    expect(implementation[0]!.artifactId).not.toBeNull();
    expect(calls(backend, 'reviewer', 'implementation')).toHaveLength(0);
    const pending = rt.orchestrator.approvals(project.id, 'pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]!.summary).toContain('Implementation for "Add health check". While this agent ran, files in your project folder changed: stray.txt. On Windows the CLIs cannot be fully confined. Check them, then approve to continue.');
    expect(types(rt, project.id)).toContain('run.checkout_changed');
  });

  it('continues after approval with the kept result', async () => {
    const { rt, backend, project } = await setup('win32', stray);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    const kept = rt.orchestrator.attempts(run.id).find((a) => a.phase === 'implementation')!.artifactId;

    rt.orchestrator.decideApproval(rt.orchestrator.approvals(project.id, 'pending')[0]!.id, 'approve', 'gabor');
    await rt.orchestrator.waitForIdle();

    expect(rt.workItems.get(item.id).state).toBe('done');
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');
    const implementation = rt.orchestrator.attempts(run.id).filter((a) => a.phase === 'implementation');
    expect(implementation.map((a) => `${a.state}:${a.artifactId}`)).toEqual([`complete:${kept}`]);
    // The lead did not run again; the reviewers judged the kept result.
    expect(calls(backend, 'lead', 'implementation')).toHaveLength(1);
    expect(calls(backend, 'reviewer', 'implementation')).toHaveLength(1);
    expect(calls(backend, 'reviewer', 'implementation').every((c) => c.prompt.includes('+implementation by'))).toBe(true);
    // The guard never undoes anything, and the later write phase did not stop again for it.
    expect(readFileSync(join(checkout, 'stray.txt'), 'utf8')).toBe('written outside the worktree\n');
    expect(rt.orchestrator.approvals(project.id).map((a) => a.state)).toEqual(['approved']);
  });

  it("asks again at the phase's own approval gate, whose approval completes the phase", async () => {
    const { rt, backend, project } = await setup('win32', stray, { approvalPhases: ['implementation'] });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const approve = async () => {
      const pending = rt.orchestrator.approvals(project.id, 'pending');
      expect(pending).toHaveLength(1);
      rt.orchestrator.decideApproval(pending[0]!.id, 'approve', 'gabor');
      await rt.orchestrator.waitForIdle();
      return pending[0]!.summary;
    };

    expect(await approve()).toContain('files in your project folder changed: stray.txt.');
    expect(await approve()).toContain('Reviews: ');
    expect(rt.workItems.get(item.id).state).toBe('done');
    expect(calls(backend, 'reviewer', 'implementation')).toHaveLength(1);
  });

  it('follows the existing path when the person asks for changes instead', async () => {
    const { rt, backend, project } = await setup('win32', stray);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;

    rt.orchestrator.decideApproval(rt.orchestrator.approvals(project.id, 'pending')[0]!.id, 'request_changes', 'gabor', 'Leave my checkout alone');
    await rt.orchestrator.waitForIdle();

    expect(rt.orchestrator.attempts(run.id).filter((a) => a.phase === 'implementation').map((a) => a.state)).toEqual(['revision_requested', 'complete']);
    expect(calls(backend, 'lead', 'implementation')[1]!.prompt).toContain('Leave my checkout alone');
    expect(rt.workItems.get(item.id).state).toBe('done');
  });

  it('stops at approval when the checkout could not be checked', async () => {
    const { rt, project } = await setup('win32', (req) => {
      // A broken index makes git status fail in the person's checkout (the task worktree has its own).
      if (req.phase === 'implementation') writeFileSync(join(checkout, '.git', 'index'), 'not an index');
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();

    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('waiting_approval');
    const [approval] = rt.orchestrator.approvals(project.id, 'pending');
    expect(approval!.summary).toContain('While this agent ran, Orqestria could not check your project folder for changes (git status failed: ');
    expect(types(rt, project.id)).toContain('run.checkout_unchecked');
  });

  it('stops every overlapping write run that saw the change, and says how many overlapped', async () => {
    let arrived = 0;
    let bothIn!: () => void;
    const together = new Promise<void>((resolve) => (bothIn = resolve));
    let wrote!: () => void;
    const written = new Promise<void>((resolve) => (wrote = resolve));
    const { rt, project } = await setup('win32', async (req) => {
      if (req.phase !== 'implementation') return;
      if (++arrived === 2) bothIn();
      await together;
      if (req.prompt.includes('Alpha')) {
        writeFileSync(join(checkout, 'stray.txt'), 'written outside the worktree\n');
        wrote();
      } else {
        await written;
      }
    });
    // Parallel starts need a fresh quota reading (providerMonitor.ts, quotaFreshness).
    rt.monitor.recordProbe((['claude-code', 'codex', 'antigravity'] as const).map((provider) => ({ provider, window: 'test', source: 'synthetic', observedAt: new Date().toISOString(), usedPercent: 0 })));
    const alpha = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Alpha' }, 'gabor');
    const beta = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Beta' }, 'gabor');
    await rt.orchestrator.start(alpha.id, 'gabor');
    await rt.orchestrator.start(beta.id, 'gabor');
    await rt.orchestrator.waitForIdle();

    expect([rt.workItems.get(alpha.id).state, rt.workItems.get(beta.id).state]).toEqual(['waiting_approval', 'waiting_approval']);
    const summaries = rt.orchestrator.approvals(project.id, 'pending').map((a) => a.summary);
    expect(summaries).toHaveLength(2);
    for (const summary of summaries) {
      expect(summary).toContain('files in your project folder changed: stray.txt. 1 other agent was also working on this project at the same time.');
    }
  }, 20_000);

  it("is not stopped by Orqestria's own worktree for another task", async () => {
    let rt!: Runtime;
    let other = '';
    const setupResult = await setup('win32', async (req) => {
      // Starting a task adds its worktree to the person's repository while this write run is in flight.
      if (req.phase === 'implementation' && req.prompt.includes('Alpha')) await rt.orchestrator.start(other, 'gabor');
    });
    rt = setupResult.rt;
    const { project } = setupResult;
    const alpha = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Alpha' }, 'gabor');
    other = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Beta' }, 'gabor').id;
    await rt.orchestrator.start(alpha.id, 'gabor');
    await rt.orchestrator.waitForIdle();

    expect([rt.workItems.get(alpha.id).state, rt.workItems.get(other).state]).toEqual(['done', 'done']);
    expect(rt.orchestrator.approvals(project.id)).toEqual([]);
  }, 20_000);

  it('stops the item when an agent commits in the checkout', async () => {
    const { rt, project } = await setup('win32', async (req) => {
      if (req.phase !== 'implementation') return;
      writeFileSync(join(checkout, 'README.md'), '# changed and committed outside the worktree\n');
      await commit(checkout, 'agent commit', { all: true });
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();

    expect(rt.workItems.get(item.id).state).toBe('waiting_approval');
    expect(rt.orchestrator.approvals(project.id, 'pending')[0]!.summary).toContain('files in your project folder changed: .git/refs/heads/main.');
  });

  it('stops the item when an agent switches the checkout to another branch', async () => {
    const { rt, project } = await setup('win32', async (req) => {
      if (req.phase === 'implementation') await git(checkout, ['checkout', '-q', '-b', 'agent-work']);
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();

    expect(rt.workItems.get(item.id).state).toBe('waiting_approval');
    expect(rt.orchestrator.approvals(project.id, 'pending')[0]!.summary).toContain('files in your project folder changed: .git/HEAD.');
  });

  it("is not stopped by Orqestria's own integration fast-forward of the checked-out branch", async () => {
    let rt!: Runtime;
    let finished = '';
    const setupResult = await setup('win32', async (req) => {
      // A person integrates finished work while this write run is in flight.
      if (req.phase === 'implementation' && req.prompt.includes('Beta')) await rt.integration.integrate(finished, 'gabor');
    });
    rt = setupResult.rt;
    const { project } = setupResult;
    finished = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Alpha' }, 'gabor').id;
    await rt.orchestrator.start(finished, 'gabor');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(finished).state).toBe('done');
    const before = (await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim();

    const beta = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Beta' }, 'gabor');
    await rt.orchestrator.start(beta.id, 'gabor');
    await rt.orchestrator.waitForIdle();

    const [integration] = rt.integration.list(finished);
    expect(integration).toMatchObject({ state: 'completed', baseSha: before, details: { method: 'fast-forward of the checked-out branch' } });
    expect((await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(integration!.mergeSha);
    expect(rt.workItems.get(beta.id).state).toBe('done');
    expect(rt.orchestrator.approvals(project.id)).toEqual([]);
  }, 20_000);

  it('stops the item when an agent points the checkout at another Git folder', async () => {
    const { rt, project } = await setup('win32', (req) => {
      if (req.phase !== 'implementation') return;
      const shadow = join(checkout, '..', 'shadow.git');
      cpSync(join(checkout, '.git'), shadow, { recursive: true });
      writeFileSync(join(checkout, '.git', 'commondir'), `${shadow}\n`);
    });
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();

    expect(rt.workItems.get(item.id).state).toBe('waiting_approval');
    expect(rt.orchestrator.approvals(project.id, 'pending')[0]!.summary).toContain('files in your project folder changed: .git/commondir.');
  });

  it('stops the item when an agent makes the move of an integration that did not happen', async () => {
    let kept = '';
    const { rt, project } = await setup('win32', async (req) => {
      if (req.phase === 'implementation' && req.prompt.includes('Beta')) await git(checkout, ['merge', '-q', '--ff-only', kept]);
    });
    const alpha = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Alpha' }, 'gabor');
    await rt.orchestrator.start(alpha.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    // The person has uncommitted work, so the integration keeps its result on a branch instead.
    const editing = await unsavedEditInMergedFile(rt, checkout, alpha.id, '# the person is editing this\n');
    const integration = await rt.integration.integrate(alpha.id, 'gabor');
    expect(integration.state).toBe('checkout_dirty');
    kept = String(integration.details.keptOnBranch);
    // The person puts the edit away; the agent's own fast-forward below is then possible.
    if ((await git(checkout, ['ls-files', '--error-unmatch', editing], { allowFailure: true })).exitCode === 0) await git(checkout, ['checkout', '--', editing]);
    else rmSync(join(checkout, editing));

    const beta = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Beta' }, 'gabor');
    await rt.orchestrator.start(beta.id, 'gabor');
    await rt.orchestrator.waitForIdle();

    expect((await git(checkout, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(integration.mergeSha);
    expect(rt.workItems.get(beta.id).state).toBe('waiting_approval');
    expect(rt.orchestrator.approvals(project.id, 'pending')[0]!.summary).toContain('files in your project folder changed: .git/refs/heads/main.');
  }, 20_000);

  it('does nothing on darwin', async () => {
    const { rt, backend, project } = await setup('darwin', stray);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();

    expect(existsSync(join(checkout, 'stray.txt'))).toBe(true);
    expect(rt.workItems.get(item.id).state).toBe('done');
    expect(rt.orchestrator.approvals(project.id)).toEqual([]);
    expect(calls(backend, 'reviewer', 'implementation')).toHaveLength(1);
    expect(types(rt, project.id).filter((t) => t.startsWith('run.checkout_'))).toEqual([]);
  });
});
