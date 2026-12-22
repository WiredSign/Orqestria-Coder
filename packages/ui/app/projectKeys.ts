/**
 * Project keys (docs/superpowers/specs/2026-10-30-project-keys-design.md): the card a blocked task
 * shows when its agent needs a key, and the Keys tile on the Integrations page, shown once the
 * project has a key. Values go to the runtime once and are never shown again; only names come back.
 */
import { m } from '@orqestria/i18n';
import type { OrqestriaClient } from '../src/client/api';
import { append, h, icon } from '../src/dom';
import { errorMessage } from './mcpClis';

type KeysClient = Pick<OrqestriaClient, 'projectKeys' | 'setProjectKey' | 'removeProjectKey'>;

const valueInput = (name: string, placeholder: string): HTMLInputElement =>
  h('input', { type: 'password', class: 'cai-input', placeholder, 'aria-label': m.task_key_value_label({ name }), autocomplete: 'new-password', spellcheck: 'false' }) as HTMLInputElement;

/** The fields a blocked task shows for the keys its agent asked for; saving stores the filled ones and the runtime resumes the run. */
export function keyAskCard(client: KeysClient, projectId: string, names: string[], onSaved: () => void): HTMLElement {
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const fields = names.map((name) => ({ name, input: valueInput(name, m.task_key_value_placeholder()) }));
  const save = h('button', { type: 'button', class: 'cai-button cai-button--primary cai-button--small' }, icon('bx-lock-alt'), m.task_key_save());
  save.addEventListener('click', async () => {
    const filled = fields.filter((f) => f.input.value);
    if (!filled.length) return;
    save.disabled = true;
    error.textContent = '';
    try {
      for (const f of filled) {
        await client.setProjectKey(projectId, f.name, f.input.value);
        f.input.value = '';
      }
      onSaved();
    } catch (err) {
      error.textContent = errorMessage(err);
    } finally {
      save.disabled = false;
    }
  });
  return h('div', { class: 'td-keys' },
    ...fields.map((f) => h('label', { class: 'td-keys__field' }, h('code', {}, f.name), f.input)),
    h('div', { class: 'td-banner__sub' }, m.task_key_hint()),
    h('div', { class: 'td-banner__actions' }, save),
    error);
}

/** The Keys tile on the Integrations page: names, a write-only replace field and remove; null while the project has no key. */
export function renderKeysTile(client: KeysClient, projectId: string, names: string[]): HTMLElement | null {
  if (!names.length) return null;
  const error = h('p', { class: 'int-tile__error', role: 'alert' });
  const list = h('ul', { class: 'int-keys' });
  const fail = (err: unknown) => { error.textContent = errorMessage(err); };
  const show = (current: string[]) => list.replaceChildren(...current.map((name) => {
    const input = valueInput(name, m.integrations_keys_replace_placeholder());
    const save = h('button', { type: 'button', class: 'cai-button cai-button--small int-keys__save', 'aria-label': m.integrations_keys_replace({ name }), title: m.integrations_keys_replace({ name }) }, icon('bx-check'));
    const remove = h('button', { type: 'button', class: 'cai-button cai-button--small int-keys__remove', 'aria-label': m.integrations_keys_remove({ name }), title: m.integrations_keys_remove({ name }) }, icon('bx-trash'));
    save.addEventListener('click', async () => {
      if (!input.value) return;
      save.disabled = true;
      error.textContent = '';
      try { await client.setProjectKey(projectId, name, input.value); input.value = ''; } catch (err) { fail(err); } finally { save.disabled = false; }
    });
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      error.textContent = '';
      try { await client.removeProjectKey(projectId, name); show((await client.projectKeys(projectId)).names); } catch (err) { fail(err); remove.disabled = false; }
    });
    return h('li', { class: 'int-keys__row' }, h('code', { class: 'int-keys__name' }, name), input, save, remove);
  }));
  show(names);
  const card = h('article', { class: 'int-tile', 'aria-label': m.integrations_keys_title() });
  append(card,
    h('div', { class: 'int-tile__head' },
      h('div', { class: 'int-tile__logo int-tile__logo--keys', 'aria-hidden': 'true' }, icon('bx-key')),
      h('div', { class: 'int-tile__title' }, h('h3', {}, m.integrations_keys_title()), h('span', {}, m.integrations_keys_kind()))),
    h('p', { class: 'int-tile__description' }, m.integrations_keys_description()),
    list,
    error);
  return card;
}
