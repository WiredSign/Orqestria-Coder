import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { denyReadDirsOf } from '../src/execution/backend.ts';
import { makeRuntime, scratchDir } from './helpers.ts';

let rt: Runtime | undefined;
let server: Server | undefined;
afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  rt?.close();
  vi.restoreAllMocks();
  // Retain fixture databases: deleting test data requires explicit human approval.
});

it('denies agent access to stored Git credentials from the first runtime launch', async () => {
  rt = makeRuntime(scratchDir());
  expect(await denyReadDirsOf(rt.config.home)).toContain(join(rt.config.home, 'git-hosting'));
});

it('exposes Git hosting only through authenticated routes and rejects secret or arbitrary URL input', async () => {
  rt = makeRuntime(scratchDir());
  server = createHttpServer(rt, { token: 'test-hosting-token' });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const path = '/api/git-hosting/providers';
  const headers = { Authorization: 'Bearer test-hosting-token', 'Content-Type': 'application/json' };
  expect((await fetch(base + path)).status).toBe(401);
  vi.spyOn(rt.gitHosting, 'providers').mockResolvedValue([{ provider: 'github', configured: false, account: null }, { provider: 'gitlab', configured: false, account: null }, { provider: 'bitbucket', configured: false, authMethods: ['browser', 'token'], account: null }]);
  const providers = await fetch(base + path, { headers });
  expect(providers.status).toBe(200);
  expect((await providers.json() as Array<{ provider: string }>).map((p) => p.provider)).toEqual(['github', 'gitlab', 'bitbucket']);
  for (const body of [{ provider: 'unknown' }, { provider: 'github', token: 'never-store-this' }, { provider: 'gitlab', url: 'http://localhost' }]) {
    const result = await fetch(base + '/api/git-hosting/sessions', { method: 'POST', headers, body: JSON.stringify(body) });
    expect(result.status).toBe(400);
  }
  const invalid = await fetch(base + '/api/git-hosting/github/repositories?page=-1', { headers });
  expect(invalid.status).toBe(400);
});

it('keeps token credentials out of HTTP idempotency storage and forwards workspace and purpose', async () => {
  rt = makeRuntime(scratchDir());
  const login = vi.spyOn(rt.gitHosting, 'bitbucketToken').mockResolvedValue({ login: 'Alice', authMethod: 'token', tokenPurpose: 'create' });
  const repositories = vi.spyOn(rt.gitHosting, 'repositories').mockResolvedValue({ repositories: [], nextPage: null });
  const create = vi.spyOn(rt.gitHosting, 'createRepository').mockResolvedValue({ id: 'stable-id', provider: 'bitbucket', name: 'demo', fullName: 'team/demo', url: 'https://bitbucket.org/team/demo.git', private: true, defaultBranch: null });
  server = createHttpServer(rt, { token: 'test-hosting-token' });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { Authorization: 'Bearer test-hosting-token', 'Content-Type': 'application/json', 'Idempotency-Key': 'bitbucket-token-fixture' };
  expect((await fetch(base + '/api/git-hosting/bitbucket/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'secret-api-token' }) })).status).toBe(401);
  for (const token of ['first-secret-api-token', 'second-secret-api-token']) {
    const result = await fetch(base + '/api/git-hosting/bitbucket/token', { method: 'POST', headers, body: JSON.stringify({ token, purpose: 'create' }) });
    expect(result.status).toBe(200);
    expect(await result.text()).not.toContain(token);
  }
  expect(login).toHaveBeenLastCalledWith('second-secret-api-token', 'create');
  expect(rt.db.prepare('SELECT key FROM http_idempotency WHERE key = ?').get('bitbucket-token-fixture')).toBeUndefined();
  const workspace = '{11111111-1111-4111-8111-111111111111}';
  expect((await fetch(base + `/api/git-hosting/bitbucket/repositories?workspace=${encodeURIComponent(workspace)}`, { headers })).status).toBe(200);
  expect(repositories).toHaveBeenCalledWith('bitbucket', '', 1, workspace);
  expect((await fetch(base + '/api/git-hosting/bitbucket/repositories', { method: 'POST', headers: { ...headers, 'Idempotency-Key': 'bb-create-fixture' }, body: JSON.stringify({ name: 'demo', workspace }) })).status).toBe(200);
  expect(create).toHaveBeenCalledWith('bitbucket', 'demo', workspace);
  expect((await fetch(base + '/api/git-hosting/bitbucket/token', { method: 'POST', headers, body: JSON.stringify({ token: 'secret', url: 'https://attacker.test' }) })).status).toBe(400);
});
