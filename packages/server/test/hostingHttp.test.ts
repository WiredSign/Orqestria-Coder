import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { git } from '../src/git.ts';
import { createHttpServer } from '../src/http.ts';
import { secretFileStore } from '../src/publish/hosting/keyStore.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

it('serves a project hosting view, asks for a licence first and keeps no confirmation code for idempotency', async () => {
  const dir = scratchDir();
  const rt = makeRuntime(dir, { dbPath: ':memory:' }, { hostingKeyStore: secretFileStore(join(dir, 'secrets')), hostingFetch: async () => { throw new Error('no network in this test'); } });
  const token = 'owner-test-token';
  const server = createHttpServer(rt, { token });
  try {
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'hosting-key' };

    const view = await fetch(`${base}/api/projects/${project.id}/hosting`, { headers });
    expect(view.status).toBe(200);
    expect(await view.json()).toMatchObject({ device: { state: 'unregistered' }, overview: null, project: { projectId: null, copyOf: null, targets: [] } });

    const connect = await fetch(`${base}/api/hosting/device`, { method: 'POST', headers, body: '{}' });
    expect(connect.status).toBe(400);
    expect(await connect.json()).toMatchObject({ error: { details: { reason: 'no_licence' } } });

    const confirm = await fetch(`${base}/api/hosting/device/confirm`, { method: 'POST', headers, body: JSON.stringify({ code: 'abc' }) });
    expect(confirm.status).toBe(400);
    expect(rt.db.prepare('SELECT * FROM http_idempotency').all()).toHaveLength(0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rt.close();
    cleanup(dir);
  }
});

it('serves the release routes of an Orqestria server: a draft it does not know, a wrong request, a server not confirmed', async () => {
  const dir = scratchDir();
  const rt = makeRuntime(dir, { dbPath: ':memory:' }, { hostingKeyStore: secretFileStore(join(dir, 'secrets')), hostingFetch: async () => { throw new Error('no network in this test'); } });
  const token = 'owner-test-token';
  const server = createHttpServer(rt, { token });
  try {
    const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'test');
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const unknown = await fetch(`${base}/api/hosting/releases/rel_${'0'.repeat(32)}/submit`, { method: 'POST', headers, body: JSON.stringify({ approvalDigest: `sha256:${'a'.repeat(64)}` }) });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: { details: { reason: 'release_unknown' } } });

    const wrong = await fetch(`${base}/api/projects/${project.id}/hosting/releases`, { method: 'POST', headers, body: JSON.stringify({ targetId: '../other' }) });
    expect(wrong.status).toBe(400);

    const operation = await fetch(`${base}/api/projects/${project.id}/hosting/operations/op_1`, { headers });
    expect(operation.status).toBe(400);
    expect(await operation.json()).toMatchObject({ error: { details: { reason: 'no_licence' } } });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rt.close();
    cleanup(dir);
  }
});

it('leaves a failed analysis for the person to start again, instead of reading the project on every look', async () => {
  const dir = scratchDir();
  const rt = makeRuntime(dir, { dbPath: ':memory:' }, { hostingKeyStore: secretFileStore(join(dir, 'secrets')), hostingFetch: async () => { throw new Error('no network in this test'); } });
  const token = 'owner-test-token';
  const server = createHttpServer(rt, { token });
  try {
    const repoPath = await makeRepo(dir);
    const project = await rt.projects.register({ repoPath }, 'test');
    const sha = (await git(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
    rt.publish.store.saveAnalysis({ projectId: project.id, commitSha: sha, state: 'failed', result: null });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    for (let look = 0; look < 2; look += 1) {
      const prepared = await fetch(`${base}/api/projects/${project.id}/hosting/releases`, { method: 'POST', headers, body: JSON.stringify({ targetId: null }) });
      expect(prepared.status).toBe(409);
      expect(await prepared.json()).toMatchObject({ error: { details: { reason: 'analysis_failed' } } });
    }
    expect(rt.publish.store.analysisFor(project.id, sha)?.state).toBe('failed');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rt.publish.idle();
    rt.close();
    cleanup(dir);
  }
});
