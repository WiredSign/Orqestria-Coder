import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { createHttpServer } from '../src/http.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

it('separates owner key storage from run-token tools and never persists credentials in events or idempotency', async () => {
  const dir = scratchDir();
  const provider = vi.fn(async () => new Response(JSON.stringify({ name: 'models/gemini-3.8-flash-tts' })));
  const rt = makeRuntime(dir, { dbPath: ':memory:' }, { mediaFetch: provider });
  const token = 'owner-test-token';
  const server = createHttpServer(rt, { token });
  try {
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Media' }, 'test');
    const run = rt.mediaAccess.mint({ projectId: project.id, agentId: 'test', cwd: project.repoPath, owner: { type: 'work_item', id: item.id }, readOnly: false, mode: 'workspace_write' });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = (value: string) => ({ Authorization: `Bearer ${value}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'private-key-save' });
    const key = 'test-private-gemini-key-12345';
    const path = `${base}/api/projects/${project.id}/media/gemini`;
    expect((await fetch(path, { method: 'PUT', headers: headers(run.token), body: JSON.stringify({ apiKey: key }) })).status).toBe(401);
    expect(provider).not.toHaveBeenCalled();
    const saved = await fetch(path, { method: 'PUT', headers: headers(token), body: JSON.stringify({ apiKey: key }) });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ gemini: { configured: true } });
    expect(rt.db.prepare('SELECT * FROM http_idempotency').all()).toHaveLength(0);
    expect(JSON.stringify(rt.db.prepare('SELECT * FROM events').all())).not.toContain(key);
    const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'media_request_connection', arguments: { provider: 'flow' } } };
    expect((await fetch(`${base}/api/mcp/media`, { method: 'POST', headers: headers(token), body: JSON.stringify(rpc) })).status).toBe(401);
    const requested = await fetch(`${base}/api/mcp/media`, { method: 'POST', headers: headers(run.token), body: JSON.stringify(rpc) });
    expect(requested.status).toBe(200);
    const requests = await fetch(`${base}/api/projects/${project.id}/media/requests?ownerType=work_item&ownerId=${item.id}`, { headers: headers(token) });
    expect(await requests.json()).toMatchObject({ requests: [{ provider: 'flow', configured: false }] });
    const missing = await fetch(`${base}/api/projects/${project.id}/media/requests?ownerType=work_item&ownerId=another-owner`, { headers: headers(token) });
    expect(missing.status).toBe(404);
    run.release();
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rt.close();
  }
});
