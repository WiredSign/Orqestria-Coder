/** Read-only discovery of published packages; installation keeps its existing pinned preview. */
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { getLocale, m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import { KINDS, SEMVER } from './bundle.ts';
import type { CatalogPackageStatus } from './builtins.ts';

const ORIGIN = 'https://orqestria.com';
const MAX_BYTES = 4 * 1024 * 1024;
const locale = z.enum(['en', 'hu', 'de']);
const slug = z.string().max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const published = z.object({
  id: z.union([z.string().max(120), z.number().int()]), slug, kind: z.enum(KINDS),
  portraits: z.array(z.object({ id: z.string().min(1).max(200).regex(/^[a-zA-Z0-9_-]+$/), name: z.string().max(500), hasAvatar: z.boolean() })).max(4).optional().catch([]),
  name: z.string().min(1).max(500), description: z.string().max(16000), version: z.string().max(100).regex(SEMVER),
});
const envelope = z.object({ locale: locale.optional(), packages: z.array(published).max(10000) });
const saved = z.object({ checkedAt: z.string().datetime(), data: envelope });
export const packageDirectoryInput = z.object({
  locale: locale.optional(), q: z.string().trim().max(200).optional(), kind: z.enum(KINDS).optional(),
  page: z.number().int().min(1).max(10000).optional(), perPage: z.number().int().min(1).max(50).optional(), refresh: z.boolean().optional(),
}).strict();
type Input = z.infer<typeof packageDirectoryInput>;
type Saved = z.infer<typeof saved>;
const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

export class PackageDirectory {
  private readonly cache = new Map<string, Saved>();
  private readonly stale = new Set<string>();
  private readonly generations = new Map<string, number>();
  private readonly writes = new Map<string, Promise<void>>();
  private readonly root: string;
  private readonly status: (packages: Array<{ id: string; version: string }>) => CatalogPackageStatus[];
  constructor(root: string, status: (packages: Array<{ id: string; version: string }>) => CatalogPackageStatus[]) {
    this.root = root;
    this.status = status;
  }

  private async online(language: z.infer<typeof locale>, generation: number): Promise<Saved> {
    const response = await fetch(`${ORIGIN}/api/catalog/packages?locale=${language}`, {
      method: 'GET', headers: { Accept: 'application/json' }, cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json') || !response.body
      || Number(response.headers.get('content-length') ?? 0) > MAX_BYTES) throw new Error();
    const reader = response.body.getReader(), chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const part = await reader.read(); if (part.done) break;
        length += part.value.length; if (length > MAX_BYTES) throw new Error(); chunks.push(part.value);
      }
    } catch (error) { await reader.cancel().catch(() => {}); throw error; }
    finally { reader.releaseLock(); }
    const data = envelope.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (data.locale && data.locale !== language) throw new Error();
    if (new Set(data.packages.map(item => item.slug)).size !== data.packages.length) throw new Error();
    const value = { checkedAt: new Date().toISOString(), data };
    if (this.generations.get(language) !== generation) return this.cache.get(language) ?? value;
    this.cache.set(language, value);
    this.stale.delete(language);
    // A disk error must not discard a successful network response.
    // Serialize publication so an older rename cannot overwrite a newer snapshot.
    const write = (this.writes.get(language) ?? Promise.resolve()).then(async () => {
      if (this.generations.get(language) !== generation) return;
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const path = join(this.root, `directory-${language}.json`), next = `${path}.${crypto.randomUUID()}.next`;
      await writeFile(next, JSON.stringify(value), { mode: 0o600 });
      if (this.generations.get(language) === generation) await rename(next, path);
    }).catch(() => { /* The in-memory copy remains available. */ });
    this.writes.set(language, write);
    await write;
    return value;
  }

  async search(input: Input = {}) {
    const parsed = packageDirectoryInput.safeParse(input);
    if (!parsed.success) throw new DomainError('validation_error', m.srv_catalog_directory_invalid());
    const { q, kind, page = 1, perPage = 24, refresh = false } = parsed.data, language = parsed.data.locale ?? getLocale();
    let value = this.cache.get(language);
    if (!value || refresh || Date.now() - Date.parse(value.checkedAt) >= 5 * 60_000) {
      const generation = (this.generations.get(language) ?? 0) + 1;
      this.generations.set(language, generation);
      try { value = await this.online(language, generation); }
      catch {
        if (this.generations.get(language) === generation) this.stale.add(language);
        value = this.cache.get(language);
        if (!value) {
          try {
            const bytes = await readFile(join(this.root, `directory-${language}.json`));
            if (bytes.length > MAX_BYTES) throw new Error();
            value = saved.parse(JSON.parse(bytes.toString('utf8')));
            if (value.data.locale && value.data.locale !== language) throw new Error();
            if (this.generations.get(language) === generation) this.cache.set(language, value);
          } catch { throw new DomainError('internal_error', m.srv_catalog_directory_unavailable()); }
        }
      }
    }
    const stale = this.stale.has(language);
    const all = value.data.packages.filter(item => !q || fold(`${item.name} ${item.description}`).includes(fold(q)));
    const counts = Object.fromEntries(KINDS.map(type => [type, all.filter(item => item.kind === type).length])) as Record<typeof KINDS[number], number>;
    const matches = all.filter(item => !kind || item.kind === kind);
    const selected = matches.slice((page - 1) * perPage, page * perPage);
    const states = new Map(this.status(selected.map(item => ({ id: item.slug, version: item.version }))).map(state => [state.id, state.state]));
    return { schemaVersion: 1 as const, locale: language, source: stale ? 'cached' as const : 'online' as const, stale,
      checkedAt: value.checkedAt, counts, packages: selected.map(item => ({ ...item, id: String(item.id),
        portraits: (item.portraits ?? []).map(portrait => ({ id: portrait.id, name: portrait.name, avatarUrl: portrait.hasAvatar
          ? `${ORIGIN}/catalog/assets/${item.slug}/${encodeURIComponent(item.version)}/${encodeURIComponent(portrait.id)}?preview=1` : null })),
        url: `${ORIGIN}/${language}/catalog/${item.slug}?version=${encodeURIComponent(item.version)}`, state: states.get(item.slug) ?? 'available' as const,
      })), pagination: { page, perPage, total: matches.length, lastPage: Math.max(1, Math.ceil(matches.length / perPage)) } };
  }
}
