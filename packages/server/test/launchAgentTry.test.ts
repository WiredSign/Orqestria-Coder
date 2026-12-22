import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { LaunchTries, tryLaunchTool, tryView } from '../src/launch/agentTry.ts';
import { RECIPE_FORMAT_FOR_AGENTS } from '../src/launch/recipe.ts';
import type { PreviewStart } from '../src/launch/service.ts';

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  servers = [];
});

async function app(status: number): Promise<string> {
  const server = createServer((_req, res) => { res.statusCode = status; res.end('hi'); });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

function launch(answer: () => Promise<PreviewStart>) {
  const calls = { started: [] as string[], released: [] as string[] };
  return {
    calls,
    launch: {
      startForPreview: async (_projectId: string, workItemId: string) => { calls.started.push(workItemId); return answer(); },
      release: async (environmentId: string) => { calls.released.push(environmentId); },
    },
  };
}

async function settle(tries: LaunchTries, id: string) {
  for (let i = 0; i < 400 && tries.job(id)?.state === 'starting'; i++) await new Promise((r) => setTimeout(r, 5));
  return tries.job(id)!;
}

describe('LaunchTries', () => {
  it('exposes the runtime recipe contract before any app launch is needed', () => {
    expect(tryLaunchTool.description).toContain(RECIPE_FORMAT_FOR_AGENTS.join('\n'));
  });
  it('starts the task\'s own folder the way Open does, says that it answers, and gives the environment back', async () => {
    const url = await app(200);
    const l = launch(async () => ({ state: 'running', environmentId: 'e1', url, dbCopy: false, env: {} }));
    const tries = new LaunchTries({ launch: l.launch });
    const job = tries.start('p1', 'w1');
    expect(tries.start('p1', 'w1')).toBe(job);
    expect(await settle(tries, job.id)).toMatchObject({ state: 'answered', url, status: 200 });
    expect(l.calls.started).toEqual(['w1']);
    expect(l.calls.released).toEqual(['e1']);
  });

  it('hands the failure back with its report and log, and gives the environment back', async () => {
    const l = launch(async () => ({ state: 'failed', environmentId: 'e2', sendBack: true, report: 'Step npm-install failed: exit 1', log: 'npm ERR! missing script', failed: 'npm-install', exited: true }));
    const tries = new LaunchTries({ launch: l.launch });
    const done = await settle(tries, tries.start('p1', 'w2').id);
    expect(done).toMatchObject({ state: 'failed', failed: 'npm-install', report: 'Step npm-install failed: exit 1', log: 'npm ERR! missing script' });
    expect(l.calls.released).toEqual(['e2']);
  });

  it('says why nothing started', async () => {
    const l = launch(async () => ({ state: 'not_started', reason: 'No launch recipe.' }));
    const tries = new LaunchTries({ launch: l.launch });
    expect(await settle(tries, tries.start('p1', 'w3').id)).toMatchObject({ state: 'not_started', reason: 'No launch recipe.' });
    expect(l.calls.released).toEqual([]);
  });

  it('hands a program only the person can install or show back to them, instead of the agent working around it', async () => {
    const l = launch(async () => ({ state: 'not_started', reason: 'Orqestria cannot install these: StudioEditor.', programs: ['StudioEditor'] }));
    const tries = new LaunchTries({ launch: l.launch });
    const found = await settle(tries, tries.start('p1', 'w5').id);
    expect(found).toMatchObject({ state: 'not_started', programs: ['StudioEditor'] });
    const view = tryView(found) as { personStep?: string };
    expect(view.personStep).toContain('StudioEditor');
    expect(tryView({ id: 't', workItemId: 'w', state: 'not_started', reason: 'No launch recipe.' })).not.toHaveProperty('personStep');
  });

  it('a start that throws is a failure the agent can read, not a hang', async () => {
    const l = launch(async () => { throw new Error('boom'); });
    const tries = new LaunchTries({ launch: l.launch });
    expect(await settle(tries, tries.start('p1', 'w4').id)).toMatchObject({ state: 'not_started', reason: 'boom' });
  });

  it('a finished try can be started again; another task gets its own', async () => {
    const url = await app(200);
    const l = launch(async () => ({ state: 'running', environmentId: 'e5', url, dbCopy: false, env: {} }));
    const tries = new LaunchTries({ launch: l.launch });
    const first = await settle(tries, tries.start('p1', 'w5').id);
    const again = tries.start('p1', 'w5');
    expect(again.id).not.toBe(first.id);
    expect(tries.start('p1', 'w6').id).not.toBe(again.id);
  });

  it('a status call waits for the try to settle, up to its limit', async () => {
    let finish!: (value: PreviewStart) => void;
    const l = launch(() => new Promise<PreviewStart>((resolve) => { finish = resolve; }));
    const tries = new LaunchTries({ launch: l.launch });
    const job = tries.start('p1', 'w7');
    expect(await tries.settled(job.id, 50)).toMatchObject({ state: 'starting' });
    setTimeout(() => finish({ state: 'not_started', reason: 'stopped' }), 20);
    expect(await tries.settled(job.id, 2000)).toMatchObject({ state: 'not_started', reason: 'stopped' });
    expect(await tries.settled('unknown', 10)).toBeNull();
  });

  it('gives back only its own start, and stops when the run that asked for it ends', async () => {
    const released: Array<[string, string | undefined]> = [];
    let seenSignal: AbortSignal | null = null;
    const tries = new LaunchTries({ launch: {
      startForPreview: (_p, _w, signal) => {
        seenSignal = signal;
        return new Promise<PreviewStart>((resolve) => signal.addEventListener('abort', () => resolve({ state: 'not_started', reason: 'stopped', environmentId: 'e8', token: 'mine' }), { once: true }));
      },
      release: async (environmentId, token) => { released.push([environmentId, token]); },
    } });
    const job = tries.start('p1', 'w8');
    await new Promise((r) => setTimeout(r, 10));
    tries.cancel('other-task');
    expect(seenSignal!.aborted).toBe(false);
    tries.cancel('w8');
    expect(await tries.settled(job.id, 2000)).toMatchObject({ state: 'not_started', reason: 'stopped' });
    expect(released).toEqual([['e8', 'mine']]);
  });

  it('runs in a copy of the folder and removes the copy afterwards', async () => {
    const calls: string[] = [];
    const tries = new LaunchTries({
      launch: {
        startForPreview: async (_p, _w, _s, options) => { calls.push(`start:${options?.cwd}`); return { state: 'not_started', reason: 'none' }; },
        release: async () => undefined,
      },
      snapshot: async () => { calls.push('copy'); return { cwd: '/copies/one', dispose: async () => { calls.push('dispose'); } }; },
    });
    await tries.settled(tries.start('p1', 'w9').id, 2000);
    expect(calls).toEqual(['copy', 'start:/copies/one', 'dispose']);
  });
});

