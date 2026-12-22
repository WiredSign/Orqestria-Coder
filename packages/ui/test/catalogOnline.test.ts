import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCatalogBrowser } from '../app/catalogBrowser';
import { renderCatalogPage, leaveCatalogPage } from '../app/catalog';
import { openTemplateGallery } from '../app/projectSkills';
import { OrqestriaClient } from '../src/client/api';

const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const listing = {schemaVersion: 1, locale: 'en', source: 'online', stale: false, checkedAt: '2026-10-26T10:00:00Z', packages: [{id:'future-agent', slug:'future-agent', kind:'agent', name:'Newly published expert', description:'Helps with a new business process.', version:'1.2.0+abc', url:'https://orqestria.com/en/catalog/future-agent', state:'available'}], pagination:{page:1,perPage:24,total:1,lastPage:1},counts:{agent:1,team:0,skill:0,workflow:0,project:0}};
function client() {return {catalogPackages:vi.fn().mockResolvedValue(listing),catalogLibrary:vi.fn().mockResolvedValue({teams:[],installations:[],templates:[]}), agents:vi.fn().mockResolvedValue([]), skills:vi.fn().mockResolvedValue([]), workflows:vi.fn().mockResolvedValue([]),projects:vi.fn().mockResolvedValue([]), catalogPreview:vi.fn(),catalogInstall:vi.fn(), repositoryFoundations:vi.fn().mockResolvedValue({source:'online',stale:false,repositories:[{slug:'future-repo',name:'New starter',summary:'A live source project.',why:'Fits your stack.',stack:['TypeScript'],licenseLabel:'MIT'}],categories:[],pagination:{page:1,perPage:10,total:1,lastPage:1}})};}
const button = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent?.trim() === text)!;
afterEach(() => {leaveCatalogPage();document.querySelectorAll('dialog').forEach(dialog => dialog.close());document.body.replaceChildren();vi.unstubAllGlobals();});

describe('live catalog discovery', () => {
  it.each(['agent', 'team', 'skill', 'workflow', 'project'])('shows a short %s version while linking the exact build and never installs while browsing', async kind => {
    const api=client(),root=document.createElement('main'); document.body.append(root);
    api.catalogPackages.mockResolvedValue({...listing,packages:[{...listing.packages[0]!,kind}]});
    await renderCatalogPage(root,{client:api as unknown as OrqestriaClient});await settle();
    expect(api.catalogPackages).toHaveBeenCalledWith(expect.objectContaining({locale:'en',refresh:true,page:1}),expect.any(AbortSignal));
    const card=root.querySelector<HTMLAnchorElement>('.catalog-browser-card')!;
    expect(card.textContent).toContain('Newly published expert');expect(card.getAttribute('href')).toBe('#/catalog?package=future-agent&version=1.2.0%2Babc');
    const version=card.querySelector('.catalog-browser-card__meta span:last-child')!;
    expect(version.textContent).toBe('1.2.0');expect(version.getAttribute('title')).toBe('1.2.0+abc');
    expect(api.catalogInstall).not.toHaveBeenCalled();expect(root.querySelector<HTMLElement>('#catalog-panel-browse')?.hidden).toBe(false);expect(root.querySelector<HTMLElement>('#catalog-panel-export')?.hidden).toBe(true);
  });
  it('reopens exact package approval without losing the current search', async () => {
    const api=client();api.catalogPreview.mockResolvedValue({previewId:'inspection',package:{id:'future-agent',kind:'agent',version:'1.2.0+abc',root:'a',name:'Newly published expert',description:'',requirements:[]},counts:{agents:1},files:[],warnings:[],installed:false});
    const root=document.createElement('main');document.body.append(root);await renderCatalogPage(root,{client:api as unknown as OrqestriaClient});await settle();
    const search=root.querySelector<HTMLInputElement>('input[type=search]')!;search.value='specialist';
    const card=root.querySelector<HTMLAnchorElement>('.catalog-browser-card')!;
    for(let attempt=1;attempt<=2;attempt++) {
      card.click();await settle();expect(api.catalogPreview).toHaveBeenCalledTimes(attempt);expect(api.catalogPreview).toHaveBeenLastCalledWith({slug:'future-agent',version:'1.2.0+abc'});
      expect(root.querySelector<HTMLDialogElement>('dialog')?.open).toBe(true);root.querySelector<HTMLButtonElement>('button[data-catalog-dismiss]')!.click();expect(search.value).toBe('specialist');
    }
    card.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,ctrlKey:true}));expect(api.catalogPreview).toHaveBeenCalledTimes(2);
  });
  it('refreshes visible installation state after approving a package', async () => {
    const api=client();api.catalogPreview.mockResolvedValue({previewId:'inspection',package:{id:'future-agent',kind:'agent',version:'1.2.0+abc',root:'a',name:'Newly published expert',description:'',requirements:[]},counts:{agents:1},files:[],warnings:[],installed:false});api.catalogInstall.mockResolvedValue({id:'receipt',origin:'future-agent',version:'1.2.0+abc',kind:'agent',installedAt:'2026-10-26T10:00:00Z'});
    const root=document.createElement('main');document.body.append(root);await renderCatalogPage(root,{client:api as unknown as OrqestriaClient,route:'#/catalog?package=future-agent&version=1.2.0%2Babc'});await settle();
    api.catalogPackages.mockResolvedValue({...listing,packages:[{...listing.packages[0],state:'installed'}]});
    const check=root.querySelector<HTMLInputElement>('dialog input[type=checkbox]')!;check.checked=true;check.dispatchEvent(new Event('change'));check.closest('form')!.dispatchEvent(new Event('submit',{cancelable:true}));await settle();
    expect(api.catalogPackages).toHaveBeenCalledTimes(2);expect(root.querySelector('.catalog-browser-card')?.textContent).toContain(m.catalog_installed());
  });
  it('opens the screenshot gallery on live catalog and preserves a separate local-template view', async () => {
    const api=client(); const dialog=openTemplateGallery({client:api as unknown as OrqestriaClient,projectId:'p',templates:[{id:'own',name:'My local template',description:'Local choice',icon:'bx-layer',skills:[],detected:[]}],onInstalled:vi.fn()});await settle();
    expect(api.catalogPackages).toHaveBeenCalledTimes(1);expect(dialog.textContent).toContain('Newly published expert');expect(dialog.querySelector('.ps-template')).toBeNull();
    button(dialog,'Local skill templates').click();expect(dialog.querySelector('.ps-template')?.textContent).toContain('My local template');
    button(dialog,'Online catalog').click();await settle();expect(api.catalogPackages).toHaveBeenCalledTimes(2);
  });
  it('shows a real load failure with retry and labels cached results instead of claiming freshness', async () => {
    const api=client();api.catalogPackages.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({...listing,source:'cached',stale:true});
    const dialog=openTemplateGallery({client:api as unknown as OrqestriaClient,projectId:'p',templates:[],onInstalled:vi.fn()});await settle();
    expect(dialog.querySelector('[role=alert]')).not.toBeNull();expect(dialog.querySelector('.catalog-browser-card')).toBeNull();button(dialog,m.catalog_retry()).click();await settle();
    expect(dialog.textContent).toContain('saved catalog');expect(dialog.textContent).toContain('Newly published expert');
  });
  it('uses the runtime API for encoded filters and never contacts the website from the renderer', async () => {
    const fetch=vi.fn().mockResolvedValue(new Response(JSON.stringify(listing)));vi.stubGlobal('fetch',fetch);
    const api=new OrqestriaClient({token:'fixture'});
    await api.catalogPackages({locale:'hu',kind:'skill',q:'new & useful',page:2,refresh:true});
    const [url,init]=fetch.mock.calls[0]!;expect(url).toContain('/api/catalog/packages?');
    const query=new URL(url,'http://localhost').searchParams;expect(Object.fromEntries(query)).toMatchObject({locale:'hu',kind:'skill',q:'new & useful',page:'2',refresh:'1'});expect(init.headers.Authorization).toBe('Bearer fixture');
  });
});


describe('catalog browser request lifecycle', () => {
  it('filters all five package types, searches, paginates and bypasses cache on refresh', async () => {
    const api=client();api.catalogPackages.mockResolvedValue({...listing,pagination:{page:1,perPage:24,total:25,lastPage:2}});
    const browser=createCatalogBrowser({client:api as unknown as OrqestriaClient});document.body.append(browser.element);await settle();
    for (const kind of ['agent','team','skill','workflow','project']) {
      browser.element.querySelector<HTMLButtonElement>(`[data-catalog-kind="${kind}"]`)!.click();await settle();
      expect(api.catalogPackages).toHaveBeenLastCalledWith(expect.objectContaining({kind,page:1}),expect.any(AbortSignal));
    }
    const search=browser.element.querySelector<HTMLInputElement>('input[type=search]')!;search.value='specific need';button(browser.element,'Search').click();await settle();
    expect(api.catalogPackages).toHaveBeenLastCalledWith(expect.objectContaining({q:'specific need',kind:'project',page:1}),expect.any(AbortSignal));
    button(browser.element,'Next').click();await settle();expect(api.catalogPackages).toHaveBeenLastCalledWith(expect.objectContaining({page:2}),expect.any(AbortSignal));
    button(browser.element,'Refresh catalog').click();await settle();expect(api.catalogPackages).toHaveBeenLastCalledWith(expect.objectContaining({refresh:true,page:2}),expect.any(AbortSignal));
    browser.dispose();
  });
  it('browses newly published repositories through their existing project preview flow', async () => {
    const api=client();const browser=createCatalogBrowser({client:api as unknown as OrqestriaClient,initialKind:'repository'});document.body.append(browser.element);await settle();
    expect(api.repositoryFoundations).toHaveBeenCalledWith(expect.objectContaining({refresh:true}),expect.any(AbortSignal));
    expect(browser.element.querySelector('.catalog-browser-card')?.getAttribute('href')).toBe('#/catalog?repository=future-repo');
    expect(browser.element.textContent).toContain('Fits your stack.');expect(api.catalogInstall).not.toHaveBeenCalled();browser.dispose();
  });
  it('ignores late responses after filters change or the browser is disposed', async () => {
    let first!: (value:unknown)=>void;let second!: (value:unknown)=>void;
    const api=client();api.catalogPackages.mockImplementationOnce(()=>new Promise(resolve=>{first=resolve;})).mockImplementationOnce(()=>new Promise(resolve=>{second=resolve;}));
    const browser=createCatalogBrowser({client:api as unknown as OrqestriaClient});document.body.append(browser.element);
    browser.element.querySelector<HTMLButtonElement>('[data-catalog-kind=team]')!.click();
    expect(api.catalogPackages.mock.calls[0]![1].aborted).toBe(true);
    first(listing);await settle();expect(browser.element.textContent).not.toContain('Newly published expert');
    browser.dispose();second(listing);await settle();expect(browser.element.textContent).not.toContain('Newly published expert');
  });
  it('keeps online browsing usable if the local library cannot load and treats package text as text', async () => {
    const api=client();api.catalogLibrary.mockRejectedValue(new Error('local failure'));api.catalogPackages.mockResolvedValue({...listing,packages:[{...listing.packages[0],name:'<script>alert(1)</script>',description:'<img src=x onerror=alert(1)>'}]});
    const root=document.createElement('main');document.body.append(root);await renderCatalogPage(root,{client:api as unknown as OrqestriaClient});await settle();
    expect(root.querySelector('.catalog-browser-card')?.textContent).toContain('<script>alert(1)</script>');expect(root.querySelector('script,img')).toBeNull();
  });
  it('aborts a gallery request when closed and closes only on ordinary preview navigation', async () => {
    const api=client();const dialog=openTemplateGallery({client:api as unknown as OrqestriaClient,projectId:'p',templates:[],onInstalled:vi.fn()});await settle();
    const link=dialog.querySelector<HTMLAnchorElement>('.catalog-browser-card')!;
    link.dispatchEvent(new MouseEvent('click',{ctrlKey:true,cancelable:true}));expect(dialog.open).toBe(true);
    link.click();expect(dialog.open).toBe(false);expect(api.catalogPackages.mock.calls[0]![1].aborted).toBe(true);
  });
});


it.each(['agent', 'team'])('renders %s catalog portraits with a name fallback on image failure', async kind => {
  const api=client();
  const portraits=Array.from({length:4},(_,i)=>({id:`person-${i}`,name:`Person ${i}`,avatarUrl:`https://orqestria.com/catalog/assets/example/1.0.0/person-${i}?preview=1`}));
  api.catalogPackages.mockResolvedValue({...listing,packages:[{...listing.packages[0],kind,portraits}]});
  const browser=createCatalogBrowser({client:api as unknown as OrqestriaClient});await settle();
  const images=browser.element.querySelectorAll<HTMLImageElement>('.catalog-browser-card__portraits img');
  expect(images).toHaveLength(kind==='agent'?1:4);
  expect(images[0]!.getAttribute('loading')).toBe('lazy');
  expect(images[0]!.alt).toBe('');
  images[0]!.dispatchEvent(new Event('error'));
  expect(browser.element.querySelectorAll('.catalog-browser-card__portraits img')).toHaveLength(kind==='agent'?0:3);
  expect(browser.element.querySelector('.catalog-browser-card__portrait')?.textContent).toBe('P');
  browser.dispose();
});
