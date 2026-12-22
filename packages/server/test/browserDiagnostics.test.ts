import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { ChromeDriver, type ChromeContext, type ChromePage } from '../src/browser/chrome.ts';

const INIT = { agentName: 'Mira', portrait: null, waitingLabel: 'Waiting' };

function fixture(failNetwork = false) {
  const cdp = new EventEmitter();
  const pageEvents = new EventEmitter();
  const calls: string[] = [];
  let result: unknown = { url: 'https://app.test/?token=hidden', timeOrigin: 1234, readyState: 'complete', navigation: { ttfbMs: 20, domContentLoadedMs: 50, loadMs: 80 }, paints: { firstPaintMs: 30, firstContentfulPaintMs: 35 } };
  const transport = Object.assign(cdp, { send: async (method: string, params?: Record<string, unknown>) => {
    calls.push(method);
    if (method === 'Network.enable' && failNetwork) throw new Error('CDP unavailable');
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame1' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 };
    if (method === 'Runtime.evaluate' && params?.returnByValue) return { result: { type: 'object', value: result } };
    return {};
  } });
  const page = Object.assign(pageEvents, { goto: async () => { calls.push('goto'); }, url: () => 'https://app.test/', close: async () => { pageEvents.emit('close'); } }) as unknown as ChromePage;
  const context: ChromeContext = { newPage: async () => page, newCDPSession: async () => ({ send: transport.send, on: (event, listener) => { cdp.on(event, (payload: unknown) => listener(payload as never)); } }), on: () => {}, close: async () => {} };
  const driver = new ChromeDriver({ home: '/unused', findChrome: () => '/chrome', launch: async () => context });
  return { driver, cdp, calls, setPerformance(value: unknown) { result = value; } };
}

async function open(f: ReturnType<typeof fixture>) {
  const tab = await f.driver.open('https://app.test/', INIT);
  expect(tab.diagnostics).toBeDefined();
  return { tab, diagnostics: tab.diagnostics! };
}

describe('native browser diagnostics', () => {
  it('captures before navigation and exposes request failures without headers, bodies or URL secrets', async () => {
    const f = fixture();
    const { diagnostics } = await open(f);
    expect(f.calls.indexOf('Network.enable')).toBeLessThan(f.calls.indexOf('goto'));
    f.cdp.emit('Network.requestWillBeSent', { requestId: 'r1', timestamp: 10, type: 'Fetch', request: { method: 'GET', url: 'https://name:password@api.test/items?token=secret#hidden', headers: { Authorization: 'secret' }, postData: 'private' } });
    f.cdp.emit('Network.responseReceived', { requestId: 'r1', response: { status: 503, headers: { 'Set-Cookie': 'private' } } });
    f.cdp.emit('Network.loadingFinished', { requestId: 'r1', timestamp: 10.25, encodedDataLength: 80 });
    f.cdp.emit('Network.requestWillBeSent', { requestId: 'r2', timestamp: 11, request: { method: 'POST', url: 'https://api.test/failed' } });
    f.cdp.emit('Network.loadingFailed', { requestId: 'r2', timestamp: 11.1, errorText: 'net::ERR_CONNECTION_REFUSED' });
    const report = diagnostics.network(50);
    expect(report.entries).toHaveLength(2);
    expect(report.entries[0]).toMatchObject({ url: 'https://api.test/items', method: 'GET', status: 503, durationMs: 250, transferredBytes: 80, state: 'finished' });
    expect(report.entries[1]).toMatchObject({ status: null, state: 'failed', error: 'net::ERR_CONNECTION_REFUSED' });
    expect(JSON.stringify(report)).not.toMatch(/secret|private|password|hidden|Authorization|Cookie/);
  });

  it('records console errors and uncaught exceptions and bounds noisy pages', async () => {
    const f = fixture();
    const { diagnostics } = await open(f);
    for (let i = 0; i < 260; i++) f.cdp.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: `message ${i}` }] });
    f.cdp.emit('Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: 'Authorization: Bearer sensitive123 https://app.test/?token=secret' }] });
    f.cdp.emit('Runtime.exceptionThrown', { exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: broken' } } });
    const report = diagnostics.console(100);
    expect(report.entries.at(-1)).toMatchObject({ level: 'exception', message: 'TypeError: broken' });
    expect(report.entries.at(-2)?.message).toContain('https://app.test/');
    expect(JSON.stringify(report)).not.toMatch(/sensitive123|token=secret|message 0"/);
    expect(report.entries.length).toBeLessThanOrEqual(100);
    expect(report.dropped).toBeGreaterThan(0);
    expect(report.truncated).toBe(true);
  });

  it('keeps redirects as separate requests and bounds network retention', async () => {
    const f = fixture();
    const { diagnostics } = await open(f);
    for (let i = 0; i < 240; i++) f.cdp.emit('Network.requestWillBeSent', { requestId: `r${i}`, timestamp: i, request: { method: 'GET', url: `https://app.test/${i}` } });
    f.cdp.emit('Network.requestWillBeSent', { requestId: 'r239', timestamp: 240, redirectResponse: { status: 302 }, request: { method: 'GET', url: 'https://app.test/final' } });
    const report = diagnostics.network(100);
    expect(report.entries.at(-2)).toMatchObject({ url: 'https://app.test/239', status: 302, state: 'redirected', durationMs: 1000 });
    expect(report.entries.at(-1)).toMatchObject({ url: 'https://app.test/final', status: null, state: 'pending', durationMs: null });
    expect(report.dropped).toBeGreaterThan(0);
    expect(report.truncated).toBe(true);
  });

  it('returns measured navigation timings and never converts unavailable values to zero', async () => {
    const f = fixture();
    const { diagnostics } = await open(f);
    expect(await diagnostics.performance()).toMatchObject({ url: 'https://app.test/', timeOrigin: 1234, readyState: 'complete', navigation: { ttfbMs: 20, domContentLoadedMs: 50, loadMs: 80 }, paints: { firstPaintMs: 30, firstContentfulPaintMs: 35 } });
    f.setPerformance({ url: 'https://app.test/', timeOrigin: 5678, readyState: 'loading', navigation: { ttfbMs: null, loadMs: null }, paints: {} });
    expect(await diagnostics.performance()).toMatchObject({ readyState: 'loading', navigation: { ttfbMs: null, domContentLoadedMs: null, loadMs: null }, paints: { firstPaintMs: null, firstContentfulPaintMs: null } });
    f.setPerformance(undefined);
    await expect(diagnostics.performance()).rejects.toThrow();
  });

  it('reports capture failure without breaking ordinary browsing', async () => {
    const f = fixture(true);
    const { diagnostics } = await open(f);
    expect(f.calls).toContain('goto');
    expect(() => diagnostics.network(10)).toThrow();
  });

  it('stops retaining events after its tab closes', async () => {
    const f = fixture();
    const { tab, diagnostics } = await open(f);
    await tab.close();
    f.cdp.emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'late' }] });
    expect(() => diagnostics.console(10)).toThrow();
    await expect(diagnostics.performance()).rejects.toThrow();
  });
});
