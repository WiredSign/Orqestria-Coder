import { expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createHttpServer } from '../src/http.ts';
import { makeRuntime, scratchDir } from './helpers.ts';

it.each(['en', 'hu', 'de'] as const)('browses published packages with Dynamic installed and refreshes them in %s', async locale => {
  const kind = locale === 'hu' ? 'workflow' : 'agent', slug = `new-${kind}`;
  const rt = makeRuntime(scratchDir()), server = createHttpServer(rt, { token: 'catalog-owner' });
  const originalFetch = globalThis.fetch;
  let version = '1.0.0', offline = false;
  const remote = vi.fn(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (!String(url).startsWith('https://orqestria.com')) return originalFetch(url, init);
    expect(String(url)).toBe(`https://orqestria.com/api/catalog/packages?locale=${locale}`);
    expect(init?.redirect).toBe('error');
    if (offline) throw new Error('offline');
    return Response.json({ locale, packages: [{ id: slug, slug, version, kind, name: 'Új szakértő', description: 'Később közzétett ügynök' }] });
  });
  vi.stubGlobal('fetch', remote);
  try {
    expect(rt.workflows.list()[0]?.key).toBe('dynamic');
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/catalog/packages?locale=${locale}&kind=${kind}&refresh=1`;
    expect((await fetch(url)).status).toBe(401);
    const get = () => fetch(url, { headers: { Authorization: 'Bearer catalog-owner' } });
    const first = await get();
    expect(first.status).toBe(200);
    const body = await first.json() as { packages: Array<{ version: string }> };
    expect(body).toMatchObject({ source: 'online', stale: false, counts: { [kind]: 1 }, pagination: { total: 1 } });
    expect(body.packages[0]).toMatchObject({ slug, version: '1.0.0', state: 'available' });
    version = '1.1.0';
    expect(await (await get()).json()).toMatchObject({ packages: [{ version: '1.1.0' }] });
    offline = true;
    expect(await (await get()).json()).toMatchObject({ source: 'cached', stale: true, packages: [{ version: '1.1.0' }] });
  } finally {
    vi.unstubAllGlobals(); server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    rt.close();
  }
});
