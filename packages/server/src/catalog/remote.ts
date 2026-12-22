import { z } from 'zod';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import { invalid, KINDS, SEMVER } from './bundle.ts';

const CATALOG_URL = 'https://orqestria.com/api/catalog/packages';
const remoteFailed = () => new DomainError('validation_error', m.srv_catalog_remote_failed());
export const catalogSearchSchema = z.object({
  query: z.string().trim().max(200).optional(),
  kind: z.enum(KINDS).optional(),
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.number().int().min(1).max(20).optional(),
}).strict();
const slug = z.string().max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const catalogIndex = z.object({ packages: z.array(z.object({
  id: slug,
  slug,
  kind: z.enum(KINDS),
  name: z.string().min(1).max(240),
  description: z.string().max(16_000),
  version: z.string().max(100).regex(SEMVER),
})).max(5000) });
export type CatalogSearchResult = { packages: z.infer<typeof catalogIndex>['packages']; total: number; nextOffset: number | null };

/** Both index and pinned package downloads use the same fixed-origin, bounded transport. */
export async function readCatalogRemote(url: string, limit: number, fetcher: typeof fetch = fetch): Promise<Buffer> {
  try {
    const target = new URL(url);
    if (target.origin !== 'https://orqestria.com' || target.username || target.password || target.search || target.hash
      || !(target.pathname === '/api/catalog/packages' || target.pathname.startsWith('/api/catalog/packages/'))
      || !Number.isSafeInteger(limit) || limit <= 0) throw remoteFailed();
    const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
    if (!response.ok || Number(response.headers.get('content-length')) > limit || !response.body) {
      await response.body?.cancel();
      throw remoteFailed();
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > limit) { await reader.cancel(); throw remoteFailed(); }
        chunks.push(Buffer.from(part.value));
      }
    } finally { reader.releaseLock(); }
    return Buffer.concat(chunks);
  } catch { throw remoteFailed(); }
}

/** Search the public index on demand; return only a small page of metadata, never package bodies. */
export async function searchCatalog(input: unknown = {}, fetcher: typeof fetch = fetch): Promise<CatalogSearchResult> {
  const parsed = catalogSearchSchema.safeParse(input);
  if (!parsed.success) invalid();
  const { query = '', kind, offset = 0, limit = 5 } = parsed.data;
  let packages: CatalogSearchResult['packages'];
  try {
    packages = catalogIndex.parse(JSON.parse((await readCatalogRemote(CATALOG_URL, 2 * 1024 ** 2, fetcher)).toString())).packages;
  } catch { throw remoteFailed(); }
  const needle = query.toLowerCase();
  const matches = packages.filter(item => (!kind || item.kind === kind)
    && (!needle || [item.slug, item.name, item.description].some(text => text.toLowerCase().includes(needle))));
  return {
    packages: matches.slice(offset, offset + limit).map(item => ({ ...item, description: item.description.slice(0, 1000) })),
    total: matches.length,
    nextOffset: offset + limit < matches.length ? offset + limit : null,
  };
}
