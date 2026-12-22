import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildBuiltinCatalog } from '../src/catalog/curated.ts';
import { loadOrCreateToken } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';
let dir: string, rt: Runtime, server: Server, base: string, token: string;
const version = buildBuiltinCatalog().find(({ bundle }) => bundle.package.id === 'orqestria-workflow-small')!.bundle.package.version;
const request = { packages: [{ id: 'orqestria-workflow-small', version }] };
async function start(catalogStatusTestOrigins?: string[]) {
  server = createHttpServer(rt, { token, allowedOrigins: ['http://localhost:5178'], catalogStatusTestOrigins });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function close() { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
beforeEach(async () => { dir = scratchDir(); rt = makeRuntime(dir); token = loadOrCreateToken(rt.config.tokenPath); await start(); });
afterEach(async () => { await close(); rt.close(); cleanup(dir); });
const post = (body: unknown = request, origin: string | null = 'https://orqestria.com', path = '/catalog/status') => fetch(`${base}${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body),
});

describe('read-only public catalog bridge', () => {
  it('returns only requested public identities and status counts without the token or private records', async () => {
    const original = rt.workflows.get('small');
    rt.workflows.save('small', { ...original, name: 'Secret internal workflow name' }, original.version, 'test');
    rt.catalog.createTeam({ name: 'Confidential named group', description: 'Internal customer', agentIds: [] });
    const response = await post({ packages: [...request.packages, { id: 'confidential-named-group', version: '1.0.0' }] });
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://orqestria.com');
    expect(response.headers.get('access-control-allow-credentials')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json();
    expect(body).toEqual({ protocol: 1, states: [{ ...request.packages[0], state: 'installed', installed: 1, total: 1, attention: 0 }], app: { project: null, computer: expect.any(String) } });
    expect(JSON.stringify(body)).not.toContain(token);
    expect(JSON.stringify(body)).not.toContain('Secret');
    expect(JSON.stringify(body)).not.toContain(rt.config.home);
  });

  it('names the project open in the app and this computer, and only the signed-in app can say which project is open', async () => {
    await close(); rt.close();
    process.env.ORQESTRIA_HOST_COMPUTER_NAME = 'Test MacBook Pro';
    rt = makeRuntime(dir); await start();
    const app = async () => ((await (await post()).json()) as { app: { project: string | null; computer: string | null } }).app;
    expect(await app()).toEqual({ project: null, computer: 'Test MacBook Pro' });
    const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'Webshop' }, 't');
    const open = (headers: Record<string, string>) => fetch(`${base}/api/projects/${project.id}/opened`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' });
    expect((await open({ Origin: 'https://orqestria.com' })).status).toBe(403);
    expect(await app()).toEqual({ project: null, computer: 'Test MacBook Pro' });
    expect((await open({ Authorization: `Bearer ${token}` })).status).toBe(200);
    expect(await app()).toEqual({ project: 'Webshop', computer: 'Test MacBook Pro' });
    await rt.projects.archive(project.id, 't');
    expect((await app()).project).toBeNull();
  });

  it('requires exact website Origin and rejects all originless, lookalike and generally allowed UI origins', async () => {
    for (const origin of [null, 'null', 'https://evil.example', 'https://orqestria.com.evil.example', 'http://orqestria.com', 'https://www.orqestria.com', 'https://orqestria.com/', 'http://localhost:5178']) {
      const response = await post(request, origin);
      expect(response.status, String(origin)).toBe(403);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  it('allows narrow private-network preflight only for status POST and Content-Type', async () => {
    const preflight = (path: string, method = 'POST', headers = 'content-type', origin = 'https://orqestria.com') => fetch(`${base}${path}`, {
      method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': headers, 'Access-Control-Request-Private-Network': 'true' },
    });
    const allowed = await preflight('/catalog/status');
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('access-control-allow-private-network')).toBe('true');
    expect(allowed.headers.get('access-control-allow-methods')).toBe('POST');
    expect(allowed.headers.get('access-control-allow-headers')).toBe('Content-Type');
    for (const response of [await preflight('/catalog/status', 'DELETE'), await preflight('/catalog/status', 'POST', 'authorization'), await preflight('/catalog/status', 'POST', 'content-type', 'https://evil.example'), await preflight('/api/catalog/install')]) {
      expect(response.status).toBe(403);
      expect(response.headers.get('access-control-allow-private-network')).toBeNull();
    }
  });

  it('keeps all authenticated API and mutation boundaries intact', async () => {
    expect((await post(request, null, '/api/catalog/status')).status).toBe(401);
    expect((await post(request, 'https://orqestria.com', '/api/catalog/status')).status).toBe(403);
    expect((await post({ previewId: 'anything', confirm: true }, 'https://orqestria.com', '/api/catalog/install')).status).toBe(403);
    expect((await fetch(`${base}/catalog/status`, { headers: { Origin: 'https://orqestria.com' } })).status).toBe(404);
    const authenticated = await fetch(`${base}/api/catalog/status`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(request) });
    expect(authenticated.status).toBe(200);
    const rebound = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, path: '/catalog/status', method: 'POST', headers: { Host: 'evil.example', Origin: 'https://orqestria.com', 'Content-Type': 'application/json' } }, (response) => { response.resume(); resolve(response.statusCode ?? 0); });
      req.on('error', reject); req.end(JSON.stringify(request));
    });
    expect(rebound).toBe(403);
    expect(rt.catalog.library().installations).toEqual([]);
  });

  it('validates the bounded JSON request without accepting extra fields, bad versions or excessive entries', async () => {
    for (const body of [{ packages: Array.from({ length: 501 }, () => request.packages[0]) }, { packages: [{ id: 'orqestria-workflow-small', version: 'latest' }] }, { ...request, token: 'unexpected' }, { packages: [{ ...request.packages[0], localId: 'private' }] }])
      expect((await post(body)).status).toBe(400);
    const wrongType = await fetch(`${base}/catalog/status`, { method: 'POST', headers: { Origin: 'https://orqestria.com', 'Content-Type': 'text/plain' }, body: JSON.stringify(request) });
    expect(wrongType.status).toBe(400);
    const huge = await post({ packages: [], padding: 'a'.repeat(128 * 1024) });
    expect(huge.status).toBe(413);
    expect((await post({ packages: Array.from({ length: 500 }, () => request.packages[0]) })).status).toBe(200);
  });

  it('permits a loopback website only through explicit test config, without expanding API CORS', async () => {
    await close(); await start(['http://localhost:5178', 'https://evil.example']);
    expect((await post(request, 'http://localhost:5178')).status).toBe(200);
    expect((await post(request, 'http://127.0.0.1:5178')).status).toBe(403);
    expect((await post(request, 'https://evil.example')).status).toBe(403);
    expect((await post(request, 'https://orqestria.com', '/api/catalog/status')).status).toBe(403);
  });
});
