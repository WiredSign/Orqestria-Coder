import { expect, it, vi } from 'vitest';
import { RepositoryDirectory } from '../src/catalog/repositoryDirectory.ts';

const repository = { slug: 'new-kit', name: 'New kit', kind: 'starter', repoUrl: 'https://github.com/example/new-kit', categoryIds: [], stack: [], licenseLabel: 'MIT', archived: false, defaultBranch: 'main', checkedAt: '2026-10-26', sourceUrls: [], summary: '', why: '', businessFit: [], limitations: [], gettingStarted: '', url: 'https://orqestria.com/en/catalog/repositories/new-kit', markdownUrl: 'https://orqestria.com/catalog/repositories/new-kit.md', startProjectUrl: 'orqestria://catalog/project?repository=new-kit' };
const listing = (name: string) => Response.json({ schemaVersion: 1, locale: 'en', checkedAt: '2026-10-26', categories: [], repositories: [{ ...repository, name }], pagination: { page: 1, perPage: 10, total: 1, lastPage: 1 } });

it('does not call a failed refreshed repository catalog current on the next cached read', async () => {
  let offline = false;
  const directory = new RepositoryDirectory({ fetch: vi.fn(async () => { if (offline) throw Error('offline'); return listing('Published'); }) });
  await directory.search({ locale: 'en' }); offline = true;
  expect(await directory.search({ locale: 'en', refresh: true })).toMatchObject({ source: 'bundled', stale: true });
  expect(await directory.search({ locale: 'en' })).toMatchObject({ source: 'bundled', stale: true });
});

it('an older in-flight repository response cannot replace a newer refreshed snapshot', async () => {
  let finishOld!: (value: Response) => void;
  const fetcher = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { finishOld = resolve; })).mockResolvedValueOnce(listing('Newer'));
  const directory = new RepositoryDirectory({ fetch: fetcher });
  const old = directory.search({ locale: 'en', refresh: true });
  expect((await directory.search({ locale: 'en', refresh: true })).repositories[0]!.name).toBe('Newer');
  finishOld(listing('Older')); await old;
  expect((await directory.search({ locale: 'en' })).repositories[0]!.name).toBe('Newer');
});
