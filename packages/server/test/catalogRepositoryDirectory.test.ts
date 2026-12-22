import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RepositoryDirectory } from '../src/catalog/repositoryDirectory.ts';

const repo = {
  slug: 'test-kit', name: 'Test Kit', kind: 'starter', repoUrl: 'https://github.com/example/test-kit', categoryIds: ['web-starters'], stack: ['PHP'], licenseLabel: 'MIT', archived: false, defaultBranch: 'main', checkedAt: '2026-10-25', sourceUrls: ['https://github.com/example/test-kit'], summary: 'A sample starter', why: 'Build a portal', businessFit: ['Portals'], limitations: ['Configure authentication'], gettingStarted: 'Read the upstream guide', url: 'https://orqestria.com/en/catalog/repositories/test-kit', markdownUrl: 'https://orqestria.com/catalog/repositories/test-kit.md?locale=en', startProjectUrl: 'orqestria://catalog/project?repository=test-kit',
};
const meta = { schemaVersion: 1, locale: 'en', checkedAt: '2026-10-25', categories: [] };
const list = { ...meta, repositories: [repo], pagination: { page: 1, perPage: 10, total: 1, lastPage: 1 } };
const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
let dir: string, snapshotPath: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'catalog-directory-')); snapshotPath = join(dir, 'repositories.json');
  await writeFile(snapshotPath, JSON.stringify({ researchedAt: '2026-10-25', repositories: [{
    id: repo.slug, name: repo.name, repoUrl: repo.repoUrl, categories: repo.categoryIds, stack: repo.stack, licenseLabel: repo.licenseLabel,
    summary: repo.summary, recommendation: repo.why, limitations: repo.limitations[0], kind: repo.kind,
    catalogUrls: { en: repo.url, hu: repo.url.replace('/en/', '/hu/'), de: repo.url.replace('/en/', '/de/') }, sources: repo.sourceUrls,
  }] }));
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
describe('read-only repository directory', () => {
  it('refreshes all published candidates and preserves new recommended teams without a release', async () => {
    let name = 'First publication';
    const team = { package: { slug: 'new-team', version: '1.0.0' }, members: [{ name: 'New expert', role: 'New domain expert' }] };
    const fetcher = vi.fn(async () => json({ ...list, repositories: [{ ...repo, name, recommendedTeam: team }] }));
    const directory = new RepositoryDirectory({ snapshotPath, fetch: fetcher });
    const first = await directory.candidates('en');
    expect(first).toMatchObject({ source: 'online', stale: false, repositories: [{ name, recommendedTeam: team }] });
    name = 'Second publication';
    expect((await directory.candidates('en')).repositories[0]!.name).toBe(name);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('does not revive an authoritatively removed repository from the bundled reference', async () => {
    const directory = new RepositoryDirectory({ snapshotPath, fetch: vi.fn(async () => new Response('', { status: 404 })) });
    await expect(directory.get('test-kit', { locale: 'en' })).rejects.toMatchObject({ code: 'not_found' });
  });
  it('uses only fixed HTTPS GETs and whitelists the public response', async () => {
    const fetcher = vi.fn(async () => json({ ...list, ownerToken: 'not-public', repositories: [{ ...repo, command: 'never execute' }] }));
    const directory = new RepositoryDirectory({ snapshotPath, fetch: fetcher });
    const result = await directory.search({ query: 'portal & PHP', category: 'web-starters', kind: 'starter', locale: 'en' });
    expect(result).toEqual({ ...list, source: 'online', stale: false });
    const [url, options] = fetcher.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.origin).toBe('https://orqestria.com'); expect(url.pathname).toBe('/api/catalog/repositories');
    expect(url.searchParams.get('q')).toBe('portal & PHP'); expect(url.searchParams.get('per_page')).toBe('10');
    expect(options).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'error', headers: { Accept: 'application/json' } });
  });
  it('caches validated responses briefly and never leaks caller mutations into the cache', async () => {
    let now = 100; const fetcher = vi.fn(async () => json(list));
    const directory = new RepositoryDirectory({ snapshotPath, fetch: fetcher, now: () => now });
    const first = await directory.search({ locale: 'en' }) as unknown as typeof list; first.repositories[0]!.name = 'Changed';
    expect((await directory.search({ locale: 'en' }) as unknown as typeof list).repositories[0]!.name).toBe('Test Kit');
    expect(fetcher).toHaveBeenCalledTimes(1); now += 300001;
    await directory.search({ locale: 'en' }); expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('exposes dated English bundled evidence with explicit stale provenance on network failure', async () => {
    const directory = new RepositoryDirectory({ snapshotPath, fetch: vi.fn(async () => { throw new Error(); }) });
    const result = await directory.search({ locale: 'hu', query: 'PHP', kind: 'starter', category: 'web-starters' });
    expect(result).toMatchObject({ source: 'bundled', stale: true, contentLocale: 'en', locale: 'hu', checkedAt: '2026-10-25', pagination: { total: 1 } });
    expect(await directory.get('test-kit', { locale: 'de' })).toMatchObject({ repository: { url: repo.url.replace('/en/', '/de/'), archived: null, defaultBranch: null } });
    expect(await directory.search({ kind: 'generator' })).toMatchObject({ repositories: [], pagination: { total: 0 } });
  });
  it.each([
    () => json({ ...list, repositories: [{ ...repo, repoUrl: 'http://127.0.0.1/secret' }] }),
    () => json({ ...list, locale: 'de' }),
    () => json({ ...list, repositories: [{ ...repo, startProjectUrl: 'orqestria://catalog/project?repository=other' }] }),
    () => new Response('x'.repeat(1024 * 1024 + 1), { headers: { 'content-type': 'application/json' } }),
    () => new Response('{}', { headers: { 'content-type': 'text/html' } }),
    () => new Response('', { status: 302, headers: { location: 'https://example.com' } }),
  ])('falls back when remote data is invalid, oversized, or redirected', async response => {
    const directory = new RepositoryDirectory({ snapshotPath, fetch: vi.fn(async () => response()) });
    expect(await directory.search({ locale: 'en' })).toMatchObject({ source: 'bundled', stale: true });
  });
  it('checks detail identity and does not adopt arbitrary remote properties', async () => {
    const fetcher = vi.fn(async () => json({ ...meta, repository: { ...repo, slug: 'another-kit' } }));
    const directory = new RepositoryDirectory({ snapshotPath, fetch: fetcher });
    expect(await directory.get('test-kit', { locale: 'en' })).toMatchObject({ source: 'bundled', repository: { slug: 'test-kit' } });
  });
  it('rejects paths, unknown input keys and excessive queries before accessing the network', async () => {
    const fetcher = vi.fn(async () => json(list)); const directory = new RepositoryDirectory({ snapshotPath, fetch: fetcher });
    await expect(directory.get('../secret')).rejects.toMatchObject({ code: 'validation_error' });
    await expect(directory.search({ query: 'x'.repeat(201) })).rejects.toMatchObject({ code: 'validation_error' });
    await expect(directory.search({ url: 'https://evil.test' } as never)).rejects.toMatchObject({ code: 'validation_error' });
    await expect(directory.search({ page: 1001 })).rejects.toMatchObject({ code: 'validation_error' });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('fails explicitly when offline and the bundled reference is unavailable', async () => {
    const directory = new RepositoryDirectory({ snapshotPath: join(dir, 'missing.json'), fetch: vi.fn(async () => { throw new Error(); }) });
    await expect(directory.search()).rejects.toMatchObject({ code: 'internal_error' });
  });
});
