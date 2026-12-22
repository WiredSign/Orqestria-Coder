/**
 * Telegram (packages/server/src/telegram.ts), in two places with one page:
 * - Settings › Telegram: Cortex as one bot for every project;
 * - a project's menu › Telegram: the project's own bot, which speaks as its lead and knows only it.
 *   While it is linked, its project's news reaches the person there and not through Cortex.
 * The steps follow ContentTrail's BotFather card (open BotFather, /newbot, a suggested username, paste
 * the token; Orqestria then names the bot and gives it its picture: the logo for Cortex, the lead's
 * portrait for a project, turned into the JPEG Telegram takes here in the page). Then the person links
 * their own chat by opening the bot and pressing Start; while they have not, the page looks again
 * every few seconds. The token is write-only: the field is cleared after a save and when the page is left.
 */
import { m } from '@orqestria/i18n';
import type { OrqestriaClient, TelegramInput, TelegramView } from '../src/client/api';
import { h, icon } from '../src/dom';
import { errorMessage } from './mcpClis';

const LOGO = '/brand/orqestria-mark.png';
const BOTFATHER = 'https://t.me/BotFather';
const LINK_POLL_MS = 3000;

/** A project's bot: the project it belongs to. */
export interface TelegramScope { projectId: string; projectName: string }

/** Latin letters and digits of a name, for a Telegram username. */
const slug = (text: string) => text.normalize('NFD').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase().slice(0, 14);

/**
 * A username to suggest: Telegram's are unique, so a few digits make a free one likely. Each name once,
 * and within Telegram's 32 characters.
 */
function suggestedUsername(parts: string[]): string {
  const digits = Math.floor(1000 + Math.random() * 9000);
  const names = [...new Set(parts.map(slug).filter(Boolean))].map((name) => name.slice(0, 10).replace(/_+$/, ''));
  return `${[...names, String(digits)].join('_')}_bot`; // i18n-ignore: a username, not text
}

/** The portrait drawn on white as the JPEG the Bot API takes for a profile photo; null when it cannot be read. */
export async function portraitJpeg(url: string | null): Promise<string | null> {
  if (!url) return null;
  try {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 640;
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, 640, 640);
    const side = Math.min(image.naturalWidth, image.naturalHeight);
    context.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, 640, 640);
    const jpeg = canvas.toDataURL('image/jpeg', 0.9);
    return jpeg.startsWith('data:image/jpeg') ? jpeg : null;
  } catch {
    return null;
  }
}

export async function renderTelegramSettings(root: HTMLElement, client: OrqestriaClient, scope: TelegramScope | null = null): Promise<void> {
  const api = scope ? {
    get: () => client.projectTelegram(scope.projectId),
    save: (input: TelegramInput) => client.saveProjectTelegram(scope.projectId, input),
    test: () => client.testProjectTelegram(scope.projectId),
    unlink: () => client.unlinkProjectTelegram(scope.projectId),
  } : { get: () => client.telegram(), save: (input: TelegramInput) => client.saveTelegram(input), test: () => client.testTelegram(), unlink: () => client.unlinkTelegram() };
  let view = await api.get();
  let busy = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const leadName = () => view.lead?.name ?? scope?.projectName ?? '';
  const username = scope ? suggestedUsername([scope.projectName, leadName()]) : suggestedUsername(['orqestria', 'cortex']);

  const toggle = h('input', { type: 'checkbox', role: 'switch', class: 'int-switch', 'aria-label': m.telegram_enabled() });
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const live = h('p', { class: 'dash-muted', 'aria-live': 'polite' });
  const body = h('div', { class: 'tg-body' });
  const headSub = h('span', { class: 'dash-muted' });

  const token = h('input', { id: 'tg-token', type: 'password', autocomplete: 'new-password', spellcheck: 'false', maxlength: 200, 'aria-describedby': 'tg-token-hint' });
  const save = h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, m.telegram_save());
  const remove = h('button', { type: 'button', class: 'cai-button' }, m.telegram_remove());
  const form = h('form', { class: 'int-c7__form' },
    h('div', { class: 'cai-field' }, h('label', { for: 'tg-token' }, m.telegram_token_label()), token,
      h('span', { id: 'tg-token-hint', class: 'cai-field__hint' }, m.telegram_token_hint())),
    h('div', { class: 'kb-actions' }, save, remove));

  const copy = h('button', { type: 'button', class: 'tg-copy', title: m.telegram_copy_title() }, h('code', {}, username), icon('bx-copy'));
  copy.addEventListener('click', () => {
    void navigator.clipboard?.writeText(username).then(() => { live.textContent = m.telegram_copied(); }, () => undefined);
  });
  const steps = h('section', { class: 'int-card' },
    h('h2', {}, m.telegram_create_title()),
    h('ol', { class: 'tg-steps' },
      h('li', {}, m.telegram_step_open(), ' ', h('a', { href: BOTFATHER, target: '_blank', rel: 'noopener', class: 'cai-button cai-button--small' }, icon('bxl-telegram'), m.telegram_open_botfather())),
      h('li', {}, m.telegram_step_newbot()),
      h('li', {}, scope ? m.telegram_project_step_name({ lead: leadName() }) : m.telegram_step_name(), ' ', copy),
      h('li', {}, m.telegram_step_token())),
    form);

  const testButton = h('button', { type: 'button', class: 'cai-button' }, m.telegram_test());
  const unlinkButton = h('button', { type: 'button', class: 'cai-button' }, m.telegram_unlink());

  function linkCard(v: TelegramView): HTMLElement {
    return h('section', { class: 'int-card' },
      h('h2', {}, m.telegram_link_title()),
      h('p', {}, m.telegram_link_text()),
      h('div', { class: 'kb-actions' },
        h('a', { href: v.linkUrl!, target: '_blank', rel: 'noopener', class: 'cai-button cai-button--dark' }, icon('bxl-telegram'), m.telegram_open_bot({ username: v.bot!.username }))),
      h('p', { class: 'dash-muted tg-waiting' }, icon('bx-loader-alt', 'bx-spin'), m.telegram_waiting()));
  }

  function connectedCard(v: TelegramView): HTMLElement {
    return h('section', { class: 'int-card tg-connected' },
      h('h2', {}, icon('bx-check-circle'), m.telegram_connected({ username: v.bot!.username, name: v.linked!.name || (v.linked!.username ?? '') })),
      h('p', {}, scope ? m.telegram_project_connected_text({ project: scope.projectName, lead: leadName() }) : m.telegram_connected_text()),
      scope ? null : h('p', { class: 'dash-muted' }, v.project ? m.telegram_project({ project: v.project.name }) : m.telegram_project_none()),
      h('p', { class: 'dash-muted' }, scope ? m.telegram_project_commands() : m.telegram_commands()),
      h('div', { class: 'kb-actions' },
        h('a', { href: `https://t.me/${v.bot!.username}`, target: '_blank', rel: 'noopener', class: 'cai-button cai-button--dark' }, icon('bxl-telegram'), m.telegram_open_bot({ username: v.bot!.username })),
        testButton, unlinkButton));
  }

  function render(): void {
    const kind = scope ? m.telegram_project_kind({ project: scope.projectName }) : m.telegram_kind();
    headSub.textContent = view.bot ? `@${view.bot.username} · ${kind}` : kind;
    headName.textContent = scope ? leadName() : 'Cortex'; // i18n-ignore: agent name
    headLogo.src = scope ? view.lead?.avatarUrl ?? LOGO : LOGO;
    toggle.checked = view.enabled;
    toggle.title = view.enabled ? m.common_on() : m.common_off();
    toggle.hidden = !view.configured;
    for (const control of [toggle, token, save, remove, testButton, unlinkButton]) control.disabled = busy;
    root.setAttribute('aria-busy', String(busy));
    remove.hidden = !view.configured;
    token.placeholder = view.configured ? m.integrations_token_saved_placeholder() : m.telegram_token_placeholder();
    const problem = view.problem === 'token_rejected' ? m.telegram_problem_token() : view.problem === 'unreachable' ? m.telegram_problem_unreachable() : '';
    const parts: HTMLElement[] = [];
    if (problem) parts.push(h('p', { class: 'cai-error' }, problem));
    if (scope && !view.lead) parts.push(h('p', { class: 'dash-muted' }, m.telegram_project_no_lead()));
    if (!scope && view.ownBots?.length) parts.push(h('p', { class: 'dash-muted' }, icon('bx-git-branch'), ' ', m.telegram_own_bots({ projects: view.ownBots.map((p) => p.name).join(', ') })));
    if (view.configured && view.linked) parts.push(connectedCard(view));
    else if (view.configured && view.linkUrl) parts.push(linkCard(view));
    if (!view.configured) parts.push(steps);
    else parts.push(h('details', { class: 'int-card tg-token' }, h('summary', {}, m.telegram_change_token()), form));
    // Re-placing the form keeps what the person typed in it.
    body.replaceChildren(...parts);
    schedule();
  }

  /** While the chat is not linked yet, the page looks again until the person pressed Start. */
  function schedule(): void {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!view.configured || view.linked || !view.enabled) return;
    timer = setTimeout(() => {
      timer = null;
      if (!root.isConnected || root.hidden || busy) return schedule();
      api.get().then((next) => { view = next; render(); }, () => schedule());
    }, LINK_POLL_MS);
  }

  async function run(action: () => Promise<TelegramView>, done = m.telegram_saved(), clearToken = false): Promise<void> {
    if (busy) return;
    busy = true; error.textContent = ''; live.textContent = m.common_saving(); render();
    try {
      view = await action();
      if (clearToken) token.value = '';
      live.textContent = done;
    } catch (err) {
      error.textContent = errorMessage(err); live.textContent = '';
    } finally {
      busy = false; render();
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = token.value.trim();
    // A project's bot gets its lead's portrait; Cortex's logo is the server's own.
    if (value) void run(async () => {
      const photo = scope ? await portraitJpeg(view.lead?.avatarUrl ?? null) : null;
      return api.save({ botToken: value, ...(photo ? { photo } : {}) });
    }, m.telegram_saved(), true);
  });
  remove.addEventListener('click', () => void run(() => api.save({ botToken: null }), m.telegram_saved(), true));
  toggle.addEventListener('change', () => { const enabled = toggle.checked; void run(() => api.save({ enabled })); });
  testButton.addEventListener('click', () => void run(() => api.test(), m.telegram_test_sent()));
  unlinkButton.addEventListener('click', () => void run(() => api.unlink()));

  const headName = h('h2', {});
  const headLogo = h('img', { src: LOGO, alt: scope ? '' : m.telegram_logo_alt(), class: 'tg-head__logo', width: 52, height: 52 });
  root.replaceChildren(
    h('p', { class: 'page-lead' }, scope ? m.telegram_project_lead({ project: scope.projectName }) : m.telegram_lead()),
    h('section', { class: 'int-card tg-head' }, headLogo, h('div', { class: 'tg-head__title' }, headName, headSub), toggle),
    error, body, live);
  render();
  const leave = () => {
    token.value = '';
    if (timer) clearTimeout(timer);
    timer = null;
    window.removeEventListener('hashchange', leave);
  };
  window.addEventListener('hashchange', leave);
}
