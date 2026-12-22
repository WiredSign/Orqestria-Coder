import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { createHttpServer } from '../src/http.ts';
import { ScriptedBackend } from '../src/execution/backend.ts';
import { makeRuntime, scratchDir } from './helpers.ts';

it('requires owner authority, validates input, and serves the real recommendation with fixed team metadata', async () => {
  const dir = scratchDir();
  const script = vi.fn((_request: import('../src/execution/backend.ts').ExecutionRequest) => ({ answer: JSON.stringify({ repositorySlug: 'kanboard', reason: 'Kanboard matches a small PHP task board.', limitation: 'You own future feature development.' }) }));
  const runtime = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script }) });
  const decision = vi.spyOn(runtime.mcp, 'forDecision');
  // Browsing's remote failure uses the shipped snapshot, with no external request during this test.
  const search = vi.spyOn(runtime.repositoryDirectory, 'search').mockImplementation(async input => {
    const snapshot = await runtime.repositoryDirectory.bundled(input?.locale ?? 'en');
    return { ...snapshot, repositories: snapshot.repositories.slice(0, 10), pagination: { page: 1, perPage: 10, total: snapshot.repositories.length, lastPage: 7 } };
  });
  const server = createHttpServer(runtime, { token: 'foundation-owner-fixture' });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { Authorization: 'Bearer foundation-owner-fixture', 'Content-Type': 'application/json' };
    const post = (body: unknown, authenticated = true) => fetch(`${base}/api/catalog/repository-recommendation`, {
      method: 'POST', headers: authenticated ? headers : { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    expect((await fetch(`${base}/api/catalog/repository-foundations`)).status).toBe(401);
    expect((await post({ description: 'Task board', locale: 'hu' }, false)).status).toBe(401);
    expect(script).not.toHaveBeenCalled(); expect(runtime.agents.list()).toEqual([]);
    expect((await post({ description: 'Task board', locale: 'hu', repoUrl: 'https://evil.example' })).status).toBe(400);
    expect((await post({ description: '', locale: 'en' })).status).toBe(400);
    expect((await fetch(`${base}/api/catalog/repository-foundations?url=https://evil.example`, { headers })).status).toBe(400);
    expect((await fetch(`${base}/api/catalog/repository-foundations?page=0`, { headers })).status).toBe(400);
    const list = await fetch(`${base}/api/catalog/repository-foundations?locale=hu&q=PHP&category=web-starters&page=1&perPage=10`, { headers });
    expect(list.status).toBe(200);
    expect(search).toHaveBeenLastCalledWith({ locale: 'hu', query: 'PHP', category: 'web-starters', page: 1, perPage: 10 });
    expect(await list.json()).toMatchObject({ source: 'bundled', stale: true, pagination: { total: 65 } });
    const response = await post({ description: 'A small PHP task board', locale: 'en' });
    expect(response.status).toBe(200);
    const body = await response.json() as { repository: { slug: string }; preview: { agents: Array<{name: string}> } };
    expect(body.repository.slug).toBe('kanboard');
    expect(body.preview.agents.map(agent => agent.name)).toEqual(expect.arrayContaining(['Bram', 'Yara']));
    expect(script).toHaveBeenCalledTimes(3); expect(decision).toHaveBeenCalledTimes(3);
    expect(script.mock.calls.map(([request]) => request.agent.name)).toEqual(['Bram', 'Yara', 'Cortex']);
    expect(runtime.projects.list()).toEqual([]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    runtime.close();
    vi.restoreAllMocks();
    // Keep the isolated fixture database for inspection and recovery.
  }
});
