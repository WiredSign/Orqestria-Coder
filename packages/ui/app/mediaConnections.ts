import { m } from '@orqestria/i18n';
import { ApiError, type OrqestriaClient, type ProjectMediaView } from '../src/client/api';
import { h, icon } from '../src/dom';

export type MediaProvider = 'gemini' | 'flow' | 'flow-music';
type MediaClient = Pick<OrqestriaClient, 'projectMedia' | 'saveGeminiMedia' | 'testGeminiMedia' | 'removeGeminiMedia' | 'setMediaEnabled'>;
export const isMediaProvider = (value: unknown): value is MediaProvider => value === 'gemini' || value === 'flow' || value === 'flow-music';

const cards = new Set<WeakRef<HTMLElement>>();
const states = new WeakMap<HTMLElement, { projectId: string; apply: (view: ProjectMediaView) => void }>();
export function updateMediaConnectionCards(projectId: string, view: ProjectMediaView): void {
  for (const ref of cards) {
    const card = ref.deref();
    if (!card) { cards.delete(ref); continue; }
    const state = states.get(card);
    if (state?.projectId === projectId) state.apply(view);
  }
}

/** A write-only connection form shared by Integrations and the agent's inline request. */
export function MediaConnectionCard(client: MediaClient, projectId: string, provider: MediaProvider, initial?: ProjectMediaView, presentation: 'settings' | 'overview' = 'settings'): HTMLElement {
  let view = initial;
  let revision = 0;
  let busy = !initial;
  const name = provider === 'gemini' ? 'Gemini' : provider === 'flow' ? 'Flow' : 'Flow Music'; // i18n-ignore: product names
  const card = h('article', { class: `int-tile media-connection-card media-connection-card--${provider}`, 'aria-label': name });
  const status = h('span', { class: 'kb-pill kb-pill--gray', role: 'status' });
  const error = h('p', { class: 'int-tile__error', role: 'alert' });
  const input = h('input', { type: provider === 'gemini' ? 'password' : 'checkbox', class: provider === 'gemini' ? 'cai-input' : 'int-switch', autocomplete: 'new-password', spellcheck: 'false', 'aria-label': provider === 'gemini' ? m.media_key_label() : m.media_enabled() });
  const save = h('button', { type: 'button', class: 'cai-button cai-button--dark', 'data-action': 'save' }, m.media_test_save());
  const test = h('button', { type: 'button', class: 'cai-button' }, m.media_test());
  const remove = h('button', { type: 'button', class: 'cai-button' }, m.common_remove());
  const retry = h('button', { type: 'button', class: 'cai-button' }, m.media_retry());
  function render(): void {
    card.setAttribute('aria-busy', String(busy));
    input.disabled = busy || !view;
    save.disabled = busy || !view;
    test.disabled = remove.disabled = busy || !view?.gemini.configured;
    retry.hidden = Boolean(view) || busy;
    if (provider !== 'gemini') input.checked = provider === 'flow' ? Boolean(view?.flow.enabled) : Boolean(view?.flowMusic.enabled);
    const connected = provider === 'gemini' ? view?.gemini.configured : input.checked;
    status.className = `kb-pill kb-pill--${connected && !busy ? 'green' : 'gray'}`;
    status.textContent = busy ? m.media_checking() : !view ? m.media_unavailable() : provider === 'gemini' ? (connected ? m.media_connected() : m.media_disconnected()) : (connected ? m.common_on() : m.common_off());
  }
  async function run(action: () => Promise<ProjectMediaView>, secret?: string): Promise<void> {
    if (busy) return;
    busy = true;
    const startedAt = revision;
    error.textContent = '';
    render();
    try {
      const next = await action();
      if (revision === startedAt) updateMediaConnectionCards(projectId, next);
    }
    catch (cause) {
      if (revision !== startedAt) return;
      const message = cause instanceof ApiError ? cause.message : m.media_request_failed();
      error.textContent = (secret ? message.split(secret).join('••••') : message).replace(/AIza[\w-]+/g, '••••');
    }
    finally { busy = false; render(); }
  }
  save.addEventListener('click', () => {
    if (busy || !input.value.trim()) return;
    const apiKey = input.value.trim();
    input.value = '';
    void run(() => client.saveGeminiMedia(projectId, apiKey), apiKey);
  });
  test.addEventListener('click', () => { void run(() => client.testGeminiMedia(projectId)); });
  remove.addEventListener('click', () => { input.value = ''; void run(() => client.removeGeminiMedia(projectId)); });
  input.addEventListener('change', () => {
    if (provider === 'gemini') return;
    const enabled = input.checked;
    void run(() => client.setMediaEnabled(projectId, provider, enabled));
  });
  const load = () => { busy = false; void run(() => client.projectMedia(projectId)); };
  retry.addEventListener('click', load);
  if (provider !== 'gemini') input.setAttribute('role', 'switch');
  card.append(
    h('div', {class:'int-tile__head'},
      h('div', {class:'int-tile__logo media-connection-card__logo', 'aria-hidden':'true'}, icon(provider === 'gemini' ? 'bx-star' : provider === 'flow' ? 'bx-movie-play' : 'bx-music')),
      h('div', {class:'int-tile__title'}, h('h3', {}, name)),
      provider !== 'gemini' && presentation === 'settings' ? input : null),
    h('p', { class: 'int-tile__description' }, provider === 'gemini' ? m.media_gemini_description() : provider === 'flow' ? (presentation === 'overview' ? m.media_flow_summary() : m.media_flow_description()) : (presentation === 'overview' ? m.media_flow_music_summary() : m.media_flow_music_description())),
    h('div', {class:'int-tile__status'}, status));
  if (provider === 'gemini' && presentation === 'settings') card.append(
    h('label', {class:'cai-field media-connection-card__field'}, h('span', {}, m.media_key_label()), input),
    h('p', { class: 'cai-field__hint' }, m.media_key_private()),
    h('a', {class:'media-connection-card__link', href:'https://aistudio.google.com/apikey', target:'_blank', rel:'noopener noreferrer'}, m.media_get_key(), icon('bx-link-external')), // i18n-ignore: link security attributes
    h('div', {class:'media-connection-card__actions'}, save, test, remove));
  card.append(error, retry);
  if (presentation === 'overview') card.append(h('a', {class:'int-tile__configure', href:`#/integrations/${provider}`}, m.integrations_configure(), icon('bx-chevron-right')));
  cards.add(new WeakRef(card));
  states.set(card, { projectId, apply: (next) => { revision++; view = next; error.textContent = ''; render(); } });
  render();
  if (!initial) load();
  return card;
}


export function renderMediaSettings(root: HTMLElement, client: MediaClient, projectId: string, provider: MediaProvider): void {
  root.replaceChildren(h('div', {class:'media-settings'},
    MediaConnectionCard(client, projectId, provider)));
}
