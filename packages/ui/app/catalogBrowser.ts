import { formatPackageVersion } from '../src/packageVersion';
import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type CatalogDirectoryListing, type CatalogDirectoryPackage, type CatalogKind, type OrqestriaClient, type RepositoryFoundationList } from '../src/client/api';
import { h } from '../src/dom';
import '../src/catalog.css';

type Filter = CatalogKind | 'repository' | '';
export const catalogKindLabel = (kind: CatalogKind): string => ({skill:m.catalog_skill,agent:m.catalog_agent,team:m.catalog_team,workflow:m.catalog_workflow,project:m.catalog_project})[kind]();
export function catalogBrowseLink(kind: CatalogKind): HTMLAnchorElement {
  return h('a', {href: `#/catalog?kind=${kind}`, class: 'cai-button'}, m.catalog_browse());
}

/** Published entries are data. Clicking only opens the existing review flow; browsing never installs. */
export function createCatalogBrowser(options: {client: OrqestriaClient; initialKind?: Filter; onNavigate?: () => void}) {
  const {client} = options;
  let alive = true, epoch = 0, controller: AbortController | null = null;
  let kind: Filter = options.initialKind ?? '', page = 1, query = '', category = '';
  let counts: CatalogDirectoryListing['counts'] | null = null;
  const element = h('section', {class: 'catalog-browser'});
  const tabs = h('div', {class: 'catalog-browser-tabs', role: 'group', 'aria-label': m.catalog_kind()});
  const search = h('input', {type: 'search', maxlength: 200, 'aria-label': m.catalog_search(), placeholder: m.catalog_search()});
  const searchButton = h('button', {type:'button',class:'cai-button'}, m.catalog_search_button());
  const refresh = h('button', {type:'button',class:'cai-button'}, m.catalog_refresh_online());
  const categories = h('select', {'aria-label':m.foundations_category(), hidden:true});
  const results = h('div', {class:'catalog-browser-results', 'aria-live':'polite'});
  const tabButtons = new Map<Filter, HTMLButtonElement>();
  const label = (filter: Filter) => filter === '' ? m.catalog_all() : filter === 'repository' ? m.catalog_repositories() : catalogKindLabel(filter);
  const drawTabs = () => {
    for (const [filter, button] of tabButtons) {
      const count = !counts || filter === 'repository' ? null : filter === '' ? Object.values(counts).reduce((sum, value) => sum + value, 0) : counts[filter];
      button.textContent = count === null ? label(filter) : `${label(filter)} (${new Intl.NumberFormat(getLocale()).format(count)})`;
      button.setAttribute('aria-pressed', String(kind === filter));
    }
    categories.hidden = kind !== 'repository';
  };
  for (const filter of ['', 'agent', 'team', 'skill', 'workflow', 'project', 'repository'] as Filter[]) {
    const button = h('button', {type:'button',class:'cai-button','data-catalog-kind':filter}, label(filter));
    button.addEventListener('click', () => {if (kind === filter) return; kind = filter; page = 1; category = ''; drawTabs(); void load();});
    tabButtons.set(filter,button); tabs.append(button);
  }
  const searchNow = () => {query = search.value.trim();page = 1;void load();};
  searchButton.addEventListener('click', searchNow);
  search.addEventListener('keydown', event => {if (event.key === 'Enter') {event.preventDefault();searchNow();}});
  refresh.addEventListener('click', () => void load(true));
  categories.addEventListener('change', () => {category=categories.value;page=1;void load();});
  element.append(h('header', {class:'catalog-browser-heading'}, h('h2',{},m.catalog_online()),h('p',{},m.catalog_online_intro())),
    tabs, h('div',{class:'catalog-browser-controls',role:'search'},search,categories,searchButton,refresh),results);
  drawTabs();

  function link(href: string, ...children: Node[]): HTMLAnchorElement {
    const node = h('a',{href,class:'catalog-browser-card'},...children);
    node.addEventListener('click', event => {if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) options.onNavigate?.();});
    return node;
  }
  function packageCard(pkg: CatalogDirectoryPackage) {
    const state = ({installed:m.catalog_installed,partial:m.catalog_partial,available:m.catalog_available,unknown:m.catalog_unknown})[pkg.state]();
    const href = `#/catalog?${new URLSearchParams({package:pkg.slug,version:pkg.version})}`;
    const identity = h('div', {class:'catalog-browser-card__identity'}, h('h3',{},pkg.name));
    const portraits = pkg.kind === 'agent' || pkg.kind === 'team' ? (pkg.portraits ?? []).slice(0, pkg.kind === 'agent' ? 1 : 4) : [];
    if (portraits.length) {
      const grid = h('div', {class:`catalog-browser-card__portraits${pkg.kind === 'team' ? ' catalog-browser-card__portraits--team' : ''}`, 'aria-hidden':'true'});
      for (const portrait of portraits) {
        const tile = h('span', {class:'catalog-browser-card__portrait'}, Array.from(portrait.name.trim())[0]?.toLocaleUpperCase(getLocale()) ?? '');
        if (portrait.avatarUrl) {
          const image = h('img', {src:portrait.avatarUrl, alt:'', loading:'lazy', decoding:'async', referrerpolicy:'no-referrer'});
          image.addEventListener('error', () => image.remove(), {once:true});
          tile.append(image);
        }
        grid.append(tile);
      }
      identity.prepend(grid);
    }
    return link(href, h('div',{class:'catalog-browser-card__meta'},h('span',{},catalogKindLabel(pkg.kind)),h('span',{title:pkg.version},formatPackageVersion(pkg.version))),
      identity,h('p',{},pkg.description),h('div',{class:'catalog-browser-card__footer'},h('span',{},state),h('strong',{},m.catalog_preview())));
  }
  function render(data: CatalogDirectoryListing | RepositoryFoundationList) {
    if ('packages' in data) {counts=data.counts;drawTabs();}
    else {
      categories.replaceChildren(h('option',{value:''},m.foundations_all_categories()), ...data.categories.map(item => h('option',{value:item.id},item.title)));
      categories.value=category;
    }
    const sourceText = data.source === 'bundled' ? m.catalog_bundled_source() : data.stale || data.source === 'cached' ? m.catalog_cached_source() : m.catalog_online_source();
    const source = h('p',{class:'catalog-browser-source',role:'status'},sourceText);
    if (data.checkedAt && Number.isFinite(Date.parse(data.checkedAt))) source.append(' · ',m.catalog_checked_at({date:new Intl.DateTimeFormat(getLocale(),{dateStyle:'medium',timeStyle:'short'}).format(new Date(data.checkedAt))}));
    const cards = 'packages' in data ? data.packages.map(packageCard) : data.repositories.map(repository => link(`#/catalog?${new URLSearchParams({repository:repository.slug})}`,
      h('div',{class:'catalog-browser-card__meta'},h('span',{},m.catalog_repositories()),h('span',{},repository.licenseLabel)),h('h3',{},repository.name),h('p',{},repository.summary),h('p',{},repository.why),
      h('p',{class:'catalog-browser-card__stack'},repository.stack.join(' · ')),h('div',{class:'catalog-browser-card__footer'},h('strong',{},m.catalog_repository_card_action()))));
    results.replaceChildren(source,cards.length ? h('div',{class:'catalog-browser-grid'},...cards) : h('p',{role:'status'},m.catalog_no_results()));
    const {pagination}=data;
    if (pagination.lastPage > 1) {
      const previous=h('button',{type:'button',class:'cai-button',disabled:pagination.page<=1},m.catalog_previous());
      const next=h('button',{type:'button',class:'cai-button',disabled:pagination.page>=pagination.lastPage},m.catalog_next());
      previous.addEventListener('click',()=>{page=pagination.page-1;void load();});next.addEventListener('click',()=>{page=pagination.page+1;void load();});
      results.append(h('div',{class:'catalog-browser-pagination'},previous,h('span',{},m.catalog_page({page:new Intl.NumberFormat(getLocale()).format(pagination.page),total:new Intl.NumberFormat(getLocale()).format(pagination.lastPage)})),next));
    }
  }
  async function load(force = false): Promise<void> {
    if (!alive) return;
    controller?.abort();controller=new AbortController();const request=controller, current=++epoch;
    results.replaceChildren(h('p',{role:'status'},m.catalog_loading()));results.setAttribute('aria-busy','true');
    try {
      const input={locale:getLocale(),page,...(query ? {q:query} : {}),...(force ? {refresh:true} : {})};
      const data=kind==='repository' ? await client.repositoryFoundations({...input,...(category ? {category} : {})},request.signal)
        : await client.catalogPackages({...input,...(kind ? {kind} : {})},request.signal);
      if (alive && current === epoch) render(data);
    } catch (error) {
      if (!alive || current !== epoch) return;
      const retry=h('button',{type:'button',class:'cai-button'},m.catalog_retry());retry.addEventListener('click',()=>void load(true));
      results.replaceChildren(h('p',{role:'alert',class:'cai-error'},error instanceof ApiError ? error.message : m.catalog_online_error()),retry);
    } finally {if (alive && current===epoch) results.removeAttribute('aria-busy');}
  }
  void load(true);
  return {element,dispose(){alive=false;++epoch;controller?.abort();},refresh:()=>load(true)};
}
