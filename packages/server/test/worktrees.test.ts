import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { git, gitText } from '../src/git.ts';
import * as gitTools from '../src/git.ts';
import { KeyedMutex } from '../src/locks.ts';
import type { Runtime } from '../src/runtime.ts';
import { slug, WorktreeManager } from '../src/worktrees.ts';
import { DiskWatch } from '../src/diskWatch.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const listing = vi.hoisted(() => ({ asOnWindows: false }));
vi.mock('../src/git.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/git.ts')>();
  return {
    ...actual,
    // Git on Windows prints C:/… for a worktree Orqestria stored as C:\…, and not always in the
    // same case. A test sets `asOnWindows` to make the listing differ from the stored path both
    // ways (upper case, other slashes).
    gitText: async (cwd: string, args: string[]) => {
      const text = await actual.gitText(cwd, args);
      if (!listing.asOnWindows || args[0] !== 'worktree' || args[1] !== 'list') return text;
      return text.replace(/^worktree (.*)$/gm, (_line, path: string) => `worktree ${path.toUpperCase().replace(/\//g, '\\')}`);
    },
    git: async (...call: Parameters<typeof actual.git>) => {
      const result = await actual.git(...call);
      const args = call[1];
      if (!listing.asOnWindows || args[0] !== 'worktree' || args[1] !== 'list') return result;
      return { ...result, stdout: result.stdout.replace(/^worktree (.*)$/gm, (_line, path: string) => `worktree ${path.toUpperCase().replace(/\//g, '\\')}`) };
    },
  };
});

let dir: string;
let rt: Runtime;
let repo: string;
let projectId: string;

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  repo = await makeRepo(dir);
  projectId = (await rt.projects.register({ repoPath: repo }, 't')).id;
});

afterEach(() => {
  vi.restoreAllMocks();
  listing.asOnWindows = false;
  rt.close();
  cleanup(dir);
});

/** A path with forward slashes only, the way Git prints a Windows path. */
const slashes = (path: string) => path.replaceAll('\\', '/');

const newItem = (title = 'Fix the login redirect') => rt.workItems.create({ projectId, type: 'task', title }, 't');

describe('finalizing integrated worktrees', () => {
  async function integrated(withRetainedCandidate = false) {
    const item = newItem();
    const wt = await rt.worktrees.create(item.id, { actor: 't' });
    writeFileSync(join(wt.path, '.gitignore'), 'node_modules/\nvendor/\n*.sqlite\n.env\nbuild/\n');
    writeFileSync(join(wt.path, 'feature.txt'), 'complete\n');
    // The feature changes README.md too, so the person's unsaved edit there holds the merge.
    if (withRetainedCandidate) writeFileSync(join(wt.path, 'README.md'), 'feature readme\n');
    const commit = await rt.worktrees.checkpoint(wt.id, { actor: 't', message: 'Complete feature' });
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(item.id);
    if (withRetainedCandidate) {
      writeFileSync(join(repo, 'README.md'), 'person editing');
      expect((await rt.integration.integrate(item.id, 't')).state).toBe('checkout_dirty');
      await git(repo, ['restore', 'README.md']);
      writeFileSync(join(repo, 'main-progress.txt'), 'new main commit');
      await git(repo, ['add', 'main-progress.txt']);
      await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Advance main']);
    }
    const integration = await rt.integration.integrate(item.id, 't');
    expect(integration.state).toBe('completed');
    return { wt, item, commit: commit!, integration };
  }

  it('removes an integrated worktree on Windows, where Git spells its path another way', async () => {
    const { wt } = await integrated();
    const windows = new WorktreeManager({ db: rt.db, events: rt.events, config: rt.config, projects: rt.projects, workItems: rt.workItems, locks: new KeyedMutex(), platform: 'win32' });
    listing.asOnWindows = true;
    expect((await windows.finalizeIntegrated(wt.id, { actor: 't' })).status).toBe('removed');
    expect(existsSync(wt.path)).toBe(false);
  });

  it('removes only the integrated worktree and branch, is idempotent and retains task history', async () => {
    const { wt, commit, integration } = await integrated();
    const other = await rt.worktrees.create(newItem('Other work').id, { actor: 't' });
    mkdirSync(join(wt.path, 'node_modules'));
    writeFileSync(join(wt.path, 'node_modules', 'dependency.js'), 'reinstallable');
    expect((await rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).status).toBe('removed');
    expect(existsSync(wt.path)).toBe(false);
    expect((await git(repo, ['show-ref', '--verify', `refs/heads/${wt.branch}`], { allowFailure: true })).exitCode).not.toBe(0);
    expect(existsSync(other.path)).toBe(true);
    expect((await rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).status).toBe('removed');
    expect(rt.events.matching(projectId, 'worktree.finalized', 'worktreeId', wt.id)).toHaveLength(1);
    expect(rt.events.matching(projectId, 'worktree.finalized', 'worktreeId', wt.id)[0]?.payload).toMatchObject({ branchSha: commit.sha, mergeSha: integration.mergeSha, baseSha: wt.baseSha });
    writeFileSync(join(repo, 'unrelated.txt'), 'later main work');
    await git(repo, ['add', 'unrelated.txt']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Later main work']);
    expect((await rt.worktrees.commits(wt.id)).map((c) => c.sha)).toEqual([commit.sha]);
    expect((await rt.worktrees.commitDiff(wt.id, commit.sha)).patch).toContain('+complete');
  });

  // Orqestria Finance 2026-12-21: a finished task's folder had vanished, and its merge died while it prepared the checks.
  it('merges finished work whose folder vanished, from its branch', async () => {
    const item = newItem();
    const wt = await rt.worktrees.create(item.id, { actor: 't' });
    writeFileSync(join(wt.path, 'feature.txt'), 'complete\n');
    await rt.worktrees.checkpoint(wt.id, { actor: 't', message: 'Complete feature' });
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(item.id);
    rt.projects.update(projectId, { settings: { testCommand: [process.execPath, '-e', '0'] } }, 't');
    rmSync(wt.path, { recursive: true });
    expect((await rt.integration.integrate(item.id, 't')).state).toBe('completed');
    expect((await git(repo, ['show', 'main:feature.txt'])).stdout).toBe('complete\n');
  });

  it('clears a folder whose work reached the default branch with another merge', async () => {
    const item = newItem();
    const wt = await rt.worktrees.create(item.id, { actor: 't' });
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(item.id);
    expect((await rt.integration.integrate(item.id, 't')).state).toBe('nothing_to_integrate');
    await new DiskWatch({ home: rt.config.home, worktreeRoot: rt.config.worktreeRoot, db: rt.db, events: rt.events, worktrees: rt.worktrees,
      notices: { notify: () => undefined }, space: async () => ({ freeBytes: 300 * 1024 ** 3, totalBytes: 500 * 1024 ** 3 }) }).look();
    expect(rt.worktrees.get(wt.id).status).toBe('removed');
  });

  it('requires a recorded integration into the configured default branch', async () => {
    const item = newItem();
    const wt = await rt.worktrees.create(item.id, { actor: 't' });
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(item.id);
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict' });
    expect(existsSync(wt.path)).toBe(true);
    await git(repo, ['branch', 'release']);
    await rt.integration.integrate(item.id, 't', { targetBranch: 'release' });
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('finalizes a recorded nothing-to-integrate result', async () => {
    const item = newItem();
    const wt = await rt.worktrees.create(item.id, { actor: 't' });
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(item.id);
    expect((await rt.integration.integrate(item.id, 't')).state).toBe('nothing_to_integrate');
    expect((await rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).status).toBe('removed');
  });

  it('never follows a replaced task ref into the default branch', async () => {
    const item = newItem();
    const wt = await rt.worktrees.create(item.id, { actor: 't' });
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(item.id);
    await rt.integration.integrate(item.id, 't');
    await git(repo, ['symbolic-ref', `refs/heads/${wt.branch}`, 'refs/heads/main']);
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict' });
    expect(await gitText(repo, ['rev-parse', 'main'])).toBe(wt.baseSha);
    expect(existsSync(wt.path)).toBe(true);
  });

  it('refuses incomplete work and open or blocked runs', async () => {
    const { wt, item } = await integrated();
    rt.db.prepare("UPDATE work_items SET state = 'running' WHERE id = ?").run(item.id);
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict' });
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(item.id);
    for (const state of ['active', 'paused', 'waiting_approval', 'blocked']) {
      rt.db.prepare('INSERT INTO runs (id, project_id, work_item_id, template, phases, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(`run-${state}`, projectId, item.id, 'task', '[]', state, '2026-10-25', '2026-10-25');
      await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict' });
      rt.db.prepare('DELETE FROM runs WHERE id = ?').run(`run-${state}`);
    }
    expect(existsSync(wt.path)).toBe(true);
  });

  it('rechecks main ancestry on repeated completion and preserves a recreated branch', async () => {
    const { wt, commit } = await integrated();
    await rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' });
    await git(repo, ['branch', wt.branch, 'main']);
    expect((await rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).status).toBe('removed');
    expect(await gitText(repo, ['rev-parse', wt.branch])).toBe(await gitText(repo, ['rev-parse', 'main']));
    expect((await rt.worktrees.commits(wt.id)).map((c) => c.sha)).toEqual([commit.sha]);
    await git(repo, ['reset', '--hard', wt.baseSha]);
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('cleans up a worktree whose packages list more than a few megabytes of files', async () => {
    // Orqestria Finance 2026-12-15: node_modules listed 71,000 files (4.5 MB), the listing was cut at 4 MiB, and every
    // finished task's folder (1.6-3 GB each) stayed, 55 times since November, until the disk was full.
    const { wt } = await integrated();
    const dir = join(wt.path, 'node_modules', 'pkg');
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 22_000; i++) writeFileSync(join(dir, `${String(i).padStart(6, '0')}-${'x'.repeat(190)}.js`), '');
    expect((await rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).status).toBe('removed');
    expect(existsSync(wt.path)).toBe(false);
  }, 120_000);

  it('retains the worktree when ignored-file inspection is truncated', async () => {
    const { wt } = await integrated();
    const runGit = gitTools.git;
    vi.spyOn(gitTools, 'git').mockImplementation(async (cwd, args, options) => {
      if (args[0] === 'ls-files' && args.includes('--ignored')) return { stdout: 'node_modules/dependency.js\0', stderr: '', exitCode: 0, truncated: true };
      return runGit(cwd, args, options);
    });
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict' });
    expect(existsSync(wt.path)).toBe(true);
  });

  // The person's later merge from the board makes a merge of its own, so the recovery branch's merge never reaches main;
  // it holds nothing main lacks when its parents are on main and its tree is their automatic merge.
  it.each([false, true])('releases a recorded retained integration branch whose merge is on main or holds only work main has: merged into main %s', async (mergeCandidate) => {
    const { wt, item } = await integrated(true);
    const kept = `cai/integrated/${item.id.slice(0, 8)}`;
    if (mergeCandidate) await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'merge', '--no-edit', kept]);
    expect((await rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).status).toBe('removed');
    expect((await git(repo, ['show-ref', '--verify', `refs/heads/${kept}`], { allowFailure: true })).exitCode).not.toBe(0);
  });

  it('keeps a retained integration branch whose merge holds work main no longer has', async () => {
    const item = newItem();
    const wt = await rt.worktrees.create(item.id, { actor: 't' });
    writeFileSync(join(wt.path, 'feature.txt'), 'complete\n');
    writeFileSync(join(wt.path, 'README.md'), 'feature readme\n');
    await rt.worktrees.checkpoint(wt.id, { actor: 't', message: 'Complete feature' });
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(item.id);
    // The failed merge is made on main work that is taken back before the item is merged again.
    writeFileSync(join(repo, 'later.txt'), 'main work');
    await git(repo, ['add', 'later.txt']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Main work']);
    writeFileSync(join(repo, 'README.md'), 'person editing');
    expect((await rt.integration.integrate(item.id, 't')).state).toBe('checkout_dirty');
    await git(repo, ['restore', 'README.md']);
    await git(repo, ['reset', '-q', '--hard', 'HEAD~1']);
    expect((await rt.integration.integrate(item.id, 't')).state).toBe('completed');
    const kept = `cai/integrated/${item.id.slice(0, 8)}`;
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict', details: { keptOnBranch: kept } });
    expect(existsSync(wt.path)).toBe(true);
    expect((await git(repo, ['show-ref', '--verify', `refs/heads/${kept}`], { allowFailure: true })).exitCode).toBe(0);
  });

  it('keeps the worktree when an uncommitted file would be lost', async () => {
    const { wt } = await integrated();
    writeFileSync(join(wt.path, 'note.txt'), 'keep this data');
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict' });
    expect(existsSync(join(wt.path, 'note.txt'))).toBe(true);
    expect(rt.worktrees.get(wt.id).status).toBe('active');
  });

  // A merged task once waited for its person on a package manager's own index (pnpm 11's store keeps an
  // index.db) that an agent's tool had put under vendor/: a question no one could answer. Local data in
  // packages is moved aside like any other ignored file, and the reinstallable rest goes with the worktree.
  it.each([
    ['node_modules/customer.sqlite', 'keep this data'],
    ['node_modules/pkg/.env', 'APP_KEY=local'],
    ['vendor/inspection/pnpm-store/v11/index.db', 'store index'],
    ['vendor/tool/state', 'SQLite format 3\0 without an extension'],
  ])('moves %s, local data inside packages, to the preserved files and cleans up', async (file, content) => {
    const { wt } = await integrated();
    mkdirSync(dirname(join(wt.path, file)), { recursive: true });
    writeFileSync(join(wt.path, file), content);
    writeFileSync(join(dirname(join(wt.path, file)), 'reinstallable.js'), 'reinstallable');
    expect((await rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).status).toBe('removed');
    expect(existsSync(wt.path)).toBe(false);
    const preserved = join(rt.config.home, 'preserved-files', wt.id);
    expect(readFileSync(join(preserved, file), 'utf8')).toBe(content);
    expect(existsSync(join(preserved, dirname(file), 'reinstallable.js'))).toBe(false);
    expect(rt.events.matching(projectId, 'worktree.ignored_preserved', 'worktreeId', wt.id)[0]?.payload).toMatchObject({ paths: [file] });
  });

  it.each(['.env', 'customer.sqlite', 'build/manifest.json'])('moves %s, which Git ignores, to the preserved files and cleans up', async (file) => {
    const { wt } = await integrated();
    mkdirSync(dirname(join(wt.path, file)), { recursive: true });
    writeFileSync(join(wt.path, file), 'keep this data');
    mkdirSync(join(wt.path, 'node_modules'));
    writeFileSync(join(wt.path, 'node_modules', 'dependency.js'), 'reinstallable');
    expect((await rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).status).toBe('removed');
    expect(existsSync(wt.path)).toBe(false);
    const preserved = join(rt.config.home, 'preserved-files', wt.id);
    expect(readFileSync(join(preserved, file), 'utf8')).toBe('keep this data');
    // Packages are reinstallable: they go with the worktree.
    expect(existsSync(join(preserved, 'node_modules'))).toBe(false);
    expect(rt.events.matching(projectId, 'worktree.ignored_preserved', 'worktreeId', wt.id)[0]?.payload).toMatchObject({ paths: [file.split('/')[0]] });
  });

  // Orqestria Finance 2026-12-16: an ignored test folder was moved whole, then a database inside it was moved again on its
  // own; its place was taken by the first move, so every cleanup of the merged task stopped and kept gigabytes.
  it('moves an ignored folder once, with the local data inside it, and cleans up', async () => {
    const { wt } = await integrated();
    mkdirSync(join(wt.path, 'build', 'node_modules'), { recursive: true });
    writeFileSync(join(wt.path, 'build', 'node_modules', 'paper.sqlite'), 'test book');
    writeFileSync(join(wt.path, 'build', 'report.txt'), 'report');
    expect((await rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).status).toBe('removed');
    expect(existsSync(wt.path)).toBe(false);
    const preserved = join(rt.config.home, 'preserved-files', wt.id);
    expect(readFileSync(join(preserved, 'build', 'node_modules', 'paper.sqlite'), 'utf8')).toBe('test book');
    expect(readFileSync(join(preserved, 'build', 'report.txt'), 'utf8')).toBe('report');
  });

  // The owner (2026-12-16): the disk filled up. Merged work whose cleanup stopped once kept its folder, and check copies
  // an interrupted runtime left behind stayed; the watch clears both before the space runs out, and says when it cannot.
  it('clears a merged folder whose cleanup stopped once, and check copies left for hours, and tells the person when space stays short', async () => {
    const { wt } = await integrated();
    const copies = join(rt.config.worktreeRoot, projectId);
    mkdirSync(join(copies, '_mutation-check-old'), { recursive: true });
    writeFileSync(join(copies, '_mutation-check-old', 'file.ts'), 'old');
    mkdirSync(join(copies, '_mutation-check-new'), { recursive: true });
    const hours = (n: number) => n * 3_600_000;
    const old = new Date(Date.now() - hours(13));
    utimesSync(join(copies, '_mutation-check-old', 'file.ts'), old, old);
    utimesSync(join(copies, '_mutation-check-old'), old, old);
    const told: unknown[] = [];
    let now = Date.now();
    const watch = new DiskWatch({ home: rt.config.home, worktreeRoot: rt.config.worktreeRoot, db: rt.db, events: rt.events, worktrees: rt.worktrees,
      notices: { notify: (notice) => { told.push(notice); } }, space: async () => ({ freeBytes: 3 * 1024 ** 3, totalBytes: 500 * 1024 ** 3 }), now: () => now });
    await watch.look();
    expect(rt.worktrees.get(wt.id).status).toBe('removed');
    expect(existsSync(join(copies, '_mutation-check-old'))).toBe(false);
    expect(existsSync(join(copies, '_mutation-check-new'))).toBe(true);
    expect(told).toEqual([{ type: 'disk', freeGb: 3, subject: { kind: 'disk', projectId: null, title: '' } }]);
    now += hours(1);
    await watch.look();
    expect(told).toHaveLength(1);
  });

  // A merge workspace kept in place because it holds a database is the person's data, not a leftover check copy:
  // the disk watch never removes it, however long it stays untouched.
  it('never sweeps a merge workspace kept for its database, while an old check copy still goes', async () => {
    const copies = join(rt.config.worktreeRoot, projectId);
    const keptByEvent = join(copies, '_integration-item1-aaaa');
    const keptByData = join(copies, '_integration-item2');
    const leftover = join(copies, '_mutation-check-old');
    mkdirSync(keptByEvent, { recursive: true });
    writeFileSync(join(keptByEvent, 'notes.txt'), 'kept');
    mkdirSync(join(keptByData, 'storage'), { recursive: true });
    writeFileSync(join(keptByData, 'storage', 'app.sqlite'), 'rows');
    mkdirSync(leftover, { recursive: true });
    writeFileSync(join(leftover, 'file.ts'), 'old');
    rt.events.append({ projectId, type: 'integration.workspace_preserved', actor: 't',
      payload: { workItemId: 'item1', source: keptByEvent, destination: keptByEvent, head: 'abc', reason: 'database_retained' } });
    const old = new Date(Date.now() - 13 * 3_600_000);
    for (const path of [join(keptByEvent, 'notes.txt'), keptByEvent, join(keptByData, 'storage', 'app.sqlite'), join(keptByData, 'storage'), keptByData, join(leftover, 'file.ts'), leftover]) {
      utimesSync(path, old, old);
    }
    const watch = new DiskWatch({ home: rt.config.home, worktreeRoot: rt.config.worktreeRoot, db: rt.db, events: rt.events, worktrees: rt.worktrees,
      notices: { notify: () => undefined }, space: async () => ({ freeBytes: 3 * 1024 ** 3, totalBytes: 500 * 1024 ** 3 }) });
    await watch.look();
    expect(readFileSync(join(keptByEvent, 'notes.txt'), 'utf8')).toBe('kept');
    expect(readFileSync(join(keptByData, 'storage', 'app.sqlite'), 'utf8')).toBe('rows');
    expect(existsSync(leftover)).toBe(false);
  });

  it('stops what an agent left running in the merged worktree before it moves what Git ignores', async () => {
    const { wt } = await integrated();
    // Coffee run 12: a dev server an agent started in the background outlived its shell (parent 1, no terminal) and
    // kept writing ignored files, so moving them aside failed and a merged task waited for the person.
    const writer = "const fs=require('fs');setInterval(()=>{fs.mkdirSync('build',{recursive:true});fs.writeFileSync('build/'+Date.now()+'.txt','x')},20)";
    const shell = spawn('sh', ['-c', `"${process.execPath}" -e "${writer}" >/dev/null 2>&1 & echo $!`], { cwd: wt.path, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    shell.stdout!.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    await new Promise((resolve) => shell.on('close', resolve));
    const pid = Number(out.trim());
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    try {
      for (let i = 0; i < 100 && !existsSync(join(wt.path, 'build')); i++) await new Promise((r) => setTimeout(r, 20));
      expect(alive()).toBe(true);
      expect((await rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).status).toBe('removed');
      expect(alive()).toBe(false);
      expect(existsSync(wt.path)).toBe(false);
      expect(rt.events.matching(projectId, 'worktree.processes_stopped', 'worktreeId', wt.id)[0]?.payload).toMatchObject({ processes: [{ pid, name: expect.any(String) }] });
    } finally {
      if (alive()) process.kill(pid, 'SIGKILL');
    }
  });

  it('never overwrites what an earlier cleanup preserved', async () => {
    const { wt } = await integrated();
    writeFileSync(join(wt.path, '.env'), 'APP_KEY=new');
    const preserved = join(rt.config.home, 'preserved-files', wt.id);
    mkdirSync(preserved, { recursive: true });
    writeFileSync(join(preserved, '.env'), 'APP_KEY=earlier');
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict' });
    expect(readFileSync(join(wt.path, '.env'), 'utf8')).toBe('APP_KEY=new');
    expect(readFileSync(join(preserved, '.env'), 'utf8')).toBe('APP_KEY=earlier');
    expect(rt.worktrees.get(wt.id).status).toBe('active');
  });

  it.each([false, true])('blocks finalization when a historical integration workspace remains, including after prior cleanup: %s', async (alreadyRemoved) => {
    const { wt, item } = await integrated();
    if (alreadyRemoved) await rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' });
    const integrationPath = join(rt.config.worktreeRoot, projectId, `_integration-${item.id}`);
    mkdirSync(integrationPath);
    const databasePath = join(integrationPath, 'state');
    writeFileSync(databasePath, Buffer.from('SQLite format 3\0retained integration data'));
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict' });
    expect(existsSync(databasePath)).toBe(true);
    expect(rt.worktrees.get(wt.id).status).toBe(alreadyRemoved ? 'removed' : 'active');
    if (!alreadyRemoved) expect(rt.events.matching(projectId, 'worktree.finalized', 'worktreeId', wt.id)).toHaveLength(0);
  });

  it('does not authorize a recreated integration path from an older retention receipt', async () => {
    const { wt, item } = await integrated();
    const path = join(rt.config.worktreeRoot, projectId, `_integration-${item.id}`);
    await git(repo, ['worktree', 'add', '--detach', path, 'main']);
    writeFileSync(join(path, 'state.sqlite'), 'recreated workspace data');
    rt.events.append({ projectId, type: 'integration.workspace_preserved', payload: {
      workItemId: item.id, source: path, destination: path, head: wt.baseSha, reason: 'database_retained',
    }, actor: 'runtime' });
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 'runtime' })).rejects.toMatchObject({ code: 'conflict' });
    expect(readFileSync(join(path, 'state.sqlite'), 'utf8')).toBe('recreated workspace data');
    expect(rt.worktrees.get(wt.id).status).toBe('active');
  });

  it('atomically preserves all task refs when main rewinds during final cleanup', async () => {
    const { wt, item, commit } = await integrated(true);
    const kept = `cai/integrated/${item.id.slice(0, 8)}`;
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'merge', '--no-edit', kept]);
    const keptSha = await gitText(repo, ['rev-parse', kept]);
    const runGit = gitTools.git;
    let rewound = false;
    vi.spyOn(gitTools, 'git').mockImplementation(async (cwd, args, options) => {
      if (!rewound && args.includes('update-ref') && (args.includes('-d') || args.includes('--stdin'))) {
        rewound = true;
        await runGit(repo, ['reset', '--hard', wt.baseSha]);
      }
      return runGit(cwd, args, options);
    });
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict' });
    expect(rewound).toBe(true);
    expect(await gitText(repo, ['rev-parse', wt.branch])).toBe(commit.sha);
    expect(await gitText(repo, ['rev-parse', kept])).toBe(keptSha);
  });

  it('refuses a branch changed after integration, even if the changed tip is already on main', async () => {
    const { wt } = await integrated();
    writeFileSync(join(wt.path, 'later.txt'), 'later');
    await rt.worktrees.checkpoint(wt.id, { actor: 't', message: 'Later work' });
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'merge', '--no-edit', wt.branch]);
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict' });
    expect(existsSync(wt.path)).toBe(true);
  });

  it('preserves a branch checked out elsewhere', async () => {
    const { wt } = await integrated();
    await git(repo, ['worktree', 'add', '--force', join(dir, 'other-checkout'), wt.branch]);
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict' });
    expect(existsSync(wt.path)).toBe(true);
  });

  it.each(['pending', 'inProgress'])('preserves an active dependency in %s', async (kind) => {
    const { wt } = await integrated();
    const other = await rt.worktrees.create(newItem('Dependent work').id, { actor: 't' });
    const state = { inProgress: kind === 'inProgress' ? { ref: wt.branch, files: [] } : null, pending: kind === 'pending' ? [wt.branch] : [], merged: [] };
    rt.db.prepare('UPDATE worktrees SET merge_state = ? WHERE id = ?').run(JSON.stringify(state), other.id);
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict' });
    expect(existsSync(wt.path)).toBe(true);
  });

  it('resumes after deletion completed but recording removal failed, without changing history', async () => {
    const { wt, commit } = await integrated();
    const append = rt.events.append.bind(rt.events);
    const spy = vi.spyOn(rt.events, 'append').mockImplementation((input) => {
      if (input.type === 'worktree.removed') throw new Error('simulated interruption');
      return append(input);
    });
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toThrow('simulated interruption');
    spy.mockRestore();
    expect(existsSync(wt.path)).toBe(false);
    rt.close();
    rt = makeRuntime(dir);
    expect((await rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).status).toBe('removed');
    expect((await rt.worktrees.commits(wt.id)).map((c) => c.sha)).toEqual([commit.sha]);
  });

  it('preserves a branch changed after an interrupted cleanup', async () => {
    const { wt, integration } = await integrated();
    const runGit = gitTools.git;
    const spy = vi.spyOn(gitTools, 'git').mockImplementation(async (cwd, args, options) => {
      if (args.includes('update-ref') && args.includes('--stdin')) throw new Error('interrupted before branch deletion');
      return runGit(cwd, args, options);
    });
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toThrow('interrupted before branch deletion');
    spy.mockRestore();
    await git(repo, ['update-ref', `refs/heads/${wt.branch}`, integration.mergeSha!]);
    await expect(rt.worktrees.finalizeIntegrated(wt.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict' });
    expect(await gitText(repo, ['rev-parse', wt.branch])).toBe(integration.mergeSha);
  });
});

describe('WorktreeManager', () => {
  it('creates one worktree and branch per work item under the worktree root', async () => {
    const item = newItem('Árvíztűrő tükörfúrógép: fix!');
    const wt = await rt.worktrees.create(item.id, { actor: 'orchestrator' });
    expect(wt.path).toBe(join(rt.config.worktreeRoot, projectId, item.id));
    expect(wt.branch).toBe(`cai/${item.id.slice(0, 8)}-arvizturo-tukorfurogep-fix`);
    expect(wt.baseSha).toBe(await gitText(repo, ['rev-parse', 'main']));
    expect(await gitText(wt.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(wt.branch);
    expect(rt.events.readAfter({ projectId }).at(-1)).toMatchObject({ type: 'worktree.created' });
  });

  it('is idempotent for the same work item', async () => {
    const item = newItem();
    const a = await rt.worktrees.create(item.id, { actor: 't' });
    const b = await rt.worktrees.create(item.id, { actor: 't' });
    expect(b.id).toBe(a.id);
    expect(rt.events.readAfter({ projectId }).filter((e) => e.type === 'worktree.created')).toHaveLength(1);
  });

  it('serializes concurrent creates per project without failures', async () => {
    const items = [newItem('one'), newItem('two'), newItem('three')];
    const created = await Promise.all(items.map((i) => rt.worktrees.create(i.id, { actor: 't' })));
    expect(new Set(created.map((w) => w.path)).size).toBe(3);
    // Git prints D:/… on Windows where the worktree path is D:\…
    const listed = await gitText(repo, ['worktree', 'list', '--porcelain']);
    for (const w of created) expect(listed).toContain(slashes(w.path));
  });

  const branchOf = (item: { id: string; title: string }) => `cai/${item.id.slice(0, 8)}-${slug(item.title)}`;
  const hasBranch = async (branch: string) => (await git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFailure: true })).exitCode === 0;

  it('leaves no branch behind when adding the worktree fails, and the next start succeeds', async () => {
    const item = newItem();
    const path = join(rt.config.worktreeRoot, projectId, item.id);
    // A file where the folder goes: Git creates the branch, then refuses the path.
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'not ours\n');
    await expect(rt.worktrees.create(item.id, { actor: 't' })).rejects.toBeTruthy();
    expect(await hasBranch(branchOf(item))).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe('not ours\n');
    expect(await gitText(repo, ['worktree', 'list', '--porcelain'])).not.toContain(slashes(path));
    rmSync(path);
    expect((await rt.worktrees.create(item.id, { actor: 't' })).branch).toBe(branchOf(item));
  });

  it('removes its own fresh worktree and branch when a step before the record fails', async () => {
    const item = newItem();
    const runGit = gitTools.git;
    vi.spyOn(gitTools, 'git').mockImplementation(async (cwd, args, options) => {
      if (args.includes('merge') && args.includes('--no-ff')) throw new Error('disk full');
      return runGit(cwd, args, options);
    });
    await expect(rt.worktrees.create(item.id, { actor: 't', mergeRefs: ['main'] })).rejects.toThrow('disk full');
    vi.restoreAllMocks();
    expect(await hasBranch(branchOf(item))).toBe(false);
    expect(existsSync(join(rt.config.worktreeRoot, projectId, item.id))).toBe(false);
    expect((await rt.worktrees.create(item.id, { actor: 't' })).branch).toBe(branchOf(item));
  });

  // The branch holds the work; the folder is rebuilt from it, at the same path, which CLI sessions are keyed by.
  async function vanishedWithWork() {
    const item = newItem();
    const wt = await rt.worktrees.create(item.id, { actor: 't' });
    writeFileSync(join(wt.path, 'work.txt'), 'kept\n');
    await git(wt.path, ['add', 'work.txt']);
    await git(wt.path, ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'work']);
    rmSync(wt.path, { recursive: true, force: true });
    return { item, wt };
  }

  it('rebuilds a recorded worktree whose folder vanished from its branch, at the same path, with its commits', async () => {
    const { item, wt } = await vanishedWithWork();
    const again = await rt.worktrees.create(item.id, { actor: 't' });
    expect(again).toMatchObject({ id: wt.id, path: wt.path, branch: wt.branch, status: 'active' });
    expect(readFileSync(join(wt.path, 'work.txt'), 'utf8')).toBe('kept\n');
    expect(await gitText(wt.path, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(wt.branch);
    expect(rt.events.matching(projectId, 'worktree.restored', 'worktreeId', wt.id)).toHaveLength(1);
  });

  it('rebuilds a worktree that reconcile marked missing, through ensure', async () => {
    const { wt } = await vanishedWithWork();
    await rt.worktrees.reconcile(projectId, 't');
    expect(rt.worktrees.get(wt.id).status).toBe('missing');
    const ensured = await rt.worktrees.ensure(wt.id, 't');
    expect(ensured).toMatchObject({ path: wt.path, status: 'active' });
    expect(existsSync(join(wt.path, 'work.txt'))).toBe(true);
    // A present folder is left as it is.
    expect((await rt.worktrees.ensure(wt.id, 't')).id).toBe(wt.id);
    expect(rt.events.matching(projectId, 'worktree.restored', 'worktreeId', wt.id)).toHaveLength(1);
  });

  it('keeps refusing a vanished worktree whose branch is gone too', async () => {
    const { item, wt } = await vanishedWithWork();
    await git(repo, ['worktree', 'prune']);
    await git(repo, ['branch', '-D', wt.branch]);
    await expect(rt.worktrees.create(item.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('reclaims a leftover branch still at the base commit that no task owns', async () => {
    const item = newItem();
    await git(repo, ['branch', branchOf(item), 'main']);
    expect((await rt.worktrees.create(item.id, { actor: 't' })).branch).toBe(branchOf(item));
  });

  it('reclaims a leftover registration of its own folder after a stop between adding and recording', async () => {
    const item = newItem();
    const path = join(rt.config.worktreeRoot, projectId, item.id);
    await git(repo, ['worktree', 'add', '--quiet', '-b', branchOf(item), path, 'main']);
    rmSync(path, { recursive: true, force: true });
    mkdirSync(path);
    expect((await rt.worktrees.create(item.id, { actor: 't' })).path).toBe(path);
    expect(existsSync(join(path, 'README.md'))).toBe(true);
  });

  it('keeps refusing a leftover branch that holds a commit or is checked out elsewhere', async () => {
    const withWork = newItem('With work');
    await git(repo, ['branch', branchOf(withWork), 'main']);
    const elsewhere = join(dir, 'elsewhere');
    await git(repo, ['worktree', 'add', '--quiet', elsewhere, branchOf(withWork)]);
    writeFileSync(join(elsewhere, 'work.txt'), 'work\n');
    await git(elsewhere, ['add', 'work.txt']);
    await git(elsewhere, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Work']);
    await git(repo, ['worktree', 'remove', elsewhere]);
    const tip = await gitText(repo, ['rev-parse', branchOf(withWork)]);
    await expect(rt.worktrees.create(withWork.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict', details: { branch: branchOf(withWork) } });
    expect(await gitText(repo, ['rev-parse', branchOf(withWork)])).toBe(tip);

    const checkedOut = newItem('Checked out');
    await git(repo, ['worktree', 'add', '--quiet', '-b', branchOf(checkedOut), join(dir, 'other'), 'main']);
    await expect(rt.worktrees.create(checkedOut.id, { actor: 't' })).rejects.toMatchObject({ code: 'conflict', details: { branch: branchOf(checkedOut) } });
    expect(await hasBranch(branchOf(checkedOut))).toBe(true);
  });

  it('lists tracked and new files, not ignored ones, and cuts the list short with the total', async () => {
    const wt = await rt.worktrees.create(newItem().id, { actor: 't' });
    mkdirSync(join(wt.path, 'src'));
    writeFileSync(join(wt.path, 'src', 'new.ts'), 'export {};\n');
    writeFileSync(join(wt.path, '.gitignore'), 'build/\n');
    mkdirSync(join(wt.path, 'build'));
    writeFileSync(join(wt.path, 'build', 'out.js'), '');
    expect(await rt.worktrees.files(wt.id)).toEqual({ paths: ['.gitignore', 'README.md', 'src/new.ts'], total: 3 });
    expect(await rt.worktrees.files(wt.id, 2)).toEqual({ paths: ['.gitignore', 'README.md'], total: 3 });
  });

  it('reports status, checkpoints as Orqestria without running repository hooks, and diffs against base', async () => {
    const hook = join(repo, '.git', 'hooks', 'pre-commit');
    const marker = join(dir, 'hook-ran');
    writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
    chmodSync(hook, 0o755);

    const wt = await rt.worktrees.create(newItem().id, { actor: 't' });
    writeFileSync(join(wt.path, 'feature.txt'), 'hello\n');
    let status = await rt.worktrees.status(wt.id);
    expect(status.changes).toEqual([{ status: '??', path: 'feature.txt' }]);
    expect(status.ahead).toBe(0);

    const cp = await rt.worktrees.checkpoint(wt.id, { actor: 'leo', message: 'Add feature file' });
    expect(cp).toMatchObject({ files: 1 });
    expect(existsSync(marker)).toBe(false);
    const log = await gitText(wt.path, ['log', '-1', '--format=%an <%ae>%n%B']);
    expect(log).toContain('Orqestria <noreply@orqestria.com>');
    expect(log).toContain('Orqestria-Actor: leo');
    status = await rt.worktrees.status(wt.id);
    expect(status).toMatchObject({ ahead: 1, unmerged: 1, changes: [] });
    expect(await rt.worktrees.checkpoint(wt.id, { actor: 'leo', message: 'nothing' })).toBeNull();

    const diff = await rt.worktrees.diff(wt.id);
    expect(diff.stat).toContain('feature.txt');
    expect(diff.patch).toContain('+hello');
    expect(diff.truncated).toBe(false);
  });

  it('signs with a local address no Git host links while the author link is off', async () => {
    rt.settings.update({ 'commits.linkAuthor': false }, 'gabor');
    const wt = await rt.worktrees.create(newItem().id, { actor: 't' });
    writeFileSync(join(wt.path, 'feature.txt'), 'hello\n');
    await rt.worktrees.checkpoint(wt.id, { actor: 'leo', message: 'Add feature file' });
    expect(await gitText(wt.path, ['log', '-1', '--format=%an <%ae> %cn <%ce>'])).toContain('Orqestria <orqestria@localhost> Orqestria <orqestria@localhost>');
  });

  it('names the files the task branch changed, committed or not, and new ones', async () => {
    const wt = await rt.worktrees.create(newItem().id, { actor: 't' });
    expect(await rt.worktrees.changedFiles(wt.id)).toEqual([]);
    writeFileSync(join(wt.path, 'README.md'), 'changed\n');
    mkdirSync(join(wt.path, 'src'));
    writeFileSync(join(wt.path, 'src', 'api.ts'), 'export {};\n');
    await rt.worktrees.checkpoint(wt.id, { actor: 'leo', message: 'API' });
    writeFileSync(join(wt.path, 'notes.md'), 'new\n');
    expect((await rt.worktrees.changedFiles(wt.id)).sort()).toEqual(['README.md', 'notes.md', 'src/api.ts']);
  });

  it('creates the worktree without running repository hooks (a post-checkout hook planted in the repository)', async () => {
    const marker = join(dir, 'hook-ran');
    const hook = join(repo, '.git', 'hooks', 'post-checkout');
    // Forward slashes: Git for Windows runs the hook with its own sh.
    writeFileSync(hook, `#!/bin/sh\necho ran >> "${slashes(marker)}"\n`);
    chmodSync(hook, 0o755);

    const wt = await rt.worktrees.create(newItem().id, { actor: 't' });
    expect(existsSync(join(wt.path, 'README.md'))).toBe(true);
    expect(existsSync(marker)).toBe(false);
    // The hook does run when nothing turns it off.
    await git(repo, ['worktree', 'add', '--quiet', '--detach', join(dir, 'plain'), 'HEAD'], { runHooks: true });
    expect(existsSync(marker)).toBe(true);
  });

  it('requires an approval to remove a worktree holding work, and keeps the branch', async () => {
    const wt = await rt.worktrees.create(newItem().id, { actor: 't' });
    writeFileSync(join(wt.path, 'wip.txt'), 'unsaved\n');
    await expect(rt.worktrees.remove(wt.id, { actor: 't' })).rejects.toMatchObject({ code: 'requires_approval' });
    expect(existsSync(wt.path)).toBe(true);

    const removed = await rt.worktrees.remove(wt.id, { actor: 't', approval: { approvedBy: 'gabor', reason: 'throwaway spike' } });
    expect(removed.status).toBe('removed');
    expect(existsSync(wt.path)).toBe(false);
    expect((await git(repo, ['show-ref', '--verify', `refs/heads/${wt.branch}`], { allowFailure: true })).exitCode).toBe(0);
    expect(rt.events.readAfter({ projectId }).at(-1)?.payload).toMatchObject({ approval: { approvedBy: 'gabor' }, branchKept: wt.branch });
  });

  it('removes a clean worktree without approval', async () => {
    const wt = await rt.worktrees.create(newItem().id, { actor: 't' });
    expect((await rt.worktrees.remove(wt.id, { actor: 't' })).status).toBe('removed');
  });

  it('reconcile marks worktrees whose folder vanished and reports unknown ones', async () => {
    const gone = await rt.worktrees.create(newItem('gone').id, { actor: 't' });
    const kept = await rt.worktrees.create(newItem('kept').id, { actor: 't' });
    rmSync(gone.path, { recursive: true, force: true });
    const stray = join(rt.config.worktreeRoot, projectId, 'stray');
    mkdirSync(join(rt.config.worktreeRoot, projectId), { recursive: true });
    await git(repo, ['worktree', 'add', '-q', '-b', 'stray', stray]);

    const result = await rt.worktrees.reconcile(projectId, 't');
    expect(result.missing).toEqual([gone.id]);
    // As Git lists it: D:/… on Windows.
    expect(result.untracked.map(slashes)).toEqual([slashes(stray)]);
    expect(rt.worktrees.get(gone.id).status).toBe('missing');
    expect(rt.worktrees.get(kept.id).status).toBe('active');
  });

  it('matches worktree paths regardless of slashes and case on Windows', async () => {
    const kept = await rt.worktrees.create(newItem('kept').id, { actor: 't' });
    const stray = join(rt.config.worktreeRoot, projectId, 'stray');
    await git(repo, ['worktree', 'add', '-q', '-b', 'stray', stray]);
    const managerFor = (platform: NodeJS.Platform) => new WorktreeManager({ db: rt.db, events: rt.events, config: rt.config, projects: rt.projects, workItems: rt.workItems, locks: new KeyedMutex(), platform });

    listing.asOnWindows = true;
    const result = await managerFor('win32').reconcile(projectId, 't');
    // The worktree Orqestria knows is the same place under another spelling; only the stray one is news.
    expect(result.missing).toEqual([]);
    expect(result.untracked).toEqual([stray.toUpperCase().replace(/\//g, '\\')]);
    expect(rt.worktrees.get(kept.id).status).toBe('active');

    // On the other platforms the paths are compared exactly, as before.
    expect((await managerFor('darwin').reconcile(projectId, 't')).missing).toEqual([kept.id]);
  });

  it('finds conflict markers in files with Windows line endings', async () => {
    const wt = await rt.worktrees.create(newItem().id, { actor: 't' });
    writeFileSync(join(wt.path, 'a.txt'), '<<<<<<< HEAD\r\nours\r\n=======\r\ntheirs\r\n>>>>>>> topic\r\n');
    writeFileSync(join(wt.path, 'b.txt'), '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> topic\n');
    const markers = await rt.worktrees.conflictMarkers(wt.id);
    expect(markers.filter((x) => x.file === 'a.txt').map((x) => [x.line, x.text])).toEqual([[1, '<<<<<<< HEAD'], [3, '======='], [5, '>>>>>>> topic']]);
    expect(markers.filter((x) => x.file === 'b.txt').map((x) => [x.line, x.text])).toEqual([[1, '<<<<<<< HEAD'], [3, '======='], [5, '>>>>>>> topic']]);
  });

  it('rejects an unknown base ref', async () => {
    await expect(rt.worktrees.create(newItem().id, { actor: 't', baseRef: 'does-not-exist' })).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('starts from the default branch even when a tag carries the same name', async () => {
    const branch = rt.projects.get(projectId).defaultBranch;
    const old = await gitText(repo, ['rev-parse', 'HEAD']);
    await git(repo, ['tag', branch, old]);
    writeFileSync(join(repo, 'newer.txt'), 'newer\n');
    await git(repo, ['add', 'newer.txt']);
    await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'newer']);
    const tip = await gitText(repo, ['rev-parse', `refs/heads/${branch}`]);
    expect(tip).not.toBe(old);
    const wt = await rt.worktrees.create(newItem().id, { actor: 't' });
    expect(wt.baseSha).toBe(tip);
  });

  it('slugs titles into safe branch names', () => {
    expect(slug('  Hello, World!! ')).toBe('hello-world');
    expect(slug('***')).toBe('task');
    expect(slug('a'.repeat(80))).toHaveLength(40);
  });

  it('retains risky file diffs at the front when a large diff is truncated by maxBytes', async () => {
    const wt = await rt.worktrees.create(newItem().id, { actor: 't' });
    writeFileSync(join(wt.path, 'a_filler.txt'), `${'plain line\n'.repeat(200)}`);
    mkdirSync(join(wt.path, 'auth'), { recursive: true });
    writeFileSync(join(wt.path, 'auth', 'guard.ts'), 'export const bypass = true;\n');
    await rt.worktrees.checkpoint(wt.id, { actor: 'leo', message: 'Large change with auth update' });

    const diff = await rt.worktrees.diff(wt.id, { maxBytes: 400 });
    expect(diff.truncated).toBe(true);
    expect(diff.patch).toContain('diff --git a/auth/guard.ts b/auth/guard.ts');
    expect(diff.patch).toContain('+export const bypass = true;');
  });
});

describe('the integration checkout tests what the worktree proved', () => {
  it("brings the worktree's ignored build outputs along, never its .env or a database", async () => {
    const item = newItem();
    const wt = await rt.worktrees.create(item.id, { actor: 't' });
    writeFileSync(join(wt.path, '.gitignore'), 'build/\n.env\n*.sqlite\nnode_modules/\n');
    // The check passes only in the environment the worktree's tests ran in: the build output is there, no .env and no database came along.
    writeFileSync(join(wt.path, 'check.sh'), '#!/bin/sh\ntest -f build/manifest.json && test ! -e .env && test ! -e data.sqlite\n');
    chmodSync(join(wt.path, 'check.sh'), 0o755);
    await rt.worktrees.checkpoint(wt.id, { actor: 't', message: 'Add the check' });
    mkdirSync(join(wt.path, 'build'));
    writeFileSync(join(wt.path, 'build', 'manifest.json'), '{}');
    writeFileSync(join(wt.path, '.env'), 'APP_KEY=secret\n');
    writeFileSync(join(wt.path, 'data.sqlite'), 'SQLite format 3\0 not a real database but named like one');
    rt.projects.update(projectId, { settings: { testCommand: ['sh', 'check.sh'] } }, 't');
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(item.id);
    const integration = await rt.integration.integrate(item.id, 't');
    expect(integration).toMatchObject({ state: 'completed' });
  });
});

describe('a branch queued for the next run', () => {
  it('is registered once as a pending merge, and the next pending merge brings it in', async () => {
    const item = newItem();
    const wt = await rt.worktrees.create(item.id, { actor: 't' });
    writeFileSync(join(repo, 'main-progress.txt'), 'main moved\n');
    await git(repo, ['add', 'main-progress.txt']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Advance main']);
    expect(rt.worktrees.queueMerge(wt.id, 'main', 't').pending).toEqual(['main']);
    expect(rt.worktrees.queueMerge(wt.id, 'main', 't').pending).toEqual(['main']);
    expect(rt.events.readAfter({ projectId }).filter((e) => e.type === 'worktree.merge_queued')).toHaveLength(1);
    expect(rt.worktrees.get(wt.id).mergeState).toMatchObject({ inProgress: null, pending: ['main'], merged: [] });
    expect(await rt.worktrees.mergeNextPending(wt.id, 't')).toBeNull();
    expect(rt.worktrees.get(wt.id).mergeState).toMatchObject({ inProgress: null, pending: [], merged: ['main'] });
    expect(existsSync(join(wt.path, 'main-progress.txt'))).toBe(true);
  });
  it('brings in the branch, not a tag of the same name', async () => {
    const wt = await rt.worktrees.create(newItem().id, { actor: 't' });
    await git(repo, ['tag', 'main']);
    writeFileSync(join(repo, 'main-progress.txt'), 'main moved\n');
    await git(repo, ['add', 'main-progress.txt']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Advance main']);
    rt.worktrees.queueMerge(wt.id, 'main', 't');
    expect(await rt.worktrees.mergeNextPending(wt.id, 't')).toBeNull();
    expect(existsSync(join(wt.path, 'main-progress.txt'))).toBe(true);
  });
});
