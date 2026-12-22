import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError, OrqestriaClient } from '../src/client/api';
import type { EnvironmentView, LaunchOverview, LaunchTargetRef, Recipe } from '../src/client/api';

interface Call { method: string; url: string; headers: Record<string, string>; body: unknown }

const original = globalThis.fetch;
let calls: Call[];
let answer: { status?: number; body: unknown };

beforeEach(() => {
  calls = [];
  answer = { body: {} };
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ method: init.method!, url, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(init.body as string) : undefined });
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = original;
});

const client = () => new OrqestriaClient({ token: 'tok' });
const task: LaunchTargetRef = { kind: 'task', workItemId: 'w 1' };
const view = (over: Partial<EnvironmentView> = {}): EnvironmentView => ({
  id: 'e1', projectId: 'p1', workItemId: 'w1', mode: 'task', state: 'preparing', url: null, ports: {}, steps: [], services: [],
  failedStep: null, error: null, sendBack: null, skippable: false, handedTo: null, database: null, startedAt: null, ...over,
});

describe('Open project client calls', () => {
  it('hands the set-up to an agent task', async () => {
    answer = { body: { taskId: 't1', conversationId: 'c1', existing: false } };
    await expect(client().launchSetup('p/1')).resolves.toEqual({ taskId: 't1', conversationId: 'c1', existing: false });
    expect(calls.at(-1)).toMatchObject({ method: 'POST', url: '/api/projects/p%2F1/launch/setup' });
  });

  it('reads the overview of a project', async () => {
    const overview: LaunchOverview = {
      targets: [{ kind: 'main', branch: 'main', environmentId: null }],
      environments: [view()],
      recipe: { source: 'detected' },
      setup: null,
    };
    answer = { body: overview };

    await expect(client().launchOverview('p/1')).resolves.toEqual(overview);

    expect(calls).toEqual([expect.objectContaining({ method: 'GET', url: '/api/projects/p%2F1/launch' })]);
    expect(calls[0]!.headers.Authorization).toBe('Bearer tok');
  });

  it('asks for a plan with the target, and with the choices only when there are some', async () => {
    answer = { body: { digest: 'a'.repeat(64) } };

    const plan = await client().launchPlan('p1', task);
    await client().launchPlan('p1', { kind: 'main' }, { 'db-copy': true });

    expect(plan.digest).toBe('a'.repeat(64));
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['POST', '/api/projects/p1/launch/plan', { target: task }],
      ['POST', '/api/projects/p1/launch/plan', { target: { kind: 'main' }, choices: { 'db-copy': true } }],
    ]);
  });

  it('starts an environment and sends the commit message and the digest of the plan that was shown', async () => {
    answer = { status: 202, body: view() };

    const started = await client().launchStart('p1', task, { 'db-copy': false }, 'Save my work', 'b'.repeat(64));
    await client().launchStart('p1', task, {});

    expect(started.state).toBe('preparing');
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['POST', '/api/projects/p1/launch/start', { target: task, choices: { 'db-copy': false }, commitMessage: 'Save my work', planDigest: 'b'.repeat(64) }],
      ['POST', '/api/projects/p1/launch/start', { target: task, choices: {} }],
    ]);
  });

  it('retries, skips, stops and restarts an environment', async () => {
    answer = { body: view({ state: 'running' }) };
    const api = client();

    await api.launchRetry('e/1');
    await api.launchSkip('e/1');
    await api.launchStop('e/1');
    await api.launchRestart('e/1');

    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['POST', '/api/launch/environments/e%2F1/retry'],
      ['POST', '/api/launch/environments/e%2F1/skip'],
      ['POST', '/api/launch/environments/e%2F1/stop'],
      ['POST', '/api/launch/environments/e%2F1/restart'],
    ]);
  });

  it('reads one log tab', async () => {
    answer = { body: { text: 'line 1\nline 2' } };

    await expect(client().launchLog('e1', 'web & queue')).resolves.toEqual({ text: 'line 1\nline 2' });

    expect(calls).toEqual([expect.objectContaining({ method: 'GET', url: '/api/launch/environments/e1/log?tab=web%20%26%20queue' })]);
  });

  it('sends the log back to the task', async () => {
    answer = { body: { sentBack: true, message: 'Sent back' } };

    await expect(client().launchSendBack('e1')).resolves.toEqual({ sentBack: true, message: 'Sent back' });

    expect(calls).toEqual([expect.objectContaining({ method: 'POST', url: '/api/launch/environments/e1/send-back' })]);
  });

  it('reads, saves (PUT) and detects the recipe', async () => {
    const recipe: Recipe = { env: {}, steps: [{ id: 'install', run: ['npm', 'ci'] }], services: [], targets: [] };
    const api = client();

    answer = { body: { recipe, source: 'repo', editable: true } };
    await expect(api.launchRecipe('p1')).resolves.toEqual({ recipe, source: 'repo', editable: true });
    answer = { body: recipe };
    await expect(api.saveLaunchRecipe('p1', recipe)).resolves.toEqual(recipe);
    answer = { body: { recipe: null } };
    await expect(api.detectLaunchRecipe('p1')).resolves.toEqual({ recipe: null });

    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['GET', '/api/projects/p1/launch/recipe', undefined],
      ['PUT', '/api/projects/p1/launch/recipe', recipe],
      ['POST', '/api/projects/p1/launch/recipe/detect', {}],
    ]);
  });

  it('keeps the status and the message of a refused request, as the dialog needs for a changed plan', async () => {
    answer = { status: 409, body: { error: { code: 'conflict', message: 'The plan changed' } } };

    const error = await client().launchStart('p1', task, {}, undefined, 'c'.repeat(64)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, code: 'conflict', message: 'The plan changed' });
  });
});
