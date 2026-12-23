/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { git, gitText } from '../src/git.ts';
import type { LogCommit } from '../src/gitLog.ts';
import { GitViewService, inPool } from '../src/gitView.ts';
import { createHttpServer } from '../src/http.ts';
import { KeyedMutex } from '../src/locks.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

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
/** Writes `<phase>.txt` naming the worktree, so every work item changes something of its own. */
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
  // The small workflow with its former documentation step: each item gets a second checkpoint and
  // an implementation note, which the graph and commit details link to.
  const small = rt.workflows.get('small');
  rt.workflows.save('small', { ...small, steps: [{ type: 'implementation', tdd: true }, { type: 'testing' }, { type: 'documentation' }] }, small.version, 'test');
  return { rt, project, repo };
}

async function finishedItem(rt: Runtime, projectId: string, title = 'Feature') {
  const item = rt.workItems.create({ projectId, type: 'subtask', title }, 'gabor');
  await rt.orchestrator.start(item.id, 'gabor');
  await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('done');
  return item;
}

const IDENTITY = ['-c', 'user.name=Gábor', '-c', 'user.email=gabor@localhost', '-c', 'commit.gpgsign=false'];

/** Writes the files, commits everything as a person would and returns the new commit's sha. */
async function commit(cwd: string, message: string, files: Record<string, string | Buffer> = {}): Promise<string> {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), content);
  }
  await git(cwd, ['add', '-A']);
  await git(cwd, [...IDENTITY, 'commit', '-q', '--allow-empty', '-m', message]);
  return gitText(cwd, ['rev-parse', 'HEAD']);
}

function bySubject(commits: LogCommit[], subject: string): LogCommit {
  const found = commits.find((c) => c.subject === subject);
  expect(found, subject).toBeDefined();
  return found!;
}

async function serve(rt: Runtime) {
  const token = loadOrCreateToken(rt.config.tokenPath);
  const server = createHttpServer(rt, { token });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const send = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(`${base}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
    return { status: res.status, body: await res.json() as any };
  };
  return {
    get: (path: string) => send(path),
    post: (path: string, body: unknown) => send(path, { method: 'POST', body: JSON.stringify(body) }),
  };
}

describe('Git status summary', () => {
  it('counts all unmerged local branches and only their blocked work, separately from dirty files', async () => {
    const { rt, project, repo } = await setup();
    const security = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Security audit' }, 'test');
    const schema = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Schema migration' }, 'test');
    const blocked = await rt.worktrees.create(security.id, { actor: 'test' });
    const active = await rt.worktrees.create(schema.id, { actor: 'test' });
    await commit(blocked.path, 'Security changes', { 'policy.txt': 'reviewed\n' });
    await commit(active.path, 'Schema changes', { 'schema.sql': 'select 1;\n' });
    rt.db.prepare("UPDATE work_items SET state = 'blocked' WHERE id = ?").run(security.id);
    await git(repo, ['branch', 'already-contained']);
    writeFileSync(join(repo, 'draft.txt'), 'draft');
    writeFileSync(join(active.path, 'schema.sql'), 'select 2;\n');
    const api = await serve(rt);
    const result = await api.get(`/api/projects/${project.id}/git/status`);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      unmergedBranches: 2,
      attention: [{ branch: blocked.branch, workItemId: security.id, scope: blocked.id }],
      modifiedFiles: 2, incomplete: false,
    });
    await git(repo, ['merge', '--ff-only', active.branch]);
    expect((await api.get(`/api/projects/${project.id}/git/status`)).body.unmergedBranches).toBe(1);
  });

  it('counts manual branches without task trailers and never borrows another project’s state', async () => {
    const { rt, project, repo } = await setup();
    await git(repo, ['checkout', '-q', '-b', 'manual-work']);
    await commit(repo, 'Legal text', { 'terms.txt': 'terms' });
    await git(repo, ['checkout', '-q', 'main']);
    const other = await rt.projects.register({ repoPath: await makeRepo(dir!, 'other-status') }, 'test');
    const api = await serve(rt);
    expect((await api.get(`/api/projects/${project.id}/git/status`)).body).toMatchObject({ unmergedBranches: 1, attention: [], modifiedFiles: 0 });
    expect((await api.get(`/api/projects/${other.id}/git/status`)).body).toEqual({ unmergedBranches: 0, attention: [], modifiedFiles: 0, incomplete: false });
  });

  it('does not report a known branch count when the configured default branch is missing', async () => {
    const { rt, project, repo } = await setup();
    await git(repo, ['branch', '-m', 'renamed-default']);
    const api = await serve(rt);
    expect((await api.get(`/api/projects/${project.id}/git/status`)).body).toMatchObject({ unmergedBranches: null, incomplete: true });
  });

  it('counts an unresolved merge once even when its task is also blocked', async () => {
    const { rt, project, repo } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Database contract' }, 'test');
    const wt = await rt.worktrees.create(item.id, { actor: 'test' });
    await commit(wt.path, 'Task contract', { 'README.md': 'task contract\n' });
    await commit(repo, 'Main contract', { 'README.md': 'main contract\n' });
    const merge = await git(wt.path, [...IDENTITY, 'merge', 'main'], { allowFailure: true });
    expect(merge.exitCode).not.toBe(0);
    rt.db.prepare("UPDATE work_items SET state = 'blocked' WHERE id = ?").run(item.id);
    expect(await rt.git.statusSummary(project.id)).toEqual({ unmergedBranches: 1,
      attention: [{ branch: wt.branch, workItemId: item.id, scope: wt.id }], modifiedFiles: 1, incomplete: false });
  });

  it('keeps a refused integration visible until the branch is successfully integrated', async () => {
    const { rt, project, repo } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Document contract' }, 'test');
    const wt = await rt.worktrees.create(item.id, { actor: 'test' });
    await commit(wt.path, 'Contract', { 'contract.txt': 'contract\n', 'README.md': 'contract notes\n' });
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(item.id);
    // The person's unsaved edits are in a file the merge changes.
    writeFileSync(join(repo, 'README.md'), 'keep these notes');
    expect((await rt.integration.integrate(item.id, 'test')).state).toBe('checkout_dirty');
    expect((await rt.git.statusSummary(project.id)).attention).toEqual([{ branch: wt.branch, workItemId: item.id, scope: wt.id }]);
    await git(repo, ['checkout', '--', 'README.md']);
    expect((await rt.integration.integrate(item.id, 'test')).state).toBe('completed');
    // The refused attempt's recovery branch is retained, but the task is no longer blocked.
    expect(await rt.git.statusSummary(project.id)).toMatchObject({ attention: [] });
  });
});

describe('Git view: graph', () => {
  it('exposes current deployment status and merge eligibility independently of Done', async () => {
    const { rt, project } = await setup();
    const item = await finishedItem(rt, project.id);
    const graph = () => rt.git.graph(project.id, { limit: 300, skip: 0 });
    expect((await graph()).developments[item.id]).toMatchObject({ state: 'done', live: false, canMerge: true });
    await rt.integration.integrate(item.id, 'test');
    expect((await graph()).developments[item.id]).toMatchObject({ integrated: true, live: false, canMerge: false });
    rt.goLive.store.setItem({ projectId: project.id, workItemId: item.id, state: 'live', reason: null, releaseId: null });
    expect((await graph()).developments[item.id]?.live).toBe(true);
    expect(rt.git.development(project.id, item.id).live).toBe(true);
    rt.goLive.store.setItem({ projectId: project.id, workItemId: item.id, state: 'held', reason: { code: 'rolled_back' }, releaseId: null });
    expect((await graph()).developments[item.id]?.live).toBe(false);
    expect(rt.git.development(project.id, item.id).live).toBe(false);
  });

  it('graph lists task branch commits with their development and integrated state', async () => {
    const { rt, project, repo } = await setup();
    const first = await finishedItem(rt, project.id, 'Feature');
    expect((await rt.integration.integrate(first.id, 'gabor')).state).toBe('completed');
    const second = await finishedItem(rt, project.id, 'Second');

    const page = await rt.git.graph(project.id, { limit: 300, skip: 0 });
    expect(page).toMatchObject({ defaultBranch: 'main', defaultTip: await gitText(repo, ['rev-parse', 'main']), hasMore: false });
    const firstBranch = rt.worktrees.forWorkItem(first.id)!.branch;
    const secondBranch = rt.worktrees.forWorkItem(second.id)!.branch;
    // The second branch starts from main, which holds the first: its tip alone reaches everything.
    expect(page.tips).toEqual([await gitText(repo, ['rev-parse', secondBranch])]);

    expect(page.developments[first.id]).toMatchObject({
      workItemId: first.id, known: true, title: 'Feature', state: 'done',
      branch: firstBranch, tip: await gitText(repo, ['rev-parse', firstBranch]), integrated: true,
    });
    expect(page.developments[second.id]).toMatchObject({
      workItemId: second.id, title: 'Second', branch: secondBranch, tip: await gitText(repo, ['rev-parse', secondBranch]), integrated: false,
    });
    const merge = bySubject(page.commits, 'Integrate: Feature');
    expect(page.attribution[merge.sha]).toMatchObject({ kind: 'merge', executions: [], tokens: null });
    const checkpoint = bySubject(page.commits, 'Implementation: Second (attempt 1)');
    expect(checkpoint.refs).toEqual([]);
    expect(page.attribution[checkpoint.sha]?.kind).toBe('checkpoint');
    expect(page.attribution[checkpoint.sha]?.executions[0]).toMatchObject({ role: 'lead', agent: { name: 'Leo' } });
    expect(page.attribution[bySubject(page.commits, 'init').sha]).toMatchObject({ kind: 'manual' });
  });

  it('tells Orqestria\'s own commits by their author email as written, whatever the mailmap makes of it', async () => {
    const { rt, project, repo } = await setup();
    await finishedItem(rt, project.id);
    writeFileSync(join(repo, '.mailmap'), 'Ada Lovelace <ada@example.com> <noreply@orqestria.com>\n');

    const page = await rt.git.graph(project.id, { limit: 300, skip: 0 });
    const checkpoint = bySubject(page.commits, 'Implementation: Feature (attempt 1)');
    expect(checkpoint).toMatchObject({ author: 'Ada Lovelace', authorEmail: 'noreply@orqestria.com' });
    expect(page.attribution[checkpoint.sha]?.kind).toBe('checkpoint');
  });

  it('reads the trailers of an integration where the repository puts the merged commits into merge messages', async () => {
    const { rt, project, repo } = await setup();
    await git(repo, ['config', 'merge.log', 'true']);
    const item = await finishedItem(rt, project.id);
    expect((await rt.integration.integrate(item.id, 'gabor')).state).toBe('completed');

    const page = await rt.git.graph(project.id, { limit: 300, skip: 0 });
    const merge = bySubject(page.commits, 'Integrate: Feature');
    expect(merge).toMatchObject({ workItemId: item.id, actor: 'gabor' });
    expect(page.attribution[merge.sha]?.kind).toBe('merge');
  });

  it('names the work item of every task branch, also one without commits of its own and one whose worktree was removed', async () => {
    const { rt, project, repo } = await setup();
    const waiting = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Waiting' }, 'gabor');
    const removed = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Removed' }, 'gabor');
    const gone = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Gone' }, 'gabor');
    const waitingWt = await rt.worktrees.create(waiting.id, { actor: 'gabor' });
    const removedWt = await rt.worktrees.create(removed.id, { actor: 'gabor' });
    const goneWt = await rt.worktrees.create(gone.id, { actor: 'gabor' });
    await rt.worktrees.remove(removedWt.id, { actor: 'gabor' });
    await rt.worktrees.remove(goneWt.id, { actor: 'gabor' });
    // A branch deleted since names nothing the page can show.
    await git(repo, ['branch', '-q', '-D', goneWt.branch]);
    // Another project's task branch is not this project's, even where a branch of that name exists here.
    const otherRepo = await makeRepo(dir!, 'other');
    const other = await rt.projects.register({ repoPath: otherRepo }, 'test');
    const elsewhere = rt.workItems.create({ projectId: other.id, type: 'subtask', title: 'Elsewhere' }, 'gabor');
    const elsewhereWt = await rt.worktrees.create(elsewhere.id, { actor: 'gabor' });
    await git(repo, ['branch', '-q', elsewhereWt.branch]);
    const expected = { [waitingWt.branch]: waiting.id, [removedWt.branch]: removed.id };

    const page = await rt.git.graph(project.id, { limit: 300, skip: 0 });
    // Both branches still point at main: no commit names their work items, so no development does.
    expect(page.developments).toEqual({});
    expect(page.branches).toEqual(expected);
    expect((await rt.git.graph(project.id, { limit: 300, skip: 0, tips: page.tips })).branches).toEqual(expected);

    const api = await serve(rt);
    const graph = `/api/projects/${project.id}/git/graph`;
    expect((await api.get(graph)).body.branches).toEqual(expected);
    expect((await api.post(graph, { skip: 0, limit: 5, tips: page.tips })).body.branches).toEqual(expected);
  });

  it('graph works when the checkout is detached', async () => {
    const { rt, project, repo } = await setup();
    await finishedItem(rt, project.id);
    await git(repo, ['checkout', '-q', '--detach']);
    // On no branch: only the checkout's HEAD reaches it.
    await commit(repo, 'Work on a detached HEAD', { 'detached.txt': 'x\n' });

    const page = await rt.git.graph(project.id, { limit: 300, skip: 0 });
    const subjects = page.commits.map((c) => c.subject);
    expect(subjects).toEqual(expect.arrayContaining(['Work on a detached HEAD', 'Implementation: Feature (attempt 1)', 'init']));
    expect(page.defaultTip).toBe(await gitText(repo, ['rev-parse', 'main']));

    writeFileSync(join(repo, 'loose.txt'), 'x\n');
    expect(await rt.git.changes(project.id)).toMatchObject([{ scope: 'checkout', branch: null, head: await gitText(repo, ['rev-parse', 'HEAD']) }]);
  });

  it('starts at the HEAD of the checkout and of each active task worktree, and not of a worktree of the person\'s own', async () => {
    const { rt, project, repo } = await setup();
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Detached' }, 'gabor');
    const wt = await rt.worktrees.create(item.id, { actor: 'gabor' });
    await git(wt.path, ['checkout', '-q', '--detach']);
    await commit(wt.path, 'Work on a detached task HEAD');
    const mine = join(dir!, 'mine');
    await git(repo, ['worktree', 'add', '-q', '--detach', mine]);
    await commit(mine, 'Work of my own');
    await git(repo, ['checkout', '-q', '--detach']);
    await commit(repo, 'Work on a detached checkout');

    const subjects = (await rt.git.graph(project.id, { limit: 300, skip: 0 })).commits.map((c) => c.subject);
    expect(subjects).toEqual(expect.arrayContaining(['Work on a detached task HEAD', 'Work on a detached checkout']));
    expect(subjects).not.toContain('Work of my own');
  });

  it('load more keeps the first page tips while refs move, and drops the ones that are gone', async () => {
    const { rt, project, repo } = await setup();
    for (const n of [1, 2, 3, 4]) await commit(repo, `commit ${n}`);
    const all = (await rt.git.graph(project.id, { limit: 300, skip: 0 })).commits.map((c) => c.subject);
    expect(all).toEqual(['commit 4', 'commit 3', 'commit 2', 'commit 1', 'init']);

    const first = await rt.git.graph(project.id, { limit: 2, skip: 0 });
    expect(first.hasMore).toBe(true);
    await commit(repo, 'commit 5');
    const gone = 'f'.repeat(40);
    const next = await rt.git.graph(project.id, { limit: 2, skip: 2, tips: [...first.tips, gone] });
    expect(next.tips).toEqual(first.tips);
    expect(next.commits.map((c) => c.subject)).toEqual(['commit 2', 'commit 1']);
    expect(next.hasMore).toBe(true);
    expect(await rt.git.graph(project.id, { limit: 2, skip: 0, tips: [gone] })).toMatchObject({ tips: [], commits: [], hasMore: false });

    await expect(rt.git.graph(project.id, { limit: 2, skip: 0, tips: ['--all'] })).rejects.toMatchObject({ code: 'validation_error' });
    await expect(rt.git.graph(project.id, { limit: 2, skip: 0, tips: Array.from({ length: 5001 }, (_, i) => i.toString(16).padStart(40, '0')) }))
      .rejects.toMatchObject({ code: 'validation_error' });
  });

  it('reduces the tips of many merged task branches to the independent ones, and loads more with them over POST', async () => {
    const { rt, project, repo } = await setup();
    const init = await gitText(repo, ['rev-parse', 'HEAD']);
    const tree = await gitText(repo, ['rev-parse', 'HEAD^{tree}']);
    // 250 task branches with a commit each, all merged into main by one octopus merge. The refs are
    // written as loose files and the commits made 25 at a time, so the fixture stays fast.
    const tasks: string[] = [];
    for (let batch = 0; batch < 10; batch++) {
      tasks.push(...await Promise.all(Array.from({ length: 25 }, (_, i) => gitText(repo, [...IDENTITY, 'commit-tree', tree, '-p', init, '-m', `task ${batch * 25 + i}`]))));
    }
    mkdirSync(join(repo, '.git', 'refs', 'heads', 'cai'), { recursive: true });
    tasks.forEach((sha, n) => writeFileSync(join(repo, '.git', 'refs', 'heads', 'cai', `task-${n}`), `${sha}\n`));
    const merged = await gitText(repo, [...IDENTITY, 'commit-tree', tree, '-p', init, ...tasks.flatMap((sha) => ['-p', sha]), '-m', 'Merge every task']);
    await git(repo, ['update-ref', 'refs/heads/main', merged]);
    // One open branch that started before the merge.
    await git(repo, ['checkout', '-q', '-b', 'open-work', init]);
    const open = await commit(repo, 'open work');
    await git(repo, ['checkout', '-q', 'main']);
    const api = await serve(rt);
    const graph = `/api/projects/${project.id}/git/graph`;

    const first = await api.get(`${graph}?limit=5`);
    expect(new Set(first.body.tips)).toEqual(new Set([merged, open]));
    expect(first.body).toMatchObject({ hasMore: true, defaultTip: merged });
    const all = await rt.git.graph(project.id, { limit: 1000, skip: 0 });
    expect(all.commits).toHaveLength(253);
    const more = await api.post(graph, { skip: 5, limit: 5, tips: first.body.tips });
    expect(more.status).toBe(200);
    expect(more.body.commits.map((c: any) => c.sha)).toEqual(all.commits.slice(5, 10).map((c) => c.sha));
    expect(more.body.tips).toEqual(first.body.tips);

    const gone = 'f'.repeat(40);
    expect((await api.post(graph, { skip: 0, limit: 5, tips: [open, gone] })).body).toMatchObject({ tips: [open], commits: [{ subject: 'open work' }, { subject: 'init' }] });
    expect((await api.post(graph, { skip: 0, limit: 5, tips: [gone] })).body).toMatchObject({ tips: [], commits: [], hasMore: false });
    for (const body of [
      { skip: 0, limit: 5, tips: Array.from({ length: 5001 }, () => open) },
      { skip: 0, limit: 5, tips: ['HEAD'] },
      { skip: 0, limit: 5, tips: [] },
      { skip: 0, limit: 0, tips: [open] },
      { skip: -1, limit: 5, tips: [open] },
      { skip: 0, limit: 5, tips: [open], extra: true },
    ]) {
      expect((await api.post(graph, body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
    expect((await api.post('/api/projects/no-such-project/git/graph', { skip: 0, limit: 5, tips: [open] })).status).toBe(404);
  });

  it('lists on each development the Knowledge Base documents it wrote or updated, newest first, at most three, of its own project', async () => {
    const { rt, project } = await setup();
    const epic = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Accounts' }, 'gabor');
    const item = await finishedItem(rt, project.id, 'Feature');
    const quiet = await finishedItem(rt, project.id, 'Quiet');
    rt.db.prepare('UPDATE work_items SET parent_id = ? WHERE id = ?').run(epic.id, item.id);
    // The documentation phase wrote each item's implementation note; take the quiet one's away.
    const quietNote = rt.knowledge.list(project.id).find((d) => d.canonicalKey === `impl-note:${quiet.id}`)!;
    rt.db.prepare('DELETE FROM knowledge_revisions WHERE document_id = ?').run(quietNote.id);
    rt.db.prepare('DELETE FROM knowledge_documents WHERE id = ?').run(quietNote.id);
    const write = (projectId: string, key: string, title: string, extra: { workItemId?: string; provenance?: Record<string, unknown> } = {}) => rt.knowledge.writeRevision({
      projectId, canonicalKey: key, docType: 'architecture', title, content: `${title} text`, provenance: extra.provenance ?? { workItemId: item.id }, actor: 'test', workItemId: extra.workItemId ?? null,
    }).document;
    const plan = write(project.id, 'plan:accounts', 'Accounts plan', { workItemId: epic.id, provenance: {} });
    const layers = write(project.id, 'architecture:layers', 'Layers');
    const storage = write(project.id, 'architecture:storage', 'Storage');
    const otherRepo = await makeRepo(dir!, 'other');
    const other = await rt.projects.register({ repoPath: otherRepo }, 'test');
    write(other.id, 'architecture:elsewhere', 'Elsewhere');

    const page = await rt.git.graph(project.id, { limit: 300, skip: 0 });
    // The epic's plan (the parent's document) counts as the item's own, as on its card.
    expect(page.developments[item.id]!.documents).toEqual([
      { documentId: storage.id, title: 'Storage' },
      { documentId: layers.id, title: 'Layers' },
      { documentId: plan.id, title: 'Accounts plan' },
    ]);
    expect(page.developments[quiet.id]!.documents).toEqual([]);
    // With how many there are, so the page counts the others right ("+n"): its implementation note too.
    expect(page.developments[item.id]!.documentCount).toBe(4);
    expect(page.developments[quiet.id]!.documentCount).toBe(0);
    const card = rt.git.development(project.id, item.id).knowledge.wrote.map((d) => d.documentId);
    expect(card).toHaveLength(4);
    for (const doc of page.developments[item.id]!.documents) expect(card).toContain(doc.documentId);
  });

  it('reads the graph of one local branch when asked, and lists every local branch with its work item', async () => {
    const { rt, project, repo } = await setup();
    const item = await finishedItem(rt, project.id, 'Feature');
    const branch = rt.worktrees.forWorkItem(item.id)!.branch;
    await commit(repo, 'On main', { 'main.txt': 'x\n' });
    await git(repo, ['branch', '-q', 'feature/side']);
    const [mainTip, branchTip] = await Promise.all([gitText(repo, ['rev-parse', 'main']), gitText(repo, ['rev-parse', branch])]);
    const heads = [
      { name: branch, sha: branchTip, workItemId: item.id, title: 'Feature', parentTitle: null },
      { name: 'feature/side', sha: mainTip, workItemId: null, title: null, parentTitle: null },
      { name: 'main', sha: mainTip, workItemId: null, title: null, parentTitle: null },
    ].sort((a, b) => (a.name < b.name ? -1 : 1));

    const all = await rt.git.graph(project.id, { limit: 300, skip: 0 });
    expect(all.branch).toBeNull();
    expect(all.heads).toEqual(heads);
    expect(all.commits.map((c) => c.subject)).toContain('On main');

    const one = await rt.git.graph(project.id, { limit: 300, skip: 0, branch });
    expect(one).toMatchObject({ branch, tips: [branchTip], heads, defaultTip: mainTip });
    expect(one.commits[0]!.sha).toBe(branchTip);
    expect(one.commits.map((c) => c.subject)).not.toContain('On main');
    expect(one.developments[item.id]).toMatchObject({ title: 'Feature' });

    // Only a local branch of the project's repository: no option, no other ref, no commit id.
    for (const name of ['nope', '--all', 'HEAD', mainTip, `refs/heads/${branch}`]) {
      await expect(rt.git.graph(project.id, { limit: 300, skip: 0, branch: name }), name).rejects.toMatchObject({ code: 'not_found' });
    }

    const api = await serve(rt);
    const graph = `/api/projects/${project.id}/git/graph`;
    const first = await api.get(`${graph}?limit=1&branch=${encodeURIComponent(branch)}`);
    expect(first.body).toMatchObject({ branch, tips: [branchTip], hasMore: true, heads });
    const more = await api.post(graph, { skip: 1, limit: 300, tips: first.body.tips });
    expect(more.body.commits.map((c: any) => c.subject)).not.toContain('On main');
    expect(more.body.commits.length + 1).toBe(one.commits.length);
    const unknown = await api.get(`${graph}?branch=--all`);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.message).toBe('This project has no local branch of that name');
    expect((await api.get(`${graph}?branch=`)).body.branch).toBeNull();
  });
});

describe('Git view: uncommitted changes', () => {
  it('changes shows a forgotten worktree and the checkout', async () => {
    let hold = false;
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
    const done = await finishedItem(rt, project.id, 'Done work');
    await finishedItem(rt, project.id, 'Clean work'); // an active worktree without changes has no row
    hold = true;
    const paused = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Paused work' }, 'gabor');
    await rt.orchestrator.start(paused.id, 'gabor');
    await leadStarted;
    rt.orchestrator.pause(paused.id, 'gabor');
    await rt.orchestrator.waitForIdle();

    const doneWt = rt.worktrees.forWorkItem(done.id)!;
    const pausedWt = rt.worktrees.forWorkItem(paused.id)!;
    writeFileSync(join(doneWt.path, 'implementation.txt'), 'edited after the run\n');
    writeFileSync(join(doneWt.path, 'leftover.txt'), 'x\n');
    writeFileSync(join(pausedWt.path, 'notes.txt'), 'x\n');
    writeFileSync(join(repo, 'scratch.txt'), 'x\n');

    expect(await rt.git.changes(project.id)).toEqual([
      {
        scope: 'checkout', workItemId: null, branch: 'main', head: await gitText(repo, ['rev-parse', 'HEAD']),
        files: [{ status: '??', path: 'scratch.txt' }], activity: null, forgotten: false, taskEnded: false, mergeInProgress: false, incomplete: false,
      },
      {
        scope: doneWt.id, workItemId: done.id, branch: doneWt.branch, head: await gitText(doneWt.path, ['rev-parse', 'HEAD']),
        files: [{ status: ' M', path: 'implementation.txt' }, { status: '??', path: 'leftover.txt' }],
        activity: { runState: null, agent: null }, forgotten: true, taskEnded: true, mergeInProgress: false, incomplete: false,
      },
      {
        scope: pausedWt.id, workItemId: paused.id, branch: pausedWt.branch, head: await gitText(pausedWt.path, ['rev-parse', 'HEAD']),
        files: [{ status: '??', path: 'notes.txt' }], activity: { runState: 'paused', agent: null }, forgotten: false, taskEnded: false, mergeInProgress: false, incomplete: false,
      },
    ]);
  });

  it('marks a folder whose status git printed beyond the bound, lists whole entries only, and refuses to commit there', async () => {
    const { rt, project, repo } = await setup();
    const names = Array.from({ length: 2000 }, (_, i) => `src/generated/module-${String(i).padStart(4, '0')}-with-a-long-name.ts`);
    mkdirSync(join(repo, 'src', 'generated'), { recursive: true });
    for (const name of names) writeFileSync(join(repo, name), 'x\n');
    const service = new GitViewService({
      db: rt.db, events: rt.events, projects: rt.projects, workItems: rt.workItems, worktrees: rt.worktrees, agents: rt.agents,
      locks: new KeyedMutex(), noRepoDir: join(rt.config.home, 'git-no-repo'), statusMaxBytes: 10_000,
    });

    const [cut] = await service.changes(project.id);
    expect(cut).toMatchObject({ scope: 'checkout', incomplete: true });
    const created = new Set(names);
    expect(cut!.files.length).toBeGreaterThan(0);
    expect(cut!.files.length).toBeLessThan(names.length);
    expect(cut!.files.every((f) => f.status === '??' && created.has(f.path))).toBe(true);
    // Separate bounded pipe reads may retain different complete chunks on different hosts.
    const summary = await service.statusSummary(project.id);
    expect(summary.incomplete).toBe(true);
    expect(summary.modifiedFiles).toBeGreaterThan(0);
    expect(summary.modifiedFiles).toBeLessThan(names.length);
    const first = cut!.files[0]!;
    await expect(service.commit(project.id, { scope: 'checkout', paths: [first.path], seen: [first], message: 'Add one module' }, 'user'))
      .rejects.toMatchObject({ code: 'conflict', message: 'The list of changes here is too long to read completely; commit from a terminal' });

    const [whole] = await rt.git.changes(project.id);
    expect(whole).toMatchObject({ scope: 'checkout', incomplete: false, files: { length: names.length } });
  });

  it('names the folder\'s branch by its name, also where a tag has that name', async () => {
    const { rt, project, repo } = await setup();
    await git(repo, ['tag', 'main']);
    writeFileSync(join(repo, 'scratch.txt'), 'x\n');
    expect(await rt.git.changes(project.id)).toMatchObject([{ scope: 'checkout', branch: 'main', head: await gitText(repo, ['rev-parse', 'HEAD']) }]);
  });

  it('changes leaves out a folder git cannot read and still answers for the others', async () => {
    const { rt, project, repo } = await setup();
    const worktrees = [];
    for (const title of ['Gone', 'Broken', 'Healthy']) {
      const wt = rt.worktrees.forWorkItem((await finishedItem(rt, project.id, title)).id)!;
      writeFileSync(join(wt.path, 'leftover.txt'), 'x\n');
      worktrees.push(wt);
    }
    const [gone, broken, healthy] = worktrees;
    writeFileSync(join(repo, 'scratch.txt'), 'x\n');
    rmSync(gone!.path, { recursive: true, force: true });
    // The worktree's git dir is gone (pruned), so the repository no longer lists the folder and git does not run there.
    rmSync(join(repo, '.git', 'worktrees', basename(broken!.path)), { recursive: true, force: true });

    expect((await rt.git.changes(project.id)).map((c) => c.scope)).toEqual(['checkout', healthy!.id]);
    expect((await rt.git.graph(project.id, { limit: 300, skip: 0 })).commits.length).toBeGreaterThan(0);
  });
});

describe('Git view: commit details and diffs', () => {
  it('commit file diff of a binary file and of an untracked file', async () => {
    const { rt, project, repo } = await setup();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1]);
    const sha = await commit(repo, 'Add the logo', { 'logo.png': png });

    const detail = await rt.git.commitDetail(project.id, sha);
    expect(detail).toMatchObject({
      commit: { sha, subject: 'Add the logo', author: 'Gábor', refs: ['main'] },
      files: [{ status: 'A', path: 'logo.png' }],
      attribution: { kind: 'manual', tokens: null },
      development: null,
      knowledge: { wrote: [], builtOn: [] },
    });
    expect((await rt.git.commitFileDiff(project.id, sha.slice(0, 10), 'logo.png')).patch).toContain('Binary files');
    await expect(rt.git.commitFileDiff(project.id, sha, 'README.md')).rejects.toMatchObject({ code: 'not_found' });

    writeFileSync(join(repo, 'notes.txt'), 'first line\nsecond line\n');
    expect(await rt.git.changesFileDiff(project.id, 'checkout', 'notes.txt')).toEqual({ patch: expect.stringContaining('+first line\n+second line'), truncated: false });
    writeFileSync(join(repo, 'README.md'), '# changed\n');
    expect((await rt.git.changesFileDiff(project.id, 'checkout', 'README.md')).patch).toContain('-# test repository\n+# changed');
    // Only paths in the folder's status: `git diff --no-index` would read any file on disk.
    for (const path of ['../outside.txt', '/etc/hosts', 'logo.png']) {
      await expect(rt.git.changesFileDiff(project.id, 'checkout', path), path).rejects.toMatchObject({ code: 'not_found' });
    }
  });

  it('commit detail of a checkpoint names its development and knowledge; a merge carries no knowledge', async () => {
    const { rt, project } = await setup();
    const item = await finishedItem(rt, project.id);
    await rt.integration.integrate(item.id, 'gabor');
    const { commits } = await rt.git.graph(project.id, { limit: 300, skip: 0 });
    const note = rt.knowledge.list(project.id).find((d) => d.canonicalKey === `impl-note:${item.id}`)!;

    const documentation = await rt.git.commitDetail(project.id, bySubject(commits, 'Documentation: Feature (attempt 1)').sha);
    expect(documentation).toMatchObject({
      attribution: { kind: 'checkpoint' },
      development: { workItemId: item.id, title: 'Feature', state: 'done' },
      knowledge: { wrote: [{ documentId: note.id, docType: 'impl_note' }] },
    });

    // A revision naming the merge would show on a checkpoint; a merge was not written by an attempt.
    const merge = bySubject(commits, 'Integrate: Feature');
    rt.knowledge.writeRevision({
      projectId: project.id, canonicalKey: 'architecture:project', docType: 'architecture', title: 'Architecture', content: 'Layers',
      provenance: { workItemId: item.id, commitSha: merge.sha }, actor: 'test',
    });
    expect(await rt.git.commitDetail(project.id, merge.sha)).toMatchObject({
      commit: { sha: merge.sha, refs: ['main'] },
      attribution: { kind: 'merge' },
      development: { workItemId: item.id },
      knowledge: { wrote: [], builtOn: [] },
    });
    expect(rt.git.development(project.id, item.id)).toMatchObject({ workItemId: item.id, title: 'Feature' });
  });

  it('links a development\'s card to its chat, or to its parent\'s when the chat planned the parent', async () => {
    const { rt, project } = await setup();
    const at = new Date().toISOString();
    const chat = (title: string) => {
      const id = `c-${title}`;
      rt.db.prepare('INSERT INTO chat_conversations (id, project_id, agent_id, title, created_by, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?)').run(id, project.id, title, 'gabor', at, at);
      return id;
    };
    const epic = rt.workItems.create({ projectId: project.id, type: 'epic', title: 'Accounts', chatConversationId: chat('Accounts planning') }, 'gabor');
    const child = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Login', parentId: epic.id }, 'gabor');
    const own = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Logout', parentId: epic.id, chatConversationId: chat('Logout chat') }, 'gabor');
    expect(rt.git.development(project.id, child.id).chat).toEqual({ conversationId: 'c-Accounts planning', title: 'Accounts planning' });
    expect(rt.git.development(project.id, own.id).chat).toEqual({ conversationId: 'c-Logout chat', title: 'Logout chat' });
    const lone = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Alone' }, 'gabor');
    expect(rt.git.development(project.id, lone.id).chat).toBeNull();
  });
});

describe('inPool', () => {
  it('runs at most `limit` at a time and keeps the order of the items', async () => {
    let running = 0;
    let most = 0;
    const doubled = await inPool([5, 1, 4, 2, 3, 0, 6], 3, async (n) => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, n));
      running -= 1;
      return n * 2;
    });
    expect(doubled).toEqual([10, 2, 8, 4, 6, 0, 12]);
    expect(most).toBe(3);
    expect(await inPool([], 4, async () => 1)).toEqual([]);
  });
});

describe('Git view: HTTP', () => {
  it('serves the graph, the changes, a commit and its diffs', async () => {
    const { rt, project, repo } = await setup();
    const api = await serve(rt);
    const root = await gitText(repo, ['rev-parse', 'HEAD']);
    await commit(repo, 'second');
    writeFileSync(join(repo, 'notes.txt'), 'hello\n');

    const graph = await api.get(`/api/projects/${project.id}/git/graph`);
    expect(graph.status).toBe(200);
    expect(graph.body.commits.map((c: any) => c.subject)).toEqual(['second', 'init']);
    expect((await api.get(`/api/projects/${project.id}/git/graph?limit=0`)).body).toMatchObject({ commits: [{ subject: 'second' }], hasMore: true });
    const more = await api.post(`/api/projects/${project.id}/git/graph`, { skip: 1, limit: 1, tips: graph.body.tips });
    expect(more.body).toMatchObject({ commits: [{ subject: 'init' }], hasMore: false });

    expect((await api.get(`/api/projects/${project.id}/git/changes`)).body).toMatchObject([{ scope: 'checkout', files: [{ status: '??', path: 'notes.txt' }] }]);
    expect((await api.get(`/api/projects/${project.id}/git/changes/diff?scope=checkout&path=notes.txt`)).body.patch).toContain('+hello');
    expect((await api.get(`/api/projects/${project.id}/git/commits/${root}`)).body).toMatchObject({ commit: { subject: 'init' }, files: [{ status: 'A', path: 'README.md' }] });
    expect((await api.get(`/api/projects/${project.id}/git/commits/${root}/diff?path=README.md`)).body).toEqual({ patch: expect.stringContaining('+# test repository'), truncated: false });
    expect((await api.get(`/api/projects/${project.id}/git/commits/${root}/diff`)).status).toBe(400);
  });

  it('rejects a sha that is not a commit and a scope of another project', async () => {
    const { rt, project } = await setup();
    const otherRepo = await makeRepo(dir!, 'other');
    const other = await rt.projects.register({ repoPath: otherRepo }, 'test');
    const foreign = rt.workItems.create({ projectId: other.id, type: 'subtask', title: 'Elsewhere' }, 'gabor');
    const foreignWt = await rt.worktrees.create(foreign.id, { actor: 'gabor' });
    writeFileSync(join(foreignWt.path, 'secret.txt'), 'x\n');
    const api = await serve(rt);
    const base = `/api/projects/${project.id}/git`;

    expect((await api.get(`${base}/commits/not-a-sha`)).status).toBe(400);
    expect((await api.get(`${base}/commits/not-a-sha/diff?path=README.md`)).status).toBe(400);
    expect((await api.get(`${base}/commits/${'0'.repeat(40)}`)).status).toBe(404);
    expect((await api.post(`${base}/graph`, { skip: 0, limit: 5, tips: ['HEAD'] })).status).toBe(400);
    expect((await api.get(`${base}/changes/diff?scope=${foreignWt.id}&path=secret.txt`)).status).toBe(404);
    expect((await api.get(`${base}/developments/${foreign.id}`)).status).toBe(404);
    expect((await api.get('/api/projects/no-such-project/git/graph')).status).toBe(404);
    // In its own project the same scope and work item are found.
    expect((await api.get(`/api/projects/${other.id}/git/changes/diff?scope=${foreignWt.id}&path=secret.txt`)).body.patch).toContain('+x');
    expect((await api.get(`/api/projects/${other.id}/git/developments/${foreign.id}`)).body).toMatchObject({ workItemId: foreign.id, title: 'Elsewhere' });
  });

  it('GET /api/knowledge/:documentId/developments returns the writing item', async () => {
    const { rt, project } = await setup();
    const item = await finishedItem(rt, project.id);
    const note = rt.knowledge.list(project.id).find((d) => d.canonicalKey === `impl-note:${item.id}`)!;
    const otherRepo = await makeRepo(dir!, 'other');
    const other = await rt.projects.register({ repoPath: otherRepo }, 'test');
    // A revision in another project that names this project's work item stays out of its list.
    const elsewhere = rt.knowledge.writeRevision({
      projectId: other.id, canonicalKey: 'architecture:project', docType: 'architecture', title: 'Architecture', content: 'Layers',
      provenance: { workItemId: item.id }, actor: 'test',
    }).document;
    const api = await serve(rt);

    expect((await api.get(`/api/knowledge/${note.id}/developments`)).body).toEqual({
      wrote: [{ workItemId: item.id, title: 'Feature', parentTitle: null, state: 'done' }],
      usedBy: [],
    });
    expect((await api.get(`/api/knowledge/${elsewhere.id}/developments`)).body).toEqual({ wrote: [], usedBy: [] });
    expect((await api.get('/api/knowledge/no-such-document/developments')).status).toBe(404);
  });

  it('reports upstream sync counts and pushes and pulls over HTTP', async () => {
    const { rt, project, repo } = await setup();
    const api = await serve(rt);
    const base = `/api/projects/${project.id}/git`;

    // Without an upstream, sync has upstream: null and push/pull return 409.
    expect((await api.get(`${base}/graph`)).body.sync).toEqual({ branch: 'main', upstream: null, ahead: 0, behind: 0 });
    expect((await api.post(`${base}/push`, {})).status).toBe(409);
    expect((await api.post(`${base}/pull`, {})).status).toBe(409);

    // Configure a bare remote as upstream for main.
    const remote = join(dir!, 'remote.git');
    mkdirSync(remote, { recursive: true });
    await git(remote, ['init', '--bare', '-b', 'main']);
    await git(repo, ['remote', 'add', 'origin', remote]);
    await git(repo, ['push', '-u', 'origin', 'main']);

    await commit(repo, 'local work');
    expect((await api.get(`${base}/graph`)).body.sync).toEqual({ branch: 'main', upstream: 'origin/main', ahead: 1, behind: 0 });

    const pushed = await api.post(`${base}/push`, {});
    expect(pushed.status).toBe(200);
    expect((await api.get(`${base}/graph`)).body.sync).toEqual({ branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0 });

    // Simulate a commit arriving on the remote from a second clone, then pull it.
    const peer = join(dir!, 'peer');
    await git(dir!, ['clone', remote, peer]);
    await git(peer, ['config', 'user.email', 'peer@example.com']);
    await git(peer, ['config', 'user.name', 'Peer']);
    await git(peer, ['config', 'commit.gpgsign', 'false']);
    await commit(peer, 'remote work');
    await git(peer, ['push', 'origin', 'main']);

    const pulled = await api.post(`${base}/pull`, {});
    expect(pulled.status).toBe(200);
    const afterPull = await api.get(`${base}/graph`);
    expect(afterPull.body.commits[0]?.subject).toBe('remote work');
    expect(afterPull.body.sync).toEqual({ branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0 });
  });
});
