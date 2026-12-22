/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { adapters, type ModelList, type ProviderAdapter } from '@orqestria/providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeProbe, makeRuntime, scratchDir } from './helpers.ts';

/** Stands in for the CLI listing: counts calls and answers with whatever `next` returns. */
function fakeLister(next: (adapter: ProviderAdapter) => ModelList | Promise<ModelList>) {
  const calls: string[] = [];
  const fn = async (adapter: ProviderAdapter) => {
    calls.push(adapter.id);
    return next(adapter);
  };
  return { calls, fn };
}

const live = (adapter: ProviderAdapter, models: string[]): ModelList => ({ provider: adapter.id, models, source: 'live', command: `${adapter.binary} models` });
const fallback = (adapter: ProviderAdapter, reason: string): ModelList => ({ provider: adapter.id, models: [...adapter.knownModels], source: 'fallback', reason });

afterEach(() => {
  vi.useRealTimers();
});

describe('ProviderHealthService.models', () => {
  it('caches a live list for ten minutes, per provider', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-10-17T08:00:00Z') });
    const lister = fakeLister((a) => live(a, [`${a.id}-x`]));
    const service = new ProviderHealthService({ cwd: process.cwd(), probeFn: fakeProbe!, listModelsFn: lister.fn });

    const first = await service.models('codex');
    expect(first).toMatchObject({ provider: 'codex', models: ['codex-x'], source: 'live', checkedAt: '2026-10-17T08:00:00.000Z' });
    vi.advanceTimersByTime(9 * 60_000);
    expect(await service.models('codex')).toBe(first);
    await service.models('antigravity');
    expect(lister.calls).toEqual(['codex', 'antigravity']);

    vi.advanceTimersByTime(60_001);
    expect((await service.models('codex')).checkedAt).toBe('2026-10-17T08:10:00.001Z');
    expect(lister.calls).toEqual(['codex', 'antigravity', 'codex']);
  });

  it('publishes completed observations once and does not expose expired cached evidence', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-07T12:00:00Z') });
    const service = new ProviderHealthService({ cwd: process.cwd(), probeFn: fakeProbe!,
      listModelsFn: async adapter => live(adapter, ['exact-review-model']) });
    const observations: string[] = [];
    service.onModels(value => observations.push(value.checkedAt));
    const first = await service.models('codex');
    expect(service.cachedModels('codex')).toBe(first);
    await service.models('codex');
    expect(observations).toHaveLength(1);
    vi.advanceTimersByTime(600_001);
    expect(service.cachedModels('codex')).toBeNull();
    await Promise.all([service.models('codex', true), service.models('codex', true)]);
    expect(observations).toHaveLength(2);
    expect(service.cachedModels('codex')!.checkedAt).not.toBe(first.checkedAt);
  });

  it('retries a fallback after a minute, so a fresh login shows up soon', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-10-17T08:00:00Z') });
    let loggedIn = false;
    const lister = fakeLister((a) => (loggedIn ? live(a, ['gemini-5']) : fallback(a, 'agy models exited with 1: Please sign in')));
    const service = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: lister.fn });

    expect(await service.models('antigravity')).toMatchObject({ source: 'fallback', models: adapters.antigravity.knownModels, reason: expect.stringContaining('sign in') });
    loggedIn = true;
    vi.advanceTimersByTime(30_000);
    expect((await service.models('antigravity')).source).toBe('fallback');
    vi.advanceTimersByTime(30_001);
    expect(await service.models('antigravity')).toMatchObject({ source: 'live', models: ['gemini-5'] });
    expect(lister.calls).toHaveLength(2);
  });

  it('refreshes on request and shares one CLI call between concurrent requests', async () => {
    const lister = fakeLister((a) => live(a, ['m']));
    const service = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: lister.fn });
    await Promise.all([service.models('codex'), service.models('codex')]);
    expect(lister.calls).toEqual(['codex']);
    await service.models('codex', true);
    expect(lister.calls).toEqual(['codex', 'codex']);
  });

  it('falls back to the known models when listing throws', async () => {
    const service = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async () => { throw new Error('spawn EACCES'); } });
    expect(await service.models('codex')).toMatchObject({ source: 'fallback', models: adapters.codex.knownModels, reason: 'listing failed: spawn EACCES' });
  });

  it('keeps the last successful catalog through repeated failures and recovers on retry', async () => {
    vi.useFakeTimers({ now: 0 });
    let fail = false;
    let models = ['gpt-7-sol', 'future-name'];
    const service = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async a => {
      if (fail) return fallback(a, 'offline');
      return { ...live(a, models), families: ['sol'], options: a.modelOptions(models) };
    } });
    await service.models('codex');
    fail = true;
    for (let i = 0; i < 2; i++) {
      const result = await service.models('codex', true);
      expect(result).toMatchObject({ source: 'fallback', reason: 'offline', models, families: ['sol'] });
      expect(result.options?.map(o => o.id)).toEqual(models);
    }
    fail = false;
    models = ['gpt-8-sol'];
    vi.advanceTimersByTime(60_001);
    expect(await service.models('codex')).toMatchObject({ source: 'live', models });
  });

  it('refreshes the catalog after setup verification even inside its TTL', async () => {
    let models = ['gpt-6-sol'];
    const service = new ProviderHealthService({ cwd: process.cwd(), probeFn: fakeProbe!,
      listModelsFn: async a => live(a, models) });
    await service.models('codex');
    models = ['gpt-7-sol'];
    await service.probeOne('codex');
    expect((await service.models('codex')).models).toEqual(models);
  });

  it('warms installed providers on health checks and refreshes after a CLI version change', async () => {
    let version = '1';
    let models = ['gpt-6-sol'];
    let offline = false;
    const service = new ProviderHealthService({ cwd: process.cwd(), probeFn: async a => ({
      provider: a.id, installed: a.id === 'codex', version,
      auth: { state: 'logged_in', source: 'test' },
    }), listModelsFn: async a => offline ? fallback(a, 'offline') : live(a, models) });
    await service.get();
    offline = true;
    // A warm catalog survives a subsequent failed forced refresh.
    expect((await service.models('codex', true)).models).toEqual(models);
    offline = false;
    models = ['gpt-7-sol'];
    version = '2';
    await service.get(true);
    expect((await service.models('codex')).models).toEqual(models);
  });

  it('waits for an old in-flight listing before refreshing a changed CLI version', async () => {
    let version = '1';
    let models = ['gpt-6-sol'];
    let release: (() => void) | undefined;
    let block = false;
    const service = new ProviderHealthService({ cwd: process.cwd(), probeFn: async a => ({
      provider: a.id, installed: a.id === 'codex', version,
      auth: { state: 'logged_in', source: 'test' },
    }), listModelsFn: async a => {
      const snapshot = [...models];
      if (block) { block = false; await new Promise<void>(resolve => { release = resolve; }); }
      return live(a, snapshot);
    } });
    await service.get();
    block = true;
    const pending = service.models('codex', true);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    version = '2';
    models = ['gpt-7-sol'];
    const health = service.get(true);
    release!();
    await Promise.all([pending, health]);
    expect((await service.models('codex')).models).toEqual(models);
  });

  it('answers health and probes without waiting for a catalog, and pickers still get the new list', async () => {
    let version = '1';
    let models = ['gpt-6-sol'];
    const waiting: Array<() => void> = [];
    const service = new ProviderHealthService({ cwd: process.cwd(), probeFn: async a => ({
      provider: a.id, installed: a.id === 'codex', version,
      auth: { state: 'logged_in', source: 'test' },
    }), listModelsFn: async a => {
      const snapshot = [...models];
      await new Promise<void>(resolve => waiting.push(resolve));
      return live(a, snapshot);
    } });
    const answersAtOnce = (pending: Promise<unknown>) => Promise.race([pending.then(() => true), new Promise(resolve => setTimeout(resolve, 1_000, false))]);
    const listed = async () => {
      await vi.waitFor(() => expect(waiting).not.toHaveLength(0));
      for (const release of waiting.splice(0)) release();
    };

    expect(await answersAtOnce(service.get())).toBe(true);
    const first = service.models('codex');
    await listed();
    expect((await first).models).toEqual(['gpt-6-sol']);

    // A new CLI version outdates the catalog inside its life: a picker waits for the new list.
    version = '2';
    models = ['gpt-7-sol'];
    expect(await answersAtOnce(service.get(true))).toBe(true);
    const afterUpdate = service.models('codex');
    await listed();
    expect((await afterUpdate).models).toEqual(['gpt-7-sol']);

    // So does a sign-in that setup verifies.
    models = ['gpt-8-sol'];
    expect(await answersAtOnce(service.probeOne('codex'))).toBe(true);
    const afterSetup = service.models('codex');
    await listed();
    expect((await afterSetup).models).toEqual(['gpt-8-sol']);
  });

  it('retains the observation time separately from failed refresh times', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-03T08:00:00Z') });
    let failed = false;
    const service = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async a => failed ? fallback(a, 'offline') : live(a, ['unseen']) });
    expect(await service.models('codex')).toMatchObject({ observedAt: '2026-11-03T08:00:00.000Z' });
    failed = true;
    vi.advanceTimersByTime(11 * 60_000);
    expect(await service.models('codex')).toMatchObject({ source: 'fallback', observedAt: '2026-11-03T08:00:00.000Z', checkedAt: '2026-11-03T08:11:00.000Z' });
  });

  it('rejects unknown providers', async () => {
    const service = new ProviderHealthService({ cwd: process.cwd(), listModelsFn: async (a) => live(a, []) });
    await expect(service.models('constructor')).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('GET /api/providers/:id/models', () => {
  let dir: string;
  let rt: Runtime;
  let server: Server;
  let base: string;
  let token: string;
  const lister = fakeLister((a) => (a.id === 'codex' ? live(a, ['gpt-6-astra', 'gpt-6-sol']) : fallback(a, `${a.binary} not found on PATH`)));

  beforeEach(async () => {
    dir = scratchDir();
    lister.calls.length = 0;
    rt = makeRuntime(dir, {}, { providers: new ProviderHealthService({ cwd: dir, probeFn: fakeProbe!, listModelsFn: lister.fn }) });
    token = loadOrCreateToken(rt.config.tokenPath);
    server = createHttpServer(rt, { token, allowedOrigins: [] });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rt.close();
    cleanup(dir);
  });

  const get = (path: string) => fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });

  it('serves the live list and says so', async () => {
    const res = await get('/api/providers/codex/models');
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body).toMatchObject({ provider: 'codex', source: 'live', models: ['gpt-6-astra', 'gpt-6-sol'], command: 'codex models' });
    expect(typeof body.checkedAt).toBe('string');
  });

  it('serves the fallback with its reason, from the cache until refresh=1', async () => {
    const body = await (await get('/api/providers/antigravity/models')).json() as any;
    expect(body).toMatchObject({ source: 'fallback', models: adapters.antigravity.knownModels, reason: 'agy not found on PATH' });
    await get('/api/providers/antigravity/models');
    expect(lister.calls).toEqual(['antigravity']);
    await get('/api/providers/antigravity/models?refresh=1');
    expect(lister.calls).toEqual(['antigravity', 'antigravity']);
  });

  it('answers 404 for an unknown provider and requires the token', async () => {
    expect((await get('/api/providers/gpt/models')).status).toBe(404);
    expect((await fetch(`${base}/api/providers/codex/models`)).status).toBe(401);
  });
});
