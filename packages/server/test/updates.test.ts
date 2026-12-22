/**
 * Looking for new Orqestria versions on orqestria.com: a fake fetch stands in for the network, so
 * nothing here leaves the machine.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { DEFAULT_UPDATE_URL, fetchReleases, UPDATE_INTERVAL_MS, UpdateService, updateUrlFor, type LatestRelease, type UpdateFetch } from '../src/updates.ts';
import type { RuntimeVersion } from '../src/version.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

const current: RuntimeVersion = { version: '0.5.558', commit: 'abc1234', label: '0.5.558 (abc1234)', source: 'release', date: '2026-10-20' };
const URL = 'https://orqestria.test/updates/latest.json';

function latest(version: string): LatestRelease {
  const base = `https://orqestria.test/download/${version}`;
  return { version, commit: 'def5678', date: '2026-11-02', notes: { en: `${base}/notes/en.html`, hu: `${base}/notes/hu.html`, de: `${base}/notes/de.html` }, download: `${base}/notes/en.html` };
}

/** A fetch that answers each call with the next body; a function body may throw or hang. */
function fakeFetch(...bodies: Array<string | (() => Promise<string>)>) {
  const fn = vi.fn<UpdateFetch>(async () => {
    const next = bodies.length > 1 ? bodies.shift()! : bodies[0]!;
    const text = typeof next === 'function' ? await next() : next;
    return { ok: true, status: 200, text: async () => text };
  });
  return fn;
}

const services: UpdateService[] = [];
let dir: string | undefined;
const runtimes: Runtime[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const s of services.splice(0)) s.stop();
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

function service(fetch: UpdateFetch, over: Partial<ConstructorParameters<typeof UpdateService>[0]> = {}) {
  const s = new UpdateService({ current, url: URL, fetch, ...over });
  services.push(s);
  return s;
}

describe('looking for updates', () => {
  it('a newer version past the licence support is not covered and links renewal', async () => {
    const renewUrl = 'https://orqestria.com/price';
    // latest('…') is dated 2026-11-02.
    const past = await service(fakeFetch(JSON.stringify(latest('0.5.571'))), { coverage: () => ({ supportUntil: '2026-11-01T12:00:00.000Z', renewUrl }) }).check();
    expect(past).toMatchObject({ available: true, covered: false, renewUrl });
    const within = await service(fakeFetch(JSON.stringify(latest('0.5.571'))), { coverage: () => ({ supportUntil: '2026-11-02T00:00:00.000Z', renewUrl }) }).check();
    expect(within).toMatchObject({ available: true, covered: true });
    const noLicence = await service(fakeFetch(JSON.stringify(latest('0.5.571')))).check();
    expect(noLicence).toMatchObject({ covered: true, renewUrl: null });
  });

  it('offers a newer release', async () => {
    const state = await service(fakeFetch(JSON.stringify(latest('0.5.571')))).check();
    expect(state).toMatchObject({ current: '0.5.558', currentLabel: '0.5.558 (abc1234)', enabled: true, available: true, failed: false });
    expect(state.latest?.version).toBe('0.5.571');
    expect(state.checkedAt).not.toBeNull();
  });

  it('does not offer the same or an older release', async () => {
    expect((await service(fakeFetch(JSON.stringify(latest('0.5.558')))).check()).available).toBe(false);
    expect((await service(fakeFetch(JSON.stringify(latest('0.5.500')))).check()).available).toBe(false);
  });

  it('keeps the last good answer when the feed breaks', async () => {
    const s = service(fakeFetch(
      JSON.stringify(latest('0.5.571')),
      '<html>not json</html>',
      async () => { throw new Error('offline'); },
      JSON.stringify({ version: 'x' }),
    ));
    await s.check();
    for (let i = 0; i < 3; i++) {
      const state = await s.check();
      expect(state.failed).toBe(true);
      expect(state.latest?.version).toBe('0.5.571');
      expect(state.available).toBe(true);
    }
  });

  it('counts a non-200 answer as a failure', async () => {
    const fetch = vi.fn<UpdateFetch>(async () => ({ ok: false, status: 404, text: async () => 'Not found' }));
    const state = await service(fetch).check();
    expect(state).toMatchObject({ failed: true, latest: null, available: false });
  });

  it('never fetches when off', async () => {
    const fetch = fakeFetch(JSON.stringify(latest('0.5.571')));
    const state = await service(fetch, { url: null }).check();
    expect(state.enabled).toBe(false);
    expect(state.available).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('shares one request between overlapping checks', async () => {
    let release!: (body: string) => void;
    const fetch = fakeFetch(() => new Promise<string>((r) => { release = r; }));
    const s = service(fetch);
    const first = s.check();
    const second = s.check();
    await vi.waitFor(() => expect(release).toBeDefined());
    release(JSON.stringify(latest('0.5.571')));
    await Promise.all([first, second]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('gives up after the timeout', async () => {
    const fetch = vi.fn<UpdateFetch>((_url, init) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    }));
    const started = Date.now();
    const state = await service(fetch, { timeoutMs: 50 }).check();
    expect(state.failed).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('asks without cookies or anything about the person', async () => {
    const fetch = fakeFetch(JSON.stringify(latest('0.5.571')));
    await service(fetch).check();
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(URL);
    expect(init).toMatchObject({ cache: 'no-store', credentials: 'omit' });
    expect(Object.keys(init).sort()).toEqual(['cache', 'credentials', 'signal']);
  });

  it('checks after the start delay and then on the interval', async () => {
    vi.useFakeTimers();
    const fetch = fakeFetch(JSON.stringify(latest('0.5.571')));
    const s = service(fetch, { startDelayMs: 10_000, intervalMs: UPDATE_INTERVAL_MS });
    s.start();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(fetch).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(UPDATE_INTERVAL_MS);
    expect(fetch).toHaveBeenCalledTimes(2);
    s.stop();
    await vi.advanceTimersByTimeAsync(UPDATE_INTERVAL_MS);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('which address is asked', () => {
  it('asks orqestria.com from a release and nothing from a source checkout', () => {
    expect(updateUrlFor(current, {}, null)).toBe(DEFAULT_UPDATE_URL);
    expect(DEFAULT_UPDATE_URL).toBe('https://orqestria.com/updates/latest.json');
    expect(updateUrlFor({ ...current, source: 'git' }, {}, null)).toBeNull();
    expect(updateUrlFor({ ...current, source: 'unknown' }, {}, null)).toBeNull();
  });

  it('follows ORQESTRIA_UPDATE_URL when set', () => {
    expect(updateUrlFor({ ...current, source: 'git' }, { ORQESTRIA_UPDATE_URL: 'http://127.0.0.1:1/latest.json' }, null)).toBe('http://127.0.0.1:1/latest.json');
  });
});

describe('the update routes', () => {
  it('serves the state and checks on demand', async () => {
    dir = scratchDir();
    // The runtime is this checkout, whose version comes from Git: a 9.x release is newer than any of it.
    const updateFetch = fakeFetch(JSON.stringify(latest('9.0.0')));
    const prev = process.env.ORQESTRIA_UPDATE_URL;
    process.env.ORQESTRIA_UPDATE_URL = URL;
    const rt = makeRuntime(dir, {}, { updateFetch });
    if (prev === undefined) delete process.env.ORQESTRIA_UPDATE_URL;
    else process.env.ORQESTRIA_UPDATE_URL = prev;
    runtimes.push(rt);
    const token = loadOrCreateToken(rt.config.tokenPath);
    const http = createHttpServer(rt, { token });
    servers.push(http);
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const call = async (method: string, path: string) => (await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}` } })).json() as Promise<any>;

    expect(await call('GET', '/api/updates')).toMatchObject({ enabled: true, checkedAt: null, available: false });
    expect(await call('POST', '/api/updates/check')).toMatchObject({ available: true, latest: { version: '9.0.0' } });
    expect(await call('GET', '/api/updates')).toMatchObject({ available: true });
  });

  it('reads the kept releases, dropping any that is not an https download', async () => {
    const body = JSON.stringify([{ version: '0.5.940', date: '2027-02-28', download: 'https://x/0.5.940.dmg' }, { version: '0.5.930', date: '2027-01-31', download: 'javascript:alert(1)' }]);
    expect(await fetchReleases('https://orqestria.test/updates/releases.json', fakeFetch(body))).toEqual([{ version: '0.5.940', date: '2027-02-28', download: 'https://x/0.5.940.dmg' }]);
  });
});
