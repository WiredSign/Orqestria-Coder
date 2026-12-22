/** Fixed-origin, validated catalog discovery. Only published metadata can select clone sources. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { getLocale, m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import { layout } from '../layout.ts';
import { PROJECT_FOUNDATIONS } from './projectFoundationDefinitions.ts';
import { SEMVER } from './bundle.ts';

const ORIGIN = 'https://orqestria.com';
const MAX_BYTES = 1024 * 1024;
const kinds = z.enum(['application', 'starter', 'generator', 'reference']);
const locales = z.enum(['en', 'hu', 'de']);
const slug = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/);
const text = z.string().max(16000);
const https = z.string().max(2048).refine(value => {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.port; } catch { return false; }
});
const ownUrl = https.refine(value => new URL(value).origin === ORIGIN);
const entry = z.object({
  slug, name: z.string().max(200), kind: kinds, repoUrl: https,
  categoryIds: z.array(slug).max(30), stack: z.array(z.string().max(200)).max(30), licenseLabel: z.string().max(500),
  archived: z.boolean().nullable(), defaultBranch: z.string().max(300).nullable(), checkedAt: z.string().max(50),
  sourceUrls: z.array(https).max(30), summary: text, why: text, businessFit: z.array(text).max(30),
  limitations: z.array(text).max(30), gettingStarted: text, url: ownUrl, markdownUrl: ownUrl,
  startProjectUrl: z.string().max(300).refine(value => /^orqestria:\/\/catalog\/project\?repository=[a-z0-9-]+$/.test(value)),
  recommendedTeam: z.object({ package: z.object({ slug, version: z.string().max(100).regex(SEMVER) }),
    members: z.array(z.object({ name: z.string().min(1).max(120), role: z.string().min(1).max(4000) })).min(1).max(100),
  }).nullish(),
}).refine(value => value.startProjectUrl === `orqestria://catalog/project?repository=${value.slug}`);
const category = z.object({ id: slug, title: z.string().max(300), intro: text, count: z.number().int().nonnegative(), url: ownUrl });
const envelope = { schemaVersion: z.literal(1), locale: locales, checkedAt: z.string().max(50), categories: z.array(category).max(100) };
const listing = z.object({ ...envelope, repositories: z.array(entry).max(50), pagination: z.object({
  page: z.number().int().min(1), perPage: z.number().int().min(1).max(50), total: z.number().int().nonnegative().max(100000), lastPage: z.number().int().nonnegative().max(10000),
}) });
const detail = z.object({ ...envelope, repository: entry });
const searchInput = z.object({ query: z.string().trim().max(200).optional(), category: slug.optional(), kind: kinds.optional(), page: z.number().int().min(1).max(1000).optional(), perPage: z.number().int().min(1).max(50).optional(), locale: locales.optional(), refresh: z.boolean().optional() }).strict();
const snapshot = z.object({ researchedAt: z.string(), repositories: z.array(z.object({
  id: slug, name: z.string(), repoUrl: https, categories: z.array(slug), stack: z.array(z.string()), licenseLabel: z.string(),
  summary: z.string(), recommendation: z.string(), limitations: z.string(), kind: kinds.optional(),
  catalogUrls: z.object({ en: ownUrl, hu: ownUrl, de: ownUrl }), sources: z.array(https),
})).max(1000) });
type Options = { snapshotPath?: string; fetch?: typeof fetch; now?: () => number };
export type RepositoryDirectoryEntry = z.infer<typeof entry>;
export type RepositoryDirectoryListing = z.infer<typeof listing> & { source: 'online' | 'bundled'; stale: boolean; contentLocale?: 'en' };
export type RepositoryDirectoryDetail = z.infer<typeof detail> & { source: 'online' | 'bundled'; stale: boolean; contentLocale?: 'en' };
export type RepositoryCandidates = Omit<RepositoryDirectoryListing, 'pagination'>;
type Data = z.infer<typeof listing> | z.infer<typeof detail>;
const invalid = () => new DomainError('validation_error', m.srv_repository_directory_invalid());
const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

export class RepositoryDirectory {
  private readonly options: Options;
  private readonly cache = new Map<string, { expires: number; data: Data }>();
  private readonly requests = new Map<string, number>();
  private sequence = 0;
  constructor(options: Options = {}) { this.options = options; }
  private locale(value?: 'en' | 'hu' | 'de') { return value ?? getLocale(); }
  private async online(url: URL, single: boolean, refresh = false): Promise<Data> {
    const key = url.href, now = this.options.now?.() ?? Date.now();
    const cached = this.cache.get(key);
    if (!refresh && cached && cached.expires > now) return structuredClone(cached.data);
    const sequence = ++this.sequence;
    this.requests.set(key, sequence);
    try {
      const response = await (this.options.fetch ?? fetch)(url, { method: 'GET', headers: { Accept: 'application/json' }, cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(5000) }); // i18n-ignore: protocol header
      if (single && [404, 410].includes(response.status)) throw new DomainError('not_found', m.srv_catalog_repository_missing());
      if (!response.ok || !response.headers.get('content-type')?.includes('application/json') || Number(response.headers.get('content-length') ?? 0) > MAX_BYTES || !response.body) throw new Error();
      const reader = response.body.getReader();
      let bytes = 0;
      const chunks: Uint8Array[] = [];
      try {
        for (;;) {
          const result = await reader.read(); if (result.done) break;
          bytes += result.value.length; if (bytes > MAX_BYTES) throw new Error(); chunks.push(result.value);
        }
      } catch (error) { await reader.cancel().catch(() => {}); throw error; }
      finally { reader.releaseLock(); }
      // Zod strips unknown keys: no private metadata or remote command/config fields reach agents.
      const data = (single ? detail : listing).parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      if (data.locale !== url.searchParams.get('locale')) throw new Error();
      if (single && 'repository' in data && data.repository.slug !== url.pathname.split('/').at(-1)) throw new Error();
      if (this.requests.get(key) === sequence) {
        if (this.cache.size >= 64) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(key, { expires: now + 5 * 60_000, data });
      }
      return structuredClone(data);
    } catch (error) {
      // A failed refresh must not make the preceding response look current again.
      if (this.requests.get(key) === sequence) this.cache.delete(key);
      throw error;
    } finally {
      if (this.requests.get(key) === sequence) this.requests.delete(key);
    }
  }
  async bundled(locale: 'en' | 'hu' | 'de') {
    try {
      const source = snapshot.parse(JSON.parse(await readFile(this.options.snapshotPath ?? join(layout.builtinSkillDir, 'business-project-foundations/references/repositories.json'), 'utf8')));
      const say = (id: string, field: string) => (m as unknown as Record<string, (inputs: Record<string, never>, options: { locale: 'en' | 'hu' | 'de' }) => string>)[`catalog_foundations_${id.replaceAll('-', '_')}_${field}`]!({}, { locale });
      return { schemaVersion: 1 as const, locale, contentLocale: 'en' as const, checkedAt: source.researchedAt, source: 'bundled' as const, stale: true,
        categories: PROJECT_FOUNDATIONS.map(item => ({ id: item.id, title: say(item.id, 'title'), intro: say(item.id, 'intro'), count: source.repositories.filter(repo => repo.categories.includes(item.id)).length, url: `${ORIGIN}/${locale}/catalog/collections/${item.id}` })),
        repositories: source.repositories.map(repo => ({
          slug: repo.id, name: repo.name, kind: repo.kind ?? 'application', repoUrl: repo.repoUrl, categoryIds: repo.categories,
          stack: repo.stack, licenseLabel: repo.licenseLabel, archived: null, defaultBranch: null, checkedAt: source.researchedAt,
          sourceUrls: repo.sources, summary: repo.summary, why: repo.recommendation, businessFit: [repo.recommendation],
          limitations: [repo.limitations], gettingStarted: '', url: repo.catalogUrls[locale],
          markdownUrl: `${ORIGIN}/catalog/repositories/${repo.id}.md?locale=${locale}`,
          startProjectUrl: `orqestria://catalog/project?repository=${repo.id}`,
        })) };
    } catch { throw new DomainError('internal_error', m.srv_repository_directory_unavailable()); }
  }
  async search(input: z.infer<typeof searchInput> = {}): Promise<RepositoryDirectoryListing> {
    const parsed = searchInput.safeParse(input); if (!parsed.success) throw invalid();
    const { query, category: categoryId, kind, page = 1, perPage = 10, refresh = false } = parsed.data, locale = this.locale(parsed.data.locale);
    const url = new URL('/api/catalog/repositories', ORIGIN);
    url.search = new URLSearchParams({ locale, page: String(page), per_page: String(perPage), ...(query ? { q: query } : {}), ...(categoryId ? { category: categoryId } : {}), ...(kind ? { kind } : {}) }).toString();
    try { return { ...(await this.online(url, false, refresh) as z.infer<typeof listing>), source: 'online', stale: false }; } catch { /* An explicitly dated offline directory remains available. */ }
    const { repositories, ...meta } = await this.bundled(locale);
    const matches = repositories.filter(repo => (!categoryId || repo.categoryIds.includes(categoryId)) && (!kind || repo.kind === kind)
      && (!query || fold([repo.name, repo.summary, repo.why, ...repo.stack, ...repo.categoryIds].join(' ')).includes(fold(query))));
    return { ...meta, repositories: matches.slice((page - 1) * perPage, page * perPage), pagination: { page, perPage, total: matches.length, lastPage: Math.max(1, Math.ceil(matches.length / perPage)) } };
  }
  /** Every new recommendation checks the current catalog; pages from different sources are never mixed. */
  async candidates(locale: 'en' | 'hu' | 'de'): Promise<RepositoryCandidates> {
    const first = await this.search({ locale, perPage: 50, refresh: true });
    if (first.source === 'bundled') return this.bundled(locale);
    const repositories = [...first.repositories];
    if (first.pagination.lastPage > 20) throw invalid();
    for (let page = 2; page <= first.pagination.lastPage; page++) {
      const next = await this.search({ locale, page, perPage: 50, refresh: true });
      if (next.source !== 'online' || next.checkedAt !== first.checkedAt || next.pagination.total !== first.pagination.total) return this.bundled(locale);
      repositories.push(...next.repositories);
    }
    if (repositories.length !== first.pagination.total || new Set(repositories.map(repo => repo.slug)).size !== repositories.length) throw invalid();
    const { pagination: _pagination, ...meta } = first;
    return { ...meta, repositories: repositories.filter(repo => repo.archived !== true) };
  }
  async get(id: string, options: { locale?: 'en' | 'hu' | 'de'; refresh?: boolean } = {}): Promise<RepositoryDirectoryDetail> {
    if (!slug.safeParse(id).success || !z.object({ locale: locales.optional(), refresh: z.boolean().optional() }).strict().safeParse(options).success) throw invalid();
    const locale = this.locale(options.locale), url = new URL(`/api/catalog/repositories/${id}`, ORIGIN);
    url.searchParams.set('locale', locale);
    try { return { ...(await this.online(url, true, options.refresh) as z.infer<typeof detail>), source: 'online', stale: false }; }
    catch (error) { if (error instanceof DomainError && error.code === 'not_found') throw error; /* Network failure keeps a dated known reference available. */ }
    const { repositories, ...meta } = await this.bundled(locale);
    const repository = repositories.find(repo => repo.slug === id);
    if (!repository) throw new DomainError('not_found', m.srv_catalog_repository_missing());
    return { ...meta, repository };
  }
}
