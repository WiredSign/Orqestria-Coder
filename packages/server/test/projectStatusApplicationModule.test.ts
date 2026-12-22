import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMetrics } from '../src/projectStatus/assets/orqestria-metrics.mjs';
import { parseApplicationSnapshot } from '../src/projectStatus/application.ts';

const TOKEN = 't'.repeat(32);
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
function reply() {
  return Object.assign(new EventEmitter(), { statusCode: 200, setHeader: vi.fn(), end: vi.fn() }) as unknown as ServerResponse;
}
function request(url = '/_orqestria/metrics', token = TOKEN) {
  return { url, method: 'GET', headers: { authorization: `Bearer ${token}` } } as IncomingMessage;
}
function fakeClock() {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-10-29T11:00:00.000Z'));
}

describe('copyable application module over real local HTTP', () => {
  it('rejects unauthenticated metric requests without a response body', async () => {
    const metrics = createMetrics({ token: 't'.repeat(32) });
    const server = createServer((request, response) => {
      if (!metrics.handleMetrics(request, response)) { response.end('app'); }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No test server address');
      const response = await fetch(`http://127.0.0.1:${address.port}/_orqestria/metrics`);
      expect(response.status).toBe(401);
      expect(await response.text()).toBe('');
    } finally { metrics.close(); server.closeAllConnections(); server.close(); await once(server, 'close'); }
  });

  it('collects actual local HTTP results and returns a strict authenticated snapshot', async () => {
    fakeClock();
    const metrics = createMetrics({ token: TOKEN });
    const server = createServer((req, res) => {
      if (metrics.handleMetrics(req, res)) return;
      metrics.middleware(req, res, () => { res.statusCode = req.url === '/failure' ? 500 : 200; res.end(); });
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No test server address');
      const base = `http://127.0.0.1:${address.port}`;
      const headers = { Authorization: `Bearer ${TOKEN}` };
      expect((await fetch(`${base}/_orqestria/metrics`, { headers })).status).toBe(503);
      await fetch(`${base}/ok?not-collected=secret`);
      await fetch(`${base}/failure`);
      metrics.recordDatabase(125); metrics.recordDatabase(600);
      await vi.advanceTimersByTimeAsync(55_000);
      const res = await fetch(`${base}/_orqestria/metrics`, { headers });
      expect(res.status).toBe(200); expect(res.headers.get('cache-control')).toBe('no-store');
      const json = await res.json();
      expect(json).toMatchObject({ schema: 1, windowMs: 55_000, http: { count: 2, errors: 1 }, db: { count: 2, durationMs: 725, slow: 1 } });
      expect(JSON.stringify(json)).not.toContain('secret');
      expect(parseApplicationSnapshot(json).readings).toContainEqual({ key: 'http.errors', scope: 'process', value: 50, unit: 'percent' });
      const repeated = await (await fetch(`${base}/_orqestria/metrics`, { headers })).json();
      expect(repeated).toEqual(json);
      await vi.advanceTimersByTimeAsync(55_000);
      const empty = await (await fetch(`${base}/_orqestria/metrics`, { headers })).json();
      expect(empty).toMatchObject({ http: { count: 0, errors: 0, durationMs: 0 }, db: { count: 0, durationMs: 0, slow: 0 } });
      expect(parseApplicationSnapshot(empty).measuredAt).not.toBe(parseApplicationSnapshot(json).measuredAt);
    } finally { metrics.close(); server.closeAllConnections(); server.close(); await once(server, 'close'); }
  });
});

describe('bounded copyable module lifecycle', () => {
  it('prefers the managed deployment ID over a legacy release label', async () => {
    fakeClock();vi.stubEnv('ORQESTRIA_RELEASE','legacy-label');vi.stubEnv('ORQESTRIA_RELEASE_ID','managed-release');
    const metrics=createMetrics({token:TOKEN});
    try {await vi.advanceTimersByTimeAsync(55_000);const res=reply();metrics.handleMetrics(request(),res);
      expect(JSON.parse(vi.mocked(res.end).mock.calls[0]![0] as unknown as string).release).toBe('managed-release');
    }finally{metrics.close();}
  });
  it.each([[499, 0], [500, 1], [599, 1], [600, 0]])('counts status %i only when it is a 5xx response', async (statusCode, errors) => {
    fakeClock(); const metrics = createMetrics({ token: TOKEN });
    try {
      const response = reply(); response.statusCode = statusCode;
      metrics.middleware(request('/application'), response, () => response.emit('finish'));
      await vi.advanceTimersByTimeAsync(55_000);
      const res = reply(); metrics.handleMetrics(request(), res);
      expect(JSON.parse(vi.mocked(res.end).mock.calls[0]![0] as unknown as string)).toMatchObject({ http: { count: 1, errors } });
    } finally { metrics.close(); }
  });

  it('only exposes process metrics until actual HTTP/DB hooks run, and supports both release names', async () => {
    fakeClock(); vi.stubEnv('ORQESTRIA_RELEASE', ''); vi.stubEnv('ORQESTRIA_RELEASE_ID', 'release-from-deployment');
    const metrics = createMetrics({ token: TOKEN });
    try {
      await vi.advanceTimersByTimeAsync(55_000);
      const res = reply(); metrics.handleMetrics(request(), res);
      const json = JSON.parse(vi.mocked(res.end).mock.calls[0]![0] as unknown as string);
      expect(json).toMatchObject({ release: 'release-from-deployment', process: { memoryBytes: expect.any(Number) } });
      expect(json.http).toBeUndefined(); expect(json.db).toBeUndefined();
    } finally { metrics.close(); }
  });

  it('measures failed database operations without replacing their error or recording SQL', async () => {
    fakeClock(); const metrics = createMetrics({ token: TOKEN });
    try {
      const original = new Error('application error');
      await expect(metrics.measureDatabase(async () => { throw original; })).rejects.toBe(original);
      metrics.recordDatabase(NaN); metrics.recordDatabase(-1);
      await vi.advanceTimersByTimeAsync(55_000);
      const res = reply(); metrics.handleMetrics(request(), res);
      expect(JSON.parse(vi.mocked(res.end).mock.calls[0]![0] as unknown as string)).toMatchObject({ db: { count: 1 } });
    } finally { metrics.close(); }
  });

  it('invalidates cached samples and discards windows crossing a sleep or wall-clock jump', async () => {
    fakeClock(); const metrics = createMetrics({ token: TOKEN });
    try {
      await vi.advanceTimersByTimeAsync(55_000);
      vi.setSystemTime(Date.now() + 120_000);
      const stale = reply(); metrics.handleMetrics(request(), stale); expect(stale.statusCode).toBe(503);
      await vi.advanceTimersByTimeAsync(55_000);
      const resumed = reply(); metrics.handleMetrics(request(), resumed); expect(resumed.statusCode).toBe(503);
      await vi.advanceTimersByTimeAsync(55_000);
      const fresh = reply(); metrics.handleMetrics(request(), fresh); expect(fresh.statusCode).toBe(200);
      metrics.close(); const closed = reply(); metrics.handleMetrics(request(), closed); expect(closed.statusCode).toBe(503);
    } finally { metrics.close(); }
  });

  it('never serves a disabled token, wrong token, unsupported method or query-string token', () => {
    const disabled = createMetrics({ token: '' }), metrics = createMetrics({ token: TOKEN });
    try {
      const missing = reply(); disabled.handleMetrics(request(), missing); expect(missing.statusCode).toBe(503);
      const wrong = reply(); metrics.handleMetrics(request('/_orqestria/metrics', 'x'.repeat(32)), wrong); expect(wrong.statusCode).toBe(401);
      const method = reply(); metrics.handleMetrics({ ...request(), method: 'POST' } as IncomingMessage, method); expect(method.statusCode).toBe(405);
      const query = reply(); metrics.handleMetrics(request('/_orqestria/metrics?token=ignored'), query); expect(query.statusCode).toBe(400);
      expect(metrics.handleMetrics(request('/normal'), reply())).toBe(false);
    } finally { metrics.close(); disabled.close(); }
  });
});
