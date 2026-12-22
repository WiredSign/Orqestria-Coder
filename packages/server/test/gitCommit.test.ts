/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { git, gitText } from '../src/git.ts';
import { GitViewService, type CommitInput } from '../src/gitView.ts';
import { createHttpServer } from '../src/http.ts';
import { withRequestLocale } from '../src/locale.ts';
import { KeyedMutex } from '../src/locks.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, plainGit, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const writer: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase} in ${req.cwd}\n`);
  return { answer: `${req.phase} done` };
};

async function setup(script: ScriptFn = writer) {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script }) });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo }, 'test');
  for (const [name, provider] of [['Leo', 'claude-code'], ['Maya', 'codex'], ['Nova', 'antigravity']] as const) {
    rt.agents.create({ name, role: name === 'Leo' ? 'Lead developer' : 'Reviewer', provider }, 'test');
  }
  return { rt, project, repo };
}

async function finishedItem(rt: Runtime, projectId: string, title = 'Feature') {
  const item = rt.workItems.create({ projectId, type: 'subtask', title }, 'gabor');
  await rt.orchestrator.start(item.id, 'gabor');
  await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('done');
  return item;
}

/**
 * The repository's own identity (task worktrees share its config). The tests never read the
 * identity of the machine running them.
 */
async function identify(repo: string): Promise<void> {
  await git(repo, ['config', 'user.name', 'Gábor Teszt']);
  await git(repo, ['config', 'user.email', 'gabor@localhost']);
}

async function serve(rt: Runtime) {
  const token = loadOrCreateToken(rt.config.tokenPath);
  const server = createHttpServer(rt, { token });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    post: async (path: string, body: unknown) => {
      const res = await fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
      return { status: res.status, body: await res.json() as any };
    },
  };
}

/** `git status` as a person reads it, one line per file. */
async function porcelain(cwd: string): Promise<string[]> {
  return (await git(cwd, ['status', '--porcelain=v1', '--untracked-files=all'])).stdout.split('\n').filter(Boolean);
}

/**
 * A commit request as the page sends it: the paths, with their entries as the folder's status lists
 * them now (what the person saw when they chose).
 */
async function asSeen(rt: Runtime, projectId: string, request: Omit<CommitInput, 'seen'>): Promise<CommitInput> {
  const files = (await rt.git.changes(projectId)).find((c) => c.scope === request.scope)?.files ?? [];
  return { ...request, seen: files.filter((f) => request.paths.includes(f.path) || (f.from !== undefined && request.paths.includes(f.from))) };
}

function committed(rt: Runtime, projectId: string) {
  return rt.events.readAfter({ projectId, limit: 5000 }).filter((e) => e.type === 'git.committed');
}

describe('Git page: commit', () => {
  it('commits only the selected files and leaves other staged changes staged', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    const before = await gitText(repo, ['rev-parse', 'HEAD']);
    writeFileSync(join(repo, 'staged.txt'), 'staged by hand\n');
    await git(repo, ['add', 'staged.txt']);
    writeFileSync(join(repo, 'README.md'), '# changed\n');
    const api = await serve(rt);

    const res = await api.post(`/api/projects/${project.id}/git/commit`, { scope: 'checkout', paths: ['README.md'], seen: [{ status: ' M', path: 'README.md' }], message: '  Update the readme  ' });
    expect(res.status).toBe(200);
    const sha = await gitText(repo, ['rev-parse', 'HEAD']);
    expect(res.body).toEqual({ sha, files: 1 });
    expect(await gitText(repo, ['rev-parse', 'HEAD^'])).toBe(before);
    expect(await gitText(repo, ['show', '--name-only', '--format=', 'HEAD'])).toBe('README.md');
    expect(await gitText(repo, ['log', '-1', '--format=%B'])).toBe('Update the readme\n\nOrqestria-Actor: Gábor Teszt');
    expect(await gitText(repo, ['diff', '--cached', '--name-only'])).toBe('staged.txt');
    expect(await porcelain(repo)).toEqual(['A  staged.txt']);
    expect(committed(rt, project.id)).toMatchObject([{ actor: 'user', payload: { scope: 'checkout', workItemId: null, sha, files: 1 } }]);

    writeFileSync(join(repo, 'README.md'), '# changed again\n');
    const seen = [{ status: ' M', path: 'README.md' }];
    for (const body of [
      { scope: 'checkout', paths: ['README.md'], seen, message: '   ' },
      { scope: 'checkout', paths: [], seen, message: 'Update' },
      { scope: '', paths: ['README.md'], seen, message: 'Update' },
      { scope: 'checkout', paths: [''], seen, message: 'Update' },
      { scope: 'checkout', paths: ['README.md'], seen, message: 'Update', all: true },
      { scope: 'checkout', paths: 'README.md', seen, message: 'Update' },
      // What the person saw is part of the request.
      { scope: 'checkout', paths: ['README.md'], message: 'Update' },
      { scope: 'checkout', paths: ['README.md'], seen: [], message: 'Update' },
      { scope: 'checkout', paths: ['README.md'], seen: [{ status: 'M', path: 'README.md' }], message: 'Update' },
      { scope: 'checkout', paths: ['README.md'], seen: [{ status: ' M', path: 'README.md', staged: true }], message: 'Update' },
    ]) {
      expect((await api.post(`/api/projects/${project.id}/git/commit`, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await api.post('/api/projects/no-such-project/git/commit', { scope: 'checkout', paths: ['README.md'], seen, message: 'Update' })).status).toBe(404);
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(sha);
  });

  it('commits in a forgotten task worktree with the work item trailer and the repo identity', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    const item = await finishedItem(rt, project.id);
    const wt = rt.worktrees.forWorkItem(item.id)!;
    writeFileSync(join(wt.path, 'leftover.txt'), 'left behind by the run\n');
    expect(await rt.git.changes(project.id)).toMatchObject([{ scope: wt.id, forgotten: true }]);

    const result = await rt.git.commit(project.id, await asSeen(rt, project.id, { scope: wt.id, paths: ['leftover.txt'], message: 'Keep the leftover' }), 'user');
    expect(result).toEqual({ sha: await gitText(wt.path, ['rev-parse', 'HEAD']), files: 1 });
    expect(await gitText(wt.path, ['log', '-1', '--format=%an <%ae> / %cn <%ce>'])).toBe('Gábor Teszt <gabor@localhost> / Gábor Teszt <gabor@localhost>');
    expect(await gitText(wt.path, ['log', '-1', '--format=%B'])).toBe(`Keep the leftover\n\nOrqestria-Work-Item: ${item.id}\nOrqestria-Actor: Gábor Teszt`);
    expect(committed(rt, project.id)).toMatchObject([{ actor: 'user', payload: { scope: wt.id, workItemId: item.id, sha: result.sha, files: 1 } }]);
    // The page reads it as part of the development, and the folder has nothing left to commit.
    const page = await rt.git.graph(project.id, { limit: 300, skip: 0 });
    expect(page.commits.find((c) => c.sha === result.sha)).toMatchObject({ workItemId: item.id, author: 'Gábor Teszt', subject: 'Keep the leftover' });
    expect(await rt.git.changes(project.id)).toEqual([]);
  });

  it('refuses while the task is being worked on', async () => {
    let hold = true;
    let started!: () => void;
    const leadStarted = new Promise<void>((resolve) => { started = resolve; });
    const script: ScriptFn = async (req) => {
      if (hold && req.role === 'lead') {
        started();
        await new Promise((resolve) => req.signal.addEventListener('abort', resolve));
        return { ok: false, cancelled: true };
      }
      return writer(req);
    };
    const { rt, project, repo } = await setup(script);
    await identify(repo);
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Busy work' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await leadStarted;
    const wt = rt.worktrees.forWorkItem(item.id)!;
    const head = await gitText(wt.path, ['rev-parse', 'HEAD']);
    writeFileSync(join(wt.path, 'notes.txt'), 'written by a person\n');
    const api = await serve(rt);
    const request = { scope: wt.id, paths: ['notes.txt'], seen: [{ status: '??', path: 'notes.txt' }], message: 'Take over the notes' };

    expect(await api.post(`/api/projects/${project.id}/git/commit`, request)).toMatchObject({
      status: 409,
      body: { error: { code: 'conflict', message: 'Leo is working on this task. Cancel its run to commit these changes yourself.' } },
    });
    rt.orchestrator.pause(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    expect(await api.post(`/api/projects/${project.id}/git/commit`, request)).toMatchObject({
      status: 409,
      body: { error: { code: 'conflict', message: 'This task is paused. Cancel its run to commit these changes yourself.' } },
    });
    expect(await gitText(wt.path, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await porcelain(wt.path)).toEqual(['?? notes.txt']);
    expect(committed(rt, project.id)).toEqual([]);

    // Cancelling the run hands the changes over.
    hold = false;
    rt.orchestrator.cancel(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    expect((await api.post(`/api/projects/${project.id}/git/commit`, request)).status).toBe(200);
    expect(await porcelain(wt.path)).toEqual([]);
  });

  it('refuses while a merge is in progress', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    const head = await gitText(repo, ['rev-parse', 'HEAD']);
    writeFileSync(join(repo, '.git', 'MERGE_HEAD'), `${head}\n`);
    writeFileSync(join(repo, 'notes.txt'), 'x\n');

    await expect(rt.git.commit(project.id, await asSeen(rt, project.id, { scope: 'checkout', paths: ['notes.txt'], message: 'Notes' }), 'user')).rejects.toMatchObject({ code: 'conflict' });
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await porcelain(repo)).toEqual(['?? notes.txt']);
  });

  it('refuses paths that are not changed', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    const head = await gitText(repo, ['rev-parse', 'HEAD']);
    writeFileSync(join(repo, 'notes.txt'), 'x\n');
    mkdirSync(join(repo, 'docs'));
    writeFileSync(join(repo, 'docs', 'draft.md'), 'x\n');
    writeFileSync(join(dir!, 'outside.txt'), 'next to the repository\n');
    const commit = async (paths: string[], message = 'Notes') => rt.git.commit(project.id, await asSeen(rt, project.id, { scope: 'checkout', paths, message }), 'user');

    // Only paths of the folder's own status, exactly as git lists them: nothing outside it, no
    // pattern, no folder of changed files, no other spelling.
    for (const path of ['README.md', '../outside.txt', join(dir!, 'outside.txt'), '/etc/hosts', '*', '*.txt', '.', ':/', ':(glob)*', 'docs', 'docs/', 'notes.txt/', 'NOTES.TXT', './notes.txt']) {
      await expect(commit(['notes.txt', path]), path).rejects.toMatchObject({ code: 'validation_error' });
    }
    await expect(commit([])).rejects.toMatchObject({ code: 'validation_error' });
    await expect(commit(['notes.txt'], '  ')).rejects.toMatchObject({ code: 'validation_error' });
    // The trailers name the development and the person; a message cannot bring its own, anywhere
    // in it (the first one found is the one read).
    for (const message of ['Notes\n\nOrqestria-Work-Item: someone-else', 'Notes\n\n  Orqestria-Work-Item: someone-else', 'Notes for Orqestria-Work-Item: someone-else', 'Notes\n\nCodersAI-Actor: Leo']) {
      await expect(commit(['notes.txt'], message), message).rejects.toMatchObject({ code: 'validation_error' });
    }
    await expect(rt.git.commit(project.id, await asSeen(rt, project.id, { scope: 'no-such-worktree', paths: ['notes.txt'], message: 'Notes' }), 'user')).rejects.toMatchObject({ code: 'not_found' });
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await porcelain(repo)).toEqual(['?? docs/draft.md', '?? notes.txt']);
    expect(committed(rt, project.id)).toEqual([]);
  });

  it('words a refusal in the language of the request', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    writeFileSync(join(repo, 'notes.txt'), 'x\n');
    const commit = (language: string, paths: string[], message: string) =>
      withRequestLocale(language, async () => rt.git.commit(project.id, await asSeen(rt, project.id, { scope: 'checkout', paths, message }), 'user'));

    await expect(commit('hu', ['notes.txt'], ' ')).rejects.toMatchObject({ code: 'validation_error', message: 'Írj commitüzenetet' });
    // Refused inside the project's lock, after git ran: still the request's language.
    await expect(commit('de', ['missing.txt'], 'Notes')).rejects.toMatchObject({ code: 'validation_error', message: 'Nur Dateien mit nicht committeten Änderungen hier können committet werden' });
    await expect(commit('en', ['missing.txt'], 'Notes')).rejects.toMatchObject({ message: 'Only files with uncommitted changes here can be committed' });
  });

  it('refuses without a git identity', async () => {
    const { rt, project, repo } = await setup();
    const service = new GitViewService({
      db: rt.db, events: rt.events, projects: rt.projects, workItems: rt.workItems, worktrees: rt.worktrees, agents: rt.agents,
      locks: new KeyedMutex(), noRepoDir: join(rt.config.home, 'git-no-repo'), readIdentity: async () => null,
    });
    const head = await gitText(repo, ['rev-parse', 'HEAD']);
    writeFileSync(join(repo, 'notes.txt'), 'x\n');

    await expect(service.commit(project.id, await asSeen(rt, project.id, { scope: 'checkout', paths: ['notes.txt'], message: 'Notes' }), 'user'))
      .rejects.toMatchObject({ code: 'conflict', message: 'Set git user.name and user.email for this repository first.' });
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await porcelain(repo)).toEqual(['?? notes.txt']);
  });

  it('commits a staged rename and a file with spaces and accents', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    writeFileSync(join(repo, 'old.md'), 'a note\n');
    writeFileSync(join(repo, 'I.tsx'), 'export {};\n');
    await git(repo, ['add', 'old.md', 'I.tsx']);
    await git(repo, ['commit', '-q', '-m', 'Add the note']);
    await git(repo, ['mv', 'old.md', 'új név.md']);
    // A file name that is also a pattern: as a pathspec it would take the changed I.tsx along (git
    // stops matching a pattern once it found the name itself, and I.tsx sorts before it).
    writeFileSync(join(repo, '[Id].tsx'), 'export {};\n');
    writeFileSync(join(repo, 'I.tsx'), 'export const changed = true;\n');
    expect(await rt.git.changes(project.id)).toMatchObject([{ files: expect.arrayContaining([{ status: 'R ', path: 'új név.md', from: 'old.md' }]) }]);

    const result = await rt.git.commit(project.id, await asSeen(rt, project.id, { scope: 'checkout', paths: ['új név.md', '[Id].tsx'], message: 'Rename the note' }), 'user');
    expect(result.files).toBe(2);
    const detail = await rt.git.commitDetail(project.id, result.sha);
    expect(detail.files).toHaveLength(2);
    expect(detail.files).toEqual(expect.arrayContaining([{ status: 'R', path: 'új név.md', from: 'old.md' }, { status: 'A', path: '[Id].tsx' }]));
    expect(await porcelain(repo)).toEqual([' M I.tsx']);
  });

  it('refuses a rename whose old path holds a new file unless both are selected', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    await git(repo, ['mv', 'README.md', 'GUIDE.md']);
    writeFileSync(join(repo, 'README.md'), '# a new readme\n');
    const head = await gitText(repo, ['rev-parse', 'HEAD']);

    // The rename's old path is committed with it, and that would take the new README.md along.
    await expect(rt.git.commit(project.id, await asSeen(rt, project.id, { scope: 'checkout', paths: ['GUIDE.md'], message: 'Rename' }), 'user')).rejects.toMatchObject({ code: 'validation_error' });
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(head);

    const result = await rt.git.commit(project.id, await asSeen(rt, project.id, { scope: 'checkout', paths: ['GUIDE.md', 'README.md'], message: 'Rename and start over' }), 'user');
    expect(result.files).toBe(2);
    expect(await gitText(repo, ['show', 'HEAD:README.md'])).toBe('# a new readme');
    expect(await gitText(repo, ['show', 'HEAD:GUIDE.md'])).toBe('# test repository');
    expect(await porcelain(repo)).toEqual([]);
  });

  it('refuses a staged deletion while an ignored file is back at its path', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    writeFileSync(join(repo, '.env'), 'SECRET=old\n');
    await git(repo, ['add', '.env']);
    await git(repo, ['commit', '-q', '-m', 'Add the settings']);
    const head = await gitText(repo, ['rev-parse', 'HEAD']);
    // Take the secret out of git and keep using it locally.
    await git(repo, ['rm', '-q', '--cached', '.env']);
    writeFileSync(join(repo, '.gitignore'), '.env\n');
    writeFileSync(join(repo, '.env'), 'SECRET=new\n');
    expect(await porcelain(repo)).toEqual(['D  .env', '?? .gitignore']);
    const request = { scope: 'checkout', paths: ['.env', '.gitignore'], message: 'Stop tracking the settings' };

    await expect(rt.git.commit(project.id, await asSeen(rt, project.id, request), 'user')).rejects.toMatchObject({ code: 'conflict', details: { path: '.env' } });
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await porcelain(repo)).toEqual(['D  .env', '?? .gitignore']);

    // With the file moved away the removal is committed, and the file comes back untouched.
    renameSync(join(repo, '.env'), join(dir!, 'env.backup'));
    const result = await rt.git.commit(project.id, await asSeen(rt, project.id, request), 'user');
    renameSync(join(dir!, 'env.backup'), join(repo, '.env'));
    expect(await gitText(repo, ['show', '--name-status', '--format=', result.sha])).toBe('D\t.env\nA\t.gitignore');
    expect(await porcelain(repo)).toEqual([]);
  });

  it('refuses a rename while an ignored file is back at its old path', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    writeFileSync(join(repo, 'config.json'), '{}\n');
    writeFileSync(join(repo, '.gitignore'), 'config.json\n');
    await git(repo, ['add', '-f', 'config.json', '.gitignore']);
    await git(repo, ['commit', '-q', '-m', 'Add the config']);
    const head = await gitText(repo, ['rev-parse', 'HEAD']);
    await git(repo, ['mv', 'config.json', 'config.example.json']);
    writeFileSync(join(repo, 'config.json'), '{ "secret": "s3cr3t" }\n');
    // git does not list the ignored file, so the status shows the rename alone.
    expect(await porcelain(repo)).toEqual(['R  config.json -> config.example.json']);

    for (const paths of [['config.example.json'], ['config.json']]) {
      await expect(rt.git.commit(project.id, await asSeen(rt, project.id, { scope: 'checkout', paths, message: 'Keep an example config' }), 'user'), paths[0])
        .rejects.toMatchObject({ code: 'conflict', details: { path: 'config.json' } });
    }
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(head);
  });

  it('refuses a path that would take unselected changes under it, or over it, along', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    mkdirSync(join(repo, 'p'));
    writeFileSync(join(repo, 'p', 'x'), 'x\n');
    writeFileSync(join(repo, 'p', 'y'), 'y\n');
    writeFileSync(join(repo, 'q'), 'q\n');
    await git(repo, ['add', 'p', 'q']);
    await git(repo, ['commit', '-q', '-m', 'Add p and q']);
    const head = await gitText(repo, ['rev-parse', 'HEAD']);
    // A folder replaced by a file: as a path, the file names the folder's files too.
    rmSync(join(repo, 'p'), { recursive: true });
    writeFileSync(join(repo, 'p'), 'now a file\n');
    // A file replaced by a folder: adding a file in it takes the file's removal along.
    rmSync(join(repo, 'q'));
    mkdirSync(join(repo, 'q'));
    writeFileSync(join(repo, 'q', 'a'), 'a\n');
    const before = [' D p/x', ' D p/y', ' D q', '?? p', '?? q/a'];
    expect(await porcelain(repo)).toEqual(before);
    const commit = async (paths: string[]) => rt.git.commit(project.id, await asSeen(rt, project.id, { scope: 'checkout', paths, message: 'Swap' }), 'user');

    await expect(commit(['p'])).rejects.toMatchObject({ code: 'validation_error', message: 'Committing these files also commits p/x; select it too', details: { path: 'p/x' } });
    await expect(commit(['p', 'p/x'])).rejects.toMatchObject({ code: 'validation_error', details: { path: 'p/y' } });
    await expect(commit(['q/a'])).rejects.toMatchObject({ code: 'validation_error', details: { path: 'q' } });
    // The removal of q cannot be committed while a folder is at its path.
    await expect(commit(['q', 'q/a'])).rejects.toMatchObject({ code: 'conflict', details: { path: 'q' } });
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await porcelain(repo)).toEqual(before);
    expect(committed(rt, project.id)).toEqual([]);

    // With the folder's files selected too, they go with the new file.
    const result = await commit(['p', 'p/x', 'p/y']);
    expect(await gitText(repo, ['show', '--name-status', '--format=', result.sha])).toBe('A\tp\nD\tp/x\nD\tp/y');
    expect(await porcelain(repo)).toEqual([' D q', '?? q/a']);
  });

  it('refuses a selected path that is a folder, unless it is a repository of its own', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    const head = await gitText(repo, ['rev-parse', 'HEAD']);
    // A submodule entry whose folder is no repository: committing it would take the folder's files.
    await git(repo, ['update-index', '--add', '--cacheinfo', `160000,${head},sub`]);
    mkdirSync(join(repo, 'sub'));
    writeFileSync(join(repo, 'sub', 'file.txt'), 'x\n');
    // A repository inside the checkout, which git commits as a submodule entry.
    const nested = await makeRepo(repo, 'nested');
    expect(await porcelain(repo)).toEqual(['A  sub', '?? nested/']);
    const commit = async (paths: string[]) => rt.git.commit(project.id, await asSeen(rt, project.id, { scope: 'checkout', paths, message: 'Add the folders' }), 'user');

    await expect(commit(['sub'])).rejects.toMatchObject({ code: 'validation_error', message: 'sub is a folder here, not a file; commit it from a terminal', details: { path: 'sub' } });
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(head);

    const result = await commit(['nested/']);
    expect(await gitText(repo, ['ls-tree', result.sha, 'nested'])).toBe(`160000 commit ${await gitText(nested, ['rev-parse', 'HEAD'])}\tnested`);
  });

  it('refuses a path that names two changes', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    writeFileSync(join(repo, '.env'), 'SECRET=old\n');
    await git(repo, ['add', '.env']);
    await git(repo, ['commit', '-q', '-m', 'Add the settings']);
    const head = await gitText(repo, ['rev-parse', 'HEAD']);
    await git(repo, ['rm', '-q', '--cached', '.env']);
    writeFileSync(join(repo, '.env'), 'SECRET=new\n');
    expect(await porcelain(repo)).toEqual(['D  .env', '?? .env']);

    await expect(rt.git.commit(project.id, await asSeen(rt, project.id, { scope: 'checkout', paths: ['.env'], message: 'Stop tracking the settings' }), 'user'))
      .rejects.toMatchObject({ code: 'validation_error', details: { path: '.env' } });
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await porcelain(repo)).toEqual(['D  .env', '?? .env']);
  });

  it('refuses files that changed since the person looked at them, and commits nothing', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    writeFileSync(join(repo, 'old.ts'), 'export const value = 1;\n');
    await git(repo, ['add', 'old.ts']);
    await git(repo, ['commit', '-q', '-m', 'Add the module']);
    const head = await gitText(repo, ['rev-parse', 'HEAD']);
    // The person moves the file in an editor: git sees a new file and a deleted one, and the person
    // selects only the new file, leaving the deletion out.
    renameSync(join(repo, 'old.ts'), join(repo, 'new.ts'));
    expect(await porcelain(repo)).toEqual([' D old.ts', '?? new.ts']);
    const looked = await asSeen(rt, project.id, { scope: 'checkout', paths: ['new.ts'], message: 'Add the new module' });
    expect(looked.seen).toEqual([{ status: '??', path: 'new.ts' }]);
    // Before the commit, a tool stages everything: the two are now one rename, whose commit would
    // carry the deletion of old.ts along.
    await git(repo, ['add', '-A']);
    expect(await porcelain(repo)).toEqual(['R  old.ts -> new.ts']);

    await expect(rt.git.commit(project.id, looked, 'user')).rejects.toMatchObject({
      code: 'conflict',
      message: 'new.ts has changed since you looked at it. Check the files again, then commit.',
      details: { path: 'new.ts', seen: { status: '??', path: 'new.ts' }, now: { status: 'R ', path: 'new.ts', from: 'old.ts' } },
    });
    const api = await serve(rt);
    expect(await api.post(`/api/projects/${project.id}/git/commit`, { ...looked, seen: [{ status: '??', path: 'new.ts' }] })).toMatchObject({ status: 409, body: { error: { code: 'conflict' } } });
    // Naming the deletion it saw does not commit the rename either.
    await expect(rt.git.commit(project.id, { ...looked, paths: ['old.ts'], seen: [{ status: ' D', path: 'old.ts' }] }, 'user')).rejects.toMatchObject({ code: 'conflict', details: { path: 'old.ts' } });
    // A request must say how every path looked.
    await expect(rt.git.commit(project.id, { ...looked, seen: [] }, 'user')).rejects.toMatchObject({ code: 'validation_error', details: { path: 'new.ts' } });
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await porcelain(repo)).toEqual(['R  old.ts -> new.ts']);
    expect(committed(rt, project.id)).toEqual([]);

    // Looked at again, the rename is what the person commits.
    const result = await rt.git.commit(project.id, await asSeen(rt, project.id, { scope: 'checkout', paths: ['new.ts'], message: 'Rename the module' }), 'user');
    expect(await gitText(repo, ['show', '--name-status', '--format=', result.sha])).toBe('R100\told.ts\tnew.ts');
    expect(await porcelain(repo)).toEqual([]);
  });

  it('refuses a request that describes files it does not commit, or one file twice', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    writeFileSync(join(repo, 'notes.txt'), 'x\n');
    writeFileSync(join(repo, 'README.md'), '# changed\n');
    const head = await gitText(repo, ['rev-parse', 'HEAD']);
    const request = { scope: 'checkout', paths: ['notes.txt'], message: 'Notes' };
    const notes = { status: '??', path: 'notes.txt' };

    await expect(rt.git.commit(project.id, { ...request, seen: [notes, { status: ' M', path: 'README.md' }] }, 'user'))
      .rejects.toMatchObject({ code: 'validation_error', message: 'The request describes README.md, which it does not commit', details: { path: 'README.md' } });
    await expect(rt.git.commit(project.id, { ...request, seen: [notes, notes] }, 'user'))
      .rejects.toMatchObject({ code: 'validation_error', message: 'The request describes notes.txt twice', details: { path: 'notes.txt' } });
    await expect(withRequestLocale('de', () => rt.git.commit(project.id, { ...request, seen: [notes, notes] }, 'user')))
      .rejects.toMatchObject({ message: 'Die Anfrage beschreibt notes.txt zweimal' });
    const api = await serve(rt);
    expect((await api.post(`/api/projects/${project.id}/git/commit`, { ...request, seen: [notes, { status: ' M', path: 'README.md' }] })).status).toBe(400);
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(committed(rt, project.id)).toEqual([]);
  });

  it('commits changed files as they are in the folder and stages only untracked ones first', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    for (const name of ['half.txt', 'gone.txt']) writeFileSync(join(repo, name), 'committed\n');
    await git(repo, ['add', 'half.txt', 'gone.txt']);
    await git(repo, ['commit', '-q', '-m', 'Add the files']);
    writeFileSync(join(repo, 'half.txt'), 'staged\n');
    await git(repo, ['add', 'half.txt']);
    writeFileSync(join(repo, 'half.txt'), 'in the folder\n');
    rmSync(join(repo, 'gone.txt'));
    writeFileSync(join(repo, 'new.txt'), 'new\n');
    expect(await porcelain(repo)).toEqual([' D gone.txt', 'MM half.txt', '?? new.txt']);
    const request = { scope: 'checkout', paths: ['half.txt', 'gone.txt', 'new.txt'], message: 'Update the files' };

    // A commit that fails leaves the index as it was: the untracked file it staged is untracked
    // again, the half-staged one is as it was, and what the person saw still holds for a retry.
    const seen = await asSeen(rt, project.id, request);
    await git(repo, ['config', 'commit.cleanup', 'not-a-mode']);
    await expect(rt.git.commit(project.id, seen, 'user')).rejects.toMatchObject({ code: 'git_error' });
    expect(await gitText(repo, ['show', ':half.txt'])).toBe('staged');
    expect(await porcelain(repo)).toEqual([' D gone.txt', 'MM half.txt', '?? new.txt']);

    await git(repo, ['config', '--unset', 'commit.cleanup']);
    const result = await rt.git.commit(project.id, seen, 'user');
    expect(result.files).toBe(3);
    expect(await gitText(repo, ['show', `${result.sha}:half.txt`])).toBe('in the folder');
    expect(await gitText(repo, ['show', '--name-status', '--format=', result.sha])).toBe('D\tgone.txt\nM\thalf.txt\nA\tnew.txt');
    expect(await porcelain(repo)).toEqual([]);
  });

  it('refuses a file that was added and then deleted', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    writeFileSync(join(repo, 'brief.txt'), 'x\n');
    await git(repo, ['add', 'brief.txt']);
    rmSync(join(repo, 'brief.txt'));
    writeFileSync(join(repo, 'notes.txt'), 'x\n');
    expect(await porcelain(repo)).toEqual(['AD brief.txt', '?? notes.txt']);
    const head = await gitText(repo, ['rev-parse', 'HEAD']);

    await expect(rt.git.commit(project.id, await asSeen(rt, project.id, { scope: 'checkout', paths: ['notes.txt', 'brief.txt'], message: 'Notes' }), 'user'))
      .rejects.toMatchObject({ code: 'validation_error', details: { path: 'brief.txt' } });
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await porcelain(repo)).toEqual(['AD brief.txt', '?? notes.txt']);
  });

  it('refuses while a cherry-pick, a rebase or a conflict is unfinished', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    await git(repo, ['checkout', '-q', '-b', 'side']);
    writeFileSync(join(repo, 'README.md'), '# from the side\n');
    await git(repo, ['commit', '-q', '-am', 'Side readme']);
    await git(repo, ['checkout', '-q', 'main']);
    writeFileSync(join(repo, 'README.md'), '# from main\n');
    await git(repo, ['commit', '-q', '-am', 'Main readme']);
    const head = await gitText(repo, ['rev-parse', 'HEAD']);
    expect((await git(repo, ['cherry-pick', 'side'], { allowFailure: true })).exitCode).not.toBe(0);
    writeFileSync(join(repo, 'notes.txt'), 'x\n');
    const request = { scope: 'checkout', paths: ['notes.txt'], message: 'Notes' };

    await expect(rt.git.commit(project.id, await asSeen(rt, project.id, request), 'user')).rejects.toMatchObject({ code: 'conflict', message: 'A cherry-pick is in progress here. Commit once it is finished.' });
    // Without the cherry-pick's own state the conflict is still there (as after a stash pop).
    rmSync(join(repo, '.git', 'CHERRY_PICK_HEAD'));
    await expect(rt.git.commit(project.id, await asSeen(rt, project.id, request), 'user'))
      .rejects.toMatchObject({ code: 'conflict', message: 'Some files here have unresolved conflicts. Resolve them first.', details: { paths: ['README.md'] } });
    expect(await gitText(repo, ['rev-parse', 'HEAD'])).toBe(head);

    // A task worktree keeps its rebase state in its own git dir.
    await git(repo, ['reset', '-q', '--hard']);
    const item = await finishedItem(rt, project.id);
    const wt = rt.worktrees.forWorkItem(item.id)!;
    writeFileSync(join(wt.path, 'leftover.txt'), 'x\n');
    mkdirSync(resolve(wt.path, await gitText(wt.path, ['rev-parse', '--git-path', 'rebase-merge'])));
    await expect(rt.git.commit(project.id, await asSeen(rt, project.id, { scope: wt.id, paths: ['leftover.txt'], message: 'Keep it' }), 'user'))
      .rejects.toMatchObject({ code: 'conflict', message: 'A rebase is in progress here. Commit once it is finished.' });
    expect(await porcelain(wt.path)).toEqual(['?? leftover.txt']);
  });

  it('does not run repository hooks', async () => {
    const { rt, project, repo } = await setup();
    await identify(repo);
    const hooks = join(repo, '.git', 'hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    // The hooks are live: a person's commit in a terminal is refused by one.
    expect(plainGit(repo, ['commit', '-q', '--allow-empty', '-m', 'probe']).status).not.toBe(0);
    // Staging an untracked file and committing both change the index.
    const ran = (hook: string) => join(dir!, `${hook}-ran`);
    for (const hook of ['post-index-change', 'post-commit']) writeFileSync(join(hooks, hook), `#!/bin/sh\ntouch '${ran(hook)}'\n`, { mode: 0o755 });
    writeFileSync(join(repo, 'notes.txt'), 'x\n');

    const result = await rt.git.commit(project.id, await asSeen(rt, project.id, { scope: 'checkout', paths: ['notes.txt'], message: 'Notes' }), 'user');
    expect(result.sha).toBe(await gitText(repo, ['rev-parse', 'HEAD']));
    expect(await gitText(repo, ['log', '-1', '--format=%s'])).toBe('Notes');
    expect(existsSync(ran('post-index-change'))).toBe(false);
    expect(existsSync(ran('post-commit'))).toBe(false);
  });
});
