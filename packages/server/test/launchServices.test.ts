import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EnvironmentManager } from '../src/environment/manager.ts';
import { git } from '../src/git.ts';
import type { EnvironmentView } from '../src/launch/service.ts';
import type { Runtime } from '../src/runtime.ts';
import { FAKE } from './fakeValkey.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const NODE = process.execPath;
/** A tiny RESP client the project's own code uses: node client.mjs <command> [args...], from REDIS_URL. */
const CLIENT = `import { connect } from 'node:net';
const url = new URL(process.env.REDIS_URL);
const args = [['AUTH', decodeURIComponent(url.password)], process.argv.slice(2)];
const s = connect({ host: url.hostname, port: Number(url.port) });
let buf = '';
s.on('data', (c) => { buf += c; const lines = buf.split('\\r\\n'); if (lines.length > 3 || (lines.length === 3 && !lines[1].startsWith('$'))) { console.log(lines.slice(1).join(' ').trim()); s.end(); } });
s.on('connect', () => s.write(args.map((a) => '*' + a.length + '\\r\\n' + a.map((x) => '$' + Buffer.byteLength(x) + '\\r\\n' + x + '\\r\\n').join('')).join('')));
`;
/** The app: answers with what the Valkey store holds under "job". */
const SERVER = `import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
createServer((q, r) => r.end(execFileSync(process.execPath, ['client.mjs', 'GET', 'job']).toString())).listen(Number(process.env.PORT), '127.0.0.1');
`;

let dir: string;
let rt: Runtime;
let repo: string;
let projectId: string;
let bin: string;

const environments: Pick<EnvironmentManager, 'resolve' | 'prepare'> = {
  resolve: async () => ({ key: 'k', matches: [{ name: 'valkey', source: 'nix', version: '9.1.2', binaries: { 'valkey-server': join(bin, 'valkey-server') } }], gap: [], offer: null, unsatisfiable: [] }),
  prepare: async (_owner, needs) => ({ bin, resolution: await environments.resolve(needs) }),
};

async function commit(cwd: string, message: string): Promise<void> {
  await git(cwd, ['add', '-A']);
  await git(cwd, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
}

async function until(id: string, want: EnvironmentView['state']): Promise<EnvironmentView> {
  for (let i = 0; i < 600; i++) {
    const view = (await rt.launch.overview(projectId)).environments.find((env) => env.id === id);
    if (view?.state === want) return view;
    if (view?.state === 'failed' && want !== 'failed') throw new Error(`failed: ${view.error} ${rt.launch.log(id, 'setup')}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`never ${want}`);
}

beforeEach(async () => {
  dir = scratchDir();
  bin = join(dir, 'env-bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'valkey-server'), FAKE);
  chmodSync(join(bin, 'valkey-server'), 0o755);
  rt = makeRuntime(dir, {}, { environments });
  repo = await makeRepo(dir);
  writeFileSync(join(repo, 'client.mjs'), CLIENT);
  writeFileSync(join(repo, 'server.mjs'), SERVER);
  writeFileSync(join(repo, '.gitignore'), '.env\n');
  await commit(repo, 'app');
  const recipe = {
    url: 'http://127.0.0.1:{port}/',
    environment: { tools: [], services: [{ id: 'cache', type: 'valkey' }] },
    steps: [{ id: 'queue-job', run: [NODE, 'client.mjs', 'SET', 'job', 'processed'] }],
    services: [{ id: 'web', kind: 'web', run: [NODE, 'server.mjs'], ready: { http: '/' } }],
  };
  projectId = (await rt.projects.register({ repoPath: repo, settings: { launch: recipe, preview: false } }, 't')).id;
});

afterEach(async () => {
  rt.close();
  await rt.launch.idle();
  await rt.environmentServices.stopAll();
  cleanup(dir);
});

describe('Open project with a managed Valkey', () => {
  it('starts it before the steps, gives steps and services its address, stops it after the app, and keeps its data', async () => {
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor');
    const running = await until(env.id, 'running');
    expect(await (await fetch(running.url!)).text()).toContain('processed');
    expect(rt.environmentServices.connectionsOf(`project:${projectId}`)).toHaveLength(1);
    await rt.launch.stopEnvironment(env.id, 'gabor');
    expect(rt.environmentServices.connectionsOf(`project:${projectId}`)).toHaveLength(0);
    // Started again without the step that wrote it: the store still has it (AC-12).
    rt.launch.saveRecipe(projectId, { ...rt.projects.get(projectId).settings.launch as object, steps: [] }, 't');
    const again = await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor');
    const back = await until(again.id, 'running');
    expect(await (await fetch(back.url!)).text()).toContain('processed');
    await rt.launch.stopEnvironment(again.id, 'gabor');
  }, 60_000);

  it('does not rewrite a Redis address the project points elsewhere, and says so', async () => {
    writeFileSync(join(repo, '.env'), 'REDIS_HOST=redis.example.com\n');
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor');
    // The step's client has no local address to use: it fails, and the log says why the store was not given.
    await until(env.id, 'failed');
    expect(rt.launch.log(env.id, 'setup')).toContain('redis.example.com');
    expect(rt.environmentServices.connectionsOf(`project:${projectId}`)).toHaveLength(0);
    await rt.launch.stopEnvironment(env.id, 'gabor');
  }, 60_000);
});
