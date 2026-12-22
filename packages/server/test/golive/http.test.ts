/**
 * Go-live over the local API (golive/http.ts): the switch's status and the switch itself, behind the
 * token, with a strict body and an Idempotency-Key; the Hub's "merge only" answer; and the board's
 * integrate with the person's go-ahead to publish.
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { m } from '@orqestria/i18n';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../../src/auth.ts';
import { createHttpServer } from '../../src/http.ts';
import type { StepOutcome } from '../../src/publish/adapters/contract.ts';
import type { Runtime } from '../../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../helpers.ts';
import { FakeAdapter } from '../publish/fakeAdapter.ts';

const ok: StepOutcome = { state: 'succeeded' };
let dir: string;
let rt: Runtime;
let server: Server;
let base: string;
let token: string;
let projectId: string;
let fake: FakeAdapter;

beforeEach(async () => {
  dir = scratchDir();
  fake = new FakeAdapter();
  rt = makeRuntime(dir, {}, { publishAdapters: { vercel: fake }, goLiveQuietMs: 20 });
  projectId = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 't')).id;
  token = loadOrCreateToken(rt.config.tokenPath);
  server = createHttpServer(rt, { token, allowedOrigins: [] });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rt.goLive.idle();
  rt.close();
  cleanup(dir);
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

/** A Live target with one release, published by hand. */
async function liveWithRelease(): Promise<void> {
  const live = rt.publish.store.createTarget({ projectId, environment: 'live', component: 'app', provider: 'vercel', state: 'ready', accountRef: { teamId: 't' }, remoteResourceId: 'prj_1', region: null });
  fake.script = { 'fake.preflight': [ok], 'fake.build': [ok], 'fake.release': [{ state: 'succeeded', release: { providerReleaseId: 'dpl_1', url: 'https://shop.vercel.app' } }], 'fake.verify': [ok] };
  const plan = await rt.publish.createPlan(live.id, 'publish', 'person');
  rt.publish.approve(plan.id, plan.planHash, 'person');
  await rt.publish.engine.settled(rt.publish.startRun(plan.id, plan.planHash, 'person').id);
}

describe('the go-live routes', () => {
  it('status needs the token', async () => {
    const res = await fetch(`${base}/api/projects/${projectId}/golive`);
    expect(res.status).toBe(401);
    expect((await call('GET', `/api/projects/${projectId}/golive`)).body).toMatchObject({ state: 'unavailable', documentId: null });
  });

  it('on is refused while unavailable', async () => {
    const res = await call('POST', `/api/projects/${projectId}/golive`, { on: true }, { 'idempotency-key': 'switch-on-0001' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: { code: 'conflict', message: m.srv_publish_golive_unavailable() } });
  });

  it('turning on needs an Idempotency-Key, and twice is one switch', async () => {
    await liveWithRelease();
    expect((await call('POST', `/api/projects/${projectId}/golive`, { on: true })).status).toBe(400);
    const first = await call('POST', `/api/projects/${projectId}/golive`, { on: true }, { 'idempotency-key': 'switch-on-0001' });
    const again = await call('POST', `/api/projects/${projectId}/golive`, { on: true }, { 'idempotency-key': 'switch-on-0001' });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ state: 'on' });
    expect(again.body).toEqual(first.body);
    expect(rt.publish.store.targetsOf(projectId).flatMap((t) => rt.publish.store.rulesFor(t.id))).toHaveLength(1);
    const off = await call('POST', `/api/projects/${projectId}/golive`, { on: false }, { 'idempotency-key': 'switch-off-001' });
    expect(off.body).toMatchObject({ state: 'off' });
  });

  it('a body with other fields is refused', async () => {
    const res = await call('POST', `/api/projects/${projectId}/golive`, { on: true, rules: 'everything' }, { 'idempotency-key': 'switch-on-0002' });
    expect(res.status).toBe(400);
  });
});

describe('the routes go-live changes', () => {
  it('answer accepts merge_only', async () => {
    const res = await call('POST', '/api/chat-tasks/00000000-0000-4000-8000-000000000000/answer', { answer: 'merge_only' });
    // The task does not exist: the body passed, the task lookup refused it.
    expect(res.status).toBe(404);
    expect((await call('POST', '/api/chat-tasks/00000000-0000-4000-8000-000000000000/answer', { answer: 'maybe' })).status).toBe(400);
  });

  it('integrate with publish grants first', async () => {
    const item = rt.workItems.create({ projectId, type: 'task', title: 'Checkout button', description: '' }, 't');
    const res = await call('POST', `/api/work-items/${item.id}/integrate`, { publish: true });
    // Not done, so the merge is refused; the go-ahead came before it.
    expect(res.status).toBe(409);
    expect((rt.db.prepare('SELECT count(*) AS n FROM golive_grants WHERE project_id = ?').get(projectId) as { n: number }).n).toBe(1);
    expect((await call('POST', `/api/work-items/${item.id}/integrate`, { publish: 'yes' })).status).toBe(400);
  });
});
