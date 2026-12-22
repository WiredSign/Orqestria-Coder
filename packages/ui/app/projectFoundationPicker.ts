import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type OrqestriaClient, type RepositoryFoundation, type RepositoryFoundationList, type RepositoryFoundationRecommendation, type RepositoryProjectPreview } from '../src/client/api';
import { h } from '../src/dom';
import '../src/projectFoundations.css';

export interface FoundationSelection {repository: RepositoryFoundation; preview: RepositoryProjectPreview; reason: string; limitation: string | null; stale: boolean}
export interface ProjectFoundationPicker {
  element: HTMLElement;
  selection(): FoundationSelection | null;
  /** A selected repository needs its preview; automatic suggestions never block a blank project. */
  pending(): boolean;
  updateDescription(description: string): void;
  setBusy(busy: boolean): void;
  setActive(active: boolean): void;
  dispose(): void;
}

/** A selection is only a trusted preview. Creating a project remains the parent form's action. */
export function createProjectFoundationPicker(options: {client: OrqestriaClient; onChange: () => void}): ProjectFoundationPicker {
  const {client, onChange} = options;
  const element = h('section', {class: 'project-foundations'});
  let alive = true, active = true, busy = false, description = '', browse = false;
  let query = '', category = '', page = 1, listing: RepositoryFoundationList | null = null;
  let listLoading = false, selecting = false, recommending = false;
  let listEpoch = 0, selectEpoch = 0, recommendEpoch = 0;
  let selected: FoundationSelection | null = null;
  let recommendation: RepositoryFoundationRecommendation | null = null;
  let recommendationRequest: AbortController | null = null;
  let recommendationTimer: ReturnType<typeof setTimeout> | null = null;
  // Retry failed consultations only on request. Blank suppresses this brief until it changes.
  let attemptedDescription: string | null = null, dismissedDescription: string | null = null;
  let error = '', retry: (() => Promise<void>) | null = null;
  const valid = () => alive && active;
  const failed = (value: unknown) => value instanceof ApiError || value instanceof Error ? value.message : m.foundations_failed();
  const changed = () => {draw(); onChange();};
  const cancelRecommendation = () => {
    if (recommendationTimer !== null) clearTimeout(recommendationTimer);
    recommendationTimer = null;
    if (recommendationRequest) {recommendationRequest.abort(); attemptedDescription = null;}
    recommendationRequest = null;
  };
  function scheduleRecommendation(): void {
    const goal = description.trim();
    if (!valid() || busy || selecting || selected || recommending || recommendationTimer !== null || !/[\p{L}\p{N}]/u.test(goal) || dismissedDescription === goal || attemptedDescription === goal) return;
    recommendationTimer = setTimeout(() => {recommendationTimer = null; void recommend();}, 1200);
  }

  async function load(force = false): Promise<void> {
    if (!valid() || busy) return;
    const epoch = ++listEpoch; listLoading = true; error = ''; retry = null; draw();
    try {
      const found = await client.repositoryFoundations({locale: getLocale(), ...(force ? {refresh: true} : {}), ...(query.trim() ? {q: query.trim()} : {}), ...(category ? {category} : {}), page});
      if (!valid() || epoch !== listEpoch) return;
      listing = found;
    } catch (reason) {if (valid() && epoch === listEpoch) {error = failed(reason); retry = load;}}
    finally {if (valid() && epoch === listEpoch) {listLoading = false; draw();}}
  }
  async function choose(repository: RepositoryFoundation, recommended?: RepositoryFoundationRecommendation): Promise<void> {
    if (!valid() || busy || selecting) return;
    ++recommendEpoch; recommending = false; cancelRecommendation();
    const epoch = ++selectEpoch; selecting = true; error = ''; retry = null; changed();
    try {
      const preview = recommended?.preview ?? await client.repositoryProjectPreview(repository.slug);
      if (!valid() || epoch !== selectEpoch) return;
      if (!preview || preview.repository.id !== repository.slug) throw new Error(m.foundations_failed());
      selected = {repository, preview, reason: recommended?.reason ?? repository.why, limitation: recommended?.limitation ?? null, stale: recommended?.stale ?? listing?.stale ?? false};
      browse = false; recommendation = null;
    } catch (reason) {if (valid() && epoch === selectEpoch) {error = failed(reason); retry = () => choose(repository, recommended);}}
    finally {if (valid() && epoch === selectEpoch) {selecting = false; changed();}}
  }
  async function recommend(): Promise<void> {
    if (!valid() || busy || recommending || selecting || selected || !description.trim()) return;
    cancelRecommendation();
    const controller = new AbortController();
    recommendationRequest = controller;
    const epoch = ++recommendEpoch, original = description.trim();
    attemptedDescription = original;
    recommending = true; recommendation = null; error = ''; retry = null; changed();
    try {
      const found = await client.recommendRepositoryFoundation({description: original, locale: getLocale()}, controller.signal);
      if (!valid() || epoch !== recommendEpoch || original !== description.trim()) return;
      recommendation = found;
    } catch (reason) {if (valid() && epoch === recommendEpoch) {error = failed(reason); retry = recommend;}}
    finally {
      if (recommendationRequest === controller) recommendationRequest = null;
      if (valid() && epoch === recommendEpoch) {recommending = false; changed();}
    }
  }
  function clear(): void {
    if (!valid() || busy) return;
    ++selectEpoch; ++recommendEpoch; selecting = recommending = false;
    cancelRecommendation();
    dismissedDescription = description.trim();
    selected = null; recommendation = null; error = ''; retry = null; changed();
  }
  function team(preview: RepositoryProjectPreview): HTMLElement {
    return h('div', {class: 'project-foundations__team'}, h('h4', {}, m.foundations_team()),
      h('ul', {}, ...preview.agents.map(agent => h('li', {}, h('strong', {}, agent.name), h('span', {}, agent.role),
        agent.enabled === false ? h('small', {}, m.catalog_repositories_agent_disabled()) : null))));
  }
  function source(repository: RepositoryFoundation): HTMLElement | null {
    try {
      const url = new URL(repository.repoUrl);
      if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password || url.port) return null;
      return h('a', {href: url.href, target: '_blank', rel: 'noopener noreferrer'}, m.foundations_source()); // i18n-ignore: link security attributes
    } catch {return null;}
  }
  function card(repository: RepositoryFoundation, proposal?: RepositoryFoundationRecommendation): HTMLElement {
    const use = h('button', {type: 'button', class: 'cai-button', disabled: busy || selecting}, m.foundations_use());
    use.addEventListener('click', () => void choose(repository, proposal));
    return h('article', {class: 'project-foundations__card'}, h('h4', {}, repository.name), proposal ? null : h('p', {}, repository.summary),
      h('p', {class: 'project-foundations__meta'}, repository.stack.join(' · '), ' · ', repository.licenseLabel),
      proposal ? h('div', {}, h('h4', {}, m.foundations_why()), h('p', {}, proposal.reason),
        proposal.stale ? h('p', {class: 'project-foundations__hint'}, m.foundations_stale()) : null,
        proposal.limitation ? h('p', {}, h('strong', {}, `${m.foundations_limitation()}: `), proposal.limitation) : null,
        proposal.preview ? team(proposal.preview) : null) : null,
      h('div', {class: 'project-foundations__actions'}, source(repository), use));
  }
  function draw(): void {
    if (!alive) return;
    const blank = h('button', {type: 'button', class: 'cai-button', 'aria-pressed': String(!selected)}, m.foundations_blank());
    blank.addEventListener('click', clear);
    const browseButton = h('button', {type: 'button', class: 'cai-button', 'aria-expanded': String(browse)}, m.foundations_browse());
    browseButton.addEventListener('click', () => {if (!valid() || busy) return; browse = !browse; draw(); if (browse && !listing) void load(true);});
    const controls = h('fieldset', {class: 'project-foundations__controls', disabled: busy || !active},
      h('legend', {}, m.foundations_title()), h('p', {class: 'project-foundations__hint'}, m.foundations_intro()),
      h('div', {class: 'project-foundations__actions'}, blank, browseButton),
      selected ? null : h('p', {class: 'project-foundations__hint'}, dismissedDescription === description.trim() ? m.foundations_blank_selected() : m.foundations_recommend_hint()));
    if (recommending || selecting) controls.append(h('p', {role: 'status'}, recommending ? m.foundations_recommending() : m.foundations_preview_loading()));
    if (selected) {
      const {repository, preview, reason, limitation, stale} = selected;
      controls.append(h('div', {class: 'project-foundations__selection'}, h('h4', {}, m.foundations_selected()), h('strong', {}, repository.name), source(repository),
        h('p', {}, reason), limitation ? h('p', {}, h('strong', {}, `${m.foundations_limitation()}: `), limitation) : null,
        stale ? h('p', {class: 'project-foundations__hint'}, m.foundations_stale()) : null,
        repository.kind === 'generator' ? h('p', {}, m.foundations_generator()) : repository.kind === 'reference' ? h('p', {}, m.foundations_reference()) : null,
        team(preview), h('p', {'data-foundation-team-note': '', class: 'project-foundations__hint'}, m.foundations_team_note())));
    }
    if (recommendation) controls.append(recommendation.repository && recommendation.preview
      ? card(recommendation.repository, recommendation)
      : h('div', {role: 'status'}, h('p', {}, m.foundations_no_fit()), h('p', {}, recommendation.reason), recommendation.limitation ? h('p', {}, recommendation.limitation) : null));
    if (browse) {
      const search = h('input', {type: 'search', value: query, 'aria-label': m.foundations_search(), maxlength: 200}); search.value = query;
      search.addEventListener('input', () => {query = search.value;});
      const categories = h('select', {'aria-label': m.foundations_category()}, h('option', {value: ''}, m.foundations_all_categories()),
        ...(listing?.categories ?? []).map(item => h('option', {value: item.id}, item.title))); categories.value = category;
      categories.addEventListener('change', () => {category = categories.value; page = 1; void load();});
      const searchButton = h('button', {type: 'button', class: 'cai-button'}, m.foundations_search_button());
      const searchNow = () => {page = 1; void load();}; searchButton.addEventListener('click', searchNow);
      search.addEventListener('keydown', event => {if (event.key === 'Enter') {event.preventDefault(); searchNow();}});
      const refresh = h('button', {type: 'button', class: 'cai-button'}, m.catalog_refresh_online());
      refresh.addEventListener('click', () => void load(true));
      const results = h('div', {class: 'project-foundations__results'}, h('div', {class: 'project-foundations__filters'}, search, categories, searchButton, refresh));
      if (listLoading) results.append(h('p', {role: 'status'}, m.foundations_loading()));
      else if (listing) {
        if (listing.stale) results.append(h('p', {class: 'project-foundations__hint'}, m.foundations_stale()));
        results.append(...listing.repositories.map(repository => card(repository)));
        if (!listing.repositories.length) results.append(h('p', {role: 'status'}, m.foundations_empty()));
        if (listing.pagination.lastPage > 1) {
          const previous = h('button', {type: 'button', class: 'cai-button', disabled: page <= 1}, m.foundations_previous());
          const next = h('button', {type: 'button', class: 'cai-button', disabled: page >= listing.pagination.lastPage}, m.foundations_next());
          previous.addEventListener('click', () => {page--; void load();}); next.addEventListener('click', () => {page++; void load();});
          results.append(h('div', {class: 'project-foundations__actions'}, previous, h('span', {}, m.foundations_page({page: new Intl.NumberFormat(getLocale()).format(page), total: new Intl.NumberFormat(getLocale()).format(listing.pagination.lastPage)})), next));
        }
      }
      controls.append(results);
    }
    if (error) {
      const retryButton = h('button', {type: 'button', class: 'cai-button'}, m.foundations_retry());
      retryButton.addEventListener('click', () => {if (valid() && !busy) void retry?.();});
      controls.append(h('p', {role: 'alert', class: 'cai-error'}, error), retryButton);
    }
    element.replaceChildren(controls);
  }
  draw();
  return {element, selection: () => selected, pending: () => selecting,
    updateDescription(value) {
      if (description === value) return;
      const previous = description.trim();
      description = value;
      if (previous === description.trim()) return;
      ++recommendEpoch; recommending = false; recommendation = null;
      cancelRecommendation();
      attemptedDescription = null;
      error = ''; retry = null; scheduleRecommendation(); draw();
    },
    setBusy(value) {
      if (busy === value) return;
      busy = value;
      if (value) {++recommendEpoch; recommending = false; cancelRecommendation();}
      draw();
    },
    setActive(value) {
      if (active === value) return; active = value;
      if (!value) {++recommendEpoch; ++selectEpoch; ++listEpoch; recommending = selecting = listLoading = false; cancelRecommendation();}
      else scheduleRecommendation();
      draw();
    },
    dispose() {alive = false; ++recommendEpoch; ++selectEpoch; ++listEpoch; cancelRecommendation();},
  };
}
