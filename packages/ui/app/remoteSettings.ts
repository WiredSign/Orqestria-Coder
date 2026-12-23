/**
 * Settings › Remote Control: phone access on the computer's own hostname (phoneSettings.ts)
 * and the Prevent Sleep switch (packages/server/src/remote/service.ts keeps the setting).
 */
import { m } from '@orqestria/i18n';
import type { OrqestriaClient } from '../src/client/api';
import { h } from '../src/dom';
import { errorMessage } from './mcpClis';
import { renderPhoneCard } from './phoneSettings';

export async function renderRemoteSettings(root: HTMLElement, client: OrqestriaClient, openPlans?: (after: () => void) => void): Promise<void> {
  const [remote, phoneView] = await Promise.all([client.remote(), client.phone()]);
  let preventSleep = remote.preventSleep;
  let busy = false;

  const lead = h('p', { class: 'page-lead' }, m.remote_subtitle());
  const errorBox = h('p', { class: 'cai-error', role: 'alert' });
  const sleepSwitch = h('input', {
    type: 'checkbox',
    role: 'switch',
    class: 'int-switch',
    'aria-label': m.remote_prevent_sleep_label(),
  });
  const sleepCard = h('section', { class: 'int-card rm-card' },
    h('div', { class: 'rm-row' },
      h('div', { class: 'rm-row__copy' },
        h('h2', { class: 'rm-row__title' }, m.remote_prevent_sleep_label()),
        h('p', { class: 'dash-muted rm-row__hint' }, m.remote_prevent_sleep_hint())),
      sleepSwitch));

  const draw = () => {
    sleepSwitch.checked = preventSleep;
    sleepSwitch.disabled = busy;
  };

  sleepSwitch.addEventListener('change', () => {
    const next = sleepSwitch.checked;
    const prev = preventSleep;
    preventSleep = next;
    busy = true;
    errorBox.textContent = '';
    draw();
    void client.saveRemote({ preventSleep: next }).then((view) => {
      preventSleep = view.preventSleep;
    }, (err) => {
      preventSleep = prev;
      errorBox.textContent = errorMessage(err);
    }).finally(() => {
      busy = false;
      draw();
    });
  });

  root.replaceChildren(lead, errorBox, renderPhoneCard(client, phoneView, openPlans), sleepCard);
  draw();
}
