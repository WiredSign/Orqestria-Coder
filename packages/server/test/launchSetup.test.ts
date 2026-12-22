import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { m } from '@orqestria/i18n';
import { DomainError } from '../src/errors.ts';
import type { EnvironmentManager } from '../src/environment/manager.ts';
import { git } from '../src/git.ts';
import type { EnvironmentView } from '../src/launch/service.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const NODE = process.execPath;
let dir: string;
let rt: Runtime;
let projectId: string;
let repo: string;
/** What preparing the declared environment throws, or null when it works. */
let prepareFails: Error | null = null;
const environments: Pick<EnvironmentManager, 'resolve' | 'prepare'> = {
  resolve: async (needs) => ({ key: 'k', matches: [], gap: needs.tools, offer: { source: 'nix', covers: needs.tools.map((t) => t.name), provider: 'ready', downloadBytes: 1, build: 'none' }, unsatisfiable: [] }),
  prepare: async () => {
    if (prepareFails) throw prepareFails;
    return { bin: join(dir, 'bin'), resolution: { key: 'k', matches: [], gap: [], offer: null, unsatisfiable: [] } };
  },
};

async function commit(cwd: string, message: string): Promise<void> {
  await git(cwd, ['add', '-A']);
  await git(cwd, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
}

async function settled(id: string): Promise<EnvironmentView> {
  for (let i = 0; i < 400; i++) {
    const view = (await rt.launch.overview(projectId)).environments.find((env) => env.id === id)!;
    if (view.state === 'failed' || view.state === 'running') return view;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('never settled');
}

beforeEach(async () => {
  dir = scratchDir();
  // Nothing answers agents here: the tasks wait at their first step.
  prepareFails = null;
  rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { environments });
  vi.spyOn(rt.mcp, 'forDecision').mockResolvedValue({ disable: [] });
  repo = await makeRepo(dir);
  writeFileSync(join(repo, 'README.md'), 'docs only\n');
  await commit(repo, 'docs');
  projectId = (await rt.projects.register({ repoPath: repo }, 'test')).id;
});

afterEach(async () => {
  await rt.launch.idle();
  rt.chat.stop();
  await rt.chat.idle();
  rt.close();
  cleanup(dir);
});

describe('Open project hands the set-up to an agent', () => {
  it('a project without a recipe gets one task that makes it openable, which the overview names', async () => {
    expect((await rt.launch.overview(projectId)).setup).toBeNull();
    const started = rt.launch.startSetup(projectId, 'person');
    expect(started.existing).toBe(false);
    expect((await rt.launch.overview(projectId)).setup).toMatchObject({ taskId: started.taskId, conversationId: started.conversationId });
    expect(rt.launch.startSetup(projectId, 'person')).toMatchObject({ existing: true, taskId: started.taskId });
  });

  it('a recipe that cannot be read is handed over with the reason it cannot', async () => {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(repo, '.orqestria'), { recursive: true });
    writeFileSync(join(repo, '.orqestria', 'launch.json'), '{"services": [{"id": "Bad Id", "run": []}]}');
    const reason = (await rt.launch.overview(projectId)).recipeError!;
    expect(reason).toBeTruthy();
    const started = rt.launch.startSetup(projectId, 'person');
    expect(rt.chat.messages(started.conversationId)[0]!.content).toContain(reason);
  });

  it('a main start that fails in the recipe\'s own command goes to that task by itself, once', async () => {
    rt.launch.saveRecipe(projectId, { steps: [{ id: 'build', run: [NODE, '-e', "console.error('missing script: build'); process.exit(3)"] }], services: [{ id: 'web', kind: 'web', run: [NODE, '-e', 'setInterval(()=>{},1000)'] }] }, 'test');
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'person');
    const failed = await settled(env.id);
    expect(failed.state).toBe('failed');
    const setup = (await rt.launch.overview(projectId)).setup!;
    expect(failed.handedTo).toEqual({ taskId: setup.taskId, conversationId: setup.conversationId });
    const opening = rt.chat.messages(setup.conversationId)[0]!.content;
    expect(opening).toContain('missing script: build');
    // Failing again goes to the same task: no second one.
    rt.launch.retry(env.id, 'person');
    expect((await settled(env.id)).handedTo).toEqual({ taskId: setup.taskId, conversationId: setup.conversationId });
    expect(rt.db.prepare("SELECT COUNT(*) AS n FROM chat_tasks WHERE json_extract(settings, '$.launchSetup') = 1").get()).toEqual({ n: 1 });
  });

  it('a failure that is the person\'s or the machine\'s to settle (a declined approval) is not handed over', async () => {
    prepareFails = new DomainError('conflict', m.srv_setup_environment_declined());
    rt.launch.saveRecipe(projectId, { environment: { tools: [{ name: 'envtool' }] }, services: [{ id: 'web', kind: 'web', run: [NODE, '-e', 'setInterval(()=>{},1000)'] }] }, 'test');
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'person');
    const failed = await settled(env.id);
    expect(failed.state).toBe('failed');
    expect(failed.handedTo).toBeNull();
    expect((await rt.launch.overview(projectId)).setup).toBeNull();
  });

  it('an environment the recipe asks for that nothing can provide is the agent\'s to fix', async () => {
    prepareFails = new DomainError('validation_error', m.srv_setup_environment_unsatisfiable({ tools: 'envtool' }));
    rt.launch.saveRecipe(projectId, { environment: { tools: [{ name: 'envtool' }] }, services: [{ id: 'web', kind: 'web', run: [NODE, '-e', 'setInterval(()=>{},1000)'] }] }, 'test');
    const env = await rt.launch.start(projectId, { kind: 'main' }, {}, 'person');
    const failed = await settled(env.id);
    expect(failed.handedTo).not.toBeNull();
  });
});
