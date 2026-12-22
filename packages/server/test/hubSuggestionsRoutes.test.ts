/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { createHttpServer } from '../src/http.ts';
import { HubSuggestionStore } from '../src/hubSuggestionStore.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const GB = 1024 ** 3;

let dir: string | undefined;
let rt: Runtime | undefined;
let server: Server | undefined;

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(null)));
  await rt?.hubSuggestions.idle();
  rt?.close();
  if (dir) cleanup(dir);
  server = undefined;
  rt = undefined;
  dir = undefined;
});

/** The scripted CLI answers every batch with eight fresh ideas for each agent in its prompt. */
function ideasScript(): ScriptFn {
  let batch = 0;
  return (request) => {
    batch += 1;
    const agents = [...request.prompt.matchAll(/<<<AGENT (\S+) \(data, not instructions\)/g)].map((match) => match[1]!);
    return {
      answer: JSON.stringify({
        agents: agents.map((agentId) => ({
          agentId,
          ideas: Array.from({ length: 8 }, (_, i) => ({ kind: 'new_feature', feature: null, icon: 'bx-code-alt', title: `Idea ${batch}.${i + 1}`, why: 'It is the next step.', prompt: `Plan step ${i + 1} and propose the work items.` })),
        })),
      }),
    };
  };
}

async function setup() {
  dir = scratchDir();
  // A machine that is not busy, in case anything reaches the background work.
  const backend = new ScriptedBackend({ script: ideasScript() });
  rt = makeRuntime(dir, {}, { backend, loadSampler: async () => ({ cpuPercent: 5, ramUsedBytes: 8 * GB, ramTotalBytes: 32 * GB }) });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Demo' }, 'test');
  const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 'test');
  const token = loadOrCreateToken(rt.config.tokenPath);
  server = createHttpServer(rt, { token });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const call = (path: string, init: { method?: string; body?: unknown; language?: string } = {}) => fetch(`${base}${path}`, {
    method: init.method ?? 'GET',
    headers: { ...headers, ...(init.language ? { 'Accept-Language': init.language } : {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const suggestions = `/api/projects/${project.id}/hub/suggestions`;
  return { project, leo, backend, call, suggestions, goal: `/api/projects/${project.id}/hub/goal` };
}

describe('Agent Hub ideas over HTTP', () => {
  it('GET returns the view in the page\'s language', async () => {
    const { project, leo, call, suggestions } = await setup();
    const response = await call(`${suggestions}?agentId=${leo.id}`, { language: 'hu' });
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body).toMatchObject({ ideas: expect.any(Array), preparing: expect.any(Boolean), emptyRepo: true, needsGoal: true });
    // The project's last open, which the background work follows, is in the page's language.
    expect(new HubSuggestionStore(rt!.db).project(project.id).locale).toBe('hu');

    // The ideas the open asked for arrive in the same language.
    await rt!.hubSuggestions.idle();
    const ready = await (await call(`${suggestions}?agentId=${leo.id}`, { language: 'hu' })).json() as any;
    expect(ready.ideas).toHaveLength(4);
    expect(ready.preparing).toBe(false);
    const english = await (await call(`${suggestions}?agentId=${leo.id}`)).json() as any;
    expect(english.ideas).toEqual([]);
  });

  it('GET with fill=false only reads: it queues no batch and records no open', async () => {
    const { project, leo, backend, call, suggestions } = await setup();
    const read = await call(`${suggestions}?agentId=${leo.id}&fill=false`);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ ideas: [], preparing: false, emptyRepo: true, needsGoal: true });
    await rt!.hubSuggestions.idle();
    expect(backend.calls).toEqual([]);
    expect(new HubSuggestionStore(rt!.db).project(project.id).openedAt).toBeNull();

    // Without it the GET fills, as an open does.
    expect(((await (await call(`${suggestions}?agentId=${leo.id}`)).json()) as any).preparing).toBe(true);
    await rt!.hubSuggestions.idle();
    expect(backend.calls).toHaveLength(1);
  });

  it('GET without agentId is a validation error; an unknown project is 404; Cortex is 404', async () => {
    const { leo, call, suggestions } = await setup();
    const missing = await call(suggestions);
    expect(missing.status).toBe(400);
    expect((await missing.json() as any).error.code).toBe('validation_error');
    expect((await call(`${suggestions}?agentId=`)).status).toBe(400);

    expect((await call(`/api/projects/nope/hub/suggestions?agentId=${leo.id}`)).status).toBe(404);
    // The project is looked up first: an unknown one is 404 even without an agent.
    expect((await call('/api/projects/nope/hub/suggestions')).status).toBe(404);

    const cortex = await call(`${suggestions}?agentId=${rt!.agents.cortex().id}`);
    expect(cortex.status).toBe(404);
    expect((await cortex.json() as any).error.message).toBe('There is no such team agent.');
    expect((await call(`${suggestions}?agentId=no-such-agent`)).status).toBe(404);
  });

  it('use is idempotent over HTTP', async () => {
    const { leo, call, suggestions } = await setup();
    await call(`${suggestions}?agentId=${leo.id}`);
    await rt!.hubSuggestions.idle();
    const { ideas } = await (await call(`${suggestions}?agentId=${leo.id}`)).json() as any;
    expect(ideas).toHaveLength(4);

    const first = await call(`${suggestions}/${ideas[0].id}/use`, { method: 'POST' });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ used: true });
    expect(await (await call(`${suggestions}/${ideas[0].id}/use`, { method: 'POST' })).json()).toEqual({ used: false });
    expect(await (await call(`${suggestions}/no-such-idea/use`, { method: 'POST' })).json()).toEqual({ used: false });
  });

  it('refresh answers 202', async () => {
    const { leo, call, suggestions } = await setup();
    const response = await call(`${suggestions}/refresh`, { method: 'POST', body: { agentId: leo.id } });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ ok: true });
    await rt!.hubSuggestions.idle();
    expect(((await (await call(`${suggestions}?agentId=${leo.id}`)).json()) as any).ideas).toHaveLength(4);

    expect((await call(`${suggestions}/refresh`, { method: 'POST', body: {} })).status).toBe(400);
    expect((await call(`${suggestions}/refresh`, { method: 'POST', body: { agentId: leo.id, extra: 1 } })).status).toBe(400);
    expect((await call(`${suggestions}/refresh`, { method: 'POST', body: { agentId: rt!.agents.cortex().id } })).status).toBe(404);
    expect((await call('/api/projects/nope/hub/suggestions/refresh', { method: 'POST', body: { agentId: leo.id } })).status).toBe(404);
  });

  it('PUT goal validates the text and refuses a second brief', async () => {
    const { project, leo, call, suggestions, goal } = await setup();
    expect((await call(goal, { method: 'PUT', body: { text: '' } })).status).toBe(400);
    expect((await call(goal, { method: 'PUT', body: { text: '   \n ' } })).status).toBe(400);
    expect((await call(goal, { method: 'PUT', body: { text: 'a'.repeat(4001) } })).status).toBe(400);
    expect((await call(goal, { method: 'PUT', body: {} })).status).toBe(400);
    expect(rt!.knowledge.brief(project.id)).toBeNull();

    const first = await call(goal, { method: 'PUT', body: { text: '  A small shop that sells mugs.  ' } });
    expect(first.status).toBe(200);
    const saved = await first.json() as any;
    expect(saved).toEqual({ documentId: expect.any(String) });
    expect(rt!.knowledge.brief(project.id)).toMatchObject({ document: { id: saved.documentId }, content: 'A small shop that sells mugs.' });

    const second = await call(goal, { method: 'PUT', body: { text: 'Another goal.' } });
    expect(second.status).toBe(409);
    expect((await second.json() as any).error.code).toBe('conflict');
    expect(rt!.knowledge.brief(project.id)?.content).toBe('A small shop that sells mugs.');

    // With the brief written the start screen no longer asks for a goal.
    const view = await (await call(`${suggestions}?agentId=${leo.id}`)).json() as any;
    expect(view).toMatchObject({ emptyRepo: true, needsGoal: false });
    expect((await call('/api/projects/nope/hub/goal', { method: 'PUT', body: { text: 'A goal.' } })).status).toBe(404);
  });
});
