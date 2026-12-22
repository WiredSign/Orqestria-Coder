import { getLocale, m } from '@orqestria/i18n';
import type { DBHubInput, DBHubView, OrqestriaClient } from '../src/client/api';
import { h, icon } from '../src/dom';
import { errorMessage } from './mcpClis';

export const DBHUB_NAME = 'DBHub'; // i18n-ignore: product name
const SETTINGS = '#/integrations/dbhub';
function status(view: DBHubView): string {
  if (!view.enabled) return m.common_off();
  if (!view.configured) return m.integrations_dbhub_setup_needed();
  if (view.check === 'passed') return m.integrations_dbhub_passed();
  if (view.check === 'failed') return m.integrations_dbhub_failed();
  return m.integrations_dbhub_untested();
}
const toggleFor = (enabled: boolean) => h('input', { type: 'checkbox', role: 'switch', class: 'int-switch', checked: enabled, 'aria-label': m.integrations_dbhub_enabled() });
function focusBack(control: HTMLElement | null): void {
  if (control?.isConnected && document.activeElement === document.body) control.focus();
}

export function renderDBHubTile(client: OrqestriaClient, projectId: string, initial: DBHubView | null): HTMLElement {
  let view = initial;
  const toggle = toggleFor(view?.enabled ?? false);
  const state = h('p', { class: 'int-tile__detail', 'aria-live': 'polite' });
  const error = h('p', { class: 'int-tile__error', role: 'alert' });
  const card = h('article', { class: 'int-tile', 'aria-label': DBHUB_NAME },
    h('div', { class: 'int-tile__head' },
      h('div', { class: 'int-tile__logo int-tile__logo--dbhub', 'aria-hidden': 'true' }, icon('bx-data')),
      h('div', { class: 'int-tile__title' }, h('h3', {}, DBHUB_NAME), h('span', {}, m.integrations_dbhub_kind())), toggle),
    h('p', { class: 'int-tile__description' }, m.integrations_dbhub_description()), state,
    h('a', { href: SETTINGS, class: 'int-tile__configure' }, m.integrations_context7_configure()), error);
  function render() {
    card.classList.toggle('is-inactive', !view?.enabled);
    toggle.checked = view?.enabled ?? false; toggle.disabled = !view;
    toggle.title = view?.enabled ? m.common_on() : m.common_off();
    state.textContent = view ? status(view) : m.integrations_dbhub_unavailable();
  }
  toggle.addEventListener('change', async () => {
    const focused = document.activeElement === toggle;
    toggle.disabled = true; toggle.setAttribute('aria-busy', 'true'); error.textContent = ''; state.textContent = m.common_saving();
    try { view = await client.saveDBHub(projectId, { enabled: toggle.checked }); }
    catch (err) { error.textContent = errorMessage(err); }
    finally { toggle.setAttribute('aria-busy', 'false'); render(); if (focused) focusBack(toggle); }
  });
  render(); return card;
}

export async function renderDBHubSettings(root: HTMLElement, client: OrqestriaClient, projectId: string): Promise<void> {
  let view = await client.dbhub(projectId);
  let busy = false;
  const toggle = toggleFor(view.enabled);
  const state = h('p', { class: 'int-tile__detail', 'aria-live': 'polite' });
  const checked = h('p', { class: 'dash-muted' });
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const live = h('p', { class: 'dash-muted', 'aria-live': 'polite' });
  const dsn = h('input', { id: 'int-dbhub-dsn', type: 'password', autocomplete: 'new-password', spellcheck: 'false', maxlength: 4000, 'aria-describedby': 'int-dbhub-hint' });
  const readOnlyUser = h('input', { type: 'checkbox', name: 'readOnlyUser' });
  const save = h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, m.common_save());
  const check = h('button', { type: 'button', class: 'cai-button' }, m.integrations_dbhub_test());
  const remove = h('button', { type: 'button', class: 'cai-button' }, m.integrations_dbhub_remove());
  const form = h('form', { class: 'int-c7__form' },
    h('div', { class: 'cai-field' }, h('label', { for: 'int-dbhub-dsn' }, m.integrations_dbhub_dsn_label()), dsn,
      h('span', { id: 'int-dbhub-hint', class: 'cai-field__hint' }, m.integrations_dbhub_dsn_hint())),
    h('label', { class: 'int-env' }, readOnlyUser, m.integrations_dbhub_readonly_user()),
    h('p', { class: 'cai-field__hint' }, m.integrations_dbhub_readonly_hint()),
    h('div', { class: 'kb-actions' }, save, check, remove,
      h('a', { href: '#/integrations', class: 'cai-button' }, m.integrations_context7_back())));
  function render() {
    if (!busy) toggle.checked = view.enabled;
    toggle.title = toggle.checked ? m.common_on() : m.common_off();
    for (const input of [toggle, dsn, readOnlyUser, save, check, remove]) input.disabled = busy;
    check.disabled = busy || !view.enabled || !view.configured || Boolean(dsn.value);
    remove.hidden = !view.configured;
    form.setAttribute('aria-busy', String(busy)); toggle.setAttribute('aria-busy', String(busy));
    state.textContent = status(view);
    checked.textContent = view.checkedAt ? m.integrations_dbhub_checked_at({ at: new Intl.DateTimeFormat(getLocale(), { dateStyle: 'short', timeStyle: 'short' }).format(new Date(view.checkedAt)) }) : '';
    dsn.placeholder = view.configured ? m.integrations_token_saved_placeholder() : m.integrations_dbhub_dsn_placeholder();
  }
  async function run(action: () => Promise<DBHubView>, saved = false, testing = false) {
    if (busy) return;
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    busy = true; error.textContent = ''; live.textContent = testing ? m.integrations_dbhub_testing() : m.common_saving(); render();
    try {
      view = await action();
      if (saved) { dsn.value = ''; readOnlyUser.checked = false; }
      live.textContent = testing ? status(view) : m.integrations_saved();
    } catch (err) { error.textContent = errorMessage(err); live.textContent = ''; }
    finally { busy = false; render(); focusBack(focused); }
  }
  toggle.addEventListener('change', () => {
    const enabled = toggle.checked;
    // A switch save must not discard an unsaved connection field.
    void run(() => client.saveDBHub(projectId, { enabled }));
  });
  dsn.addEventListener('input', render);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const input: DBHubInput = dsn.value.trim() ? { dsn: dsn.value.trim(), readOnlyUser: readOnlyUser.checked } : {};
    void run(() => client.saveDBHub(projectId, input), true);
  });
  check.addEventListener('click', () => void run(() => client.checkDBHub(projectId), false, true));
  remove.addEventListener('click', () => void run(() => client.saveDBHub(projectId, { dsn: null }), true));
  root.replaceChildren(h('p', { class: 'page-lead' }, m.integrations_dbhub_lead()),
    h('section', { class: 'int-card int-c7-settings' }, h('h2', {}, icon('bx-data'), DBHUB_NAME, h('span', { class: 'kb-toolbar__spacer' }), toggle),
      state, checked, h('p', { class: 'dash-muted' }, m.integrations_dbhub_runtime_hint()), error, form, live));
  render();
  const leave = () => { dsn.value = ''; readOnlyUser.checked = false; window.removeEventListener('hashchange', leave); };
  window.addEventListener('hashchange', leave);
}
