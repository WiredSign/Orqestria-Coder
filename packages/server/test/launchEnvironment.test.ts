import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { git } from '../src/git.ts';
import type { EnvironmentManager } from '../src/environment/manager.ts';
import type { EnvironmentRequirements } from '../src/environment/requirements.ts';
import type { Resolution } from '../src/environment/resolver.ts';
import type { EnvironmentView } from '../src/launch/service.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const NODE = process.execPath;
const SERVER = `import { createServer } from 'node:http';
createServer((q, r) => r.end('ok')).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('listening on http://localhost:' + process.env.PORT + '/'));
`;

let dir: string;
let rt: Runtime;
let repo: string;
let projectId: string;
let bin: string;
let state: 'gap' | 'ready' | 'impossible' | 'unverified';
let failNext: boolean;
const prepared: Array<{ owner: string; needs: EnvironmentRequirements; cwd: string }> = [];

/** A manager whose machine lacks `envtool` until it is prepared; preparing puts it in `bin`. */
const environments: Pick<EnvironmentManager, 'resolve' | 'prepare'> = {
  async resolve(needs): Promise<Resolution> {
    const want = needs.tools.map((tool) => ({ ...tool }));
    if (state === 'unverified') return { key: 'k', matches: [], gap: want, offer: null, unsatisfiable: want.map((need) => ({ need, reason: 'unverified' })) };
    if (state === 'impossible') return { key: 'k', matches: [], gap: want, offer: null, unsatisfiable: want.map((need) => ({ need, reason: 'not_found' })) };
    if (state === 'gap') return { key: 'k', matches: [], gap: want, offer: { source: 'nix', covers: want.map((n) => n.name), provider: 'ready', downloadBytes: 5 * 1024 * 1024, build: 'none' }, unsatisfiable: [] };
    return { key: 'k', matches: [{ name: 'envtool', source: 'nix', version: null, binaries: { envtool: join(bin, 'envtool') } }], gap: [], offer: null, unsatisfiable: [] };
  },
  async prepare(owner, needs, options) {
    prepared.push({ owner, needs, cwd: options.cwd });
    if (failNext) {
      failNext = false;
      throw new Error('the download failed');
    }
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'envtool'), '#!/bin/sh\necho prepared > envtool-ran\n');
    chmodSync(join(bin, 'envtool'), 0o755);
    state = 'ready';
    return { bin, resolution: await environments.resolve(needs) };
  },
};

async function commit(cwd: string, message: string): Promise<void> {
  await git(cwd, ['add', '-A']);
  await git(cwd, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
}

async function until(id: string, want: EnvironmentView['state']): Promise<EnvironmentView> {
  for (let i = 0; i < 600; i++) {
    const view = (await rt.launch.overview(projectId)).environments.find((env) => env.id === id);
    if (view?.state === want) return view;
    if (view?.state === 'failed' && want !== 'failed') throw new Error(`failed: ${view.error}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`never ${want}`);
}

beforeEach(async () => {
  dir = scratchDir();
  bin = join(dir, 'env-bin');
  state = 'gap';
  failNext = false;
  prepared.length = 0;
  rt = makeRuntime(dir, {}, { environments });
  repo = await makeRepo(dir);
  writeFileSync(join(repo, '.gitignore'), 'envtool-ran\n');
  writeFileSync(join(repo, 'server.mjs'), SERVER);
  await commit(repo, 'app');
  const recipe = {
    url: 'http://localhost:{port}',
    environment: { tools: [{ name: 'envtool' }] },
    steps: [{ id: 'probe', run: ['envtool'] }],
    services: [{ id: 'serve', label: 'Web server', kind: 'web', run: [NODE, 'server.mjs'], ready: { http: '/' } }],
  };
  projectId = (await rt.projects.register({ repoPath: repo, settings: { launch: recipe, preview: false } }, 't')).id;
});

afterEach(async () => {
  rt.close();
  await rt.launch.idle();
  cleanup(dir);
});

describe('Open project with a declared environment', () => {
  it('names the gap it will prepare instead of calling its programs missing', async () => {
    const plan = await rt.launch.plan(projectId, { kind: 'main' });
    const check = plan.checks.find((c) => c.id === 'environment');
    expect(check).toMatchObject({ ok: false });
    expect(check?.detail).toContain('envtool');
    expect(check?.detail).toContain('5 MB');
    expect(plan.checks.find((c) => c.id === 'programs')).toMatchObject({ ok: true });
    expect(plan.blockers).toEqual([]);
  });

  it('prepares the environment first, then runs the steps with its bin folder on PATH', async () => {
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor');
    await until(env.id, 'running');
    expect(prepared).toEqual([{ owner: `project:${projectId}`, needs: { tools: [{ name: 'envtool' }], services: [] }, cwd: repo }]);
    expect(existsSync(join(repo, 'envtool-ran'))).toBe(true);
  }, 60_000);

  it('fails as the environment, cannot be skipped, and prepares again on retry', async () => {
    failNext = true;
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor');
    await until(env.id, 'failed');
    expect(existsSync(join(repo, 'envtool-ran'))).toBe(false);
    expect(() => rt.launch.skip(env.id, 'gabor')).toThrow(expect.objectContaining({ code: 'conflict' }));
    rt.launch.retry(env.id, 'gabor');
    await until(env.id, 'running');
    expect(prepared).toHaveLength(2);
    expect(existsSync(join(repo, 'envtool-ran'))).toBe(true);
  }, 60_000);

  it('is ready once prepared, and blocks only what nothing can provide', async () => {
    state = 'ready';
    expect((await rt.launch.plan(projectId, { kind: 'main' })).checks.find((c) => c.id === 'environment')).toMatchObject({ ok: true });
    state = 'unverified';
    const waiting = await rt.launch.plan(projectId, { kind: 'main' });
    expect(waiting.checks.find((c) => c.id === 'environment')?.detail).toContain('System');
    expect(waiting.blockers).toHaveLength(1);
    state = 'impossible';
    const plan = await rt.launch.plan(projectId, { kind: 'main' });
    expect(plan.blockers.join(' ')).toContain('envtool');
    await expect(rt.launch.start(projectId, { kind: 'main' }, {}, 'gabor')).rejects.toMatchObject({ code: 'conflict' });
    expect(prepared).toEqual([]);
  });
});
