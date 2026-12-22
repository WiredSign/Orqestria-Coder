import { afterEach, expect, it, vi } from 'vitest';
import { PackageDirectory } from '../src/catalog/packageDirectory.ts';
import { scratchDir } from './helpers.ts';

afterEach(() => vi.unstubAllGlobals());
const entries = ['agent', 'team', 'skill', 'workflow', 'project'].map((kind, i) => ({ id: i, slug: `new-${kind}`, kind, version: '1.0.0', name: `Új ${kind}`, description: 'Published after the app release' }));

it('filters and paginates all published types and reports actual local state', async () => {
  const remote = vi.fn(async () => Response.json({ locale: 'hu', packages: entries })); vi.stubGlobal('fetch', remote);
  const directory = new PackageDirectory(scratchDir(), () => [{ id: 'new-agent', version: '1.0.0', state: 'partial', installed: 1, total: 2, attention: 0 }]);
  const first = await directory.search({ locale: 'hu', q: 'uj', perPage: 2 });
  expect(first.packages).toHaveLength(2); expect(first.pagination).toMatchObject({ total: 5, lastPage: 3 });
  expect(first.packages[0]).toMatchObject({ state: 'partial', url: 'https://orqestria.com/hu/catalog/new-agent?version=1.0.0' });
  expect(first.counts).toEqual({ agent: 1, team: 1, skill: 1, workflow: 1, project: 1 });
  expect((await directory.search({ locale: 'hu', kind: 'workflow' })).packages[0]?.slug).toBe('new-workflow');
  expect(remote).toHaveBeenCalledTimes(1);
});

it('retains a validated locale-specific offline list across a runtime restart', async () => {
  const root = scratchDir(); vi.stubGlobal('fetch', async () => Response.json({ locale: 'hu', packages: entries }));
  const original = await new PackageDirectory(root, () => []).search({ locale: 'hu' });
  vi.stubGlobal('fetch', async () => { throw new Error('offline'); });
  const again = await new PackageDirectory(root, () => []).search({ locale: 'hu' });
  expect(again).toMatchObject({ source: 'cached', stale: true, checkedAt: original.checkedAt, packages: original.packages });
  await expect(new PackageDirectory(root, () => []).search({ locale: 'de' })).rejects.toThrow();
});

it.each([
  () => Response.json({ locale: 'de', packages: entries }),
  () => Response.json({ packages: [entries[0], entries[0]] }),
  () => Response.json({ packages: [{ ...entries[0], slug: '../private' }] }),
  () => new Response('large', { headers: { 'Content-Type': 'application/json', 'Content-Length': String(5 * 1024 * 1024) } }),
  () => new Response('<html>login</html>', { headers: { 'Content-Type': 'text/html' } }),
])('rejects invalid remote catalogs without pretending an empty list succeeded', async response => {
  vi.stubGlobal('fetch', async () => response());
  await expect(new PackageDirectory(scratchDir(), () => []).search({ locale: 'hu' })).rejects.toThrow();
});

it('drops remote operational properties and constructs its own first-party detail link', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ packages: [{ ...entries[0], command: 'run me', url: 'https://untrusted.invalid', downloadUrl: 'file:///etc/passwd' }] }));
  const result = await new PackageDirectory(scratchDir(), () => []).search({ locale: 'en' });
  expect(result.packages[0]).not.toHaveProperty('command'); expect(result.packages[0]).not.toHaveProperty('downloadUrl');
  expect(result.packages[0]?.url).toBe('https://orqestria.com/en/catalog/new-agent?version=1.0.0');
});

it('keeps the offline indication when filtering after a failed refresh until a successful refresh', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ packages: entries }));
  const directory = new PackageDirectory(scratchDir(), () => []);
  await directory.search({ locale: 'hu' });
  vi.stubGlobal('fetch', async () => { throw new Error('offline'); });
  expect(await directory.search({ locale: 'hu', refresh: true })).toMatchObject({ source: 'cached', stale: true });
  expect(await directory.search({ locale: 'hu', kind: 'agent' })).toMatchObject({ source: 'cached', stale: true });
  vi.stubGlobal('fetch', async () => Response.json({ packages: entries }));
  expect(await directory.search({ locale: 'hu', refresh: true })).toMatchObject({ source: 'online', stale: false });
});

it('retains the newest refresh in memory and on disk when an older request finishes last', async () => {
  const root = scratchDir(), directory = new PackageDirectory(root, () => []);
  let resolveOld!: (response: Response) => void;
  vi.stubGlobal('fetch', vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { resolveOld = resolve; }))
    .mockImplementationOnce(async () => Response.json({ packages: [{ ...entries[0], version: '2.0.0' }] })));
  const older = directory.search({ locale: 'hu', refresh: true });
  await directory.search({ locale: 'hu', refresh: true });
  resolveOld(Response.json({ packages: [{ ...entries[0], version: '1.0.0' }] }));
  await older;
  expect((await directory.search({ locale: 'hu' })).packages[0]?.version).toBe('2.0.0');
  vi.stubGlobal('fetch', async () => { throw new Error('offline'); });
  expect((await new PackageDirectory(root, () => []).search({ locale: 'hu' })).packages[0]?.version).toBe('2.0.0');
});


it('preserves portrait identities offline and constructs pinned first-party image URLs', async () => {
  const root=scratchDir();
  vi.stubGlobal('fetch', async () => Response.json({packages:[{...entries[0],version:'1.0.0+abc',portraits:[{id:'agent-one',name:'Alex',hasAvatar:true,url:'https://untrusted.invalid'},{id:'agent-two',name:'Sam',hasAvatar:false}]}]}));
  const result=await new PackageDirectory(root,()=>[]).search();
  expect(result.packages[0]?.portraits).toEqual([
    {id:'agent-one',name:'Alex',avatarUrl:'https://orqestria.com/catalog/assets/new-agent/1.0.0%2Babc/agent-one?preview=1'},
    {id:'agent-two',name:'Sam',avatarUrl:null},
  ]);
  vi.stubGlobal('fetch',async()=>{throw new Error('offline');});
  expect((await new PackageDirectory(root,()=>[]).search()).packages).toEqual(result.packages);
});
