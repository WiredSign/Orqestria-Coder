import { m } from '@orqestria/i18n';
import type { CloudflareView, OrqestriaClient, ProviderId } from '../src/client/api';
import { h } from '../src/dom';
import { CLI_NAME, errorMessage } from './mcpClis';
import { openAddDialog } from './mcpInstall';

export const CLOUDFLARE_NAME = 'Cloudflare'; // i18n-ignore: product name
const CLOUDFLARE_ICON = '/integrations/cloudflare.png'; // Bundled from https://developers.cloudflare.com/favicon.png.
const PROVIDERS: ProviderId[] = ['claude-code', 'codex'];
const DOCS = 'https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/';
const NEW_TAB_REL = 'noopener noreferrer'; // i18n-ignore: HTML relationship, not displayed text

function controls(client: OrqestriaClient, projectId: string, initial: CloudflareView | null, changed?: (enabled: boolean) => void) {
  let view = initial;
  const toggle = h('input', { type: 'checkbox', role: 'switch', class: 'int-switch', 'aria-label': m.integrations_cloudflare_enabled() });
  const state = h('p', { class: 'int-tile__detail', 'aria-live': 'polite' });
  const error = h('p', { class: 'int-tile__error', role: 'alert' });
  function render() {
    toggle.checked = view?.enabled ?? false; toggle.disabled = !view;
    toggle.title = view?.enabled ? m.common_on() : m.common_off();
    state.textContent = !view ? m.integrations_cloudflare_unavailable() : view.enabled ? m.integrations_cloudflare_on() : m.common_off();
    changed?.(view?.enabled ?? false);
  }
  toggle.addEventListener('change', async () => {
    const focused = document.activeElement === toggle;
    toggle.disabled = true; toggle.setAttribute('aria-busy', 'true'); error.textContent = ''; state.textContent = m.common_saving();
    try { view = await client.saveCloudflare(projectId, { enabled: toggle.checked }); }
    catch (err) { error.textContent = errorMessage(err); }
    finally {
      toggle.setAttribute('aria-busy', 'false'); render();
      if (focused && toggle.isConnected && document.activeElement === document.body) toggle.focus();
    }
  });
  render(); return { toggle, state, error };
}

export function renderCloudflareTile(client: OrqestriaClient, projectId: string, initial: CloudflareView | null): HTMLElement {
  const card = h('article', { class: 'int-tile', 'aria-label': CLOUDFLARE_NAME });
  const { toggle, state, error } = controls(client, projectId, initial, enabled => card.classList.toggle('is-inactive', !enabled));
  card.append(h('div', { class: 'int-tile__head' },
    h('div', { class: 'int-tile__logo int-tile__logo--cloudflare', 'aria-hidden': 'true' },
      h('img', { class: 'int-tile__mark', src: CLOUDFLARE_ICON, alt: '' })),
    h('div', { class: 'int-tile__title' }, h('h3', {}, CLOUDFLARE_NAME), h('span', {}, m.integrations_cloudflare_kind())), toggle),
  h('p', { class: 'int-tile__description' }, m.integrations_cloudflare_description()), state,
  h('a', { href: '#/integrations/cloudflare', class: 'int-tile__configure' }, m.integrations_configure()), error);
  return card;
}

export async function renderCloudflareSettings(root: HTMLElement, client: OrqestriaClient, projectId: string): Promise<void> {
  const [setting, listings] = await Promise.allSettled([client.cloudflare(projectId), client.mcp(projectId)]);
  const { toggle, state, error } = controls(client, projectId, setting.status === 'fulfilled' ? setting.value : null);
  const snapshots = listings.status === 'fulfilled' ? listings.value.snapshots : null;
  const providersOk = PROVIDERS.filter(provider => snapshots?.[provider]?.cli === 'ok');
  const setup = h('button', { type: 'button', class: 'cai-button cai-button--dark', disabled: !providersOk.length }, m.integrations_cloudflare_setup());
  setup.addEventListener('click', () => {
    openAddDialog({ client, projectId, providersOk, initialPreset: 'cloudflare', onDone: installed => {
      if (installed && root.contains(setup)) void renderCloudflareSettings(root, client, projectId);
    } });
  });
  root.replaceChildren(h('p', { class: 'page-lead' }, m.integrations_cloudflare_lead()),
    h('section', { class: 'int-card int-c7-settings' },
      h('h2', {}, h('img', { class: 'int-card__mark', src: CLOUDFLARE_ICON, alt: '' }), CLOUDFLARE_NAME, h('span', { class: 'kb-toolbar__spacer' }), toggle), state, error,
      h('p', { class: 'dash-muted' }, m.integrations_cloudflare_setup_hint()),
      h('div', { class: 'kb-actions' }, setup,
        h('a', { href: DOCS, target: '_blank', rel: NEW_TAB_REL, class: 'cai-button' }, m.integrations_cloudflare_docs())),
      ...(!providersOk.length ? [h('p', { class: 'dash-muted' }, listings.status === 'rejected' ? errorMessage(listings.reason) : m.integrations_cloudflare_cli_needed())] : []),
      h('p', { class: 'dash-muted' }, m.integrations_cloudflare_access_hint()),
      h('div', { class: 'kb-actions' }, ...PROVIDERS.map(provider => h('a', { href: `#/integrations/mcp-${provider}`, class: 'cai-button' }, m.integrations_cloudflare_manage({ cli: CLI_NAME[provider] })))),
      h('p', { class: 'dash-muted' }, m.integrations_cloudflare_scope_hint()),
      h('a', { href: '#/integrations', class: 'cai-button' }, m.integrations_context7_back())));
}
