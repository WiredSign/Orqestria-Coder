import { ScriptedBackend } from '../src/execution/backend.ts';
import { afterEach, expect, it, vi } from 'vitest';
import { createHttpServer } from '../src/http.ts';
import { loadOrCreateToken } from '../src/auth.ts';
import type { Runtime } from '../src/runtime.ts';
import { makeRuntime, makeRepo, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => { for (const runtime of runtimes.splice(0)) runtime.close(); });
it('persists off across restart and gates the authenticated API without hiding reads', async () => {
  const dir = scratchDir();
  let rt = makeRuntime(dir); runtimes.push(rt);
  expect(rt.power.state().enabled).toBe(true);
  await rt.power.set(false);
  expect(rt.settings.get('runtime.enabled')).toBe(false);
  rt.close(); runtimes.pop();
  rt = makeRuntime(dir); runtimes.push(rt);
  expect(rt.power.state().enabled).toBe(false);
  rt.orchestrator.recover();
  rt.chat.recover();
  await rt.chat.idle();
  await rt.power.set(false);
  const token = loadOrCreateToken(rt.config.tokenPath);
  const server = createHttpServer(rt, { token });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  try {
    expect((await fetch(`${base}/api/power`)).status).toBe(401);
    expect(await (await fetch(`${base}/api/power`, { headers })).json()).toEqual({ enabled: false });
    expect((await fetch(`${base}/api/projects`, { headers })).status).toBe(200);
    expect((await fetch(`${base}/api/projects`, { method: 'POST', headers, body: '{}' })).status).toBe(409);
    // Owner appliance controls (remote pairing/revocation, licence entry, power) remain operable while automation is off.
    expect((await fetch(`${base}/api/remote`, { method: 'PUT', headers, body: '{"deviceName":"studio-mac"}' })).status).toBe(200);
    expect((await fetch(`${base}/api/remote/disconnect`, { method: 'POST', headers, body: '{}' })).status).toBe(200);
    expect((await fetch(`${base}/api/licence`, { method: 'POST', headers, body: '{}' })).status).toBe(400);
    // Looking for a newer Orqestria starts no work; refusing it made the app say orqestria.com is unreachable.
    expect((await fetch(`${base}/api/updates/check`, { method: 'POST', headers, body: '{}' })).status).toBe(200);
    expect((await fetch(`${base}/api/power`, { method: 'PUT', headers, body: '{"enabled":"yes"}' })).status).toBe(400);
    const on = await fetch(`${base}/api/power`, { method: 'PUT', headers, body: '{"enabled":true}' });
    expect(on.status).toBe(200); expect(await on.json()).toEqual({ enabled: true });
    expect((await fetch(`${base}/api/settings`, { method: 'PATCH', headers, body: '{"runtime.enabled":false}' })).status).toBe(400);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  // Deliberately retain fixture data: no database deletion is authorized by this test.
});

it('pauses active Board runs, aborts their agent and refuses resume until enabled', async () => {
  const dir = scratchDir();
  const backend = new ScriptedBackend({ script: async request => {
    await new Promise<void>(resolve => { if (request.signal.aborted) resolve(); else request.signal.addEventListener('abort', () => resolve(), { once: true }); });
    return { answer: 'Interrupted fixture' };
  } });
  const rt = makeRuntime(dir, {}, { backend }); runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
  rt.agents.create({ name: 'Engineer', role: 'Engineer', provider: 'codex', preferredModel: null, fallbackModels: [] }, 'test');
  rt.agents.create({ name: 'Reviewer', role: 'Software architect', provider: 'claude-code', preferredModel: null, fallbackModels: [] }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Power fixture', acceptance: ['Stopped work stays available'] }, 'test');
  await rt.orchestrator.start(item.id, 'test');
  await vi.waitFor(() => expect(backend.calls.length).toBeGreaterThan(0), { timeout: 10000 });
  await rt.power.set(false);
  expect(rt.orchestrator.latestRun(item.id)?.state).toBe('paused');
  expect(rt.workItems.get(item.id).state).toBe('paused');
  expect(() => rt.orchestrator.resume(item.id, 'test')).toThrow();
  const calls = backend.calls.length;
  await rt.power.set(true);
  expect(rt.orchestrator.latestRun(item.id)?.state).toBe('paused');
  expect(backend.calls).toHaveLength(calls);
}, 20000);
