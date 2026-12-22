import { afterEach, expect, it, vi } from 'vitest';
import { OrqestriaClient } from '../src/client/api';
import { moodboardClient } from '../src/client/moodboard';

afterEach(() => vi.unstubAllGlobals());

it('downloads the exact design revision bundle with authorization in headers', async () => {
  const fetcher = vi.fn(async () => new Response(new Uint8Array([80, 75, 3, 4]), { headers: { 'Content-Type': 'application/zip' } }));
  vi.stubGlobal('fetch', fetcher);
  const client = new OrqestriaClient({ baseUrl: 'http://127.0.0.1:4317', token: 'fixture-token' });
  const bundle = await moodboardClient(client, 'project/one').bundle(3);
  expect(bundle.type).toBe('application/zip');
  expect(fetcher).toHaveBeenCalledWith('http://127.0.0.1:4317/api/projects/project%2Fone/moodboard/bundle.zip?version=3', { headers: expect.objectContaining({ Authorization: 'Bearer fixture-token' }) });
});

it('surfaces a denied bundle request instead of downloading the error as a ZIP', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 'forbidden', message: 'This project is unavailable.' } }), { status: 403, headers: { 'Content-Type': 'application/json' } })));
  const client = new OrqestriaClient({ token: 'fixture-token' });
  await expect(moodboardClient(client, 'p1').bundle(1)).rejects.toMatchObject({ code: 'forbidden', status: 403 });
});
