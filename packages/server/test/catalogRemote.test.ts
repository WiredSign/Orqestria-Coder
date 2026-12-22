import { expect, it, vi } from 'vitest';
import { readCatalogRemote, searchCatalog } from '../src/catalog/remote.ts';

const url = 'https://orqestria.com/api/catalog/packages';
const row = (index: number, kind = 'skill') => ({ id: `item-${index}`, slug: `item-${index}`, kind, name: `Catalog item ${index}`, description: 'Useful specialist knowledge', version: '1.0.0' });
const indexFetch = (packages: unknown[]) => vi.fn<typeof fetch>(async () => Response.json({ packages }));

it('fetches only the fixed catalog and returns five small metadata records by default', async () => {
  const fetcher = indexFetch(Array.from({ length: 8 }, (_, i) => ({ ...row(i), avatar: 'private image bytes', bundle: { blobs: 'large content' } })));
  const result = await searchCatalog({}, fetcher);
  expect(result).toEqual({ packages: Array.from({ length: 5 }, (_, i) => row(i)), total: 8, nextOffset: 5 });
  expect(fetcher).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls[0]).toEqual([url, { redirect: 'error', signal: expect.any(AbortSignal) }]);
  expect(JSON.stringify(result)).not.toContain('private image');
});

it('filters names, descriptions and slugs case-insensitively before paging by kind', async () => {
  const packages = [row(0, 'agent'), { ...row(1), description: 'TypeScript testing' }, { ...row(2), name: 'TypeScript expert' }, { ...row(3), id: 'typescript-tools', slug: 'typescript-tools' }, row(4)];
  const result = await searchCatalog({ query: '  TYPESCRIPT  ', kind: 'skill', offset: 1, limit: 2 }, indexFetch(packages));
  expect(result).toEqual({ packages: [packages[2], packages[3]], total: 3, nextOffset: null });
});

it.each([{ query: 'x'.repeat(201) }, { kind: 'unknown' }, { offset: -1 }, { offset: 0.5 }, { limit: 21 }, { limit: 0 }, { url: 'https://evil.example' }, null])('rejects invalid search input before any network request: %j', async (input) => {
  const fetcher = indexFetch([]);
  await expect(searchCatalog(input, fetcher)).rejects.toMatchObject({ code: 'validation_error' });
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([{ ...row(0), version: 'latest' }, { ...row(0), kind: 'unknown' }, { ...row(0), slug: '../outside' }, { ...row(0), name: 123 }])('rejects malformed remote rows: %j', async (bad) => {
  await expect(searchCatalog({}, indexFetch([bad]))).rejects.toMatchObject({ code: 'validation_error' });
});

it('rejects malformed JSON and failed network responses with the existing localized error', async () => {
  for (const fetcher of [vi.fn<typeof fetch>(async () => new Response('{')), vi.fn<typeof fetch>(async () => new Response('No', { status: 503 })), vi.fn<typeof fetch>(async () => { throw new Error('secret network detail'); })]) {
    await expect(searchCatalog({}, fetcher)).rejects.toMatchObject({ code: 'validation_error' });
    await expect(searchCatalog({}, fetcher)).rejects.not.toThrow('secret network detail');
  }
});

it('bounds the remote index to 2 MiB', async () => {
  await expect(searchCatalog({}, vi.fn<typeof fetch>(async () => new Response('x'.repeat(2 * 1024 ** 2 + 1))))).rejects.toMatchObject({ code: 'validation_error' });
});

it('reads bounded package bytes and rejects declared or streamed overflow', async () => {
  expect(await readCatalogRemote(`${url}/item-0/1.0.0/download`, 5, vi.fn<typeof fetch>(async () => new Response('hello')))).toEqual(Buffer.from('hello'));
  await expect(readCatalogRemote(url, 5, vi.fn<typeof fetch>(async () => new Response('x', { headers: { 'content-length': '6' } })))).rejects.toMatchObject({ code: 'validation_error' });
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(6)); }, cancel });
  await expect(readCatalogRemote(url, 5, vi.fn<typeof fetch>(async () => new Response(body)))).rejects.toMatchObject({ code: 'validation_error' });
  expect(cancel).toHaveBeenCalledOnce();
});

it.each(['http://orqestria.com/api/catalog/packages', 'https://evil.example/api/catalog/packages', 'https://orqestria.com/other', 'https://user:pass@orqestria.com/api/catalog/packages'])('never fetches an unauthorized URL: %s', async (target) => {
  const fetcher = indexFetch([]);
  await expect(readCatalogRemote(target, 100, fetcher)).rejects.toMatchObject({ code: 'validation_error' });
  expect(fetcher).not.toHaveBeenCalled();
});
