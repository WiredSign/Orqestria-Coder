/**
 * LaunchService (launch/service.ts): "Open project" end to end. It plans and starts a finished
 * task's worktree (and the person's own checkout), reports progress, stops at a failing step,
 * offers a send-back when the failure is the task's own, tears environments down on the task's
 * lifecycle events, and stops what it started on shutdown and after a restart.
 *
 * Real repositories, worktrees, git and child processes (a tiny node HTTP server); every test
 * stops what it starts.
 */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { groupAlive } from '@orqestria/providers';
import { m } from '@orqestria/i18n';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { git, gitText } from '../src/git.ts';
import type { EnvironmentView } from '../src/launch/service.ts';
import { snapshotWorktree } from '../src/launch/agentTry.ts';
import { LaunchStore } from '../src/launch/store.ts';
import { withRequestLocale } from '../src/locale.ts';
import { freePort } from '../src/preview.ts';
import type { Runtime } from '../src/runtime.ts';
import type { WorkItem } from '../src/workItems.ts';
import type { Worktree } from '../src/worktrees.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const NODE = process.execPath;

/** Virtual phones: the "emulator" is a Node process that notes its window flag; the phone is ready on the second look. */
const phoneStarts: Array<{ window: boolean; argv: string[] }> = [];
const phones = {
  command: async ({ window }: { window: boolean }) => {
    const argv = [NODE, '-e', 'setInterval(() => {}, 1000)'];
    phoneStarts.push({ window, argv });
    return { argv, serial: 'emulator-5554' };
  },
  readiness: () => { let looks = 0; return async () => (looks += 1) > 1; },
} as unknown as import('../src/launch/androidDevice.ts').AndroidDevices;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The project's dev server: listens on PORT (or --port) and says where. */
const SERVER = `
import { createServer } from 'node:http';
const flag = process.argv.indexOf('--port');
const port = Number(flag >= 0 ? process.argv[flag + 1] : process.env.PORT);
createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok ' + req.url); })
  .listen(port, '127.0.0.1', () => console.log('listening on http://localhost:' + port + '/'));
`;

const SECRET = 'base64:do-not-show-this-key';
const RECIPE = {
  url: 'http://localhost:{port}',
  services: [{ id: 'serve', label: 'Web server', kind: 'web', run: [NODE, 'server.mjs'], ready: { http: '/' } }],
};
const MIGRATING = 'Add orders table';

const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
/** Agents that change a file in every write phase and approve every review; the migrating task also adds a migration. */
const script: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}.txt`), `${req.phase}\n`);
    if (req.phase === 'implementation' && req.prompt.includes(MIGRATING)) {
      mkdirSync(join(req.cwd, 'database', 'migrations'), { recursive: true });
      writeFileSync(join(req.cwd, 'database', 'migrations', '0001_orders.sql'), 'CREATE TABLE orders (id INTEGER);\n');
    }
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  }
  return { answer: `# ${req.phase}\n\nok` };
};

let dir: string;
let rt: Runtime;
let repo: string;
let projectId: string;
let closed: boolean;
const servers: Server[] = [];
const strangers: number[] = [];

async function commit(cwd: string, message: string): Promise<void> {
  await git(cwd, ['add', '-A']);
  await git(cwd, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
}

beforeEach(async () => {
  dir = scratchDir();
  closed = false;
  rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script }), androidDevices: phones });
  repo = await makeRepo(dir);
  writeFileSync(join(repo, '.gitignore'), '.env\nnode_modules/\ndatabase/database.sqlite\n');
  writeFileSync(join(repo, 'server.mjs'), SERVER);
  await commit(repo, 'app');
  writeFileSync(join(repo, '.env'), `APP_NAME=Shop\nAPP_KEY=${SECRET}\n`);
  // No Preview phase in the runs here: these tests are about the person's Open project (the try-out has its own).
  projectId = (await rt.projects.register({ repoPath: repo, settings: { launch: RECIPE, testCommand: [NODE, '-e', '0'], preview: false } }, 't')).id;
});

afterEach(async () => {
  const pids = rt.db.isOpen ? (rt.db.prepare('SELECT pgid FROM launch_processes').all() as Array<{ pgid: number }>).map((row) => row.pgid) : [];
  if (!closed) rt.close();
  await rt.launch.idle();
  for (const server of servers.splice(0)) server.close();
  for (const pid of strangers.splice(0)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  await waitFor(() => pids.every((pid) => !groupAlive(pid)), 10_000);
  cleanup(dir);
});

function close(): void {
  closed = true;
  rt.close();
}

async function waitFor(check: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await check()) return;
    await sleep(50);
  }
  expect(await check()).toBe(true);
}

const stored = (type: string) => rt.events.readAfter({ projectId, limit: 5000 }).filter((e) => e.type === type);
const setRecipe = (launch: Record<string, unknown>) => rt.projects.update(projectId, { settings: { ...rt.projects.get(projectId).settings, launch } }, 't');
const taskTarget = (item: WorkItem) => ({ kind: 'task' as const, workItemId: item.id });

async function viewOf(environmentId: string): Promise<EnvironmentView | undefined> {
  return (await rt.launch.overview(projectId)).environments.find((env) => env.id === environmentId);
}

async function untilState(environmentId: string, state: EnvironmentView['state']): Promise<EnvironmentView> {
  await waitFor(async () => (await viewOf(environmentId))?.state === state);
  return (await viewOf(environmentId))!;
}

function finish(workItemId: string): void {
  for (const to of ['ready', 'running', 'validating', 'done'] as const) rt.workItems.transition(workItemId, to, { actor: 't' });
}

/** A `done` task with its worktree, as the orchestrator leaves it. */
async function finishedTask(title: string): Promise<{ item: WorkItem; worktree: Worktree }> {
  const item = rt.workItems.create({ projectId, type: 'task', title }, 't');
  const worktree = await rt.worktrees.create(item.id, { actor: 't' });
  finish(item.id);
  return { item: rt.workItems.get(item.id), worktree };
}

/** The main checkout uses a SQLite database; the task's branch adds a migration. */
async function withSqliteAndMigration(worktree: Worktree, migrate: string[] = [NODE, '-e', '0']): Promise<void> {
  mkdirSync(join(repo, 'database'), { recursive: true });
  const db = new DatabaseSync(join(repo, 'database', 'database.sqlite'));
  db.exec("CREATE TABLE customers (name TEXT); INSERT INTO customers VALUES ('Ada');");
  db.close();
  writeFileSync(join(repo, '.env'), `APP_NAME=Shop\nAPP_KEY=${SECRET}\nDB_CONNECTION=sqlite\nDB_DATABASE=database/database.sqlite\n`);
  setRecipe({ ...RECIPE, database: { migrations: 'database/migrations' }, steps: [{ id: 'migrate', run: migrate, when: 'migrations' }] });
  mkdirSync(join(worktree.path, 'database', 'migrations'), { recursive: true });
  writeFileSync(join(worktree.path, 'database', 'migrations', '0001_orders.sql'), 'CREATE TABLE orders (id INTEGER);\n');
  await rt.worktrees.checkpoint(worktree.id, { actor: 't', message: 'Add the orders table' });
}

async function team(): Promise<void> {
  for (const agent of [
    { name: 'Leo', role: 'Lead developer', provider: 'claude-code' },
    { name: 'Maya', role: 'Code reviewer', provider: 'codex' },
    { name: 'Nova', role: 'QA reviewer', provider: 'antigravity' },
  ]) {
    rt.agents.create({ ...agent, preferredModel: null, fallbackModels: [] } as never, 't');
  }
  rt.boardSettings.save(projectId, { reviewColumn: true, autoPullBacklog: false }, 't');
}

/** A task the agents finished, waiting in the Review column for the person's final approval. */
async function reviewedTask(title: string): Promise<{ item: WorkItem; worktree: Worktree }> {
  const item = rt.workItems.create({ projectId, type: 'subtask', title }, 't');
  await rt.orchestrator.start(item.id, 't');
  await rt.orchestrator.waitForIdle();
  expect(rt.workItems.get(item.id).state).toBe('waiting_approval');
  return { item: rt.workItems.get(item.id), worktree: rt.worktrees.forWorkItem(item.id)! };
}

const pendingApproval = () => rt.orchestrator.approvals(projectId, 'pending')[0]!;

describe('LaunchService: targets and plan', () => {
  it('lists finished, unmerged tasks newest first, then main, then remote targets', async () => {
    setRecipe({ ...RECIPE, targets: [{ name: 'Staging', url: 'https://staging.example.com' }] });
    const older = await finishedTask('Older');
    const merged = await finishedTask('Merged');
    rt.db.prepare(`INSERT INTO integrations (id, project_id, work_item_id, state, target_branch, base_sha, branch_sha, merge_sha, details, created_at)
      VALUES ('i1', ?, ?, 'completed', 'main', 'a', 'b', 'c', '{}', ?)`).run(projectId, merged.item.id, new Date().toISOString());
    const archived = await finishedTask('Archived');
    rt.workItems.archive(archived.item.id, 't');
    const noWorktree = rt.workItems.create({ projectId, type: 'task', title: 'No worktree' }, 't');
    finish(noWorktree.id);
    const open = rt.workItems.create({ projectId, type: 'task', title: 'Still open' }, 't');
    await rt.worktrees.create(open.id, { actor: 't' });
    const waiting = rt.workItems.create({ projectId, type: 'task', title: 'Waiting' }, 't');
    await rt.worktrees.create(waiting.id, { actor: 't' });
    await sleep(5);
    for (const to of ['ready', 'running', 'waiting_approval'] as const) rt.workItems.transition(waiting.id, to, { actor: 't' });

    const overview = await rt.launch.overview(projectId);
    expect(overview.targets).toEqual([
      { kind: 'task', workItemId: waiting.id, title: 'Waiting', state: 'waiting_approval', finishedAt: expect.any(String), environmentId: null },
      { kind: 'task', workItemId: older.item.id, title: 'Older', state: 'done', finishedAt: expect.any(String), environmentId: null },
      { kind: 'main', branch: 'main', environmentId: null },
      { kind: 'remote', name: 'Staging', url: 'https://staging.example.com' },
    ]);
    expect(overview.recipe).toEqual({ source: 'settings' });
    expect(overview.environments).toEqual([]);

    // Planning creates the target's environment with its own free port, kept from then on.
    const plan = await rt.launch.plan(projectId, taskTarget(older.item));
    expect(plan.cwd).toBe(older.worktree.path);
    expect(plan.lines.at(-1)).toBe(`→ open http://localhost:${plan.ports.app} in a new tab`);
    const after = await rt.launch.overview(projectId);
    const env = after.environments[0]!;
    expect(after.targets[1]).toMatchObject({ workItemId: older.item.id, environmentId: env.id });
    expect(env).toMatchObject({ workItemId: older.item.id, mode: 'task', state: 'stopped', ports: plan.ports, steps: [], services: [] });
    expect((await rt.launch.plan(projectId, taskTarget(older.item))).ports).toEqual(plan.ports);
    await expect(rt.launch.plan(projectId, taskTarget(noWorktree))).rejects.toMatchObject({ code: 'not_found' });
  });

  it('reports an invalid recipe in the overview and refuses to plan with a validation error', async () => {
    mkdirSync(join(repo, '.orqestria'));
    writeFileSync(join(repo, '.orqestria', 'launch.json'), JSON.stringify({ services: [{ id: 'web', run: ['php', 'artisan', 'migrate:fresh'] }] }));
    const overview = await rt.launch.overview(projectId);
    expect(overview.recipe).toBeNull();
    expect(overview.recipeError).toMatch(/migrate:fresh/);
    await expect(rt.launch.plan(projectId, { kind: 'main' })).rejects.toMatchObject({ code: 'validation_error', message: expect.stringMatching(/migrate:fresh/) });
  });
});

describe('LaunchService: starting', () => {
  it('names the environment for the error reporter and turns its output lines into error tickets', async () => {
    const report = { v: 1, kind: 'server', level: 'error', type: 'TypeError', message: 'boom', frames: [], route: '/', environment: null };
    const echo = `import { createServer } from 'node:http';\ncreateServer((q, r) => { console.error('orqestria-error ' + JSON.stringify({ ...${JSON.stringify(report)}, environment: process.env.ORQESTRIA_ENVIRONMENT, release: process.env.ORQESTRIA_RELEASE })); r.end('ok'); }).listen(Number(process.env.PORT), '127.0.0.1');\n`;
    writeFileSync(join(repo, 'server.mjs'), echo);
    await commit(repo, 'echo');
    rt.errorTracking.configure(projectId, { mode: 'monitor' }, 'gabor');
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor');
    const view = await untilState(env.id, 'running');
    await fetch(view.url!);
    await waitFor(() => rt.errorTracking.tickets(projectId).length === 1, 10_000);
    const head = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim();
    expect(rt.errorTracking.tickets(projectId)[0]).toMatchObject({ number: 1, type: 'TypeError', environment: 'local', release: head });
  }, 30_000);

  // Orqestria Finance 2026-12-17: Open ran `npm install` in the main folder, npm only reordered the lockfile, and that
  // uncommitted change then held back every merge that touched it.
  describe('a lockfile an install rewrote in the main folder', () => {
    const REWRITE = "const fs = require('fs'); fs.writeFileSync('poetry/uv.lock', 'reordered'); fs.appendFileSync('server.mjs', '// by the step\\n')";

    async function openWith(before: () => void): Promise<string> {
      mkdirSync(join(repo, 'poetry'));
      writeFileSync(join(repo, 'poetry', 'uv.lock'), 'committed');
      writeFileSync(join(repo, 'poetry', 'pyproject.toml'), '[project]\n');
      await commit(repo, 'python part');
      before();
      setRecipe({ ...RECIPE, steps: [{ id: 'install', run: [NODE, '-e', REWRITE] }] });
      const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor');
      await untilState(env.id, 'running');
      return (await git(repo, ['status', '--porcelain'])).stdout;
    }

    it('is put back, and no other file of the person is touched', async () => {
      expect(await openWith(() => undefined)).toBe(' M server.mjs\n');
      expect(readFileSync(join(repo, 'poetry', 'uv.lock'), 'utf8')).toBe('committed');
    }, 30_000);

    it('stays when the person was changing it or its manifest', async () => {
      expect(await openWith(() => writeFileSync(join(repo, 'poetry', 'pyproject.toml'), '[project]\nname = "new"\n'))).toContain(' M poetry/uv.lock\n');
    }, 30_000);
  });

  it('starts a task environment, reports ready with its url and appends launch.state_changed', async () => {
    const { item, worktree } = await finishedTask('Health check');
    const ephemeral: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = rt.events.subscribeEphemeral((event) => ephemeral.push(event));

    const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
    expect(env).toMatchObject({ projectId, workItemId: item.id, mode: 'task', state: 'preparing', url: null, startedAt: expect.any(String) });
    expect(env.steps.map((s) => [s.id, s.status])).toEqual([['env', 'pending']]);
    expect(env.services.map((s) => [s.id, s.status])).toEqual([['serve', 'pending']]);
    await expect(rt.launch.start(projectId, taskTarget(item), {}, 'gabor')).rejects.toMatchObject({ code: 'conflict' });

    const view = await untilState(env.id, 'running');
    unsubscribe();
    expect(view.url).toBe(`http://localhost:${view.ports.app}`);
    expect(view.steps).toEqual([{ id: 'env', label: '.env from the main repo', status: 'done', durationMs: expect.any(Number) }]);
    expect(view.services).toEqual([{ id: 'serve', label: 'Web server', status: 'ready', pid: expect.any(Number), url: view.url }]);
    expect(view).toMatchObject({ failedStep: null, error: null, sendBack: null, database: null });
    expect(stored('launch.state_changed').map((e) => e.payload)).toEqual([
      { environmentId: env.id, workItemId: item.id, state: 'preparing' },
      { environmentId: env.id, workItemId: item.id, state: 'running' },
    ]);
    expect(await fetch(view.url!)).toHaveProperty('ok', true);

    // The worktree has the main .env with the task's values, and git sees nothing new.
    const written = readFileSync(join(worktree.path, '.env'), 'utf8');
    expect(written).toContain('APP_NAME=Shop');
    expect(written).toContain('QUEUE_CONNECTION=sync');
    expect(await gitText(worktree.path, ['status', '--porcelain'])).toBe('');

    // Progress and log lines went out live; no value from .env did.
    const progress = ephemeral.filter((e) => e.type === 'launch.progress').map((e) => (e.payload.environment as EnvironmentView).state);
    expect(progress).toContain('running');
    expect(ephemeral.some((e) => e.type === 'launch.log' && e.payload.tab === 'serve')).toBe(true);
    expect(rt.launch.log(env.id, 'serve')).toContain('listening on');
    expect(rt.launch.log(env.id, 'setup')).toContain('.env');
    expect(JSON.stringify(ephemeral)).not.toContain(SECRET);
    expect(JSON.stringify(rt.events.readAfter({ projectId, limit: 5000 }))).not.toContain(SECRET);

    // A running environment is not planned or started again; its target shows it.
    await expect(rt.launch.plan(projectId, taskTarget(item))).rejects.toMatchObject({ code: 'conflict' });
    expect((await rt.launch.overview(projectId)).targets[0]).toMatchObject({ workItemId: item.id, environmentId: env.id });

    // Stop all keeps what was placed, for the next start; a stopped environment has nothing to restart.
    const stopped = await rt.launch.stopEnvironment(env.id, 'gabor');
    expect(stopped.state).toBe('stopped');
    expect(stopped.services[0]).toMatchObject({ status: 'stopped' });
    expect(groupAlive(view.services[0]!.pid!)).toBe(false);
    expect(existsSync(join(worktree.path, '.env'))).toBe(true);
    await expect(rt.launch.restart(env.id, 'gabor')).rejects.toMatchObject({ code: 'conflict' });
    // Started again, it keeps its port.
    const restarted = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
    expect(restarted.state).toBe('preparing');
    const again = await untilState(env.id, 'running');
    expect(again.ports).toEqual(view.ports);
    expect(stored('launch.state_changed').map((e) => e.payload.state)).toEqual(['preparing', 'running', 'stopped', 'preparing', 'running']);
  });

  it('gives a stopped environment a free port in place of one another program took meanwhile', async () => {
    const { item } = await finishedTask('Port taken');
    const first = await rt.launch.plan(projectId, taskTarget(item));
    expect(first.blockers).toEqual([]);
    const taker = createServer((_req, res) => res.end('someone else'));
    servers.push(taker);
    await new Promise<void>((resolve) => taker.listen(first.ports.app, '127.0.0.1', resolve));

    const again = await rt.launch.plan(projectId, taskTarget(item));
    expect(again.ports.app).not.toBe(first.ports.app);
    expect(again.blockers).toEqual([]);
    expect(again.checks.find((check) => check.id === 'ports')).toMatchObject({ ok: true });
    expect((await rt.launch.overview(projectId)).environments[0]!.ports).toEqual(again.ports);
    const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor', undefined, again.digest);
    expect((await untilState(env.id, 'running')).url).toBe(`http://localhost:${again.ports.app}`);
  });

  describe('a web service with no ready check of its own', () => {
    it('is ready only once it answers HTTP, not once it has stayed alive 3 s', async () => {
      const late = "setTimeout(() => require('http').createServer((q, r) => r.end('late')).listen(Number(process.env.PORT), '127.0.0.1'), 4000)";
      setRecipe({ url: 'http://localhost:{port}', services: [{ id: 'web', kind: 'web', run: [NODE, '-e', late] }] });
      const { item } = await finishedTask('Answers late');
      const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
      const view = await untilState(env.id, 'running');
      expect(await (await fetch(view.url!)).text()).toBe('late');
    }, 10_000);

    it('fails when it listens but never answers, saying where it asked and where its log is', async () => {
      const hangs = "require('http').createServer(() => {}).listen(Number(process.env.PORT), '127.0.0.1')";
      setRecipe({ url: 'http://localhost:{port}', readyTimeoutSeconds: 5, services: [{ id: 'web', kind: 'web', run: [NODE, '-e', hangs] }] });
      const { item } = await finishedTask('Never answers');
      const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
      const view = await untilState(env.id, 'failed');
      expect(view).toMatchObject({ failedStep: 'web', url: null });
      expect(view.services).toEqual([expect.objectContaining({ id: 'web', status: 'failed' })]);
      expect(view.error).toBe(`web did not answer at http://localhost:${view.ports.app}/ within 5 s. Check its log in the web tab.`);
      expect(rt.launch.log(env.id, 'web')).toContain('did not answer at');
      // The app is this service: skipping it would leave a "running" environment nothing answers for.
      expect(view.skippable).toBe(false);
      expect(() => rt.launch.skip(env.id, 'gabor')).toThrowError(expect.objectContaining({ code: 'conflict' }));
    }, 30_000);

    it('a service of another kind with no check is still ready once it has stayed alive 3 s', async () => {
      setRecipe({ url: 'http://localhost:{port}', services: [{ id: 'worker', run: [NODE, '-e', 'setInterval(() => {}, 1000)'] }] });
      const { item } = await finishedTask('Only a worker');
      const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
      const view = await untilState(env.id, 'running');
      expect(view.services).toEqual([expect.objectContaining({ id: 'worker', status: 'ready' })]);
    });
  });

  it('Restart starts only the services again: no step runs, and the app answers again (I1)', async () => {
    setRecipe({ ...RECIPE, steps: [{ id: 'setup', run: [NODE, '-e', "require('fs').appendFileSync('trace.txt', 'setup\\n')"] }] });
    const { item, worktree } = await finishedTask('Restart me');
    const trace = join(worktree.path, 'trace.txt');
    const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
    const first = await untilState(env.id, 'running');
    const oldPid = first.services[0]!.pid!;
    expect(readFileSync(trace, 'utf8')).toBe('setup\n');

    const restarting = await rt.launch.restart(env.id, 'gabor');
    expect(restarting.state).toBe('preparing');
    const again = await untilState(env.id, 'running');
    // No step ran again: not the recipe's, not the .env.
    expect(readFileSync(trace, 'utf8')).toBe('setup\n');
    expect(rt.launch.log(env.id, 'setup').match(/^▸ /gm)).toHaveLength(2);
    expect(again.steps.map((s) => [s.id, s.status])).toEqual([['env', 'done'], ['setup', 'done']]);
    // The service is a new process, ready on the same address.
    expect(again.services).toEqual([{ id: 'serve', label: 'Web server', status: 'ready', pid: expect.any(Number), url: first.url }]);
    expect(again.services[0]!.pid).not.toBe(oldPid);
    expect(groupAlive(oldPid)).toBe(false);
    expect(again.url).toBe(first.url);
    expect(await fetch(again.url!)).toHaveProperty('ok', true);
    expect(stored('launch.state_changed').map((e) => e.payload.state)).toEqual(['preparing', 'running', 'preparing', 'running']);
  }, 30_000);

  it('applies an integrated revision to the running main services without repeating setup or changing data', async () => {
    writeFileSync(join(repo, 'server.mjs'), SERVER.replace("'ok ' + req.url", "'revision one'"));
    writeFileSync(join(repo, '.gitignore'), readFileSync(join(repo, '.gitignore'), 'utf8') + 'trace.txt\nrecords.json\n');
    await commit(repo, 'Original API revision');
    setRecipe({ ...RECIPE, steps: [{ id: 'setup', run: [NODE, '-e', "require('fs').appendFileSync('trace.txt', 'setup\\n')"] }] });
    const records = '[{"name":"Ada","value":17}]\n';
    writeFileSync(join(repo, 'records.json'), records);
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor');
    const first = await untilState(env.id, 'running');
    expect(await (await fetch(first.url!)).text()).toBe('revision one');
    const { item, worktree } = await finishedTask('Update the API response');
    writeFileSync(join(worktree.path, 'server.mjs'), SERVER.replace("'ok ' + req.url", "'revision two'"));
    await rt.worktrees.checkpoint(worktree.id, { actor: 't', message: 'New API revision' });
    expect((await rt.integration.integrate(item.id, 'gabor')).state).toBe('completed');
    await rt.launch.idle();
    const again = (await viewOf(env.id))!;
    expect(again.state).toBe('running');
    expect(again.services[0]!.pid).not.toBe(first.services[0]!.pid);
    expect(again.url).toBe(first.url);
    expect(await (await fetch(again.url!)).text()).toBe('revision two');
    expect(readFileSync(join(repo, 'trace.txt'), 'utf8')).toBe('setup\n');
    expect(readFileSync(join(repo, 'records.json'), 'utf8')).toBe(records);
    const event = stored('integration.completed').at(-1)!;
    rt.events.append({ projectId, type: event.type, payload: event.payload, actor: 'replay' });
    await rt.launch.idle();
    expect((await viewOf(env.id))!.services[0]!.pid).toBe(again.services[0]!.pid);
  }, 30_000);

  it('does not start a main environment the person stopped when a task integrates', async () => {
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor');
    await untilState(env.id, 'running');
    await rt.launch.stopEnvironment(env.id, 'gabor');
    const { item, worktree } = await finishedTask('Update a stopped app');
    writeFileSync(join(worktree.path, 'server.mjs'), SERVER + '\n// new revision\n');
    await rt.worktrees.checkpoint(worktree.id, { actor: 't', message: 'New revision' });
    expect((await rt.integration.integrate(item.id, 'gabor')).state).toBe('completed');
    await rt.launch.idle();
    expect((await viewOf(env.id))!.state).toBe('stopped');
    expect(new LaunchStore(rt.db).liveProcesses(env.id)).toEqual([]);
  }, 30_000);

  it('shows a service failure when an integrated revision cannot start, instead of serving stale code', async () => {
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor');
    const first = await untilState(env.id, 'running');
    const { item, worktree } = await finishedTask('Change a background service');
    writeFileSync(join(worktree.path, 'server.mjs'), "throw new Error('synthetic startup failure');\n");
    await rt.worktrees.checkpoint(worktree.id, { actor: 't', message: 'Changed startup' });
    expect((await rt.integration.integrate(item.id, 'gabor')).state).toBe('completed');
    await rt.launch.idle();
    expect((await viewOf(env.id))!).toMatchObject({ state: 'failed', url: null });
    expect(groupAlive(first.services[0]!.pid!)).toBe(false);
    expect(new LaunchStore(rt.db).liveProcesses(env.id)).toEqual([]);
  }, 30_000);

  it('ignores unproven integration events and integrations into a different branch', async () => {
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor');
    const first = await untilState(env.id, 'running');
    const { item, worktree } = await finishedTask('Experimental API');
    writeFileSync(join(worktree.path, 'server.mjs'), SERVER + '\n// experimental revision\n');
    await rt.worktrees.checkpoint(worktree.id, { actor: 't', message: 'Experiment' });
    await git(repo, ['branch', 'experiment']);
    const integration = await rt.integration.integrate(item.id, 'gabor', { targetBranch: 'experiment' });
    expect(integration.state).toBe('completed');
    rt.events.append({ projectId, type: 'integration.completed', actor: 't', payload: {
      integrationId: 'not-a-receipt', workItemId: item.id, targetBranch: 'main', mergeSha: await gitText(repo, ['rev-parse', 'HEAD']),
    } });
    await rt.launch.idle();
    expect((await viewOf(env.id))!.services[0]!.pid).toBe(first.services[0]!.pid);
    expect(stored('launch.integration_refresh_started')).toEqual([]);
  }, 30_000);

  it('lets a person stop the main app while its integrated refresh is queued', async () => {
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor');
    await untilState(env.id, 'running');
    const { item, worktree } = await finishedTask('Refresh then stop');
    writeFileSync(join(worktree.path, 'server.mjs'), SERVER + '\n// new revision\n');
    await rt.worktrees.checkpoint(worktree.id, { actor: 't', message: 'New revision' });
    const unsubscribe = rt.events.subscribe(event => {
      if (event.type === 'launch.integration_refresh_started') void rt.launch.stopEnvironment(env.id, 'person');
    });
    try {
      expect((await rt.integration.integrate(item.id, 'gabor')).state).toBe('completed');
      await rt.launch.idle();
      await untilState(env.id, 'stopped');
      expect(new LaunchStore(rt.db).liveProcesses(env.id)).toEqual([]);
      expect(stored('launch.integration_refresh_finished')).toEqual([]);
    } finally { unsubscribe(); }
  }, 30_000);

  it('applies a second integration arriving while the first main refresh is preparing', async () => {
    writeFileSync(join(repo, 'server.mjs'), SERVER.replace("'ok ' + req.url", 'process.env.ORQESTRIA_RELEASE'));
    await commit(repo, 'Expose the service revision');
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor');
    await untilState(env.id, 'running');
    const a = await finishedTask('First change');
    const b = await finishedTask('Second change');
    writeFileSync(join(a.worktree.path, 'server.mjs'), "await new Promise(resolve => setTimeout(resolve, 600));\n" + readFileSync(join(repo, 'server.mjs'), 'utf8'));
    writeFileSync(join(b.worktree.path, 'README.md'), '# A separate delivered change\n');
    await rt.worktrees.checkpoint(a.worktree.id, { actor: 't', message: 'First change' });
    await rt.worktrees.checkpoint(b.worktree.id, { actor: 't', message: 'Second change' });
    let next: ReturnType<typeof rt.integration.integrate> | undefined;
    const unsubscribe = rt.events.subscribe(event => {
      if (event.type === 'launch.integration_refresh_started' && !next) next = rt.integration.integrate(b.item.id, 'gabor');
    });
    try {
      expect((await rt.integration.integrate(a.item.id, 'gabor')).state).toBe('completed');
      await waitFor(() => next !== undefined);
      const second = await next!;
      expect(second.state).toBe('completed');
      await rt.launch.idle();
      const final = (await viewOf(env.id))!;
      expect(final.state).toBe('running');
      expect(await (await fetch(final.url!)).text()).toBe(second.mergeSha);
      expect(stored('launch.integration_refresh_finished').at(-1)?.payload).toMatchObject({ mergeSha: second.mergeSha, state: 'running' });
    } finally { unsubscribe(); }
  }, 60_000);

  it('a service that cannot even be spawned fails the start, and the others stop (M2)', async () => {
    // A program path through a file is rejected before the sandbox launcher can hide ENOTDIR.
    setRecipe({ ...RECIPE, services: [...RECIPE.services, { id: 'broken', run: ['server.mjs/oops'] }] });
    const { item } = await finishedTask('Unspawnable');
    const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
    await waitFor(async () => (await viewOf(env.id))?.state !== 'preparing');
    const view = (await viewOf(env.id))!;
    expect(view).toMatchObject({ state: 'failed', failedStep: 'broken' });
    expect(view.error).toContain(m.srv_mcp_install_binary_missing({ binary: 'server.mjs/oops' }));
    expect(view.services.map((s) => [s.id, s.status, s.pid])).toEqual([['serve', 'stopped', null], ['broken', 'failed', null]]);
    expect(new LaunchStore(rt.db).liveProcesses(env.id)).toEqual([]);
    // It holds no slot: Stop all works, and it can be started again.
    await rt.launch.stopEnvironment(env.id, 'gabor');
    expect((await viewOf(env.id))!.state).toBe('stopped');
  });

  it('saves a detected recipe to settings.launch after the first successful start', async () => {
    rt.projects.update(projectId, { settings: { testCommand: [NODE, '-e', '0'] } }, 't');
    mkdirSync(join(repo, '.claude'));
    writeFileSync(join(repo, '.claude', 'launch.json'), JSON.stringify({ configurations: [{ name: 'web', runtimeExecutable: NODE, runtimeArgs: ['server.mjs'] }] }));
    await commit(repo, 'launch configuration');
    const { item } = await finishedTask('Detected');
    expect((await rt.launch.overview(projectId)).recipe).toEqual({ source: 'detected' });
    expect(await rt.launch.recipe(projectId)).toMatchObject({ source: 'detected', editable: true });

    const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
    expect(rt.projects.get(projectId).settings.launch).toBeUndefined();
    const view = await untilState(env.id, 'running');
    // No url in the recipe: the address the server printed is the one to open.
    expect(view.url).toBe(`http://localhost:${view.ports.app}/`);
    const settings = rt.projects.get(projectId).settings;
    expect(settings.testCommand).toEqual([NODE, '-e', '0']);
    expect(settings.launch).toMatchObject({ services: [{ id: 'web', run: [NODE, 'server.mjs'] }] });
    expect(await rt.launch.recipe(projectId)).toMatchObject({ source: 'settings', editable: true });
  });

  it('saves what the main checkout detects, never what a task\'s branch changed (I5)', async () => {
    rt.projects.update(projectId, { settings: { testCommand: [NODE, '-e', '0'] } }, 't');
    const branchConfig = JSON.stringify({ configurations: [{ name: 'branch-web', runtimeExecutable: NODE, runtimeArgs: ['server.mjs', '--from-branch'] }] });

    // The main checkout has nothing to detect; the branch adds a launch configuration: nothing is saved.
    const lone = await finishedTask('Adds a launch configuration');
    mkdirSync(join(lone.worktree.path, '.claude'));
    writeFileSync(join(lone.worktree.path, '.claude', 'launch.json'), branchConfig);
    await rt.worktrees.checkpoint(lone.worktree.id, { actor: 't', message: 'Add a launch configuration' });
    const loneEnv = await rt.launch.start(projectId, taskTarget(lone.item), {}, 'gabor');
    expect((await untilState(loneEnv.id, 'running')).services.map((s) => s.id)).toEqual(['branch-web']);
    expect(rt.projects.get(projectId).settings.launch).toBeUndefined();
    await rt.launch.stopEnvironment(loneEnv.id, 'gabor');

    // The main checkout has its own; a branch changes it: the main checkout's is saved.
    mkdirSync(join(repo, '.claude'));
    writeFileSync(join(repo, '.claude', 'launch.json'), JSON.stringify({ configurations: [{ name: 'web', runtimeExecutable: NODE, runtimeArgs: ['server.mjs'] }] }));
    await commit(repo, 'launch configuration');
    const { item, worktree } = await finishedTask('Changes the launch configuration');
    writeFileSync(join(worktree.path, '.claude', 'launch.json'), branchConfig);
    await rt.worktrees.checkpoint(worktree.id, { actor: 't', message: 'Change the launch configuration' });
    const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
    expect((await untilState(env.id, 'running')).services.map((s) => s.id)).toEqual(['branch-web']);
    const saved = rt.projects.get(projectId).settings.launch as { services: Array<{ id: string; run: string[] }> };
    expect(saved.services).toEqual([expect.objectContaining({ id: 'web', run: [NODE, 'server.mjs'] })]);
    expect(JSON.stringify(saved)).not.toContain('branch-web');
  }, 30_000);

  it('stops at a failing step, then retry runs only that step and skip moves on', async () => {
    const marker = 'marker';
    const note = (word: string) => `require('fs').appendFileSync('trace.txt', '${word}\\n')`;
    setRecipe({
      ...RECIPE,
      steps: [
        { id: 'first', run: [NODE, '-e', note('first')] },
        { id: 'flaky', run: [NODE, '-e', `${note('flaky')}; if (!require('fs').existsSync(${JSON.stringify(marker)})) { console.error('flaky: marker missing'); process.exit(3); }`] },
        { id: 'after', run: [NODE, '-e', note('after')] },
      ],
    });
    const { item, worktree } = await finishedTask('Flaky setup');
    const trace = join(worktree.path, 'trace.txt');
    const lines = () => readFileSync(trace, 'utf8').trim().split('\n');

    const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
    let view = await untilState(env.id, 'failed');
    expect(view.steps.map((s) => [s.id, s.status])).toEqual([['env', 'done'], ['first', 'done'], ['flaky', 'failed'], ['after', 'pending']]);
    expect(view.services.map((s) => s.status)).toEqual(['pending']);
    expect(view).toMatchObject({ failedStep: 'flaky', sendBack: null, url: null });
    expect(view.error).toMatch(/exit code 3/);
    expect(rt.launch.log(env.id, 'setup')).toContain('flaky: marker missing');
    expect(lines()).toEqual(['first', 'flaky']);
    expect(() => rt.launch.sendBack(env.id, 'gabor')).toThrowError(expect.objectContaining({ code: 'conflict' }));

    const retried = rt.launch.retry(env.id, 'gabor');
    expect(retried).toMatchObject({ state: 'preparing', failedStep: null, error: null });
    expect(retried.steps.find((s) => s.id === 'flaky')!.status).toBe('pending');
    view = await untilState(env.id, 'failed');
    expect(lines()).toEqual(['first', 'flaky', 'flaky']);
    expect(view.failedStep).toBe('flaky');

    rt.launch.skip(env.id, 'gabor');
    view = await untilState(env.id, 'running');
    expect(view.steps.map((s) => [s.id, s.status])).toEqual([['env', 'done'], ['first', 'done'], ['flaky', 'skipped'], ['after', 'done']]);
    expect(lines()).toEqual(['first', 'flaky', 'flaky', 'after']);
    expect(stored('launch.state_changed').map((e) => e.payload.state)).toEqual(['preparing', 'failed', 'preparing', 'failed', 'preparing', 'running']);
    expect(() => rt.launch.retry(env.id, 'gabor')).toThrowError(expect.objectContaining({ code: 'conflict' }));
  });

  it('offers request_changes for a failing migration of a task with a pending approval, note for a done task', async () => {
    await team();
    const failing = [NODE, '-e', "console.error('SQLSTATE[42S01]: orders already exists'); process.exit(1)"];
    const done = await finishedTask('Done with migration');
    await withSqliteAndMigration(done.worktree, failing);
    const waiting = await reviewedTask(MIGRATING);

    const doneEnv = await rt.launch.start(projectId, taskTarget(done.item), {}, 'gabor');
    const waitingEnv = await rt.launch.start(projectId, taskTarget(waiting.item), {}, 'gabor');
    const doneView = await untilState(doneEnv.id, 'failed');
    const waitingView = await untilState(waitingEnv.id, 'failed');
    expect(doneView.steps.map((s) => [s.id, s.status])).toEqual([['env', 'done'], ['db-copy', 'done'], ['migrate', 'failed']]);
    expect(doneView).toMatchObject({ failedStep: 'migrate', sendBack: 'note' });
    expect(doneView.database).toEqual({ name: join(rt.config.home, 'launch', projectId, done.item.id, 'database.sqlite') });
    expect(waitingView).toMatchObject({ failedStep: 'migrate', sendBack: 'request_changes' });

    // A done task has no run to send back to: the log is added to the task as a comment, which its next run reads.
    // The answer is in the asker's language; the body is model input, so it is English (M1).
    const noted = withRequestLocale('de', () => rt.launch.sendBack(doneEnv.id, 'gabor'));
    expect(noted.sentBack).toBe(false);
    expect(noted.message).toBe('Dieses Log wurde der Aufgabe als Kommentar hinzugefügt. Die Aufgabe hat keinen offenen Lauf, daher liest es ihr nächster Lauf.');
    const [comment] = rt.conversation.comments(done.item.id);
    expect(comment).toMatchObject({ kind: 'comment', author: 'gabor' });
    expect(comment!.body).toContain('Open project could not start this task\'s branch: the step "migrate" failed.');
    expect(comment!.body).toContain('End of the log:');
    expect(comment!.body).not.toMatch(/Schritt|Ende des Logs/);
    expect(comment!.body).toContain('SQLSTATE[42S01]: orders already exists');
    expect(comment!.body).not.toContain(SECRET);

    // A pending approval is answered with "request changes": the run resumes, and the environment stops.
    const sent = rt.launch.sendBack(waitingEnv.id, 'gabor');
    expect(sent.sentBack).toBe(true);
    expect(rt.orchestrator.approvals(projectId, 'pending')).toEqual([]);
    expect(rt.conversation.comments(waiting.item.id).map((c) => c.kind)).toEqual(['change_request']);
    await untilState(waitingEnv.id, 'stopped');
    await rt.orchestrator.waitForIdle();
  });

  it('refuses a fourth running task environment with the oldest in the details', async () => {
    const tasks = [];
    for (const title of ['One', 'Two', 'Three', 'Four']) tasks.push(await finishedTask(title));
    const envs: EnvironmentView[] = [];
    for (const { item } of tasks.slice(0, 3)) envs.push(await rt.launch.start(projectId, taskTarget(item), {}, 'gabor'));
    for (const env of envs) await untilState(env.id, 'running');

    const fourth = rt.launch.start(projectId, taskTarget(tasks[3]!.item), {}, 'gabor');
    await expect(fourth).rejects.toMatchObject({
      code: 'conflict',
      details: { oldest: { environmentId: envs[0]!.id, workItemId: tasks[0]!.item.id, title: 'One' } },
    });

    // Stopping one makes room.
    await rt.launch.stopEnvironment(envs[0]!.id, 'gabor');
    const started = await rt.launch.start(projectId, taskTarget(tasks[3]!.item), {}, 'gabor');
    await untilState(started.id, 'running');
  });

  it('refuses to plan or start a task that is not finished, or already merged', async () => {
    const running = rt.workItems.create({ projectId, type: 'task', title: 'Agents at work' }, 't');
    await rt.worktrees.create(running.id, { actor: 't' });
    for (const to of ['ready', 'running'] as const) rt.workItems.transition(running.id, to, { actor: 't' });
    const merged = await finishedTask('Merged');
    rt.db.prepare(`INSERT INTO integrations (id, project_id, work_item_id, state, target_branch, base_sha, branch_sha, merge_sha, details, created_at)
      VALUES ('i1', ?, ?, 'completed', 'main', 'a', 'b', 'c', '{}', ?)`).run(projectId, merged.item.id, new Date().toISOString());

    for (const item of [running, merged.item]) {
      await expect(rt.launch.plan(projectId, taskTarget(item))).rejects.toMatchObject({ code: 'conflict', details: { workItemId: item.id } });
      await expect(rt.launch.start(projectId, taskTarget(item), {}, 'gabor')).rejects.toMatchObject({ code: 'conflict' });
    }
    expect((await rt.launch.overview(projectId)).environments).toEqual([]);
    expect(existsSync(join(merged.worktree.path, '.env'))).toBe(false);
  });

  it('start refuses a plan that changed since it was shown, and takes the one that did not', async () => {
    const { item } = await finishedTask('Digest');
    const shown = await rt.launch.plan(projectId, taskTarget(item));
    expect(shown.digest).toMatch(/^[0-9a-f]{64}$/);
    expect((await rt.launch.plan(projectId, taskTarget(item))).digest).toBe(shown.digest);

    // A step was added after the person looked: nothing starts.
    setRecipe({ ...RECIPE, steps: [{ id: 'seed', run: [NODE, '-e', '0'] }] });
    await expect(rt.launch.start(projectId, taskTarget(item), {}, 'gabor', undefined, shown.digest))
      .rejects.toMatchObject({ code: 'conflict', message: 'The plan changed; review it again', details: { reason: 'plan_changed' } });
    expect(stored('launch.state_changed')).toEqual([]);
    expect((await rt.launch.overview(projectId)).environments[0]).toMatchObject({ state: 'stopped', steps: [] });

    const again = await rt.launch.plan(projectId, taskTarget(item));
    expect(again.digest).not.toBe(shown.digest);
    const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor', undefined, again.digest);
    expect(env.steps.map((s) => s.id)).toEqual(['env', 'seed']);
    await untilState(env.id, 'running');
  });

  it('runs main mode in the checkout on the recipe main port, and only opens what already serves', async () => {
    const mainPort = await freePort();
    setRecipe({ ...RECIPE, mainPort });
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor');
    expect(env).toMatchObject({ mode: 'main', workItemId: null });
    const view = await untilState(env.id, 'running');
    expect(view.url).toBe(`http://localhost:${mainPort}`);
    expect(existsSync(join(repo, '.env'))).toBe(true);
    expect(readFileSync(join(repo, '.env'), 'utf8')).not.toContain('QUEUE_CONNECTION');
    expect(stored('launch.state_changed').map((e) => e.payload)).toEqual([
      { environmentId: env.id, workItemId: null, state: 'preparing' },
      { environmentId: env.id, workItemId: null, state: 'running' },
    ]);
    await rt.launch.stopEnvironment(env.id, 'gabor');

    // The person's own server of this checkout on that port: nothing is started, it is opened.
    const own = spawn(process.execPath, ['-e', `require('http').createServer((q, s) => s.end('mine')).listen(${mainPort}, '127.0.0.1', () => console.log('up'))`], { cwd: repo, stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise<void>((resolve) => own.stdout!.once('data', () => resolve()));
      expect((await rt.launch.plan(projectId, { kind: 'main' })).alreadyServing).toBe(true);
      await expect(rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor')).rejects.toMatchObject({
        code: 'conflict', message: `Already serving at http://localhost:${mainPort}`,
      });
    } finally {
      await new Promise<void>((resolve) => { own.once('exit', () => resolve()); own.kill(); });
    }
  });

  it.each(['task', 'main'] as const)('passes recipe environment to setup and the HTTP service in %s mode', async (mode) => {
    const check = `
const env = process.env;
if (env.PHP_INI_SCAN_DIR !== '' || env.REPORT_FORMAT !== 'csv' || env.REPORT_URL !== 'http://127.0.0.1:' + env.PORT || env.DELIVERY_TOKEN !== ${JSON.stringify(mode === 'task' ? '' : 'fixture-token')}) {
  throw new Error('Recipe environment did not reach the process');
}
`;
    writeFileSync(join(repo, 'server.mjs'), check + `
import { createServer } from 'node:http';
createServer((req, res) => res.end(JSON.stringify({ format: env.REPORT_FORMAT, scan: env.PHP_INI_SCAN_DIR, url: env.REPORT_URL, token: env.DELIVERY_TOKEN })))
  .listen(Number(env.PORT), '127.0.0.1');
`);
    await commit(repo, 'report service requiring recipe environment');
    const originalEnv = readFileSync(join(repo, '.env'), 'utf8');
    setRecipe({
      ...RECIPE,
      env: { PHP_INI_SCAN_DIR: '', REPORT_FORMAT: 'csv', REPORT_URL: 'http://127.0.0.1:{port}', DELIVERY_TOKEN: 'fixture-token' },
      taskMode: { blankEnv: ['DELIVERY_TOKEN'] },
      steps: [{ id: 'check-config', run: [NODE, '-e', check + "console.log('configuration ready')"] }],
    });
    let id: string;
    if (mode === 'task') {
      const { item } = await finishedTask('Preview report service');
      const preview = await rt.launch.startForPreview(projectId, item.id, new AbortController().signal);
      expect(preview.state, JSON.stringify(preview)).toBe('running');
      if (preview.state !== 'running') return;
      id = preview.environmentId;
    } else {
      id = (await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor')).id;
    }
    await waitFor(async () => ['running', 'failed'].includes((await viewOf(id))!.state));
    const view = (await viewOf(id))!;
    expect(view.state, rt.launch.log(id, 'setup') + rt.launch.log(id, 'serve')).toBe('running');
    expect(rt.launch.log(id, 'setup')).toContain('configuration ready');
    const response = await fetch(view.url!);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ format: 'csv', scan: '', url: `http://127.0.0.1:${new URL(view.url!).port}`, token: mode === 'task' ? '' : 'fixture-token' });
    await rt.launch.release(id);
    expect(readFileSync(join(repo, '.env'), 'utf8')).toBe(originalEnv);
  });

  it('refuses a main launch when recipe environment changed after the plan was shown', async () => {
    setRecipe({ ...RECIPE, env: { REPORT_FORMAT: 'csv' } });
    const shown = await rt.launch.plan(projectId, { kind: 'main' });
    setRecipe({ ...RECIPE, env: { REPORT_FORMAT: 'json' } });
    await expect(rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor', undefined, shown.digest))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: 'plan_changed' } });
  });

  it('runs main mode on the port the person chose over the recipe main port, keeps the other settings, and forgets it on null', async () => {
    const recipePort = await freePort();
    setRecipe({ ...RECIPE, mainPort: recipePort });
    const chosen = await freePort();
    expect(rt.launch.setPort(projectId, chosen, 'gabor')).toEqual({ port: chosen });
    expect(rt.projects.get(projectId).settings.launchPort).toBe(chosen);
    expect(rt.projects.get(projectId).settings.launch).toMatchObject({ mainPort: recipePort });
    const plan = await rt.launch.plan(projectId, { kind: 'main' });
    expect(plan.ports.app).toBe(chosen);
    expect(plan.url).toBe(`http://localhost:${chosen}`);
    expect(() => rt.launch.setPort(projectId, 70000, 'gabor')).toThrowError(expect.objectContaining({ code: 'validation_error' }));

    expect(rt.launch.setPort(projectId, null, 'gabor')).toEqual({ port: null });
    expect('launchPort' in rt.projects.get(projectId).settings).toBe(false);
    expect((await rt.launch.plan(projectId, { kind: 'main' })).ports.app).toBe(recipePort);
  });

  it('runs main mode of a recipe with no main port on a free port, not on artisan serve\'s 8000', async () => {
    const plan = await rt.launch.plan(projectId, { kind: 'main' });
    expect(plan.ports.app).not.toBe(8000);
    expect(plan.alreadyServing).toBe(false);
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor', undefined, plan.digest);
    expect((await untilState(env.id, 'running')).url).toBe(`http://localhost:${plan.ports.app}`);
    await rt.launch.stopEnvironment(env.id, 'gabor');

    // A recipe that serves with artisan and names no main port is on 8000, as `php artisan serve` is.
    setRecipe({ ...RECIPE, services: [{ id: 'serve', kind: 'web', run: ['php', 'artisan', 'serve', '--port={port}'] }] });
    const laravel = await rt.launch.plan(projectId, { kind: 'main' });
    expect(laravel.ports.app).toBe(8000);
    // A developer's own `artisan serve` may answer on this machine's 8000: the plan then opens it and starts nothing.
    if (laravel.alreadyServing) expect(laravel.services).toEqual([]);
    else expect(laravel.services[0]!.argv).toEqual(['php', 'artisan', 'serve', '--port=8000']);
  });

  it('opens the actual app port from a fixed loopback recipe, including a previously allocated environment', async () => {
    await rt.launch.plan(projectId, { kind: 'main' });
    const port = await freePort();
    setRecipe({ ...RECIPE, url: `http://127.0.0.1:${port}/appointments` });
    const plan = await rt.launch.plan(projectId, { kind: 'main' });
    expect(plan.ports.app).toBe(port);
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor', undefined, plan.digest);
    try {
      const running = await untilState(env.id, 'running');
      expect(running.url).toBe(`http://127.0.0.1:${port}/appointments`);
      expect(await (await fetch(running.url!)).text()).toBe('ok /appointments');
    } finally { await rt.launch.stopEnvironment(env.id, 'gabor'); }
  });

  it('keeps a person-selected port aligned with fixed local app and readiness URLs', async () => {
    const original = await freePort(), chosen = await freePort();
    setRecipe({ ...RECIPE, url: `http://127.0.0.1:${original}/appointments`,
      services: [{ ...RECIPE.services[0]!, ready: { http: `http://127.0.0.1:${original}/health` } }] });
    rt.launch.setPort(projectId, chosen, 'gabor');
    const plan = await rt.launch.plan(projectId, { kind: 'main' });
    expect(plan.ports.app).toBe(chosen);
    expect(plan.url).toBe(`http://127.0.0.1:${chosen}/appointments`);
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor', undefined, plan.digest);
    try {
      const running = await untilState(env.id, 'running');
      expect(await (await fetch(running.url!)).text()).toBe('ok /appointments');
    } finally { await rt.launch.stopEnvironment(env.id, 'gabor'); }
  });
});

describe('LaunchService: lifecycle', () => {
  it('recovers a never-created copy and initializes a new isolated sensor database before migrations', async () => {
    const { item, worktree } = await finishedTask('Preview sensor readings');
    const migrate = [NODE, '-e', "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.env.DB_DATABASE); db.exec('CREATE TABLE IF NOT EXISTS readings (value INTEGER); INSERT INTO readings VALUES (7)'); db.close();"];
    await withSqliteAndMigration(worktree, migrate);
    setRecipe({ ...RECIPE, database: { migrations: 'database/migrations', taskStrategy: 'initialize' }, steps: [{ id: 'schema', run: migrate, when: 'migrations' }] });
    const source = join(repo, 'database/database.sqlite');
    renameSync(source, `${source}.retained-before-preview`);
    const shown = await rt.launch.plan(projectId, taskTarget(item));
    const store = new LaunchStore(rt.db);
    const env = store.forTarget(projectId, item.id)!;
    store.update(env.id, { dbCopy: { connection: 'sqlite', name: shown.database.copyName!, fingerprint: 'prior-failed-copy', ready: false } });
    const preview = await rt.launch.startForPreview(projectId, item.id, new AbortController().signal);
    expect(preview.state, JSON.stringify(preview)).toBe('running');
    if (preview.state !== 'running') return;
    const copy = store.get(env.id).dbCopy!;
    const db = new DatabaseSync(copy.name, { readOnly: true });
    expect(db.prepare('SELECT value FROM readings').get()).toEqual({ value: 7 });
    db.close();
    expect(existsSync(source)).toBe(false);
    expect(existsSync(`${source}.retained-before-preview`)).toBe(true);
    expect(rt.launch.log(env.id, 'setup')).toContain('empty');
    await rt.launch.release(env.id);
    expect(existsSync(copy.name)).toBe(true);
  });

  it('retries recipe initialization without a source .env or new migrations and retains sensor rows', async () => {
    const { item } = await finishedTask('Initialize sensor preview');
    renameSync(join(repo, '.env'), join(repo, '.env.retained-for-preview'));
    const migrate = [NODE, '-e', "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.env.DB_DATABASE); db.exec('CREATE TABLE IF NOT EXISTS readings (value INTEGER)'); const n = db.prepare('SELECT count(*) AS n FROM readings').get().n; if (!n) { db.exec('INSERT INTO readings VALUES (9)'); db.close(); process.exit(1); } db.close();"];
    setRecipe({ ...RECIPE, database: { migrations: 'schema', connection: 'sqlite', path: 'main.sqlite', taskStrategy: 'initialize' }, steps: [{ id: 'schema', run: migrate, when: 'migrations' }] });
    const first = await rt.launch.startForPreview(projectId, item.id, new AbortController().signal);
    expect(first.state, JSON.stringify(first)).toBe('failed');
    if (first.state !== 'failed') return;
    await rt.launch.release(first.environmentId);
    const second = await rt.launch.startForPreview(projectId, item.id, new AbortController().signal);
    expect(second.state, JSON.stringify(second)).toBe('running');
    if (second.state !== 'running') return;
    const copy = new LaunchStore(rt.db).get(second.environmentId).dbCopy!;
    const db = new DatabaseSync(copy.name, { readOnly: true });
    expect(db.prepare('SELECT value FROM readings').all()).toEqual([{ value: 9 }]);
    db.close();
    expect(existsSync(join(repo, 'main.sqlite'))).toBe(false);
    expect(existsSync(join(repo, '.env'))).toBe(false);
    await rt.launch.release(second.environmentId);
    expect(existsSync(copy.name)).toBe(true);
  });

  it('records an interrupted copy and refuses to skip it into migrations or reuse it', async () => {
    const { item, worktree } = await finishedTask('Incomplete copy');
    await withSqliteAndMigration(worktree);
    // The source disappearing is an ordinary copy failure; the recorded destination must not
    // become a successful copy merely because its migration fingerprint is already current.
    renameSync(join(repo, 'database/database.sqlite'), join(repo, 'database/database.sqlite.retained-interrupted-copy'));
    const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
    await untilState(env.id, 'failed');
    const copy = new LaunchStore(rt.db).get(env.id).dbCopy!;
    expect(copy.ready).toBe(false);
    // Actual retained data, unlike a copy that failed before any file was created.
    writeFileSync(copy.name, 'retained incomplete database');
    expect(() => rt.launch.skip(env.id, 'gabor')).toThrowError(expect.objectContaining({ code: 'conflict' }));
    rt.launch.retry(env.id, 'gabor');
    expect((await untilState(env.id, 'failed')).error).toContain('not completed');
    expect(new LaunchStore(rt.db).get(env.id).dbCopy).toEqual(copy);
    expect((await rt.launch.plan(projectId, taskTarget(item))).blockers.some(message => message.includes('not completed'))).toBe(true);
  });

  it('retains unregistered application databases in the launch folder during full teardown', async () => {
    const { item } = await finishedTask('App-owned data');
    const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
    await untilState(env.id, 'running');
    const applicationData = join(rt.config.home, 'launch', projectId, item.id, 'orqestria-home', 'orqestria.db');
    mkdirSync(join(applicationData, '..'), { recursive: true });
    writeFileSync(applicationData, 'valuable data');
    rt.events.append({ projectId, type: 'integration.completed', payload: { workItemId: item.id }, actor: 'gabor' });
    await rt.launch.idle();
    expect(readFileSync(applicationData, 'utf8')).toBe('valuable data');
    expect((await viewOf(env.id))?.error).toContain('retained');
  });

  it('does not reset a database copy just because the migrations changed', async () => {
    const { item, worktree } = await finishedTask('Retain revised copy');
    await withSqliteAndMigration(worktree);
    const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
    await untilState(env.id, 'running');
    await rt.launch.stopEnvironment(env.id, 'gabor');
    const copy = new LaunchStore(rt.db).get(env.id).dbCopy!;
    const database = new DatabaseSync(copy.name);
    database.exec("INSERT INTO customers VALUES ('Grace')");
    database.close();
    writeFileSync(join(worktree.path, 'database/migrations/0002_extra.sql'), 'SELECT 1;');
    await rt.worktrees.checkpoint(worktree.id, { actor: 't', message: 'Add migration' });
    const plan = await rt.launch.plan(projectId, taskTarget(item));
    expect(plan.blockers.some(message => message.includes('approval'))).toBe(true);
    await expect(rt.launch.start(projectId, taskTarget(item), {}, 'gabor')).rejects.toMatchObject({ code: 'conflict' });
    const retained = new DatabaseSync(copy.name, { readOnly: true });
    expect(retained.prepare('SELECT name FROM customers').all()).toEqual([{ name: 'Ada' }, { name: 'Grace' }]);
    retained.close();
  });

  it('stops on integration.completed but retains the database, its record and an actionable reason', async () => {
    const { item, worktree } = await finishedTask('Orders');
    await withSqliteAndMigration(worktree);
    const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
    const view = await untilState(env.id, 'running');
    const copy = join(rt.config.home, 'launch', projectId, item.id, 'database.sqlite');
    expect(view.database).toEqual({ name: copy });
    expect(existsSync(copy)).toBe(true);
    expect(readFileSync(join(worktree.path, '.env'), 'utf8')).toContain(`DB_DATABASE=${copy}`);
    const copied = new DatabaseSync(copy, { readOnly: true });
    expect(copied.prepare('SELECT name FROM customers').all()).toEqual([{ name: 'Ada' }]);
    copied.close();

    const integration = await rt.integration.integrate(item.id, 'gabor');
    expect(integration.state).toBe('completed');
    await untilState(env.id, 'stopped');
    await rt.launch.idle();
    expect(groupAlive(view.services[0]!.pid!)).toBe(false);
    expect(existsSync(join(worktree.path, '.env'))).toBe(false);
    expect(existsSync(copy)).toBe(true);
    expect((await viewOf(env.id))?.error).toContain('approval');
    expect(new LaunchStore(rt.db).get(env.id).dbCopy?.name).toBe(copy);
    await rt.launch.recover();
    expect(existsSync(copy)).toBe(true);
    expect(new LaunchStore(rt.db).get(env.id).dbCopy?.name).toBe(copy);
    expect(stored('launch.state_changed').map((e) => e.payload.state)).toEqual(['preparing', 'running', 'stopped']);
    expect((await rt.launch.overview(projectId)).targets.map((t) => t.kind)).toEqual(['main']);
  });

  it('stops and removes placed files when the run is cancelled, restoring a .env that was there, and keeps the copy', async () => {
    const { item, worktree } = await finishedTask('Orders');
    await withSqliteAndMigration(worktree);
    writeFileSync(join(worktree.path, '.env'), 'MINE=1\n');
    setRecipe({
      ...rt.projects.get(projectId).settings.launch as Record<string, unknown>,
      steps: [
        { id: 'migrate', run: [NODE, '-e', '0'], when: 'migrations' },
        { id: 'scribble', run: [NODE, '-e', "require('fs').writeFileSync('stray.txt', 'x')"] },
      ],
    });
    const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
    const view = await untilState(env.id, 'running');
    expect(existsSync(join(worktree.path, 'stray.txt'))).toBe(true);
    expect(readFileSync(join(worktree.path, '.env'), 'utf8')).toContain('APP_NAME=Shop');

    rt.events.append({ projectId, type: 'run.cancelled', payload: { runId: 'r1', workItemId: item.id, state: 'cancelled' }, actor: 'gabor' });
    await untilState(env.id, 'stopped');
    await rt.launch.idle();
    expect(existsSync(join(worktree.path, 'stray.txt'))).toBe(false);
    expect(groupAlive(view.services[0]!.pid!)).toBe(false);
    expect(readFileSync(join(worktree.path, '.env'), 'utf8')).toBe('MINE=1\n');
    expect(await gitText(worktree.path, ['status', '--porcelain'])).toBe('');
    const copy = join(rt.config.home, 'launch', projectId, item.id, 'database.sqlite');
    expect(existsSync(copy)).toBe(true);
    expect((await viewOf(env.id))!.database).toEqual({ name: copy });
  });

  it('Stop all removes what the steps left in the worktree, so the task can be merged', async () => {
    setRecipe({ ...RECIPE, steps: [{ id: 'scribble', run: [NODE, '-e', "require('fs').writeFileSync('stray.txt', 'x')"] }] });
    const { item, worktree } = await finishedTask('Mergeable');
    writeFileSync(join(worktree.path, 'feature.txt'), 'the change\n');
    await rt.worktrees.checkpoint(worktree.id, { actor: 't', message: 'The change' });
    const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
    await untilState(env.id, 'running');
    expect(existsSync(join(worktree.path, 'stray.txt'))).toBe(true);
    await expect(rt.integration.integrate(item.id, 'gabor')).rejects.toMatchObject({ code: 'conflict' });

    await rt.launch.stopEnvironment(env.id, 'gabor');
    expect(existsSync(join(worktree.path, 'stray.txt'))).toBe(false);
    expect(existsSync(join(worktree.path, '.env'))).toBe(true); // kept for the next start
    expect(rt.launch.log(env.id, 'setup')).toContain('removed what the steps left in the task folder: stray.txt');
    expect((await rt.integration.integrate(item.id, 'gabor')).state).toBe('completed');
  });

  describe('the task folder stays as git had it (I2)', () => {
    const BREAKING = "const fs = require('fs'); fs.appendFileSync('server.mjs', '// broken\\n'); fs.writeFileSync('junk.txt', 'x'); process.exit(2)";

    async function failingTask(title: string): Promise<{ item: WorkItem; worktree: Worktree; baseline: string; source: string; env: EnvironmentView }> {
      setRecipe({ ...RECIPE, steps: [{ id: 'break', run: [NODE, '-e', BREAKING] }] });
      const { item, worktree } = await finishedTask(title);
      const baseline = await gitText(worktree.path, ['status', '--porcelain']);
      const source = readFileSync(join(worktree.path, 'server.mjs'), 'utf8');
      const started = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
      const env = await untilState(started.id, 'failed');
      expect(env.failedStep).toBe('break');
      return { item, worktree, baseline, source, env };
    }

    it('puts back what a failing step changed at once, and Stop all removes what it left', async () => {
      const { worktree, baseline, source, env } = await failingTask('Breaks the build');
      expect(readFileSync(join(worktree.path, 'server.mjs'), 'utf8')).toBe(source);
      expect(rt.launch.log(env.id, 'setup')).toContain('put back what the step changed in tracked files: server.mjs');
      expect(rt.launch.log(env.id, 'setup')).toContain('removed when this environment stops: junk.txt');

      await rt.launch.stopEnvironment(env.id, 'gabor');
      expect(existsSync(join(worktree.path, 'junk.txt'))).toBe(false);
      expect(await gitText(worktree.path, ['status', '--porcelain'])).toBe(baseline);
    });

    it('leaves the folder as git had it when the task is picked up again after a failure (the teardown of a send-back)', async () => {
      const { item, worktree, baseline, env } = await failingTask('Picked up again');
      rt.workItems.reopen(item.id, { actor: 'sentry', reason: 'The issue came back' });
      await untilState(env.id, 'stopped');
      await rt.launch.idle();
      expect(existsSync(join(worktree.path, 'junk.txt'))).toBe(false);
      expect(existsSync(join(worktree.path, '.env'))).toBe(false);
      expect(await gitText(worktree.path, ['status', '--porcelain'])).toBe(baseline);
    });

    it('Stop all removes what a running service wrote, and puts back a tracked file it changed', async () => {
      const writer = "const fs = require('fs'); fs.writeFileSync('written-by-service.txt', 'x'); fs.appendFileSync('server.mjs', '// touched\\n'); "
        + "require('http').createServer((q, r) => r.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')";
      setRecipe({ url: 'http://localhost:{port}', services: [{ id: 'serve', kind: 'web', run: [NODE, '-e', writer], ready: { http: '/' } }] });
      const { item, worktree } = await finishedTask('Writes files while it runs');
      const baseline = await gitText(worktree.path, ['status', '--porcelain']);
      const source = readFileSync(join(worktree.path, 'server.mjs'), 'utf8');
      const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
      await untilState(env.id, 'running');
      expect(existsSync(join(worktree.path, 'written-by-service.txt'))).toBe(true);

      await rt.launch.stopEnvironment(env.id, 'gabor');
      expect(existsSync(join(worktree.path, 'written-by-service.txt'))).toBe(false);
      expect(readFileSync(join(worktree.path, 'server.mjs'), 'utf8')).toBe(source);
      expect(await gitText(worktree.path, ['status', '--porcelain'])).toBe(baseline);
    });

    it('Stop all records in English whatever language asked for it: the log, the error and launch.cleanup_failed', async () => {
      // The service leaves a stray; the owner stages its change while it runs.
      const stager = "const fs = require('fs'); fs.writeFileSync('stray.txt', 'x'); fs.appendFileSync('server.mjs', '// staged\\n'); "
        + "require('http').createServer((q, r) => r.end('ok')).listen(Number(process.env.PORT), '127.0.0.1')";
      setRecipe({ url: 'http://localhost:{port}', services: [{ id: 'serve', kind: 'web', run: [NODE, '-e', stager], ready: { http: '/' } }] });
      const { item, worktree } = await finishedTask('Stages while it runs');
      const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
      await untilState(env.id, 'running');
      await git(worktree.path, ['add', 'server.mjs']);

      const stopped = await withRequestLocale('de', () => rt.launch.stopEnvironment(env.id, 'gabor'));
      expect(stopped.error).toMatch(/^Could not put back what changed in tracked files: server\.mjs/);
      const log = rt.launch.log(env.id, 'setup');
      expect(log).toMatch(/Could not put back what changed in tracked files: server\.mjs/);
      expect(log).toMatch(/stray\.txt/);
      expect(stored('launch.cleanup_failed').map((e) => e.payload.error)).toEqual([expect.stringMatching(/^Could not put back what changed in tracked files/)]);
    });

    describe('when the agents pick the task up again, their work in the folder is left alone (N1, Ruling 35)', () => {
      /** What the agents do as soon as they have the folder again. */
      function agentsWork(path: string): void {
        writeFileSync(join(path, 'server.mjs'), `${readFileSync(join(path, 'server.mjs'), 'utf8')}// the agent's edit\n`);
        writeFileSync(join(path, 'agent-work.txt'), 'new file of the agent\n');
      }
      const expectAgentsWork = (path: string) => {
        expect(readFileSync(join(path, 'server.mjs'), 'utf8')).toContain("// the agent's edit");
        expect(readFileSync(join(path, 'agent-work.txt'), 'utf8')).toBe('new file of the agent\n');
      };

      it('a run that starts while a step runs: the step is stopped, nothing is put back or removed but what Orqestria placed', async () => {
        setRecipe({ ...RECIPE, steps: [{ id: 'long', run: [NODE, '-e', 'setInterval(() => {}, 1000)'] }] });
        const { item, worktree } = await finishedTask('Picked up while a step runs');
        const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
        await waitFor(async () => (await viewOf(env.id))?.steps.find((s) => s.id === 'long')?.status === 'running');
        agentsWork(worktree.path);

        rt.events.append({ projectId, type: 'run.started', payload: { runId: 'r1', workItemId: item.id, template: 'small' }, actor: 'orchestrator' });
        await untilState(env.id, 'stopped');
        await rt.launch.idle();
        expectAgentsWork(worktree.path);
        expect(existsSync(join(worktree.path, '.env'))).toBe(false); // placed by Orqestria: taken back as before
        expect(rt.launch.log(env.id, 'setup')).not.toMatch(/put back what|removed when this environment stops/);
        expect(new LaunchStore(rt.db).get(env.id).strays).toEqual([]);
      }, 30_000);

      it('a run that resumes while the services run (the task leaves its finished state): the same', async () => {
        const { item, worktree } = await finishedTask('Picked up while it runs');
        const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
        await untilState(env.id, 'running');
        agentsWork(worktree.path);

        rt.workItems.reopen(item.id, { actor: 'sentry', reason: 'The issue came back' });
        await untilState(env.id, 'stopped');
        await rt.launch.idle();
        expectAgentsWork(worktree.path);
        expect(existsSync(join(worktree.path, '.env'))).toBe(false);
        expect(stored('launch.cleanup_failed')).toEqual([]);
      }, 30_000);

      it('a cancelled run is not the agents working: its teardown still cleans up', async () => {
        const { item, worktree } = await finishedTask('Run cancelled');
        const baseline = await gitText(worktree.path, ['status', '--porcelain']);
        const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
        await untilState(env.id, 'running');
        agentsWork(worktree.path);

        rt.events.append({ projectId, type: 'run.cancelled', payload: { runId: 'r1', workItemId: item.id, state: 'cancelled' }, actor: 'gabor' });
        await untilState(env.id, 'stopped');
        await rt.launch.idle();
        expect(existsSync(join(worktree.path, 'agent-work.txt'))).toBe(false);
        expect(await gitText(worktree.path, ['status', '--porcelain'])).toBe(baseline);
      }, 30_000);
    });

    it('a worktree removed under a running environment is torn down quietly, with no failed cleanup (N1)', async () => {
      setRecipe({ ...RECIPE, steps: [{ id: 'setup', run: [NODE, '-e', '0'] }] });
      const { item, worktree } = await finishedTask('Worktree removed');
      const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
      const view = await untilState(env.id, 'running');

      await rt.worktrees.remove(worktree.id, { actor: 'gabor', approval: { approvedBy: 'gabor' } });
      await waitFor(async () => (await rt.launch.overview(projectId)).environments.length === 0);
      await rt.launch.idle();
      expect(existsSync(worktree.path)).toBe(false);
      expect(groupAlive(view.services[0]!.pid!)).toBe(false);
      expect(stored('launch.cleanup_failed')).toEqual([]);
    }, 30_000);

    it('refuses project code staging changes and restores its tracked edit', async () => {
      const staging = "const fs = require('fs'); fs.appendFileSync('server.mjs', '// staged\\n'); require('child_process').execFileSync('git', ['add', 'server.mjs'])";
      setRecipe({ ...RECIPE, steps: [{ id: 'stage', run: [NODE, '-e', staging] }] });
      const { item, worktree } = await finishedTask('Stages a change');
      const started = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
      await waitFor(async () => (await viewOf(started.id))?.state !== 'preparing');
      const view = (await viewOf(started.id))!;
      expect(view).toMatchObject({ state: 'failed', failedStep: 'stage' });
      expect(view.error).toMatch(/failed with exit code 1/);
      expect(rt.launch.log(started.id, 'setup')).toMatch(/Operation not permitted|Permission denied/);
      expect(new LaunchStore(rt.db).get(started.id).strays).toEqual([]);

      await rt.launch.stopEnvironment(started.id, 'gabor');
      expect(readFileSync(join(worktree.path, 'server.mjs'), 'utf8')).not.toContain('// staged');
    });
  });

  it('stops when the agents pick a finished task up again: a run starts, or Sentry reopens it', async () => {
    const started = await finishedTask('Run starts');
    const reopened = await finishedTask('Issue came back');
    const startedEnv = await rt.launch.start(projectId, taskTarget(started.item), {}, 'gabor');
    const reopenedEnv = await rt.launch.start(projectId, taskTarget(reopened.item), {}, 'gabor');
    const startedView = await untilState(startedEnv.id, 'running');
    const reopenedView = await untilState(reopenedEnv.id, 'running');

    rt.events.append({ projectId, type: 'run.started', payload: { runId: 'r1', workItemId: started.item.id, template: 'small' }, actor: 'orchestrator' });
    await untilState(startedEnv.id, 'stopped');
    await rt.launch.idle();
    expect(groupAlive(startedView.services[0]!.pid!)).toBe(false);
    expect(existsSync(join(started.worktree.path, '.env'))).toBe(false);
    expect((await viewOf(reopenedEnv.id))!.state).toBe('running');

    rt.workItems.reopen(reopened.item.id, { actor: 'sentry', reason: 'The issue came back' });
    await untilState(reopenedEnv.id, 'stopped');
    await rt.launch.idle();
    expect(groupAlive(reopenedView.services[0]!.pid!)).toBe(false);
    expect(existsSync(join(reopened.worktree.path, '.env'))).toBe(false);
    await expect(rt.launch.plan(projectId, taskTarget(reopened.item))).rejects.toMatchObject({ code: 'conflict' });
  });

  it('stops and removes placed files when the run resumes, but not when a final approval is approved', async () => {
    await team();
    const { item, worktree } = await reviewedTask('Reviewed change');
    const target = taskTarget(item);

    // Changes asked for in review: the agents pick the task up again and find the worktree as it was.
    let env = await rt.launch.start(projectId, target, {}, 'gabor');
    let view = await untilState(env.id, 'running');
    expect(existsSync(join(worktree.path, '.env'))).toBe(true);
    rt.orchestrator.decideApproval(pendingApproval().id, 'request_changes', 'gabor', 'Rename the endpoint.');
    await untilState(env.id, 'stopped');
    await waitFor(() => !existsSync(join(worktree.path, '.env')));
    expect(groupAlive(view.services[0]!.pid!)).toBe(false);
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('waiting_approval');

    // Approving the final review only moves the task to done: the environment keeps running for the merge.
    env = await rt.launch.start(projectId, target, {}, 'gabor');
    view = await untilState(env.id, 'running');
    rt.orchestrator.decideApproval(pendingApproval().id, 'approve', 'gabor');
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('done');
    await sleep(300);
    expect((await viewOf(env.id))!.state).toBe('running');
    expect(groupAlive(view.services[0]!.pid!)).toBe(true);
    expect(existsSync(join(worktree.path, '.env'))).toBe(true);
  });

  it('stop() SIGTERMs every live group synchronously', async () => {
    const { item } = await finishedTask('Shutdown');
    const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
    const view = await untilState(env.id, 'running');
    const pid = view.services[0]!.pid!;
    expect(groupAlive(pid)).toBe(true);

    close();
    await waitFor(() => !groupAlive(pid), 3000);

    // After a restart the environment reads as stopped, and recover() closes its process record.
    rt = makeRuntime(dir);
    closed = false;
    expect((await rt.launch.overview(projectId)).environments[0]).toMatchObject({ id: env.id, state: 'stopped' });
    await rt.launch.recover();
    expect(new LaunchStore(rt.db).liveProcesses()).toEqual([]);
  });

  it('recover() stops a leftover group it started and leaves a reused pid alone', async () => {
    const leftover = (): number => {
      const child = spawn(NODE, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      child.unref();
      strangers.push(child.pid!);
      return child.pid!;
    };
    const store = new LaunchStore(rt.db);
    const env = store.create({ projectId, workItemId: null, mode: 'main', cwd: repo, ports: { app: 1 } });
    store.update(env.id, { state: 'running' });
    const startedAt = new Date().toISOString();
    const ours = leftover();
    const reused = leftover();
    store.addProcess(env.id, 'serve', ours, startedAt);
    store.addProcess(env.id, 'worker', reused, new Date(Date.now() - 3_600_000).toISOString());
    await waitFor(() => groupAlive(ours) && groupAlive(reused));

    await rt.launch.recover();
    expect(groupAlive(ours)).toBe(false);
    expect(groupAlive(reused)).toBe(true);
    expect(store.liveProcesses()).toEqual([]);
    expect(store.get(env.id).state).toBe('stopped');
    expect(stored('launch.state_changed').map((e) => e.payload)).toEqual([{ environmentId: env.id, workItemId: null, state: 'stopped' }]);
  });
});

describe('LaunchService: recover() goes on after a failure (M6)', () => {
  it('tears down the other environments when one teardown fails', async () => {
    const store = new LaunchStore(rt.db);
    const first = rt.workItems.create({ projectId, type: 'task', title: 'Archived first' }, 't');
    const second = rt.workItems.create({ projectId, type: 'task', title: 'Archived second' }, 't');
    rt.workItems.archive(first.id, 't');
    rt.workItems.archive(second.id, 't');
    await sleep(50); // the archive events are handled before the environments exist: only recover() sees them
    const stuck = store.create({ projectId, workItemId: first.id, mode: 'task', cwd: join(dir, 'gone-1'), ports: { app: 1 } });
    const fine = store.create({ projectId, workItemId: second.id, mode: 'task', cwd: join(dir, 'gone-2'), ports: { app: 2 } });
    // The first one's launch folder cannot be removed.
    const locked = join(rt.config.home, 'launch', projectId, first.id, 'locked');
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, 'file'), 'x');
    chmodSync(locked, 0o500);
    try {
      await rt.launch.recover();
      expect(() => store.get(fine.id)).toThrow();
      expect(store.get(stuck.id)).toMatchObject({ id: stuck.id });
    } finally {
      chmodSync(locked, 0o700);
    }
  });
});

describe('LaunchService: recipe', () => {
  it('saveRecipe keeps the other project settings', async () => {
    rt.boardSettings.save(projectId, { reviewColumn: true }, 't');
    const saved = rt.launch.saveRecipe(projectId, { services: [{ id: 'web', run: ['npm', 'run', 'dev'] }] }, 'gabor');
    expect(saved).toMatchObject({ services: [{ id: 'web', run: ['npm', 'run', 'dev'], kind: 'other' }], steps: [], env: {}, targets: [] });
    const settings = rt.projects.get(projectId).settings;
    expect(settings.launch).toEqual(saved);
    expect(settings.testCommand).toEqual([NODE, '-e', '0']);
    expect(settings.boardOptions).toEqual({ reviewColumn: true });
    expect(stored('project.updated').at(-1)!.actor).toBe('gabor');
    expect(() => rt.launch.saveRecipe(projectId, { services: [{ id: 'web', run: ['php', 'artisan', 'db:wipe'] }] }, 'gabor'))
      .toThrowError(expect.objectContaining({ code: 'validation_error' }));
    expect(rt.projects.get(projectId).settings.launch).toEqual(saved);
    expect(await rt.launch.recipe(projectId)).toEqual({ recipe: saved, source: 'settings', editable: true });

    // An empty body is no recipe (Ruling 25).
    expect(() => rt.launch.saveRecipe(projectId, {}, 'gabor')).toThrowError(expect.objectContaining({ code: 'validation_error' }));
    expect(rt.projects.get(projectId).settings.launch).toEqual(saved);

    // A repo file is in charge: shown, not editable, and saving is refused (Ruling 25).
    mkdirSync(join(repo, '.orqestria'));
    writeFileSync(join(repo, '.orqestria', 'launch.json'), JSON.stringify(RECIPE));
    expect(await rt.launch.recipe(projectId)).toMatchObject({ source: 'repo', editable: false, recipe: { url: RECIPE.url } });
    expect(() => rt.launch.saveRecipe(projectId, { services: [{ id: 'other', run: ['npm', 'start'] }] }, 'gabor')).toThrowError(expect.objectContaining({
      code: 'conflict', message: '.orqestria/launch.json in the project folder is in charge of the recipe, so it is edited there, not here.',
    }));
    expect(rt.projects.get(projectId).settings.launch).toEqual(saved);
    expect(rt.launch.detectNow(projectId)).toBeNull();
  });
});

describe('LaunchService: the Preview phase’s try-out', () => {
  /** A task its agents are still on: running, with its worktree. */
  async function runningTask(title: string): Promise<{ item: WorkItem; worktree: Worktree }> {
    const item = rt.workItems.create({ projectId, type: 'task', title }, 't');
    const worktree = await rt.worktrees.create(item.id, { actor: 't' });
    for (const to of ['ready', 'running'] as const) rt.workItems.transition(item.id, to, { actor: 't' });
    return { item: rt.workItems.get(item.id), worktree };
  }
  const never = () => new AbortController().signal;

  it('opens no app window for an agent while the project keeps desktop apps off', async () => {
    const { item, worktree } = await runningTask('Check the tide planner window');
    mkdirSync(join(worktree.path, '.orqestria'), { recursive: true });
    // A program that would open a window: it must not even start.
    const marker = join(worktree.path, 'started.txt');
    writeFileSync(join(worktree.path, '.orqestria/launch.json'), JSON.stringify({ services: [{ id: 'planner', kind: 'app', run: [NODE, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x'); setInterval(() => {}, 1000)`] }] }));
    const started = await withRequestLocale('en', () => rt.launch.startForPreview(projectId, item.id, never()));
    expect(started).toMatchObject({ state: 'failed' });
    if (started.state === 'failed') expect(started.report).toContain('Desktop apps in the sandbox');
    expect(existsSync(marker)).toBe(false);
    if ('environmentId' in started && started.environmentId) await rt.launch.release(started.environmentId);
  });

  it('starts a mobile app on a phone of its own, without a window for an agent and outside the desktop-apps setting', async () => {
    const { item, worktree } = await runningTask('Check the tide planner on a phone');
    // The phone needs the emulator and adb: fake ones on PATH stand in for the Android SDK.
    const bin = join(dir, 'android-bin');
    mkdirSync(bin, { recursive: true });
    for (const name of ['emulator', 'adb']) { writeFileSync(join(bin, name), '#!/bin/sh\n'); chmodSync(join(bin, name), 0o755); }
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      mkdirSync(join(worktree.path, '.orqestria'), { recursive: true });
      writeFileSync(join(worktree.path, '.orqestria/launch.json'), JSON.stringify({ services: [{ id: 'phone', device: { platform: 'android', app: 'app.apk', id: 'com.orqestria.tides' } }] }));
      phoneStarts.length = 0;
      const started = await rt.launch.startForPreview(projectId, item.id, never());
      expect(started).toMatchObject({ state: 'device', device: 'emulator-5554', app: 'com.orqestria.tides' });
      expect(phoneStarts).toEqual([expect.objectContaining({ window: false })]);
      if ('environmentId' in started && started.environmentId) await rt.launch.release(started.environmentId);
    } finally {
      process.env.PATH = path;
    }
  });

  it('does not present an allocated port as a running app for an environment-only recipe', async () => {
    const { item, worktree } = await runningTask('Check a local reporting tool');
    mkdirSync(join(worktree.path, '.orqestria'), { recursive: true });
    writeFileSync(join(worktree.path, '.orqestria/launch.json'), JSON.stringify({ environment: { tools: [] } }));
    const started = await rt.launch.startForPreview(projectId, item.id, never());
    expect(started).toMatchObject({ state: 'not_started' });
    expect(started).not.toHaveProperty('url');
    if ('environmentId' in started && started.environmentId) await rt.launch.release(started.environmentId);
  });

  it('reinstalls unchanged inputs when the preview moves to a fresh checkout', async () => {
    const { item, worktree } = await runningTask('Check the local asset compiler');
    const next = join(dir, 'fresh-preview');
    await git(repo, ['worktree', 'add', '--detach', next, 'HEAD']);
    setRecipe({ ...RECIPE, steps: [{ id: 'assets', when: 'changed:assets.lock',
      run: [NODE, '-e', "require('node:fs').writeFileSync('compiled-assets.dat', 'compiled')"] }] });
    for (const cwd of [worktree.path, next]) {
      writeFileSync(join(cwd, 'assets.lock'), 'same-input\n');
      writeFileSync(join(cwd, 'server.mjs'), "import { readFileSync } from 'node:fs'; readFileSync('compiled-assets.dat');\n" + SERVER);
    }
    const first = await rt.launch.startForPreview(projectId, item.id, never(), { cwd: worktree.path });
    expect(first.state, JSON.stringify(first)).toBe('running');
    if (first.state !== 'running') return;
    await rt.launch.release(first.environmentId);
    expect(new LaunchStore(rt.db).get(first.environmentId).installStamps['assets.lock']).toBeTruthy();
    expect(existsSync(join(next, 'compiled-assets.dat'))).toBe(false);
    const second = await rt.launch.startForPreview(projectId, item.id, never(), { cwd: next });
    expect(second.state, JSON.stringify(second)).toBe('running');
    expect(existsSync(join(next, 'compiled-assets.dat'))).toBe(true);
    if (second.state === 'running') await rt.launch.release(second.environmentId);
  });

  it('gives checks of one task that run at the same time a preview each', async () => {
    const { item, worktree } = await runningTask('Check the harvest calendar');
    const copies = ['first-check', 'second-check'].map((name) => join(dir, name));
    for (const copy of copies) await git(repo, ['worktree', 'add', '--detach', copy, 'HEAD']);
    const starts = await Promise.all(copies.map((cwd) => rt.launch.startForPreview(projectId, item.id, never(), { cwd })));
    const [a, b] = starts;
    expect([a!.state, b!.state], JSON.stringify(starts)).toEqual(['running', 'running']);
    if (a!.state !== 'running' || b!.state !== 'running') return;
    expect(a!.url).not.toBe(b!.url);
    expect(await (await fetch(a!.url)).text()).toBe('ok /');
    // The person's list shows neither: both run beside the task's own environment.
    expect((await rt.launch.overview(projectId)).environments).toEqual([]);
    await rt.launch.release(b!.environmentId, b!.token);
    expect(await (await fetch(a!.url)).text()).toBe('ok /');
    await rt.launch.release(a!.environmentId, a!.token);
    // The next check takes a free place again, and removing the task's folder forgets both.
    const again = await rt.launch.startForPreview(projectId, item.id, never(), { cwd: copies[1]! });
    expect(again.state).toBe('running');
    if (again.state === 'running') await rt.launch.release(again.environmentId, again.token);
    const rows = () => (rt.db.prepare('SELECT COUNT(*) AS n FROM launch_environments WHERE work_item_id = ?').get(item.id) as { n: number }).n;
    expect(rows()).toBe(2);
    rt.events.append({ projectId, type: 'worktree.removed', payload: { workItemId: item.id, path: worktree.path }, actor: 't' });
    await rt.launch.idle();
    expect(rows()).toBe(0);
  });

  it('gives every check its own fresh start data, which goes with its folder', async () => {
    const { item, worktree } = await runningTask('Count the lighthouse visitors');
    // The recipe makes the data itself; each start adds one visitor to whatever it finds.
    const seed = [NODE, '-e', "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.env.DB_DATABASE); db.exec('CREATE TABLE IF NOT EXISTS visitors (id INTEGER PRIMARY KEY)'); db.exec('INSERT INTO visitors DEFAULT VALUES'); db.close();"];
    writeFileSync(join(repo, '.env'), 'DB_CONNECTION=sqlite\nDB_DATABASE=main.sqlite\n');
    setRecipe({ ...RECIPE, database: { migrations: 'schema', connection: 'sqlite', path: 'main.sqlite', taskStrategy: 'initialize' }, steps: [{ id: 'seed', run: seed, when: 'always' }] });
    const visitors = (path: string) => { const db = new DatabaseSync(path, { readOnly: true }); try { return (db.prepare('SELECT COUNT(*) AS n FROM visitors').get() as { n: number }).n; } finally { db.close(); } };
    const seen: string[] = [];
    for (const name of ['one', 'two']) {
      const copy = await snapshotWorktree(repo, worktree.path, join(dir, `check-${name}`));
      const started = await rt.launch.startForPreview(projectId, item.id, never(), { cwd: copy.cwd });
      expect(started.state, JSON.stringify(started)).toBe('running');
      if (started.state !== 'running') return;
      expect(started.dbCopy).toBe(true);
      const path = started.env.DB_DATABASE!;
      expect(visitors(path)).toBe(1);
      seen.push(path);
      await rt.launch.release(started.environmentId, started.token);
      await copy.dispose();
      expect(existsSync(path)).toBe(false);
    }
    expect(seen[0]).not.toBe(seen[1]);
    // Nothing of it is left to clean up, so nothing says it failed, and the merge can clear the place away.
    expect(rt.db.prepare("SELECT payload FROM events WHERE type = 'launch.cleanup_failed'").all()).toEqual([]);
    expect(rt.db.prepare('SELECT error, strays, db_copy FROM launch_environments WHERE work_item_id = ? AND slot = 1').all(item.id)).toEqual([{ error: null, strays: '[]', db_copy: null }]);
    // The person's own environment of the task keeps its data, as before.
    for (const expected of [1, 2]) {
      const own = await rt.launch.startForPreview(projectId, item.id, never());
      expect(own.state, JSON.stringify(own)).toBe('running');
      if (own.state !== 'running') return;
      expect(visitors(own.env.DB_DATABASE!)).toBe(expected);
      await rt.launch.release(own.environmentId, own.token);
    }
  });

  it('points each of two checks at the server database made for it', async () => {
    const { item } = await runningTask('Compare the orchard harvests');
    const bin = join(dir, 'bin');
    const log = join(dir, 'mysql.log');
    mkdirSync(bin);
    writeFileSync(join(bin, 'mysql'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    try {
      writeFileSync(join(repo, '.env'), 'DB_CONNECTION=mysql\nDB_HOST=127.0.0.1\nDB_DATABASE=orchard\nDB_USERNAME=root\n');
      setRecipe({ ...RECIPE, database: { migrations: 'schema', taskStrategy: 'initialize' } });
      const copies = ['left', 'right'].map((name) => join(dir, name));
      for (const copy of copies) await git(repo, ['worktree', 'add', '--detach', copy, 'HEAD']);
      const starts = await Promise.all(copies.map((cwd) => rt.launch.startForPreview(projectId, item.id, never(), { cwd })));
      const names = starts.map((start) => (start.state === 'running' ? start.env.DB_DATABASE! : JSON.stringify(start)));
      expect(new Set(names).size).toBe(2);
      for (const name of names) expect(readFileSync(log, 'utf8')).toContain(name);
      for (const start of starts) if (start.state === 'running') await rt.launch.release(start.environmentId, start.token);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('starts a running task’s app, which the person still cannot open, and gives it back clean', async () => {
    const { item, worktree } = await runningTask('Try me');
    const started = await rt.launch.startForPreview(projectId, item.id, never());
    expect(started).toMatchObject({ state: 'running' });
    if (started.state !== 'running') return;
    expect(await (await fetch(started.url)).text()).toBe('ok /');
    await expect(rt.launch.start(projectId, taskTarget(item), {}, 'gabor')).rejects.toMatchObject({ code: 'conflict' });

    await rt.launch.release(started.environmentId);
    expect(new LaunchStore(rt.db).liveProcesses(started.environmentId)).toEqual([]);
    expect(new LaunchStore(rt.db).get(started.environmentId)).toMatchObject({ state: 'stopped', placed: [], strays: [] });
    expect(existsSync(join(worktree.path, '.env'))).toBe(false);
    expect(await gitText(worktree.path, ['status', '--porcelain'])).toBe('');
  });

  it('is not one of the person’s three environments', async () => {
    const opened: string[] = [];
    for (const title of ['One', 'Two', 'Three']) {
      const { item } = await finishedTask(title);
      const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
      await untilState(env.id, 'running');
      opened.push(env.id);
    }
    const { item } = await runningTask('Fourth');
    const started = await rt.launch.startForPreview(projectId, item.id, never());
    expect(started.state).toBe('running');
    if (started.state === 'running') await rt.launch.release(started.environmentId);
    for (const id of opened) await rt.launch.stopEnvironment(id, 'gabor');
  });

  it('says whether a failure is the task’s own: a service the branch changed, or not', async () => {
    mkdirSync(join(repo, '.orqestria'));
    writeFileSync(join(repo, '.orqestria', 'launch.json'), JSON.stringify(RECIPE));
    await commit(repo, 'repo recipe');
    const { item, worktree } = await runningTask('Breaks the server');
    const broken = { ...RECIPE, services: [{ ...RECIPE.services[0], run: [NODE, '-e', 'console.log("boom in server.mjs"); process.exit(1)'] }] };
    writeFileSync(join(worktree.path, '.orqestria', 'launch.json'), JSON.stringify(broken));
    await commit(worktree.path, 'break it');
    const failed = await rt.launch.startForPreview(projectId, item.id, never());
    expect(failed).toMatchObject({ state: 'failed', sendBack: true });
    if (failed.state !== 'failed') return;
    expect(failed.report).toContain('serve');
    expect(failed.log).toContain('boom in server.mjs');
    await rt.launch.release(failed.environmentId);

    // The same failure in the project's own recipe is not the task's.
    rmSync(join(repo, '.orqestria'), { recursive: true });
    await commit(repo, 'no repo recipe');
    setRecipe({ ...RECIPE, services: [{ ...RECIPE.services[0], run: [NODE, '-e', 'process.exit(1)'] }] });
    const other = await runningTask('Machine problem');
    const notOwn = await rt.launch.startForPreview(projectId, other.item.id, never());
    expect(notOwn).toMatchObject({ state: 'failed', sendBack: false });
    if (notOwn.state === 'failed') await rt.launch.release(notOwn.environmentId);
  });

  it('does not start where another app already answers', async () => {
    const port = await freePort();
    const busy = createServer((req, res) => res.end('the live app'));
    servers.push(busy);
    await new Promise<void>((resolve) => busy.listen(port, '127.0.0.1', resolve));
    setRecipe({ ...RECIPE, url: `http://localhost:${port}` });
    const { item } = await runningTask('Fixed address');
    const started = await rt.launch.startForPreview(projectId, item.id, never());
    expect(started).toMatchObject({ state: 'not_started' });
    if (started.state === 'not_started') {
      expect(started.reason).toContain(`Something already answers at http://localhost:${port}`);
      if (started.environmentId) await rt.launch.release(started.environmentId);
    }
  });

  it('stops at once when the run is cancelled, leaving nothing running', async () => {
    setRecipe({ ...RECIPE, steps: [{ id: 'slow', run: [NODE, '-e', 'setTimeout(() => {}, 30000)'], when: 'always' }] });
    const { item, worktree } = await runningTask('Cancelled');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 500);
    const started = await rt.launch.startForPreview(projectId, item.id, controller.signal);
    expect(started.state).not.toBe('running');
    const id = 'environmentId' in started ? started.environmentId : undefined;
    expect(id).toBeDefined();
    await rt.launch.release(id!);
    expect(new LaunchStore(rt.db).liveProcesses(id!)).toEqual([]);
    expect(await gitText(worktree.path, ['status', '--porcelain'])).toBe('');
  });

  it('runs on a copy of the database, without the queue worker or the scheduler', async () => {
    mkdirSync(join(repo, 'database'), { recursive: true });
    const db = new DatabaseSync(join(repo, 'database', 'database.sqlite'));
    db.exec("CREATE TABLE customers (name TEXT); INSERT INTO customers VALUES ('Ada');");
    db.close();
    writeFileSync(join(repo, '.env'), `APP_NAME=Shop\nAPP_KEY=${SECRET}\nDB_CONNECTION=sqlite\nDB_DATABASE=database/database.sqlite\n`);
    setRecipe({
      ...RECIPE,
      services: [...RECIPE.services, { id: 'queue', run: [NODE, '-e', 'setInterval(() => {}, 1000)'], kind: 'queue' }, { id: 'scheduler', run: [NODE, '-e', 'setInterval(() => {}, 1000)'], kind: 'scheduler' }],
    });
    const { item, worktree } = await runningTask('On a copy');
    const started = await rt.launch.startForPreview(projectId, item.id, never());
    expect(started.state).toBe('running');
    if (started.state !== 'running') return;
    const view = (await rt.launch.overview(projectId)).environments.find((env) => env.id === started.environmentId)!;
    expect(view.database).not.toBeNull();
    expect(started.env?.DB_DATABASE).toBe(view.database!.name);
    expect(started.env?.ORQESTRIA_HOME).not.toBe(rt.config.home);
    expect(view.services.map((s) => [s.id, s.status])).toEqual([['serve', 'ready']]);
    expect(readFileSync(join(worktree.path, '.env'), 'utf8')).not.toContain('DB_DATABASE=database/database.sqlite');
    await rt.launch.release(started.environmentId);
  });

  it('does not save a detected recipe as the project’s', async () => {
    rt.projects.update(projectId, { settings: { testCommand: [NODE, '-e', '0'] } }, 't');
    mkdirSync(join(repo, '.claude'), { recursive: true });
    const port = await freePort();
    writeFileSync(join(repo, '.claude', 'launch.json'), JSON.stringify({ version: '0.0.1', configurations: [{ name: 'web', runtimeExecutable: NODE, runtimeArgs: ['server.mjs', '--port', String(port)], port }] }));
    await commit(repo, 'launch config');
    expect(rt.launch.hasRecipe(rt.projects.get(projectId))).toBe(true);
    const { item } = await runningTask('Detected');
    const started = await rt.launch.startForPreview(projectId, item.id, never());
    expect(started.state).toBe('running');
    if ('environmentId' in started && started.environmentId) await rt.launch.release(started.environmentId);
    expect(rt.projects.get(projectId).settings.launch).toBeUndefined();
  }, 30_000);
});

describe('LaunchService: what a task’s app gets', () => {
  /** A dev server that says which ORQESTRIA_HOME and env files it found, then serves. */
  const TELLING = `
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
console.log('home=' + process.env.ORQESTRIA_HOME);
console.log('local=' + (existsSync('.env.local') ? readFileSync('.env.local', 'utf8').trim() : 'none'));
console.log('dotenv=' + (existsSync('.env') ? 'yes' : 'no'));
createServer((req, res) => { res.end('ok'); }).listen(Number(process.env.PORT), '127.0.0.1');
`;

  it('starts an Orqestria of the task on a home of its own, whatever the recipe says', async () => {
    writeFileSync(join(repo, 'server.mjs'), TELLING);
    await commit(repo, 'telling server');
    setRecipe({ ...RECIPE, env: { ORQESTRIA_HOME: '/somewhere' } });
    const { item } = await finishedTask('Home of its own');
    const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
    await untilState(env.id, 'running');
    const log = rt.launch.log(env.id, 'serve');
    expect(log).toContain(`home=${join(dir, 'home', 'launch', projectId, item.id, 'orqestria-home')}`);
    expect(log).not.toContain('/somewhere');
    await rt.launch.stopEnvironment(env.id, 'gabor');
  });

  it('gives an app without a .env its .env.local, and asks for no .env', async () => {
    writeFileSync(join(repo, 'server.mjs'), TELLING);
    writeFileSync(join(repo, '.gitignore'), '.env\n.env*.local\nnode_modules/\n');
    await commit(repo, 'next-like app');
    rmSync(join(repo, '.env'));
    writeFileSync(join(repo, '.env.local'), 'SUPABASE_URL=https://example.supabase.co');
    const { item, worktree } = await finishedTask('Env local');
    const plan = await rt.launch.plan(projectId, taskTarget(item));
    expect(plan.blockers).toEqual([]);
    expect(plan.steps.map((s) => s.id)).toEqual(['env', 'env-files']);
    const env = await rt.launch.start(projectId, taskTarget(item), {}, 'gabor');
    await untilState(env.id, 'running');
    const log = rt.launch.log(env.id, 'serve');
    expect(log).toContain('local=SUPABASE_URL=https://example.supabase.co');
    expect(log).toContain('dotenv=no');
    expect(existsSync(join(worktree.path, '.env.local'))).toBe(true);
    await rt.launch.stopEnvironment(env.id, 'gabor');
  });
});
