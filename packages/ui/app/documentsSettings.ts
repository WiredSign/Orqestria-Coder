import { m } from '@orqestria/i18n';
import type { DocumentsView, OrqestriaClient } from '../src/client/api';
import { h, icon } from '../src/dom';
import { errorMessage } from './mcpClis';

/** One built-in capability, with the actual readiness of the local compiler and page preview. */
export function renderDocumentsTile(client: OrqestriaClient, initial: DocumentsView | null): HTMLElement {
  let view = initial;
  let busy = false;
  const toggle = h('input', { type: 'checkbox', role: 'switch', class: 'int-switch', 'aria-label': m.integrations_documents_enabled() });
  const status = h('div', { class: 'int-tile__status' });
  const state = h('p', { class: 'int-tile__detail', 'aria-live': 'polite' });
  const error = h('p', { class: 'int-tile__error', role: 'alert' });
  const card = h('article', { class: 'int-tile int-documents', 'aria-label': m.integrations_documents_name() },
    h('div', { class: 'int-tile__head' },
      h('div', { class: 'int-tile__logo int-images__logo', 'aria-hidden': 'true' }, icon('bx-file')),
      h('div', { class: 'int-tile__title' }, h('h3', {}, m.integrations_documents_name()), h('span', {}, m.integrations_images_kind())), toggle),
    h('p', { class: 'int-tile__description' }, m.integrations_documents_description()), status, state, error);
  function render(): void {
    const ready = view?.enabled && view.state === 'ready';
    card.classList.toggle('is-inactive', view?.enabled === false);
    toggle.disabled = busy || !view;
    toggle.setAttribute('aria-busy', String(busy));
    if (!busy) toggle.checked = view?.enabled ?? false;
    toggle.title = !view ? m.integrations_documents_unavailable() : toggle.checked ? m.common_on() : m.common_off();
    status.replaceChildren(h('span', { class: `kb-pill kb-pill--${ready ? 'green' : 'gray'}` }, !view ? m.integrations_documents_unavailable() : view.enabled ? m.common_on() : m.common_off()));
    const line = busy ? m.common_saving() : !view ? m.integrations_documents_unavailable()
      : view.state === 'resources_missing' ? m.integrations_documents_resources_missing()
        : view.state === 'preview_unavailable' ? m.integrations_documents_preview_unavailable()
          : view.state === 'ready' ? m.integrations_documents_ready() : m.integrations_documents_unavailable();
    state.replaceChildren(icon(busy ? 'bx-loader-alt' : ready ? 'bx-check-circle' : 'bx-info-circle', busy ? 'bx-spin' : ''), h('span', {}, line));
  }
  toggle.addEventListener('change', async () => {
    if (busy || !view) return;
    const focused = document.activeElement === toggle;
    const enabled = toggle.checked;
    busy = true; error.textContent = ''; render();
    try { view = await client.saveDocuments({ enabled }); }
    catch (err) { error.textContent = errorMessage(err); }
    finally { busy = false; render(); }
    if (focused && toggle.isConnected && (!document.activeElement || document.activeElement === document.body)) toggle.focus();
  });
  render(); return card;
}
