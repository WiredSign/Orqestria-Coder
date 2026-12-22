/**
 * Built-in error tracking (docs/superpowers/specs/2026-10-28-error-tracking-design.md): the
 * Integrations tile after Sentry's, its settings page (#/integrations/errors), and the Error
 * tickets page (#/errors), which lists the project's tickets like a ticket system. The tracking is
 * on without set-up; while the project's Sentry integration is on, Sentry is in charge and the
 * pages say so.
 */
import { m } from '@orqestria/i18n';
import type { ErrorEnvironment, ErrorMode, ErrorsView, ErrorTicket, ErrorTrackingSettings, OrqestriaClient } from '../src/client/api';
import { append, h, icon } from '../src/dom';
import { timeAgo } from './dashboard';
import { errorMessage as message } from './mcpClis';
import { focusLinkedRecord } from './linkedRecord';

export const ERRORS_SETTINGS = '#/integrations/errors';
const ERRORS_PAGE = '#/errors';
const ENVIRONMENTS: ErrorEnvironment[] = ['local', 'production', 'preview', 'task'];
const LEVELS: Array<ErrorTrackingSettings['minLevel']> = ['warning', 'error', 'fatal'];

const environmentLabel = (environment: string): string =>
  environment === 'local' ? m.integrations_errors_env_local()
    : environment === 'task' ? m.integrations_errors_env_task()
      : environment === 'preview' ? m.integrations_errors_env_preview()
        : environment === 'production' ? m.integrations_errors_env_production() : environment;

const modeLabel = (mode: ErrorMode): string =>
  mode === 'monitor' ? m.integrations_mode_monitor() : mode === 'auto_investigate' ? m.integrations_mode_investigate() : m.integrations_mode_fix();

const statusLabel = (status: ErrorTicket['status']): string =>
  status === 'open' ? m.integrations_errors_status_open() : status === 'resolved' ? m.integrations_errors_status_resolved() : m.integrations_errors_status_ignored();

function statePill(settings: ErrorTrackingSettings): HTMLElement {
  const [tone, text] = settings.sentryInCharge ? ['gray', m.integrations_errors_sentry_in_charge()]
    : settings.enabled ? ['green', m.integrations_errors_state_on()] : ['gray', m.integrations_errors_state_off()];
  return h('span', { class: `kb-pill kb-pill--${tone}` }, text);
}

function logo(): HTMLElement {
  return h('div', { class: 'int-tile__logo int-tile__logo--errors', 'aria-hidden': 'true' }, icon('bx-error-alt'));
}

/** On or off; disabled while Sentry is in charge, which its own switch decides. */
function errorsSwitch(client: OrqestriaClient, settings: ErrorTrackingSettings, error: HTMLElement, onChanged: () => void): HTMLInputElement {
  const toggle = h('input', {
    type: 'checkbox', role: 'switch', class: 'int-switch', checked: settings.enabled && !settings.sentryInCharge, disabled: settings.sentryInCharge,
    'aria-label': m.integrations_errors_enabled(), title: settings.sentryInCharge ? m.integrations_errors_sentry_in_charge() : settings.enabled ? m.common_on() : m.common_off(),
  });
  toggle.addEventListener('change', async () => {
    const enabled = toggle.checked;
    toggle.disabled = true;
    error.textContent = '';
    try {
      Object.assign(settings, await client.configureErrors(settings.projectId, { enabled }));
      toggle.title = enabled ? m.common_on() : m.common_off();
      onChanged();
    } catch (err) {
      toggle.checked = !enabled;
      error.textContent = message(err);
    } finally {
      toggle.disabled = false;
    }
  });
  return toggle;
}

/** "Add the reporter": gives an agent the task, then opens its card. */
function addReporterButton(client: OrqestriaClient, projectId: string, openWorkItem: (id: string) => void, error: HTMLElement): HTMLButtonElement {
  const button = h('button', { type: 'button', class: 'cai-button cai-button--small' }, icon('bx-plus'), m.integrations_errors_add_reporter());
  button.addEventListener('click', async () => {
    button.disabled = true;
    error.textContent = '';
    try {
      openWorkItem((await client.addReporterTask(projectId)).id);
    } catch (err) {
      error.textContent = message(err);
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

function reporterLine(view: ErrorsView): HTMLElement {
  return view.reporter.present
    ? h('p', { class: 'int-tile__detail' }, icon('bx-check-circle'), m.integrations_errors_reporter_present())
    : h('p', { class: 'int-tile__detail' }, icon('bx-error'), m.integrations_errors_reporter_missing());
}

/** The tile on the Integrations page, after Sentry's. */
export function renderErrorsTile(client: OrqestriaClient, view: ErrorsView): HTMLElement {
  const { settings } = view;
  const error = h('p', { class: 'int-tile__error', role: 'alert' });
  const status = h('div', { class: 'int-tile__status' }, statePill(settings));
  const active = () => settings.enabled && !settings.sentryInCharge;
  const card = h('article', { class: `int-tile${active() ? '' : ' is-inactive'}`, 'aria-label': m.integrations_errors_name() });
  const toggle = errorsSwitch(client, settings, error, () => {
    card.classList.toggle('is-inactive', !active());
    status.replaceChildren(statePill(settings));
  });
  const open = view.tickets.filter((t) => t.status === 'open').length;
  append(card,
    h('div', { class: 'int-tile__head' },
      logo(),
      h('div', { class: 'int-tile__title' }, h('h3', {}, m.integrations_errors_name()), h('span', {}, m.integrations_errors_kind())),
      toggle),
    h('p', { class: 'int-tile__description' }, m.integrations_errors_description()),
    status,
    h('p', { class: 'int-tile__detail' }, icon('bx-list-ul'), h('a', { href: ERRORS_PAGE }, m.integrations_errors_open_count({ count: open })), ` · ${modeLabel(settings.mode)}`),
    reporterLine(view),
    h('a', { href: ERRORS_SETTINGS, class: 'int-tile__configure' }, h('span', {}, m.integrations_configure()), icon('bx-cog')),
    error);
  return card;
}

/** #/integrations/errors: modes, filters, and the reporter in the repository. */
export async function renderErrorsSettings(root: HTMLElement, client: OrqestriaClient, projectId: string, openWorkItem: (id: string) => void): Promise<void> {
  const view = await client.errors(projectId);
  const { settings } = view;
  const modes: Array<{ id: ErrorMode; title: string; text: string }> = [
    { id: 'monitor', title: m.integrations_mode_monitor(), text: m.integrations_errors_mode_monitor_text() },
    { id: 'auto_investigate', title: m.integrations_mode_investigate_title(), text: m.integrations_mode_investigate_text() },
    { id: 'auto_fix', title: m.integrations_mode_fix_title(), text: m.integrations_mode_fix_text() },
  ];
  const modeChoices = h('div', { class: 'int-modes', role: 'radiogroup', 'aria-label': m.integrations_mode() },
    ...modes.map((mode) => h('label', { class: 'int-mode' },
      h('input', { type: 'radio', name: 'errors-mode', value: mode.id, checked: settings.mode === mode.id }),
      h('div', {}, h('b', {}, mode.title), h('span', {}, mode.text)))));
  const level = h('select', {}, ...LEVELS.map((l) => h('option', { value: l }, l)));
  level.value = settings.minLevel;
  const environments = ENVIRONMENTS.map((env) => ({ env, box: h('input', { type: 'checkbox', checked: settings.environments.includes(env) }) }));
  const browser = h('input', { type: 'checkbox', checked: settings.browser });

  const error = h('p', { class: 'cai-error', role: 'alert' });
  const saved = h('span', { class: 'dash-muted', 'aria-live': 'polite' });
  const save = h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, icon('bx-save'), m.common_save());
  const form = h('form', {},
    h('h3', { class: 'kb-section-title' }, m.integrations_errors_new_ticket_title()),
    modeChoices,
    h('div', { class: 'cai-field', role: 'group', 'aria-label': m.integrations_errors_environments() }, m.integrations_errors_environments(),
      h('div', { class: 'int-envs' }, ...environments.map(({ env, box }) => h('label', { class: 'int-env' }, box, environmentLabel(env)))),
      h('span', { class: 'cai-field__hint' }, m.integrations_errors_environments_hint())),
    h('div', { class: 'int-grid' },
      h('label', { class: 'cai-field' }, m.integrations_lowest_level(), level, h('span', { class: 'cai-field__hint' }, m.integrations_errors_level_hint())),
      h('div', { class: 'cai-field' }, m.integrations_errors_browser_title(),
        h('div', { class: 'int-envs' }, h('label', { class: 'int-env' }, browser, m.integrations_errors_browser())))),
    error,
    h('div', { class: 'kb-actions' }, save, saved));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    save.disabled = true;
    error.textContent = '';
    saved.textContent = '';
    try {
      const mode = (form.querySelector('input[name="errors-mode"]:checked') as HTMLInputElement | null)?.value as ErrorMode | undefined;
      Object.assign(settings, await client.configureErrors(projectId, {
        ...(mode ? { mode } : {}),
        minLevel: level.value as ErrorTrackingSettings['minLevel'],
        environments: environments.filter(({ box }) => box.checked).map(({ env }) => env),
        browser: browser.checked,
      }));
      saved.textContent = m.integrations_saved();
    } catch (err) {
      error.textContent = message(err);
    } finally {
      save.disabled = false;
    }
  });

  const switchError = h('p', { class: 'cai-error', role: 'alert' });
  const status = h('span', {}, statePill(settings));
  const toggle = errorsSwitch(client, settings, switchError, () => status.replaceChildren(statePill(settings)));
  const reporterError = h('p', { class: 'cai-error', role: 'alert' });
  root.replaceChildren(
    h('p', { class: 'page-lead' }, m.integrations_errors_settings_lead()),
    h('section', { class: 'int-card' },
      h('h2', {}, icon('bx-error-alt'), m.integrations_errors_name(), status, h('span', { class: 'kb-toolbar__spacer' }), toggle),
      switchError,
      settings.sentryInCharge ? h('div', { class: 'kb-alert' }, m.integrations_errors_sentry_note()) : null,
      h('p', { class: 'dash-muted', style: 'margin:0 0 12px' }, m.integrations_errors_privacy_note()),
      form),
    h('section', { class: 'int-card' },
      h('h2', {}, icon('bx-code-alt'), m.integrations_errors_reporter_title()),
      reporterLine(view),
      h('p', { class: 'dash-muted' }, m.integrations_errors_reporter_text()),
      view.reporter.present ? null : addReporterButton(client, projectId, openWorkItem, reporterError),
      reporterError,
      h('p', {}, h('a', { href: ERRORS_PAGE }, m.integrations_errors_open_count({ count: view.tickets.filter((t) => t.status === 'open').length })))),
  );
}

export interface ErrorsPageDeps {
  ticketId?: string | undefined;
  client: OrqestriaClient;
  projectId: string | null;
  openWorkItem: (workItemId: string) => void;
}

/** #/errors: the project's error tickets, newest activity first, as a quiet issue list. */
export async function renderErrorsPage(root: HTMLElement, deps: ErrorsPageDeps): Promise<void> {
  const { client, projectId } = deps;
  if (!projectId) {
    root.replaceChildren(h('div', { class: 'cai-empty-state' }, h('h2', {}, m.integrations_no_project_title()), h('p', {}, m.integrations_errors_no_project())));
    return;
  }
  const view = await client.errors(projectId);
  let showAll = view.tickets.some(ticket => ticket.id === deps.ticketId && ticket.status !== 'open');
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const list = h('ul', { class: 'err-list', 'aria-label': m.integrations_errors_tickets() });
  const segment = (label: string) => h('button', { type: 'button', class: 'err-seg__item' }, h('span', {}, label), h('span', { class: 'err-seg__count' }));
  const filterOpen = segment(m.integrations_errors_filter_open());
  const filterAll = segment(m.integrations_errors_filter_all());

  const row = (ticket: ErrorTicket): HTMLElement => {
    // Sentry's actions: an open ticket is resolved or ignored with one click, the others open again.
    const action = (status: ErrorTicket['status'], label: string, iconName: string, primary = false): HTMLButtonElement => {
      const button = h('button', { type: 'button', class: `err-row__action${primary ? ' err-row__action--primary' : ''}`, 'aria-label': label, title: label },
        icon(iconName), primary ? h('span', {}, label) : null);
      button.addEventListener('click', async () => {
        button.disabled = true;
        error.textContent = '';
        try {
          const next = await client.setErrorStatus(projectId, ticket.id, status);
          view.tickets.splice(view.tickets.indexOf(ticket), 1, next);
          draw();
        } catch (err) {
          error.textContent = message(err);
          button.disabled = false;
        }
      });
      return button;
    };
    const actions = h('span', { class: 'err-row__actions' }, ...(ticket.status === 'open'
      ? [action('resolved', m.integrations_errors_resolve(), 'bx-check', true), action('ignored', m.integrations_errors_ignore(), 'bx-hide')]
      : [action('open', m.integrations_errors_reopen(), 'bx-revision')]));
    const facts = [
      m.board_error_chip({ number: String(ticket.number) }),
      [ticket.method, ticket.route].filter(Boolean).join(' '),
      ticket.httpStatus ? String(ticket.httpStatus) : '',
      ticket.kind === 'browser' ? m.integrations_errors_kind_browser() : m.integrations_errors_kind_server(),
      ticket.environment ? environmentLabel(ticket.environment) : '',
      ticket.recurrences ? m.integrations_recurred({ count: ticket.recurrences }) : '',
      ticket.status === 'open' ? '' : statusLabel(ticket.status),
    ].filter(Boolean);
    const main = h(ticket.workItemId ? 'button' : 'div', { class: 'err-row__main', ...(ticket.workItemId ? { type: 'button', title: m.integrations_open_bug_card() } : {}) },
      h('span', { class: 'err-row__title' }, h('b', {}, ticket.type), h('span', {}, ticket.message)),
      h('span', { class: 'err-row__facts' }, ...facts.map((fact) => h('span', {}, fact))));
    if (ticket.workItemId) main.addEventListener('click', () => deps.openWorkItem(ticket.workItemId!));
    return h('li', { class: `err-row err-row--${ticket.status}`, 'data-ticket-id': ticket.id },
      h('span', { class: `err-row__level err-row__level--${ticket.level}`, title: ticket.level, 'aria-label': ticket.level }),
      main,
      h('span', { class: 'err-row__count' }, String(ticket.count)),
      h('span', { class: 'err-row__when' }, timeAgo(ticket.lastSeen)),
      actions);
  };

  function draw(): void {
    filterOpen.setAttribute('aria-pressed', String(!showAll));
    filterAll.setAttribute('aria-pressed', String(showAll));
    filterOpen.lastElementChild!.textContent = String(view.tickets.filter((t) => t.status === 'open').length);
    filterAll.lastElementChild!.textContent = String(view.tickets.length);
    const shown = view.tickets.filter((t) => showAll || t.status === 'open');
    list.replaceChildren(
      h('li', { class: 'err-row err-row--head', 'aria-hidden': 'true' },
        h('span', {}), h('span', {}), h('span', { class: 'err-row__count' }, m.integrations_events()), h('span', { class: 'err-row__when' }, m.integrations_last_seen()), h('span', {})),
      ...shown.map(row));
    if (!shown.length) {
      list.replaceChildren(h('li', { class: 'err-empty' },
        h('p', { class: 'err-empty__title' }, view.tickets.length ? m.integrations_errors_none_open() : m.integrations_errors_none_title()),
        h('p', {}, m.integrations_errors_none_text())));
    }
  }
  filterOpen.addEventListener('click', () => { showAll = false; draw(); });
  filterAll.addEventListener('click', () => { showAll = true; draw(); });
  draw();

  const { settings } = view;
  const notices = [
    settings.sentryInCharge ? h('div', { class: 'kb-alert' }, m.integrations_errors_sentry_note()) : null,
    !settings.sentryInCharge && !settings.enabled ? h('div', { class: 'kb-alert' }, m.integrations_errors_off_note(), ' ', h('a', { href: ERRORS_SETTINGS }, m.integrations_configure())) : null,
    view.reporter.present ? null : h('div', { class: 'kb-alert' }, m.integrations_errors_reporter_missing(), ' ', addReporterButton(client, projectId, deps.openWorkItem, error)),
    view.limited ? h('div', { class: 'kb-alert' }, m.integrations_errors_limited({ count: view.limited })) : null,
  ];
  root.replaceChildren(
    h('div', { class: 'err-page' },
      h('p', { class: 'page-lead' }, m.integrations_errors_page_lead()),
      ...notices.filter((n): n is HTMLDivElement => n !== null),
      h('div', { class: 'err-bar' },
        h('div', { class: 'err-seg', role: 'group', 'aria-label': m.integrations_errors_filter() }, filterOpen, filterAll),
        statePill(settings),
        h('a', { href: ERRORS_SETTINGS, class: 'err-bar__settings', 'aria-label': m.integrations_configure(), title: m.integrations_configure() }, icon('bx-cog'))),
      error,
      list),
  );
  if (deps.ticketId) focusLinkedRecord(root.querySelector<HTMLElement>(`[data-ticket-id="${CSS.escape(deps.ticketId)}"]`));
}
