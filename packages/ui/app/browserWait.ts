/**
 * The card of an agent that handed its browser tab to the person: why, what it costs when it is a
 * paid step, the answer buttons and a button that brings the tab to the front. The agent waits
 * for the answer (server browser/waits.ts).
 */
import { m } from '@orqestria/i18n';
import { ApiError, type BrowserLoginRequest, type BrowserWait, type OrqestriaClient } from '../src/client/api';
import { h, icon } from '../src/dom';
import { renderAvatar } from '../src/render/card';

/**
 * Minimalist encrypted sign-in card in the chat or task modal: the person records a site sign-in
 * directly into the encrypted BrowserSecrets vault without sending credentials through the chat.
 */
export function renderChatLoginBox(
  request: BrowserLoginRequest,
  client: Pick<OrqestriaClient, 'setBrowserPassword'>,
  onSaved?: (name: string) => void,
): HTMLElement {
  const card = h('section', { class: `browser-login-box${request.saved ? ' browser-login-box--saved' : ''}`, role: 'region', 'aria-label': m.task_browser_login_badge() });
  const renderSaved = (name: string, site: string) => {
    card.className = 'browser-login-box browser-login-box--saved';
    card.replaceChildren(
      h('div', { class: 'browser-login-box__saved-row' },
        h('span', { class: 'browser-login-box__saved-icon' }, icon('bx-lock-alt')),
        h('span', { class: 'browser-login-box__saved-text' }, m.task_browser_login_saved({ name, site })),
        h('span', { class: 'kb-pill kb-pill--ok browser-login-box__pill' }, icon('bx-check'), ` ${m.task_browser_login_badge()}`)));
  };
  if (request.saved) {
    renderSaved(request.name, request.site);
    return card;
  }

  const nameInput = h('input', {
    type: 'text', name: 'login-name', value: request.name, required: true, readonly: Boolean(request.name),
    placeholder: m.system_browser_password_name_placeholder(), 'aria-label': m.system_browser_password_name(), autocomplete: 'off', spellcheck: 'false',
  }) as HTMLInputElement;
  const siteInput = h('input', {
    type: 'text', name: 'login-site', value: request.site, required: true,
    placeholder: m.system_browser_password_site_placeholder(), 'aria-label': m.system_browser_password_site(), autocomplete: 'off', spellcheck: 'false',
  }) as HTMLInputElement;
  const userInput = h('input', {
    type: 'text', name: 'login-username',
    placeholder: m.system_browser_password_username_placeholder(), 'aria-label': m.system_browser_password_username(), autocomplete: 'off', spellcheck: 'false',
  }) as HTMLInputElement;
  const passInput = h('input', {
    type: 'password', name: 'login-value', required: true,
    placeholder: '••••••••', 'aria-label': m.system_browser_password_value(), autocomplete: 'new-password', // i18n-ignore: masked-input placeholder
  }) as HTMLInputElement;
  const totpInput = h('input', {
    type: 'password', name: 'login-totp',
    placeholder: m.system_browser_password_totp_placeholder(), 'aria-label': m.system_browser_password_totp(), autocomplete: 'off', spellcheck: 'false',
  }) as HTMLInputElement;
  const error = h('p', { class: 'cai-error browser-login-box__error', role: 'alert', hidden: true });
  const saveBtn = h('button', { type: 'submit', class: 'cai-button cai-button--small cai-button--dark browser-login-box__save' },
    icon('bx-lock-alt'), ` ${m.task_browser_login_save()}`);

  const form = h('form', { class: 'browser-login-box__form' },
    h('label', { class: 'browser-login-box__field' }, h('span', {}, m.system_browser_password_name()), nameInput),
    h('label', { class: 'browser-login-box__field' }, h('span', {}, m.system_browser_password_site()), siteInput),
    h('label', { class: 'browser-login-box__field' }, h('span', {}, m.system_browser_password_username()), userInput),
    h('label', { class: 'browser-login-box__field' }, h('span', {}, m.system_browser_password_value()), passInput),
    h('label', { class: 'browser-login-box__field browser-login-box__field--wide' }, h('span', {}, m.system_browser_password_totp()), totpInput),
    h('div', { class: 'browser-login-box__footer' },
      h('p', { class: 'browser-login-box__hint' }, m.task_browser_login_hint()),
      saveBtn));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = nameInput.value.trim();
    const site = siteInput.value.trim();
    const username = userInput.value.trim();
    const password = passInput.value;
    const totp = totpInput.value.trim();
    if (!name || !site || !password) return;
    saveBtn.disabled = true;
    error.hidden = true;
    try {
      await client.setBrowserPassword(name, {
        value: password,
        site,
        username: username || null,
        ...(totp ? { totp } : {}),
      });
      passInput.value = '';
      totpInput.value = '';
      renderSaved(name, site);
      onSaved?.(name);
    } catch (err) {
      error.textContent = err instanceof ApiError || err instanceof Error ? err.message : String(err);
      error.hidden = false;
      saveBtn.disabled = false;
    }
  });

  card.append(
    h('div', { class: 'browser-login-box__head' },
      h('strong', { class: 'browser-login-box__title' }, m.task_browser_login_title({ agent: request.agentName, site: request.site }))),
    form,
    error);
  return card;
}

export function renderBrowserWait(wait: BrowserWait, client: Pick<OrqestriaClient, 'answerBrowserWait' | 'showBrowserWait'>, agent: { avatarUrl: string | null }): HTMLElement {
  const error = h('p', { class: 'cai-error', role: 'alert', hidden: true });
  const act = (label: string, iconName: string, work: () => Promise<unknown>, primary = false) => {
    const button = h('button', { type: 'button', class: `cai-button cai-button--small${primary ? ' cai-button--dark' : ''}` }, icon(iconName), ` ${label}`);
    button.addEventListener('click', async () => {
      button.disabled = true;
      error.hidden = true;
      try {
        await work();
      } catch (err) {
        error.textContent = err instanceof ApiError || err instanceof Error ? err.message : String(err);
        error.hidden = false;
      } finally {
        button.disabled = false;
      }
    });
    return button;
  };
  const answer = (value: 'approved' | 'declined' | 'done') => () => client.answerBrowserWait(wait.id, value);
  const agentName = wait.agentName;
  const [title, hint] = wait.kind === 'approval' ? [m.task_browser_approval_title({ agent: agentName }), m.task_browser_approval_hint()]
    : wait.kind === 'handover' ? [m.task_browser_handover_title({ agent: agentName }), m.task_browser_handover_hint()]
    : [m.task_browser_guide_title({ agent: agentName }), m.task_browser_guide_hint()];
  const answers = wait.kind === 'approval'
    ? [act(m.task_browser_approve(), 'bx-check', answer('approved'), true), act(m.task_browser_decline(), 'bx-x', answer('declined'))]
    : [act(m.task_browser_done(), 'bx-check', answer('done'), true)];
  return h('section', { class: 'td-banner td-banner--approval browser-wait', role: 'status' },
    renderAvatar({ id: wait.agentId, name: agentName, avatarUrl: agent.avatarUrl }, agentName, 'browser-wait__avatar'),
    h('div', { class: 'td-banner__text' },
      h('strong', { class: 'browser-wait__title' }, title),
      h('p', { class: 'browser-wait__reason' }, wait.reason),
      wait.cost ? h('p', { class: 'browser-wait__cost' }, m.task_browser_cost({ cost: wait.cost })) : null,
      h('p', { class: 'td-banner__sub' }, hint),
      h('div', { class: 'td-banner__actions' }, ...answers, act(m.task_browser_show_tab(), 'bx-window-open', () => client.showBrowserWait(wait.id))),
      error));
}
