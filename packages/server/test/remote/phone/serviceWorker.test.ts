import { describe, expect, it } from 'vitest';
import { MANIFEST, SERVICE_WORKER } from '../../../src/remote/phone/gateway.ts';

type Handler = (e: Record<string, unknown>) => void;

function load() {
  const handlers = new Map<string, Handler>();
  const cache = new Map<string, unknown>();
  const self = {
    addEventListener: (t: string, fn: Handler) => { handlers.set(t, fn); },
    location: { origin: 'https://phone.example.test' },
    skipWaiting: () => Promise.resolve(), clients: { claim: () => Promise.resolve() },
  };
  const caches = {
    open: async () => ({ add: async (u: string) => { cache.set(u, true); }, put: async (r: { url: string }) => { cache.set(r.url, true); } }),
    keys: async () => ['old', 'orqestria-phone-v1'],
    delete: async (k: string) => { cache.set(`deleted:${k}`, true); return true; },
    match: async () => undefined,
  };
  const fetchStub = async () => ({ ok: false, clone: () => ({}) });
  new Function('self', 'caches', 'fetch', SERVICE_WORKER)(self, caches, fetchStub);
  const fetchEvent = (url: string, method = 'GET', mode = 'cors') => {
    let responded = false;
    handlers.get('fetch')!({ request: { url, method, mode }, respondWith: () => { responded = true; } });
    return responded;
  };
  return { handlers, cache, fetchEvent };
}

describe('phone service worker', () => {
  it('leaves /api, /remote, other origins and non-GET requests alone', () => {
    const sw = load();
    expect(sw.fetchEvent('https://phone.example.test/api/tasks')).toBe(false);
    expect(sw.fetchEvent('https://phone.example.test/remote/devices')).toBe(false);
    expect(sw.fetchEvent('https://other.example/assets/a.js')).toBe(false);
    expect(sw.fetchEvent('https://phone.example.test/assets/a.js', 'POST')).toBe(false);
  });

  it('answers app code (assets and navigation) only', () => {
    const sw = load();
    expect(sw.fetchEvent('https://phone.example.test/assets/a.js')).toBe(true);
    expect(sw.fetchEvent('https://phone.example.test/', 'GET', 'navigate')).toBe(true);
    expect(sw.fetchEvent('https://phone.example.test/something.json')).toBe(false);
  });

  it('install caches the start page; activate removes old caches', async () => {
    const sw = load();
    const waits: Array<Promise<unknown>> = [];
    for (const type of ['install', 'activate']) sw.handlers.get(type)!({ waitUntil: (p: Promise<unknown>) => { waits.push(p); } });
    await Promise.all(waits);
    expect(sw.cache.has('/')).toBe(true);
    expect(sw.cache.has('deleted:old')).toBe(true);
    expect(sw.cache.has('deleted:orqestria-phone-v1')).toBe(false);
  });

  it('the manifest installs as a standalone app with its icons', () => {
    expect(MANIFEST).toMatchObject({ display: 'standalone', start_url: '/', scope: '/' });
    expect(MANIFEST.icons.map((i) => i.src)).toEqual(['/remote/icon-192.png', '/remote/icon-512.png']);
  });
});
