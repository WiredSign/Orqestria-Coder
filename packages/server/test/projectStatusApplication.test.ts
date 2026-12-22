import { EventEmitter } from 'node:events';
import type { RequestOptions } from 'node:https';
import { afterEach, describe, expect, it, vi } from 'vitest';
const transport = vi.hoisted(() => vi.fn());
vi.mock('node:https', async (original) => ({ ...await original<object>(), request: transport }));
import { APPLICATION_MARKER, applicationTemplate, collectApplication, parseApplicationSnapshot, validateApplicationEndpoint, type ApplicationDependencies } from '../src/projectStatus/application.ts';
import type { PreviewResponse } from '../src/moodboard/preview.ts';

const NOW = Date.parse('2026-10-29T11:00:00.000Z');
const snapshot = () => ({ schema: 1, measuredAt: new Date(NOW).toISOString(), windowMs: 60_000,
  http: { count: 120, errors: 6, durationMs: 12_000 }, db: { count: 240, durationMs: 4800, slow: 2 },
  process: { cpuPercent: 12.5, memoryBytes: 67_108_864 } });
const TOKEN = 't'.repeat(32), ENDPOINT = 'https://app.example.com/_orqestria/metrics';
const signal = () => new AbortController().signal;
const response = (body = JSON.stringify(snapshot()), status = 200, headers: Record<string, string> = {}): PreviewResponse => ({
  status, headers: { 'content-type': 'application/json', ...headers },
  body: (async function* () { yield Buffer.from(body); })(), destroy: vi.fn(),
});
const deps = (result = response()) => ({ resolve: vi.fn(async () => [{ address: '93.184.216.34', family: 4 as const }]), request: vi.fn(async () => result), now: () => NOW });
afterEach(() => { vi.useRealTimers(); transport.mockReset(); });

describe('application metrics protocol', () => {
  it('requires the freshly deployed release when a managed binding names one', () => {
    expect(() => parseApplicationSnapshot({ ...snapshot(), release: 'older-release' }, NOW, 'new-release')).toThrow();
    expect(() => parseApplicationSnapshot(snapshot(), NOW, 'new-release')).toThrow();
    expect(parseApplicationSnapshot({ ...snapshot(), release: 'new-release' }, NOW, 'new-release').state).toBe('ready');
  });
  it('loads the real copyable module for the integration task', async () => {
    const source = await applicationTemplate();
    expect(source).toContain(APPLICATION_MARKER);
    expect(source).toContain('export function createMetrics');
    expect(source).toContain('timingSafeEqual');
  });
  it('converts actual aggregate counts to rates, means and error percentage in process scope', () => {
    expect(parseApplicationSnapshot(snapshot(), NOW)).toEqual({ state: 'ready', measuredAt: new Date(NOW).toISOString(), readings: [
      { key: 'http.requests', scope: 'process', value: 2, unit: 'per_second' },
      { key: 'http.duration', scope: 'process', value: 100, unit: 'ms' },
      { key: 'http.errors', scope: 'process', value: 5, unit: 'percent' },
      { key: 'db.calls', scope: 'process', value: 4, unit: 'per_second' },
      { key: 'db.duration', scope: 'process', value: 20, unit: 'ms' },
      { key: 'db.slow', scope: 'process', value: 2, unit: 'count' },
      { key: 'cpu.percent', scope: 'process', value: 12.5, unit: 'percent' },
      { key: 'memory.used', scope: 'process', value: 67_108_864, unit: 'bytes' },
    ] });
  });

  it('keeps measured zero rates but omits unsupported fields and undefined averages', () => {
    expect(parseApplicationSnapshot({ schema: 1, measuredAt: new Date(NOW).toISOString(), windowMs: 60_000,
      http: { count: 0, errors: 0, durationMs: 0 } }, NOW).readings).toEqual([
      { key: 'http.requests', scope: 'process', value: 0, unit: 'per_second' },
    ]);
  });

  it.each([
    { schema: 2 }, { windowMs: 60_001 }, { windowMs: 0 }, { windowMs: NaN }, { route: '/private' },
    { measuredAt: 'not a date' }, { measuredAt: new Date(NOW - 120_001).toISOString() }, { measuredAt: new Date(NOW + 5001).toISOString() },
    { http: { count: -1, errors: 0, durationMs: 0 } }, { http: { count: 1, errors: 2, durationMs: 0 } },
    { http: { count: 0, errors: 0, durationMs: 1 } }, { db: { count: 1.5, durationMs: 1, slow: 0 } },
    { db: { count: 1, durationMs: 1, slow: 2 } }, { process: { cpuPercent: Infinity } }, { process: { memoryBytes: -1 } },
  ])('rejects invalid, misleading or expired aggregate fields: %j', (fields) => {
    expect(() => parseApplicationSnapshot({ ...snapshot(), ...fields }, NOW)).toThrowError(expect.objectContaining({ details: { reason: 'invalid_response' } }));
  });
  it('rejects an empty source rather than declaring it measured', () => {
    expect(() => parseApplicationSnapshot({ schema: 1, measuredAt: new Date(NOW).toISOString(), windowMs: 60_000, process: {} }, NOW)).toThrow();
  });
});

describe('bounded authenticated public HTTPS collection', () => {
  it.each(['http://app.example.com/metrics', 'https://127.0.0.1', 'https://169.254.169.254', 'https://user:secret@app.example.com', 'https://app.example.com:8443', 'https://app.example.com?token=secret', 'https://app.example.com#secret', 'https://[::1]'])('rejects unsafe endpoint %s', (url) => {
    expect(() => validateApplicationEndpoint(url)).toThrow();
  });
  it('returns only observed readings and a remote measurement timestamp', async () => {
    const fixture = deps();
    expect(await collectApplication(ENDPOINT, TOKEN, signal(), fixture)).toEqual(parseApplicationSnapshot(snapshot(), NOW));
    expect(fixture.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ address: { address: '93.184.216.34', family: 4 }, token: TOKEN }));
  });
  it.each(['127.0.0.1', '10.0.0.1', '169.254.169.254', '100.100.100.200', '192.168.0.1'])('rejects any private DNS answer without sending credentials: %s', async (address) => {
    const fixture = deps();
    fixture.resolve.mockResolvedValue([{ address: '93.184.216.34', family: 4 }, { address, family: 4 }]);
    await expect(collectApplication(ENDPOINT, TOKEN, signal(), fixture)).rejects.toMatchObject({ details: { reason: 'invalid_response' } });
    expect(fixture.request).not.toHaveBeenCalled();
  });
  it('returns denied for revoked or missing credentials', async () => {
    for (const status of [401, 403]) expect(await collectApplication(ENDPOINT, TOKEN, signal(), deps(response('', status)))).toEqual({ state: 'denied', reason: 'credentials', readings: [] });
  });
  it.each([
    response('', 302, { location: 'https://other.example.com/metrics' }),
    response('x'.repeat(32 * 1024 + 1)), response('{}', 200, { 'content-length': '32769' }),
    response('{}', 200, { 'content-encoding': 'gzip' }), response('{}', 200, { 'content-type': 'text/html' }), response('invalid json'),
  ])('rejects redirects, oversized and invalid responses and closes the stream', async (reply) => {
    const fixture = deps(reply);
    await expect(collectApplication(ENDPOINT, TOKEN, signal(), fixture)).rejects.toMatchObject({ details: { reason: 'invalid_response' } });
    expect(fixture.request).toHaveBeenCalledTimes(1);
    expect(reply.destroy).toHaveBeenCalled();
  });
  it('bounds stalled DNS and transport waits and propagates caller cancellation', async () => {
    vi.useFakeTimers();
    const pending = collectApplication(ENDPOINT, TOKEN, signal(), { ...deps(), resolve: () => new Promise(() => {}) });
    const assertion = expect(pending).rejects.toMatchObject({ details: { reason: 'connection' } });
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    const controller = new AbortController();
    const aborted = collectApplication(ENDPOINT, TOKEN, controller.signal, { ...deps(), request: () => new Promise(() => {}) });
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('pins a fresh TLS connection to the verified address while preserving the URL hostname', async () => {
    let options: RequestOptions | undefined;
    const reply = response();
    transport.mockImplementation((url: URL, config: RequestOptions, callback: (response: unknown) => void) => {
      expect(url.hostname).toBe('app.example.com'); options = config;
      const req = new EventEmitter() as EventEmitter & { end: () => void };
      req.end = () => callback({ statusCode: reply.status, headers: reply.headers, destroy: reply.destroy, [Symbol.asyncIterator]: reply.body[Symbol.asyncIterator].bind(reply.body) });
      return req;
    });
    const fixture = deps();
    const overrides: Partial<ApplicationDependencies> = { resolve: fixture.resolve, now: fixture.now };
    await collectApplication(ENDPOINT, TOKEN, signal(), overrides);
    expect(options).toMatchObject({ agent: false, family: 4, maxHeaderSize: 16 * 1024, method: 'GET', headers: { Authorization: `Bearer ${TOKEN}` } });
    const callback = vi.fn();
    (options!.lookup as Function)('app.example.com', { all: true }, callback);
    expect(callback).toHaveBeenCalledExactlyOnceWith(null, [{ address: '93.184.216.34', family: 4 }]);
    expect(fixture.resolve).toHaveBeenCalledTimes(1);
  });
});
