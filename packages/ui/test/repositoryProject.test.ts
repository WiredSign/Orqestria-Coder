import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { m } from '@orqestria/i18n';
import { leaveCatalogPage, renderCatalogPage } from '../app/catalog';
import { chooseProjectLocation } from '../app/folderPicker';
import { ApiError, OrqestriaClient, type RepositoryProjectPreview } from '../src/client/api';

vi.mock('../app/folderPicker', () => ({ chooseProjectLocation: vi.fn(), openLocationPicker: vi.fn() }));
const route = '#/catalog?repository=krayin';
const preview: RepositoryProjectPreview = {
  repository: {id: 'krayin', name: 'Krayin CRM', repoUrl: 'https://github.com/krayin/laravel-crm', categoryId: 'crm', kind: 'application'},
  agents: [
    {id: 'orion', name: 'Orion', role: 'Architect', available: true, enabled: true},
    {name: 'Lara', role: 'Laravel developer', available: false, enabled: null},
    {id: 'atlas', name: 'Atlas', role: 'Reviewer', available: true, enabled: false},
  ],
};
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  return {promise: new Promise<T>((yes, no) => {resolve = yes; reject = no;}), resolve: (value: T) => resolve(value), reject: (error: unknown) => reject(error)};
}
function mock() {
  return {
    repositoryProjectPreview: vi.fn().mockResolvedValue(structuredClone(preview)),
    createRepositoryProject: vi.fn().mockResolvedValue({projectId: 'new-project'}),
    setupState: vi.fn().mockResolvedValue({platform: 'darwin'}),
    catalogLibrary: vi.fn(), catalogPreview: vi.fn(), catalogInstall: vi.fn(),
  };
}
describe('repository project preview', () => {
  let root: HTMLElement;
  beforeEach(() => {
    leaveCatalogPage(); vi.clearAllMocks();
    root = document.createElement('main'); document.body.replaceChildren(root);
  });
  afterEach(() => {leaveCatalogPage(); vi.unstubAllGlobals();});
  const inputs = (root: HTMLElement) => ({name: root.querySelector<HTMLInputElement>('#catalog-repository-name')!, parent: root.querySelector<HTMLInputElement>('#catalog-repository-parent')!});
  const submit = (root: HTMLElement) => root.querySelector('form')!.dispatchEvent(new Event('submit', {cancelable: true}));

  it('previews only the curated source and team without creating or installing anything', async () => {
    const client = mock();
    await renderCatalogPage(root, {client: client as unknown as OrqestriaClient, route});
    expect(client.repositoryProjectPreview).toHaveBeenCalledExactlyOnceWith('krayin');
    expect(client.catalogLibrary).not.toHaveBeenCalled();
    expect(client.catalogInstall).not.toHaveBeenCalled();
    expect(client.createRepositoryProject).not.toHaveBeenCalled();
    expect(root.querySelector('.catalog-repository-source')?.getAttribute('href')).toBe(preview.repository.repoUrl);
    expect(root.textContent).toContain('Orion');
    expect(root.textContent).toContain(m.catalog_repositories_agent_added());
    expect(root.textContent).toContain(m.catalog_repositories_agent_disabled());
    expect(root.textContent).toContain(m.catalog_repositories_scope());
    for (const field of Object.values(inputs(root))) expect(field.labels?.length).toBe(1);
    submit(root); await settle();
    expect(client.createRepositoryProject).not.toHaveBeenCalled();
  });

  it.each([
    `${route}&parentPath=/tmp`, `${route}&url=https://evil.test`, `${route}&repository=erpnext`,
    `${route}&package=other&version=1.0.0`, '#/catalog?repository=../etc', '#/catalog?repository=',
  ])('rejects additional or invalid instructions in a browser route: %s', async badRoute => {
    const client = mock();
    await renderCatalogPage(root, {client: client as unknown as OrqestriaClient, route: badRoute});
    expect(client.repositoryProjectPreview).not.toHaveBeenCalled();
    expect(root.textContent).toContain(m.catalog_repositories_invalid_link());
  });

  it('renders repository and agent names as text and refuses executable source links', async () => {
    const client = mock();
    client.repositoryProjectPreview.mockResolvedValueOnce({...preview, repository: {...preview.repository, name: '<script>bad</script>'}, agents: [{...preview.agents[0], name: '<img src=x onerror=bad()>', role: '<b>role</b>'}]});
    await renderCatalogPage(root, {client: client as unknown as OrqestriaClient, route});
    expect(root.querySelector('script,img,b')).toBeNull();
    expect(root.textContent).toContain('<script>bad</script>');
    client.repositoryProjectPreview.mockResolvedValue({...preview, repository: {...preview.repository, repoUrl: 'javascript:bad()'}});
    await renderCatalogPage(root, {client: client as unknown as OrqestriaClient, route});
    expect(root.querySelector('form')).toBeNull();
    expect(root.querySelector('a[href^="javascript:"]')).toBeNull();
  });

  it('requires an explicit valid destination, locks a pending clone, and opens the created project', async () => {
    const client = mock(), pending = deferred<{projectId: string}>(), onProjectCreated = vi.fn().mockResolvedValue(undefined);
    client.createRepositoryProject.mockReturnValue(pending.promise);
    await renderCatalogPage(root, {client: client as unknown as OrqestriaClient, route, onProjectCreated});
    const {name, parent} = inputs(root); name.value = ' My CRM '; parent.value = ' /Users/me/Projects ';
    submit(root); submit(root);
    expect(client.createRepositoryProject).toHaveBeenCalledTimes(1);
    expect(client.createRepositoryProject).toHaveBeenCalledWith('krayin', {name: 'My CRM', parentPath: '/Users/me/Projects'}, expect.any(String));
    expect(name.disabled).toBe(true); expect(parent.disabled).toBe(true);
    expect(root.querySelector('form')?.getAttribute('aria-busy')).toBe('true');
    expect(root.textContent).toContain(m.catalog_repositories_creating());
    pending.resolve({projectId: 'new-project'}); await settle();
    expect(onProjectCreated).toHaveBeenCalledWith('new-project', expect.any(Function));
    expect(root.querySelector<HTMLButtonElement>('button[type=submit]')?.disabled).toBe(true);
    submit(root); await settle(); expect(client.createRepositoryProject).toHaveBeenCalledTimes(1);
  });

  it('reuses the idempotency key after a lost response and replaces it for a different destination', async () => {
    const client = mock(); client.createRepositoryProject.mockRejectedValue(new ApiError(0, 'runtime_unreachable', 'Offline', null));
    await renderCatalogPage(root, {client: client as unknown as OrqestriaClient, route});
    const {parent} = inputs(root); parent.value = '/Users/me/Projects';
    submit(root); await settle();
    expect(root.textContent).toContain('Offline');
    submit(root); await settle();
    expect(client.createRepositoryProject.mock.calls[1]?.[2]).toBe(client.createRepositoryProject.mock.calls[0]?.[2]);
    parent.value = '/Users/me/Other'; submit(root); await settle();
    expect(client.createRepositoryProject.mock.calls[2]?.[2]).not.toBe(client.createRepositoryProject.mock.calls[0]?.[2]);
  });

  it('passes the reviewed live metadata pin when creating a repository project', async () => {
    const client=mock();client.repositoryProjectPreview.mockResolvedValue({...structuredClone(preview),previewId:'live-metadata-pin'});
    await renderCatalogPage(root,{client:client as unknown as OrqestriaClient,route:'#/catalog?repository=krayin'});
    inputs(root).name.value='Pinned CRM';inputs(root).parent.value='/Users/me/Projects';submit(root);await settle();
    expect(client.createRepositoryProject).toHaveBeenCalledWith('krayin',{name:'Pinned CRM',parentPath:'/Users/me/Projects',previewId:'live-metadata-pin'},expect.any(String));
  });
  it('keeps a completed clone locked when refreshing the app fails and retries only opening it', async () => {
    const client = mock(), onProjectCreated = vi.fn().mockRejectedValueOnce(new Error('refresh failed')).mockResolvedValue(undefined);
    await renderCatalogPage(root, {client: client as unknown as OrqestriaClient, route, onProjectCreated});
    inputs(root).parent.value = '/Users/me/Projects'; submit(root); await settle();
    expect(root.textContent).toContain(m.catalog_repositories_open_failed());
    const open = [...root.querySelectorAll('button')].find(button => button.textContent === m.catalog_repositories_open())!;
    expect(open.hidden).toBe(false); open.click(); await settle();
    expect(onProjectCreated).toHaveBeenCalledTimes(2);
    expect(client.createRepositoryProject).toHaveBeenCalledTimes(1);
  });

  it('discards late previews after navigating away', async () => {
    const client = mock(), pending = deferred<RepositoryProjectPreview>();
    client.repositoryProjectPreview.mockReturnValue(pending.promise);
    const rendering = renderCatalogPage(root, {client: client as unknown as OrqestriaClient, route});
    leaveCatalogPage(); root.textContent = 'Other page'; pending.resolve(preview); await rendering;
    expect(root.textContent).toBe('Other page');
  });

  it('does not select a project when its clone completes after navigation', async () => {
    const client = mock(), pending = deferred<{projectId: string}>(), onProjectCreated = vi.fn();
    client.createRepositoryProject.mockReturnValue(pending.promise);
    await renderCatalogPage(root, {client: client as unknown as OrqestriaClient, route, onProjectCreated});
    inputs(root).parent.value = '/Users/me/Projects'; submit(root);
    leaveCatalogPage(); root.textContent = 'Other page'; pending.resolve({projectId: 'new-project'}); await settle();
    expect(root.textContent).toBe('Other page'); expect(onProjectCreated).not.toHaveBeenCalled();
  });

  it('uses the existing native-aware folder picker and never creates a project from a folder choice', async () => {
    const client = mock(); vi.mocked(chooseProjectLocation).mockResolvedValue({path: '/Users/me/Projects', empty: false});
    await renderCatalogPage(root, {client: client as unknown as OrqestriaClient, route});
    [...root.querySelectorAll('button')].find(button => button.textContent === m.catalog_choose_folder())!.click(); await settle();
    expect(chooseProjectLocation).toHaveBeenCalledWith(client, undefined, true);
    expect(inputs(root).parent.value).toBe('/Users/me/Projects'); expect(client.createRepositoryProject).not.toHaveBeenCalled();
  });

  it('can retry a preview failure without touching the filesystem', async () => {
    const client = mock(); client.repositoryProjectPreview.mockRejectedValueOnce(new Error('offline'));
    await renderCatalogPage(root, {client: client as unknown as OrqestriaClient, route});
    expect(root.textContent).toContain(m.catalog_repositories_load_failed());
    root.querySelector('button')!.click(); await settle();
    expect(client.repositoryProjectPreview).toHaveBeenCalledTimes(2);
    expect(root.querySelector('form')).not.toBeNull(); expect(client.createRepositoryProject).not.toHaveBeenCalled();
  });
});

describe('repository project client', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('uses authenticated routes and keeps the intent key in a header, with only destination fields in the body', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({projectId: 'created'}), {status: 200}));
    vi.stubGlobal('fetch', fetcher);
    const client = new OrqestriaClient({token: 'owner-token'});
    await client.createRepositoryProject('krayin', {name: 'CRM', parentPath: '/Users/me/Projects'}, 'intent-123');
    expect(fetcher).toHaveBeenCalledWith('/api/catalog/repositories/krayin/projects', expect.objectContaining({method: 'POST',
      headers: expect.objectContaining({Authorization: 'Bearer owner-token', 'Idempotency-Key': 'intent-123', 'Accept-Language': 'en'}),
      body: JSON.stringify({name: 'CRM', parentPath: '/Users/me/Projects'}),
    }));
    fetcher.mockResolvedValue(new Response(JSON.stringify(preview), {status: 200}));
    await client.repositoryProjectPreview('krayin');
    expect(fetcher).toHaveBeenLastCalledWith('/api/catalog/repositories/krayin', expect.objectContaining({method: 'GET', headers: expect.objectContaining({Authorization: 'Bearer owner-token'})}));
  });
});
