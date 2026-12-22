/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
/**
 * "Open project" over HTTP (http.ts): the launch routes validate their bodies, call the
 * LaunchService with the request's actor, and carry its answers and errors unchanged. The
 * service itself is covered by launchService.test.ts; here a real dev server starts in a real
 * worktree, so the status codes, the bodies and the event stream are the ones the UI gets.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { groupAlive } from '@orqestria/providers';
import { loadOrCreateToken } from '../src/auth.ts';
import { git } from '../src/git.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const NODE = process.execPath;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const SECRET = 'base64:do-not-show-this-key';

/** The project's dev server: listens on PORT and says where. */
const SERVER = `
import { createServer } from 'node:http';
const port = Number(process.env.PORT);
createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok ' + req.url); })
  .listen(port, '127.0.0.1', () => console.log('listening on http://localhost:' + port + '/'));
`;

const RECIPE = {
  url: 'http://localhost:{port}',
  services: [{ id: 'serve', label: 'Web server', kind: 'web', run: [NODE, 'server.mjs'], ready: { http: '/' } }],
};

let dir: string;
let rt: Runtime;
let server: Server;
let base: string;
let token: string;
let repo: string;
let projectId: string;

async function commit(cwd: string, message: string): Promise<void> {
  await git(cwd, ['add', '-A']);
  await git(cwd, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
}

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  token = loadOrCreateToken(rt.config.tokenPath);
  server = createHttpServer(rt, { token, allowedOrigins: ['http://localhost:5178'] });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  repo = await makeRepo(dir);
  writeFileSync(join(repo, '.gitignore'), '.env\nnode_modules/\ndatabase/database.sqlite\n');
  writeFileSync(join(repo, 'server.mjs'), SERVER);
  await commit(repo, 'app');
  writeFileSync(join(repo, '.env'), `APP_NAME=Shop\nAPP_KEY=${SECRET}\n`);
  projectId = (await rt.projects.register({ repoPath: repo, settings: { launch: RECIPE } }, 't')).id;
});

afterEach(async () => {
  const pids = rt.db.isOpen ? (rt.db.prepare('SELECT pgid FROM launch_processes').all() as Array<{ pgid: number }>).map((row) => row.pgid) : [];
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rt.close();
  await rt.launch.idle();
  await waitFor(() => pids.every((pid) => !groupAlive(pid)), 10_000);
  cleanup(dir);
});

async function waitFor(check: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await check()) return;
    await sleep(50);
  }
  expect(await check()).toBe(true);
}

const auth = (extra: Record<string, string> = {}) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extra });
const get = (path: string) => fetch(`${base}${path}`, { headers: auth() });
const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method, headers: auth(headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const post = (path: string, body?: unknown, headers: Record<string, string> = {}) => send('POST', path, body, headers);
const put = (path: string, body: unknown) => send('PUT', path, body);

const launchPath = (suffix = '') => `/api/projects/${projectId}/launch${suffix}`;
const envPath = (environmentId: string, suffix: string) => `/api/launch/environments/${environmentId}/${suffix}`;

async function environmentView(environmentId: string): Promise<any> {
  const overview = await (await get(launchPath())).json() as any;
  return overview.environments.find((env: { id: string }) => env.id === environmentId);
}

async function untilState(environmentId: string, state: string): Promise<any> {
  await waitFor(async () => (await environmentView(environmentId))?.state === state);
  return environmentView(environmentId);
}

/** A `done` task with its worktree, as the orchestrator leaves it. */
async function finishedTask(title: string) {
  const item = rt.workItems.create({ projectId, type: 'task', title }, 't');
  const worktree = await rt.worktrees.create(item.id, { actor: 't' });
  for (const to of ['ready', 'running', 'validating', 'done'] as const) rt.workItems.transition(item.id, to, { actor: 't' });
  return { item, worktree };
}

const setRecipe = (launch: Record<string, unknown>) => rt.projects.update(projectId, { settings: { ...rt.projects.get(projectId).settings, launch } }, 't');

describe('launch routes: access and validation', () => {
  it('hands the set-up to an agent task and names it in the overview', async () => {
    const started = await post(launchPath('/setup'));
    expect(started.status).toBe(200);
    const body = await started.json() as any;
    expect(body).toMatchObject({ existing: false, taskId: expect.any(String), conversationId: expect.any(String) });
    expect((await (await get(launchPath())).json() as any).setup).toEqual({ taskId: body.taskId, conversationId: body.conversationId, status: expect.any(String) });
    expect(await (await post(launchPath('/setup'))).json()).toMatchObject({ existing: true, taskId: body.taskId });
    expect((await fetch(`${base}${launchPath('/setup')}`, { method: 'POST' })).status).toBe(401);
    rt.chat.cancelTask(body.taskId, 't');
  });

  it('starts the program install, validates the names and answers the job', async () => {
    expect((await get('/api/launch/tools/install')).status).toBe(404);
    expect((await post('/api/launch/tools/install', { programs: ['rm -rf /'] })).status).toBe(400);
    expect((await post('/api/launch/tools/install', { programs: [] })).status).toBe(400);
    const started = await post('/api/launch/tools/install', { programs: ['composer'] });
    expect(started.status).toBe(200);
    expect(await started.json()).toMatchObject({ programs: ['composer'], tools: ['php'] });
    await waitFor(async () => (await (await get('/api/launch/tools/install')).json() as any).state === 'failed');
  });

  it('requires the token', async () => {
    const calls: Array<[string, string]> = [
      ['GET', launchPath()],
      ['POST', launchPath('/plan')],
      ['POST', launchPath('/start')],
      ['GET', launchPath('/recipe')],
      ['PUT', launchPath('/recipe')],
      ['POST', launchPath('/recipe/detect')],
      ['POST', envPath('x', 'retry')],
      ['POST', envPath('x', 'skip')],
      ['POST', envPath('x', 'stop')],
      ['POST', envPath('x', 'restart')],
      ['GET', envPath('x', 'log?tab=setup')],
      ['POST', envPath('x', 'send-back')],
      ['POST', '/api/launch/tools/install'],
      ['GET', '/api/launch/tools/install'],
    ];
    for (const [method, path] of calls) {
      const bare = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(method === 'GET' ? {} : { body: '{}' }) });
      expect(bare.status, `${method} ${path}`).toBe(401);
      const wrong = await fetch(`${base}${path}`, { method, headers: { Authorization: 'Bearer wrong', 'Content-Type': 'application/json' }, ...(method === 'GET' ? {} : { body: '{}' }) });
      expect(wrong.status, `${method} ${path} with a wrong token`).toBe(401);
    }
  });

  it('allows PUT from an allowed origin', async () => {
    const preflight = await fetch(`${base}${launchPath('/recipe')}`, { method: 'OPTIONS', headers: { Origin: 'http://localhost:5178' } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods')).toContain('PUT');
  });

  it('rejects an unknown target kind with validation_error', async () => {
    for (const path of [launchPath('/plan'), launchPath('/start')]) {
      for (const target of [{ kind: 'remote', name: 'Staging' }, { kind: 'task' }, { kind: 'main', workItemId: 'x' }, { kind: 'task', workItemId: '../etc' }, 'main', null]) {
        const res = await post(path, { target });
        expect(res.status, `${path} ${JSON.stringify(target)}`).toBe(400);
        const { error } = await res.json() as any;
        expect(error.code).toBe('validation_error');
        expect(error.details.issues.length).toBeGreaterThan(0);
      }
      expect((await post(path, {})).status).toBe(400);
    }
  });

  it('rejects unknown fields and malformed choices, commit messages and digests', async () => {
    const target = { kind: 'main' };
    const bad: Array<[string, Record<string, unknown>]> = [
      ['/plan', { target, extra: 1 }],
      ['/plan', { target, choices: { seed: 'yes' } }],
      ['/plan', { target, choices: [true] }],
      ['/start', { target, extra: 1 }],
      ['/start', { target, choices: { seed: 1 } }],
      ['/start', { target, commitMessage: '' }],
      ['/start', { target, commitMessage: 'x'.repeat(501) }],
      ['/start', { target, planDigest: 'abc' }],
      ['/start', { target, planDigest: 'g'.repeat(64) }],
    ];
    for (const [path, body] of bad) {
      const res = await post(launchPath(path), body);
      expect(res.status, `${path} ${JSON.stringify(body).slice(0, 80)}`).toBe(400);
      expect(((await res.json()) as any).error.code).toBe('validation_error');
    }
  });

  it('answers 404 for an unknown project or environment, in the same shape as the rest of the API', async () => {
    const project = await get('/api/projects/nope/launch');
    expect(project.status).toBe(404);
    expect(((await project.json()) as any).error.code).toBe('not_found');
    expect((await post('/api/projects/nope/launch/plan', { target: { kind: 'main' } })).status).toBe(404);
    expect((await put('/api/projects/nope/launch/recipe', RECIPE)).status).toBe(404);
    for (const [method, suffix] of [['POST', 'retry'], ['POST', 'skip'], ['POST', 'stop'], ['POST', 'restart'], ['GET', 'log?tab=setup'], ['POST', 'send-back']] as const) {
      const res = await send(method, envPath('nope', suffix));
      expect(res.status, suffix).toBe(404);
      expect(((await res.json()) as any).error).toMatchObject({ code: 'not_found', details: { environmentId: 'nope' } });
    }
  });
});

describe('launch routes: reading and planning', () => {
  it('serves the overview with the finished task, the main checkout and the recipe source', async () => {
    const { item } = await finishedTask('Health check');
    const res = await get(launchPath());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      targets: [
        { kind: 'task', workItemId: item.id, title: 'Health check', state: 'done', finishedAt: expect.any(String), environmentId: null },
        { kind: 'main', branch: 'main', environmentId: null },
      ],
      environments: [],
      recipe: { source: 'settings' },
      setup: null,
    });
  });

  it('plans a target with the digest, and takes the choices', async () => {
    setRecipe({ ...RECIPE, steps: [{ id: 'seed', run: [NODE, '-e', '0'] }] });
    const { item } = await finishedTask('Plan me');
    const target = { kind: 'task', workItemId: item.id };

    const res = await post(launchPath('/plan'), { target });
    expect(res.status).toBe(200);
    const plan = await res.json() as any;
    expect(plan).toMatchObject({ target, title: 'Plan me', recipeSource: 'settings', blockers: [], alreadyServing: false, digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(plan.steps.map((step: { id: string; on: boolean }) => [step.id, step.on])).toEqual([['env', true], ['seed', true]]);

    const chosen = await (await post(launchPath('/plan'), { target, choices: { seed: false } })).json() as any;
    expect(chosen.steps.map((step: { id: string; on: boolean }) => [step.id, step.on])).toEqual([['env', true], ['seed', false]]);
    expect(chosen.digest).not.toBe(plan.digest);
    expect(((await (await post(launchPath('/plan'), { target })).json()) as any).digest).toBe(plan.digest);
  });

  it('refuses to plan a task that is not finished with the service\'s conflict', async () => {
    const open = rt.workItems.create({ projectId, type: 'task', title: 'Still open' }, 't');
    await rt.worktrees.create(open.id, { actor: 't' });
    const res = await post(launchPath('/plan'), { target: { kind: 'task', workItemId: open.id } });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toMatchObject({ code: 'conflict', details: { workItemId: open.id } });
  });
});

describe('launch routes: starting and controlling an environment', () => {
  it('start returns 202 and the view, and the environment comes up', async () => {
    const { item } = await finishedTask('Start me');
    const res = await post(launchPath('/start'), { target: { kind: 'task', workItemId: item.id } }, { 'X-Orqestria-Actor': 'gabor' });
    expect(res.status).toBe(202);
    const view = await res.json() as any;
    expect(view).toMatchObject({ projectId, workItemId: item.id, mode: 'task', state: 'preparing', url: null, startedAt: expect.any(String) });

    const running = await untilState(view.id, 'running');
    expect(running.url).toBe(`http://localhost:${running.ports.app}`);
    expect(running.services).toEqual([{ id: 'serve', label: 'Web server', status: 'ready', pid: expect.any(Number), url: running.url }]);
    expect(await fetch(running.url)).toHaveProperty('ok', true);

    // The actor of the request is the actor of the state changes.
    const states = rt.events.readAfter({ projectId, limit: 5000 }).filter((event) => event.type === 'launch.state_changed');
    expect(states.map((event) => [event.payload.state, event.actor])).toEqual([['preparing', 'gabor'], ['running', 'gabor']]);
    expect(JSON.stringify(rt.events.readAfter({ projectId, limit: 5000 }))).not.toContain(SECRET);

    // The overview shows the environment under its target; a second start of a running one is a conflict.
    const overview = await (await get(launchPath())).json() as any;
    expect(overview.targets[0]).toMatchObject({ workItemId: item.id, environmentId: view.id });
    const again = await post(launchPath('/start'), { target: { kind: 'task', workItemId: item.id } });
    expect(again.status).toBe(409);
  });

  it('start refuses a plan that changed since it was shown, and takes the one that did not', async () => {
    const { item } = await finishedTask('Digest');
    const target = { kind: 'task', workItemId: item.id };
    const shown = await (await post(launchPath('/plan'), { target })).json() as any;

    expect((await put(launchPath('/recipe'), { ...RECIPE, steps: [{ id: 'seed', run: [NODE, '-e', '0'] }] })).status).toBe(200);
    const stale = await post(launchPath('/start'), { target, planDigest: shown.digest });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as any).error).toMatchObject({ code: 'conflict', message: 'The plan changed; review it again', details: { reason: 'plan_changed' } });
    expect(((await (await get(launchPath())).json()) as any).environments[0].state).toBe('stopped');

    const fresh = await (await post(launchPath('/plan'), { target })).json() as any;
    const started = await post(launchPath('/start'), { target, planDigest: fresh.digest, choices: {} });
    expect(started.status).toBe(202);
    await untilState(((await started.json()) as any).id, 'running');
  });

  it('log returns the setup tab text and the text of a service tab', async () => {
    const { item } = await finishedTask('Logs');
    const view = await (await post(launchPath('/start'), { target: { kind: 'task', workItemId: item.id } })).json() as any;
    await untilState(view.id, 'running');

    const setup = await get(envPath(view.id, 'log?tab=setup'));
    expect(setup.status).toBe(200);
    const { text } = await setup.json() as any;
    expect(text).toContain('.env');
    expect(text).not.toContain(SECRET);
    expect(((await (await get(envPath(view.id, 'log'))).json()) as any).text).toBe(text);
    expect(((await (await get(envPath(view.id, 'log?tab=serve'))).json()) as any).text).toContain('listening on');
    expect(await (await get(envPath(view.id, 'log?tab=nothing'))).json()).toEqual({ text: '' });
    expect((await get(envPath(view.id, 'log?tab=..%2Fsetup'))).status).toBe(400);
  });

  it('retry, skip, stop and restart drive a failing environment', async () => {
    setRecipe({
      ...RECIPE,
      steps: [{ id: 'flaky', run: [NODE, '-e', "console.error('flaky: marker missing'); process.exit(3)"] }],
    });
    const { item } = await finishedTask('Flaky setup');
    const view = await (await post(launchPath('/start'), { target: { kind: 'task', workItemId: item.id } })).json() as any;
    const failed = await untilState(view.id, 'failed');
    expect(failed).toMatchObject({ failedStep: 'flaky', sendBack: null });
    expect(failed.error).toMatch(/exit code 3/);
    expect(((await (await get(envPath(view.id, 'log?tab=setup'))).json()) as any).text).toContain('flaky: marker missing');

    // Not the task's own failure: nothing to send back.
    const noSendBack = await post(envPath(view.id, 'send-back'));
    expect(noSendBack.status).toBe(409);
    expect(((await noSendBack.json()) as any).error.code).toBe('conflict');

    const retried = await post(envPath(view.id, 'retry'));
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({ id: view.id, state: 'preparing', failedStep: null, error: null });
    await untilState(view.id, 'failed');

    const skipped = await post(envPath(view.id, 'skip'));
    expect(skipped.status).toBe(200);
    expect(((await skipped.json()) as any).state).toBe('preparing');
    const running = await untilState(view.id, 'running');
    expect(running.steps.map((step: { id: string; status: string }) => [step.id, step.status])).toEqual([['env', 'done'], ['flaky', 'skipped']]);

    // Retry and skip are for a failed environment only.
    expect((await post(envPath(view.id, 'retry'))).status).toBe(409);
    expect((await post(envPath(view.id, 'skip'))).status).toBe(409);

    // Restart starts the services again and runs no step: the skipped one stays skipped.
    const restarted = await post(envPath(view.id, 'restart'));
    expect(restarted.status).toBe(200);
    expect(((await restarted.json()) as any).state).toBe('preparing');
    const again = await untilState(view.id, 'running');
    expect(again.steps.map((step: { id: string; status: string }) => [step.id, step.status])).toEqual([['env', 'done'], ['flaky', 'skipped']]);

    const stopped = await post(envPath(view.id, 'stop'));
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toMatchObject({ id: view.id, state: 'stopped' });

    // A stopped environment has nothing to restart.
    const notRunning = await post(envPath(view.id, 'restart'));
    expect(notRunning.status).toBe(409);
    expect(((await notRunning.json()) as any).error.code).toBe('conflict');
  });

  it('send-back posts a failing migration of the task to the task', async () => {
    const { item, worktree } = await finishedTask('Add orders');
    mkdirSync(join(repo, 'database'), { recursive: true });
    const db = new DatabaseSync(join(repo, 'database', 'database.sqlite'));
    db.exec("CREATE TABLE customers (name TEXT); INSERT INTO customers VALUES ('Ada');");
    db.close();
    writeFileSync(join(repo, '.env'), `APP_NAME=Shop\nAPP_KEY=${SECRET}\nDB_CONNECTION=sqlite\nDB_DATABASE=database/database.sqlite\n`);
    setRecipe({
      ...RECIPE,
      database: { migrations: 'database/migrations' },
      steps: [{ id: 'migrate', run: [NODE, '-e', "console.error('SQLSTATE[42S01]: orders already exists'); process.exit(1)"], when: 'migrations' }],
    });
    mkdirSync(join(worktree.path, 'database', 'migrations'), { recursive: true });
    writeFileSync(join(worktree.path, 'database', 'migrations', '0001_orders.sql'), 'CREATE TABLE orders (id INTEGER);\n');
    await rt.worktrees.checkpoint(worktree.id, { actor: 't', message: 'Add the orders table' });

    const view = await (await post(launchPath('/start'), { target: { kind: 'task', workItemId: item.id } })).json() as any;
    const failed = await untilState(view.id, 'failed');
    expect(failed).toMatchObject({ failedStep: 'migrate', sendBack: 'note' });

    const res = await post(envPath(view.id, 'send-back'), undefined, { 'X-Orqestria-Actor': 'gabor' });
    expect(res.status).toBe(200);
    const sent = await res.json() as any;
    expect(sent.sentBack).toBe(false);
    expect(sent.message).toMatch(/added this log to the task as a comment/i);
    const [comment] = rt.conversation.comments(item.id);
    expect(comment).toMatchObject({ kind: 'comment', author: 'gabor' });
    expect(comment!.body).toContain('SQLSTATE[42S01]: orders already exists');
    expect(comment!.body).not.toContain(SECRET);
  });

  it('launch.progress reaches /api/events/stream for the project', async () => {
    const { item } = await finishedTask('Progress');
    const controller = new AbortController();
    const res = await fetch(`${base}/api/events/stream?projectId=${projectId}`, { headers: auth(), signal: controller.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readUntil = async (needle: string) => {
      while (!text.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
    };

    const view = await (await post(launchPath('/start'), { target: { kind: 'task', workItemId: item.id } })).json() as any;
    await readUntil('event: launch.progress');
    expect(text).toContain('event: launch.progress');
    const data = text.split('\n\n').find((chunk) => chunk.includes('event: launch.progress'))!.split('\n').find((line) => line.startsWith('data: '))!;
    const event = JSON.parse(data.slice('data: '.length)) as { type: string; projectId: string; payload: { environment: { id: string } } };
    expect(event).toMatchObject({ type: 'launch.progress', projectId, payload: { environment: { id: view.id } } });
    expect(text).not.toContain(SECRET);

    await untilState(view.id, 'running');
    controller.abort();
  });
});

describe('launch routes: the recipe', () => {
  it('reads the recipe, saves one and detects one', async () => {
    const first = await get(launchPath('/recipe'));
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ source: 'settings', editable: true, recipe: { url: RECIPE.url, services: [{ id: 'serve', run: [NODE, 'server.mjs'] }] } });

    const saved = await put(launchPath('/recipe'), { url: 'http://localhost:{port}', services: [{ id: 'web', run: [NODE, 'server.mjs'] }] }).then(async (res) => ({ status: res.status, body: await res.json() as any }));
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ url: 'http://localhost:{port}', steps: [], services: [{ id: 'web', run: [NODE, 'server.mjs'] }] });
    expect(rt.projects.get(projectId).settings.launch).toEqual(saved.body);
    expect(((await (await get(launchPath('/recipe'))).json()) as any).recipe.services[0].id).toBe('web');

    // Nothing in the folder says how to run it: no recipe. A launch configuration of the editor is detected.
    expect(await (await post(launchPath('/recipe/detect'))).json()).toEqual({ recipe: null });
    mkdirSync(join(repo, '.claude'));
    writeFileSync(join(repo, '.claude', 'launch.json'), JSON.stringify({ configurations: [{ name: 'web', runtimeExecutable: NODE, runtimeArgs: ['server.mjs'] }] }));
    await commit(repo, 'launch configuration');
    const detected = await post(launchPath('/recipe/detect'));
    expect(detected.status).toBe(200);
    expect(await detected.json()).toMatchObject({ recipe: { services: [{ id: 'web', run: [NODE, 'server.mjs'] }] } });
    // Detecting does not save.
    expect(((await (await get(launchPath('/recipe'))).json()) as any).recipe.services[0].run).toEqual([NODE, 'server.mjs']);
  });

  it('PUT recipe rejects a destructive command with validation_error and its issue', async () => {
    const before = rt.projects.get(projectId).settings.launch;
    const res = await put(launchPath('/recipe'), { services: [{ id: 'web', run: ['php', 'artisan', 'migrate:fresh'] }] });
    expect(res.status).toBe(400);
    const { error } = await res.json() as any;
    expect(error.code).toBe('validation_error');
    expect(error.message).toMatch(/migrate:fresh/);
    expect(error.details.issues).toEqual([{ path: 'services.0.run', message: expect.stringMatching(/migrate:fresh.*never runs that/) }]);
    expect(rt.projects.get(projectId).settings.launch).toEqual(before);

    // An unknown field and a body that is no recipe at all are refused the same way.
    for (const body of [{ ...RECIPE, shell: 'rm -rf /' }, [RECIPE], 'x']) {
      const bad = await put(launchPath('/recipe'), body);
      expect(bad.status, JSON.stringify(body)).toBe(400);
      expect(((await bad.json()) as any).error.code).toBe('validation_error');
    }
  });

  it('PUT recipe refuses an empty body with validation_error (Ruling 25)', async () => {
    const before = rt.projects.get(projectId).settings.launch;
    for (const res of [await put(launchPath('/recipe'), {}), await send('PUT', launchPath('/recipe'))]) {
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error.code).toBe('validation_error');
    }
    expect(rt.projects.get(projectId).settings.launch).toEqual(before);
  });

  it('reports a recipe a repo file is in charge of as read-only, and PUT is refused with a conflict (Ruling 25)', async () => {
    mkdirSync(join(repo, '.orqestria'));
    writeFileSync(join(repo, '.orqestria', 'launch.json'), JSON.stringify({ services: [{ id: 'repo-web', run: [NODE, 'server.mjs'] }] }));
    expect(await (await get(launchPath('/recipe'))).json()).toMatchObject({ source: 'repo', editable: false, recipe: { services: [{ id: 'repo-web' }] } });
    const before = rt.projects.get(projectId).settings.launch;
    const res = await put(launchPath('/recipe'), { services: [{ id: 'web', run: [NODE, 'server.mjs'] }] });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error).toMatchObject({ code: 'conflict', message: expect.stringContaining('.orqestria/launch.json') });
    expect(rt.projects.get(projectId).settings.launch).toEqual(before);
  });
});
