/**
 * System page: machine load (systemLoad.ts), runtime facts, database integrity, backups, the
 * model levels of the workflow steps, the screenshots and background-ideas switches, desktop
 * notifications (on macOS and Windows), the agent CLIs' automatic updates, provider scheduling and the settings
 * a person may tune (quota hold and soft limits, processes per provider, backup schedule; the load
 * limits sit on the load card).
 */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type BrowserLogin, type CliUpdateOutcome, type CliUpdatesState, type ModelLevels, type ModelLevelsPatch, type NoticeRoute, type OrqestriaClient, type RuntimeSettings, type SystemInfo, type UpdateState } from '../src/client/api';
import { h, icon } from '../src/dom';
import { cliSignIns } from './cliSignIn';
import { environmentCard } from './environmentCard';
import { providerStates, textAround, timeAgo } from './dashboard';
import { languageCard } from './languagePicker';
import { modelChoices, modelName, modelText, PROVIDER_LABEL } from './modelPicker';
import { loadCard } from './systemLoad';
import { licenceCard } from './licenceCard';
import { updatesCard } from './systemUpdates';
import { shellBridge, updateAction } from './updateActions';

/** The settings a person may tune here, with their texts in the current language. */
function fields(): Array<{ key: keyof RuntimeSettings; label: string; hint: string; min: number; max: number }> {
  return [
    { key: 'quota.holdPercent', label: m.system_field_hold_label(), hint: m.system_field_hold_hint(), min: 50, max: 100 },
    { key: 'quota.softPercent', label: m.system_field_soft_label(), hint: m.system_field_soft_hint(), min: 10, max: 100 },
    { key: 'providers.maxConcurrent', label: m.system_field_concurrent_label(), hint: m.system_field_concurrent_hint(), min: 1, max: 20 },
    { key: 'backups.intervalHours', label: m.system_field_backup_interval_label(), hint: m.system_field_backup_interval_hint(), min: 0, max: 720 },
    { key: 'backups.keep', label: m.system_field_backup_keep_label(), hint: m.system_field_backup_keep_hint(), min: 1, max: 100 },
  ];
}

/** One decimal in the current language's notation (1.9, 1,9). */
const decimal = (n: number) => new Intl.NumberFormat(getLocale(), { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false }).format(n);

function bytes(n: number): string {
  if (n >= 1024 * 1024) return `${decimal(n / 1024 / 1024)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

function uptime(seconds: number): string {
  if (seconds < 3600) return m.system_uptime_minutes({ count: Math.round(seconds / 60) });
  if (seconds < 86400) return m.system_uptime_hours({ count: decimal(seconds / 3600) });
  return m.system_uptime_days({ count: decimal(seconds / 86400) });
}

export async function renderSystemPage(root: HTMLElement, client: OrqestriaClient, onRunSetup?: () => void, onUpdates?: (state: UpdateState) => void, onChangeLicence?: (after: () => void) => void, onSubscriptions?: () => void): Promise<void> {
  // An older runtime without the load, the model-level or the licence endpoint still shows the rest of the page.
  const [info, load, levels, updates, licence, browser, environment, clis] = await Promise.all([client.system(), client.systemLoad().catch(() => null), client.modelLevels().catch(() => null), client.updates().catch(() => null), Promise.resolve().then(() => client.licence()).catch(() => null),
    Promise.resolve().then(() => client.browserStatus()).catch(() => null), Promise.resolve().then(() => client.setupEnvironment()).catch(() => null),
    // An answer without the CLIs' list (an older or a stand-in runtime) shows no Agent programs card.
    Promise.resolve().then(() => client.cliUpdates()).then((state) => (Array.isArray(state?.clis) ? state : null), () => null)]);
  const environmentSection = environmentCard(client, environment);
  const rerender = () => void renderSystemPage(root, client, onRunSetup, onUpdates, onChangeLicence, onSubscriptions);

  const integrityOk = info.integrity.result === 'ok';
  const check = h('button', { type: 'button', class: 'cai-button cai-button--small' }, icon('bx-check-shield'), m.system_check_now());
  check.addEventListener('click', async () => {
    check.disabled = true;
    await client.checkIntegrity().catch(() => undefined);
    rerender();
  });
  const runtime = h('section', { class: 'int-card' },
    h('h2', {}, icon('bx-server'), m.system_runtime()),
    h('dl', { class: 'sys-facts' },
      h('dt', {}, m.system_version()), h('dd', {}, `Orqestria ${info.versionLabel} · Node ${info.node} · ${info.platform}`), // i18n-ignore: product names and version numbers
      h('dt', {}, m.system_backend()), h('dd', {}, info.backend === 'scripted' ? m.system_backend_scripted() : m.system_backend_clis()),
      h('dt', {}, m.system_up_for()), h('dd', {}, h('span', { 'data-time': '' }, uptime(info.uptimeSeconds))),
      h('dt', {}, m.system_data()), h('dd', {}, h('code', { 'data-volatile': '' }, info.home), ` · ${m.system_database()} `, h('span', { 'data-volatile': '' }, bytes(info.dbBytes))),
      h('dt', {}, m.system_integrity()), h('dd', {},
        h('span', { class: `kb-pill kb-pill--${integrityOk ? 'green' : 'red'}` }, icon(integrityOk ? 'bx-check-circle' : 'bx-error-circle'), integrityOk ? 'OK' : info.integrity.result),
        ...textAround((time) => ` ${m.system_integrity_checked({ time })} `, timeAgo(info.integrity.checkedAt)), check)),
    // The CLIs cannot all be confined on Windows: say what protects the project there.
    info.platform.startsWith('win32') ? h('p', { class: 'dash-muted sys-windows-note', style: 'margin:10px 0 0' }, m.setup_system_windows_note()) : null);

  const backupButton = h('button', { type: 'button', class: 'cai-button' }, icon('bx-data'), m.system_back_up_now());
  const backupStatus = h('span', { class: 'dash-muted', 'aria-live': 'polite' });
  backupButton.addEventListener('click', async () => {
    backupButton.disabled = true;
    try {
      const made = await client.backupNow();
      backupStatus.textContent = m.system_backup_saved({ file: made.file });
      setTimeout(rerender, 800);
    } catch (error) {
      backupStatus.textContent = error instanceof ApiError ? error.message : String(error);
      backupButton.disabled = false;
    }
  });
  const backups = h('section', { class: 'int-card' },
    h('h2', {}, icon('bx-data'), m.system_backups()),
    h('p', { class: 'dash-muted', style: 'margin:0 0 10px' }, m.system_backups_intro()),
    info.backups.length
      ? h('ul', { class: 'kb-provenance' }, ...info.backups.map((b) => h('li', {}, h('code', { 'data-volatile': '' }, b.file), h('span', { class: 'dash-muted' }, h('span', { 'data-volatile': '' }, bytes(b.bytes)), ' · ', timeAgo(b.createdAt)))))
      : h('p', { class: 'dash-muted' }, m.system_no_backups()),
    h('div', { class: 'kb-actions' }, backupButton, backupStatus));

  const screenshots = screenshotsCard(client, info.settings['previews.enabled'] !== false);
  const ideas = ideasCard(client, info.settings['hub.suggestions'] !== false);
  const authorLink = settingSwitchCard(client, {
    key: 'commits.linkAuthor', enabled: info.settings['commits.linkAuthor'] !== false, icon: 'bx-git-commit', className: 'sys-author-link',
    title: m.system_author_link_title(), label: m.system_author_link_title(), lines: [m.system_author_link_intro()],
  });
  const learning = learningCard(client, info.settings['learning.share'] === true);
  const errorReports = errorReportsCard(client, info.settings['errors.report'] === true);

  const inputs = new Map<keyof RuntimeSettings, HTMLInputElement>();
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const saved = h('span', { class: 'dash-muted', 'aria-live': 'polite' });
  const form = h('form', {},
    h('div', { class: 'int-grid' }, ...fields().map((f) => {
      const input = h('input', { type: 'number', min: f.min, max: f.max, step: 1, required: true, value: String(info.settings[f.key]) });
      inputs.set(f.key, input);
      return h('label', { class: 'cai-field' }, f.label, input, h('span', { class: 'cai-field__hint' }, f.hint));
    })),
    error,
    h('div', { class: 'kb-actions' }, h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, icon('bx-save'), m.system_save_settings()), saved));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    error.textContent = '';
    const patch: Partial<RuntimeSettings> = {};
    for (const [key, input] of inputs) if (Number(input.value) !== info.settings[key]) (patch as Record<string, number>)[key] = Number(input.value);
    if (!Object.keys(patch).length) {
      saved.textContent = m.system_nothing_changed();
      return;
    }
    try {
      await client.updateSettings(patch);
      saved.textContent = m.system_saved();
      setTimeout(rerender, 600);
    } catch (err) {
      error.textContent = err instanceof ApiError ? err.message : String(err);
    }
  });
  const scheduling = h('section', { class: 'int-card' },
    h('h2', {}, icon('bx-slider-alt'), m.system_scheduling()),
    h('p', { class: 'dash-muted', style: 'margin:0 0 10px' }, m.system_scheduling_intro()),
    providerStates(info.providers, { signIns: cliSignIns(client), onSignedIn: rerender }),
    h('h3', { class: 'kb-section-title' }, m.system_settings()),
    form);

  const runSetup = h('button', { type: 'button', class: 'cai-button cai-button--small' }, icon('bx-rocket'), m.setup_run_again());
  runSetup.addEventListener('click', () => onRunSetup?.());
  const setup = h('section', { class: 'int-card' },
    h('h2', {}, icon('bx-rocket'), m.setup_system_title()),
    h('p', { class: 'dash-muted', style: 'margin:0 0 10px' }, m.setup_system_text()),
    runSetup);

  const desktopPlatform = shellBridge()?.desktopPlatform ?? info.platform.split('-')[0];
  // An older runtime, or one that could not answer, shows the card as not reached.
  const updateState: UpdateState = updates ?? { current: info.version, currentLabel: info.versionLabel, enabled: true, checkedAt: null, failed: true, latest: null, available: false };

  root.replaceChildren(
    h('p', { class: 'page-lead' }, m.system_lead()),
    h('div', { class: 'sys-overview' },
      updatesCard(client, updateState, updateAction(shellBridge()), onUpdates),
      ...(licence ? [licenceCard(licence, () => onChangeLicence?.(rerender))] : []),
      languageCard()),
    ...(load ? [loadCard(client, load)] : []),
    ...(environmentSection ? [environmentSection] : []),
    h('div', { class: 'sys-grid' }, runtime, backups),
    ...(levels ? [modelLevelsCard(client, levels)] : []),
    screenshots,
    ideas,
    authorLink,
    learning,
    errorReports,
    // Windows hosts a Linux runtime in WSL; the shell identifies the desktop that shows notices.
    ...(['darwin', 'win32'].includes(desktopPlatform ?? '') ? [noticesCard(client, info, desktopPlatform === 'win32')] : []),
    ...(browser ? [browserCard(client, browser)] : []),
    subscriptionsCard(client, info.settings, onSubscriptions),
    ...(clis ? [agentProgramsCard(client, clis)] : []),
    scheduling,
    ...(onRunSetup ? [setup] : []),
  );
}

type Provider = keyof ModelLevels;
type Level = keyof ModelLevels[Provider];

const LEVELS: Array<{ level: Level; name: () => string }> = [
  { level: 'light', name: () => m.system_levels_light() },
  { level: 'balanced', name: () => m.system_levels_balanced() },
  { level: 'strong', name: () => m.system_levels_strong() },
];

/** The choice that reveals a field for a model the list does not have, as in the agent editor. */
const OTHER_MODEL = '__custom';
/** The levels an Antigravity family is offered at on the model levels card. */
const AGY_LEVELS = ['low', 'medium', 'high'];

/**
 * Model levels: which model Light, Balanced and Strong mean on each CLI, for the workflow steps
 * that ask for a level (packages/server/src/workflow/store.ts). Each cell offers the CLI's models,
 * the runtime's list once it arrives and the built-in one until then, plus the stored model and
 * any other name. Save sends only the cells that changed.
 */
function modelLevelsCard(client: OrqestriaClient, stored: ModelLevels): HTMLElement {
  let current = structuredClone(stored);
  const providers = Object.keys(PROVIDER_LABEL) as Provider[];
  const cells: Array<{ provider: Provider; level: Level; value: () => string; offered: () => boolean; setModels: (list: Parameters<typeof modelChoices>[1]) => void }> = [];
  // A level whose model a CLI's own list no longer shows: said here, since such a level runs on another
  // model until someone chooses a listed one. Only a list read from the CLI can say so.
  const unlisted = h('p', { class: 'dash-muted sys-levels__unlisted', role: 'status', hidden: true });
  const listedBy = new Set<Provider>();
  const showUnlisted = () => {
    const lines = providers.flatMap((provider) => {
      if (!listedBy.has(provider)) return [];
      const gone = [...new Set(cells.filter((c) => c.provider === provider && !c.offered()).map((c) => c.value()))];
      return gone.length ? [m.system_levels_unlisted({ cli: PROVIDER_LABEL[provider], models: gone.join(', ') })] : [];
    });
    unlisted.textContent = lines.join(' ');
    unlisted.hidden = !lines.length;
  };

  const cell = (provider: Provider, level: Level, levelName: string): HTMLElement => {
    const names = { cli: PROVIDER_LABEL[provider], level: levelName };
    const select = h('select', { 'aria-label': m.system_levels_cell(names) });
    const name = h('input', { 'aria-label': m.system_levels_name(names), maxlength: 120, autocomplete: 'off', spellcheck: 'false', required: true, hidden: true, disabled: true });
    // Families first: a family always runs its newest version, an exact model stays pinned.
    // Antigravity puts the level into the name, so its families come with each level.
    const latest = (list?: Parameters<typeof modelChoices>[1]) => {
      const choices = modelChoices(provider, list);
      return provider === 'antigravity' ? { ...choices, families: choices.families.flatMap((f) => AGY_LEVELS.map((level) => `${f}-${level}`)) } : choices;
    };
    let { families, models } = latest();
    // The picked model stays a choice when a new list lacks it, so it never changes by itself.
    const fill = () => {
      const picked = select.value || current[provider][level];
      const extra = picked === OTHER_MODEL || families.includes(picked) || models.includes(picked) ? [] : [picked];
      // Only the CLI's own list can say a model is not offered; the built-in one may lag behind it.
      select.replaceChildren(
        ...families.map((family) => h('option', { value: family }, modelText(provider, family))),
        ...models.map((model) => h('option', { value: model }, model)),
        ...extra.map((model) => h('option', { value: model }, listedBy.has(provider)
          ? m.system_levels_gone_option({ model: modelName(provider, model) }) : modelName(provider, model))),
        h('option', { value: OTHER_MODEL }, m.system_levels_other()));
      select.value = picked;
      name.placeholder = m.system_levels_name_placeholder({ example: models[0] ?? '' });
    };
    select.addEventListener('change', () => {
      const other = select.value === OTHER_MODEL;
      name.hidden = !other;
      name.disabled = !other;
      if (other) name.focus();
      showUnlisted();
    });
    fill();
    cells.push({
      provider, level,
      value: () => (select.value === OTHER_MODEL ? name.value.trim() : select.value),
      // A name being typed is the person's own choice, not a stored one the list dropped.
      offered: () => select.value === OTHER_MODEL || families.includes(select.value) || models.includes(select.value),
      setModels: (list) => {
        ({ families, models } = latest(list));
        fill();
      },
    });
    return h('td', {}, h('div', { class: 'sys-levels__pick' }, select, name));
  };

  const table = h('table', { class: 'sys-levels__table' },
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, m.system_levels_cli()), ...LEVELS.map((l) => h('th', { scope: 'col' }, l.name())))),
    h('tbody', {}, ...providers.map((provider) => h('tr', {},
      h('th', { scope: 'row' }, PROVIDER_LABEL[provider]),
      ...LEVELS.map((l) => cell(provider, l.level, l.name()))))));

  for (const provider of providers) {
    client.providerModels(provider).then((list) => {
      if (!list.models.length) return;
      if (list.source === 'live') listedBy.add(provider);
      for (const c of cells) if (c.provider === provider) c.setModels(list);
      showUnlisted();
    }, () => {
      // The built-in list stays; any other model can still be typed.
    });
  }

  const error = h('p', { class: 'cai-error', role: 'alert' });
  const status = h('span', { class: 'dash-muted', 'aria-live': 'polite' });
  const save = h('button', { type: 'submit', class: 'cai-button cai-button--dark' }, icon('bx-save'), m.system_levels_save());
  const form = h('form', {}, table, unlisted, error, h('div', { class: 'kb-actions' }, save, status));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    error.textContent = '';
    status.textContent = '';
    const changed: ModelLevelsPatch = {};
    for (const c of cells) {
      const model = c.value();
      if (model && model !== current[c.provider][c.level]) changed[c.provider] = { ...changed[c.provider], [c.level]: model };
    }
    if (!Object.keys(changed).length) {
      status.textContent = m.system_nothing_changed();
      return;
    }
    save.disabled = true;
    try {
      current = await client.saveModelLevels(changed);
      status.textContent = m.system_saved();
    } catch (err) {
      error.textContent = err instanceof ApiError ? err.message : String(err);
    } finally {
      save.disabled = false;
    }
  });

  return h('section', { class: 'int-card sys-levels' },
    h('h2', {}, icon('bx-layer'), m.system_levels_title()),
    h('p', { class: 'dash-muted', style: 'margin:0 0 10px' }, m.system_levels_lead()),
    form);
}

/** Screenshots of UI changes (packages/server/src/preview.ts), on by default. */
function screenshotsCard(client: OrqestriaClient, enabled: boolean): HTMLElement {
  return settingSwitchCard(client, {
    key: 'previews.enabled', enabled, icon: 'bx-camera', className: 'sys-shots',
    title: m.system_screenshots_title(), label: m.system_screenshots(),
    lines: [m.system_screenshots_intro(), m.system_screenshots_rule()],
  });
}

/** Ideas the Agent Hub prepares in the background (packages/server/src/hubSuggestions.ts), on by default. */
function ideasCard(client: OrqestriaClient, enabled: boolean): HTMLElement {
  return settingSwitchCard(client, {
    key: 'hub.suggestions', enabled, icon: 'bx-bulb', className: 'sys-ideas',
    title: m.system_ideas_title(), label: m.system_ideas_title(),
    lines: [m.system_ideas_intro()],
  });
}

/** The structural run record sent to orqestria.com when a run ends (packages/server/src/learning/share.ts), off by default. */
function learningCard(client: OrqestriaClient, enabled: boolean): HTMLElement {
  return settingSwitchCard(client, {
    key: 'learning.share', enabled, icon: 'bx-upload', className: 'sys-learning',
    title: m.system_learning_title(), label: m.system_learning_title(),
    lines: [m.system_learning_intro()],
  });
}

/** Orqestria's own errors sent to its developers by the desktop app (packages/mac/src/errorReports.ts), off by default. */
function errorReportsCard(client: OrqestriaClient, enabled: boolean): HTMLElement {
  return settingSwitchCard(client, {
    key: 'errors.report', enabled, icon: 'bx-bug', className: 'sys-error-reports',
    title: m.system_error_reports_title(), label: m.system_error_reports_title(),
    lines: [m.system_error_reports_intro()],
  });
}

/**
 * A card with one on/off setting: the switch saves at once, as the integrations' switches do, and
 * goes back with the error shown when the save fails. `className` names the card; its head is
 * `<className>__head`.
 */
function settingSwitchCard(client: OrqestriaClient, o: { key: 'previews.enabled' | 'hub.suggestions' | 'commits.linkAuthor' | 'learning.share' | 'errors.report' | 'cli.autoUpdate'; enabled: boolean; icon: string; title: string; label: string; lines: string[]; className: string; switchText?: string; body?: HTMLElement }): HTMLElement {
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const onOff = (on: boolean) => (on ? m.common_on() : m.common_off());
  const state = h('span', { class: `kb-pill kb-pill--${o.enabled ? 'green' : 'gray'}` }, onOff(o.enabled));
  const toggle = h('input', { type: 'checkbox', role: 'switch', class: 'int-switch', checked: o.enabled, 'aria-label': o.switchText ?? o.title, title: onOff(o.enabled) });
  toggle.addEventListener('change', async () => {
    const on = toggle.checked;
    toggle.disabled = true;
    error.textContent = '';
    try {
      await client.updateSettings({ [o.key]: on });
      toggle.title = onOff(on);
      state.className = `kb-pill kb-pill--${on ? 'green' : 'gray'}`;
      state.textContent = onOff(on);
    } catch (err) {
      toggle.checked = !on;
      error.textContent = err instanceof ApiError ? err.message : String(err);
    } finally {
      toggle.disabled = false;
    }
  });
  return h('section', { class: `int-card ${o.className}`, 'aria-label': o.label },
    h('div', { class: `${o.className}__head` }, h('h2', {}, icon(o.icon), o.title),
      ...(o.switchText ? [h('label', { class: 'sys-switch-text' }, o.switchText, state, toggle)] : [state, toggle])),
    ...o.lines.map((line, i) => h('p', { class: 'dash-muted', style: `margin:0${i < o.lines.length - 1 ? ' 0 6px' : ''}` }, line)),
    o.body ?? null,
    error);
}

/** What the automatic update last did to a CLI, in words; the date only for an update. */
const OUTCOME: Record<CliUpdateOutcome, (date: string) => string> = {
  current: () => m.system_clis_current(),
  updated: (date) => m.system_clis_updated({ date }),
  rolled_back: () => m.system_clis_rolled_back(),
  bad_version: () => m.system_clis_bad_version(),
  postponed: () => m.system_clis_postponed(),
  not_managed: () => m.system_clis_not_managed(),
  not_updated: () => m.system_clis_not_updated(),
  went_forward: () => m.system_clis_went_forward(),
  broken_elsewhere: () => m.system_clis_broken_elsewhere(),
};

/**
 * The agent CLIs' automatic updates (packages/server/src/cliUpdate/service.ts): one switch, on by
 * default, and per CLI its version and one line for what the update last did. The runtime's detail is
 * machine text and stays off the card. A runtime that is not the installed app only checks them.
 */
function agentProgramsCard(client: OrqestriaClient, state: CliUpdatesState): HTMLElement {
  const day = (at: string | null) => (at ? new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium' }).format(new Date(at)) : '');
  const rows = state.clis.map((cli) => h('li', {},
    h('strong', {}, PROVIDER_LABEL[cli.provider] ?? cli.provider),
    cli.version ? h('code', { class: 'sys-clis__version', 'data-volatile': '' }, cli.version) : null,
    h('span', { class: 'dash-muted sys-clis__line' }, cli.outcome ? OUTCOME[cli.outcome](day(cli.at)) : m.system_clis_unchecked())));
  return settingSwitchCard(client, {
    key: 'cli.autoUpdate', enabled: state.enabled, icon: 'bx-refresh', className: 'sys-clis',
    title: m.system_clis_title(), label: m.system_clis_title(), switchText: m.system_clis_switch(),
    lines: [m.system_clis_shared(), ...(state.mayUpdate ? [] : [m.system_clis_checks_only()])],
    body: h('ul', { class: 'dash-list sys-clis__list' }, ...rows),
  });
}

const SUBSCRIPTIONS: Array<{ key: 'subscription.claude-code' | 'subscription.codex' | 'subscription.antigravity'; label: string }> = [
  { key: 'subscription.claude-code', label: 'Claude Code' },
  { key: 'subscription.codex', label: 'Codex CLI' },
  { key: 'subscription.antigravity', label: 'Antigravity' },
];

/**
 * Which CLIs the person has a subscription for: one switch each, saved at once and put back with the
 * error shown when the save fails. The header's quota strip shows only the marked ones: `onSaved` reads it again.
 */
function subscriptionsCard(client: OrqestriaClient, settings: RuntimeSettings, onSaved?: () => void): HTMLElement {
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const rows = SUBSCRIPTIONS.map(({ key, label }) => {
    const on = settings[key] !== false;
    const toggle = h('input', { type: 'checkbox', role: 'switch', class: 'int-switch', checked: on, 'aria-label': label, title: on ? m.common_on() : m.common_off() });
    toggle.addEventListener('change', async () => {
      const next = toggle.checked;
      toggle.disabled = true;
      error.textContent = '';
      try {
        await client.updateSettings({ [key]: next });
        toggle.title = next ? m.common_on() : m.common_off();
        onSaved?.();
      } catch (err) {
        toggle.checked = !next;
        error.textContent = err instanceof ApiError ? err.message : String(err);
      } finally {
        toggle.disabled = false;
      }
    });
    return h('li', {}, h('strong', { style: 'flex:1' }, label), toggle);
  });
  return h('section', { class: 'int-card sys-subscriptions', 'aria-label': m.system_subscriptions_title() },
    h('h2', {}, icon('bx-credit-card'), m.system_subscriptions_title()),
    h('p', { class: 'dash-muted', style: 'margin:0 0 10px' }, m.system_subscriptions_intro()),
    h('ul', { class: 'dash-list' }, ...rows),
    error);
}

/** What became of a test notification, or of the permission request. */
const SENT: Record<NoticeRoute, () => string> = {
  applet: () => m.system_notices_sent(),
  shell: () => m.system_notices_sent(),
  osascript: () => m.system_notices_sent_script_editor(),
  off: () => m.system_notices_off(),
  unsupported: () => m.system_notices_unsupported(),
};
const ASKED: Record<Exclude<NoticeRoute, 'off'>, () => string> = {
  applet: () => m.system_notices_allow_sent(),
  shell: () => m.system_notices_allow_sent(),
  osascript: () => m.system_notices_allow_script_editor(),
  unsupported: () => m.system_notices_unsupported(),
};

/**
 * Mac notifications (packages/server/src/notices.ts), on by default: the switch saves at once, as
 * the screenshots' does. Beside it a test notification, macOS's one-time permission request with a
 * short guide, and System Settings › Notifications for later changes; Orqestria never changes those.
 */
/**
 * The agents' browser: whether Chrome is there, where Orqestria's own profile is, a button that opens
 * the window so the person can sign in to sites ahead of time, and the stored site sign-ins.
 */
function browserCard(client: OrqestriaClient, status: { chrome: boolean; profileDir: string }): HTMLElement {
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const fail = (err: unknown) => { error.textContent = err instanceof ApiError ? err.message : String(err); };
  const open = h('button', { type: 'button', class: 'cai-button cai-button--small', disabled: !status.chrome }, icon('bx-window-open'), m.system_browser_open());
  open.addEventListener('click', async () => {
    open.disabled = true;
    error.textContent = '';
    try { await client.openBrowser(); } catch (err) { fail(err); } finally { open.disabled = false; }
  });
  return h('section', { class: 'int-card sys-browser', 'aria-label': m.system_browser_title() },
    h('div', { class: 'sys-notices__head' }, h('h2', {}, icon('bx-globe'), m.system_browser_title()),
      h('span', { class: `kb-pill kb-pill--${status.chrome ? 'green' : 'gray'}` }, status.chrome ? m.system_browser_found() : m.system_browser_missing())),
    h('p', { class: 'dash-muted', style: 'margin:0 0 6px' }, m.system_browser_intro()),
    status.chrome ? null : h('p', { class: 'dash-muted', style: 'margin:0 0 6px' }, `${m.system_browser_no_chrome()} `,
      h('a', { href: 'https://www.google.com/chrome/', target: '_blank', rel: 'noopener' }, m.system_browser_get_chrome())),
    h('p', { class: 'dash-muted', style: 'margin:0 0 10px' }, `${m.system_browser_profile()} `, h('code', {}, status.profileDir)),
    h('div', { class: 'kb-actions' }, open),
    loginVault(client, fail, () => { error.textContent = ''; }),
    error);
}

/**
 * The stored site sign-ins (browser/secrets.ts on the runtime): a name, the site, an optional user
 * name, the password and an optional authenticator key. Password and key go to the runtime once and
 * are never shown again; editing a sign-in keeps them unless new ones are typed.
 */
function loginVault(client: OrqestriaClient, fail: (err: unknown) => void, clearError: () => void): HTMLElement {
  const input = (name: string, type: string, placeholder: string, autocomplete: string) =>
    h('input', { type, name: `password-${name}`, placeholder, autocomplete, spellcheck: 'false' }) as HTMLInputElement;
  const name = input('name', 'text', m.system_browser_password_name_placeholder(), 'off');
  const site = input('site', 'text', m.system_browser_password_site_placeholder(), 'off');
  const username = input('username', 'text', m.system_browser_password_username_placeholder(), 'off');
  const value = input('value', 'password', '••••••••', 'new-password'); // i18n-ignore: masked-input placeholder
  const totp = input('totp', 'password', m.system_browser_password_totp_placeholder(), 'off');
  const dropKey = h('input', { type: 'checkbox', name: 'password-totp-remove' }) as HTMLInputElement;
  const dropKeyRow = h('label', { class: 'sys-browser__check', hidden: true }, dropKey, m.system_browser_password_totp_remove());
  const save = h('button', { type: 'submit', class: 'cai-button cai-button--dark' });
  const cancel = h('button', { type: 'button', class: 'cai-button', hidden: true }, m.common_cancel());
  const field = (label: string, el: HTMLElement, hint: string, extra?: HTMLElement) =>
    h('label', { class: 'cai-field' }, label, el, h('span', { class: 'cai-field__hint' }, hint), extra ?? null);
  const form = h('form', { class: 'sys-browser__form' },
    field(m.system_browser_password_name(), name, m.system_browser_password_name_hint()),
    field(m.system_browser_password_site(), site, m.system_browser_password_site_hint()),
    field(m.system_browser_password_username(), username, m.system_browser_password_username_hint()),
    field(m.system_browser_password_value(), value, m.system_browser_password_value_hint()),
    h('div', { class: 'sys-browser__wide' }, field(m.system_browser_password_totp(), totp, m.system_browser_password_totp_hint()), dropKeyRow),
    h('div', { class: 'sys-browser__actions' }, cancel, save)) as HTMLFormElement;

  /** null: a new sign-in; otherwise the one being edited. */
  let editing: BrowserLogin | null = null;
  const edit = (login: BrowserLogin | null) => {
    editing = login;
    name.value = login?.name ?? '';
    name.readOnly = login !== null;
    site.value = login?.site ?? '';
    username.value = login?.username ?? '';
    value.value = '';
    totp.value = '';
    dropKey.checked = false;
    name.required = site.required = true;
    value.required = login === null;
    value.placeholder = login ? m.system_browser_password_keep() : '••••••••'; // i18n-ignore: masked-input placeholder
    totp.placeholder = login?.totp ? m.system_browser_password_keep() : m.system_browser_password_totp_placeholder();
    dropKeyRow.hidden = !login?.totp;
    cancel.hidden = login === null;
    save.replaceChildren(icon('bx-lock-alt'), login ? m.system_browser_password_update() : m.system_browser_password_add());
    form.classList.toggle('sys-browser__form--editing', login !== null);
  };

  const list = h('ul', { class: 'sys-browser__logins' });
  const show = (logins: BrowserLogin[]) => list.replaceChildren(...(logins.length ? logins.map((login) => {
    const editButton = h('button', { type: 'button', class: 'sys-browser__icon', 'aria-label': m.system_browser_password_edit({ name: login.name }), title: m.system_browser_password_edit({ name: login.name }) }, icon('bx-pencil'));
    editButton.addEventListener('click', () => { edit(login); name.form?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }); site.focus(); });
    const remove = h('button', { type: 'button', class: 'sys-browser__icon sys-browser__icon--danger', 'aria-label': m.system_browser_password_remove({ name: login.name }), title: m.system_browser_password_remove({ name: login.name }) }, icon('bx-trash'));
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      try {
        await client.removeBrowserPassword(login.name);
        if (editing?.name === login.name) edit(null);
        await reload();
      } catch (err) { fail(err); remove.disabled = false; }
    });
    return h('li', { class: 'sys-browser__login' },
      h('span', { class: 'sys-browser__login-icon' }, icon('bx-key')),
      h('div', { class: 'sys-browser__login-main' },
        h('code', { class: 'sys-browser__password-name' }, login.name),
        h('div', { class: 'sys-browser__login-meta' },
          login.site ? h('span', {}, icon('bx-globe'), login.site) : h('span', { class: 'kb-pill kb-pill--amber' }, m.system_browser_password_no_site()),
          login.username ? h('span', {}, icon('bx-user'), login.username) : null,
          login.totp ? h('span', { class: 'kb-pill kb-pill--green' }, icon('bx-shield-quarter'), m.system_browser_password_totp_badge()) : null)),
      editButton, remove);
  }) : [h('li', { class: 'sys-browser__empty' }, m.system_browser_passwords_empty())]));
  const reload = async () => {
    const answer = await client.browserPasswords();
    show(answer.logins ?? answer.names.map((n) => ({ name: n, site: null, username: null, totp: false })));
  };

  cancel.addEventListener('click', () => edit(null));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    save.disabled = true;
    clearError();
    const body: { value?: string; site: string; username: string | null; totp?: string | null } = { site: site.value.trim(), username: username.value.trim() || null };
    if (value.value) body.value = value.value;
    if (dropKey.checked) body.totp = null;
    else if (totp.value.trim()) body.totp = totp.value.trim();
    try {
      await client.setBrowserPassword(name.value.trim(), body);
      edit(null);
      await reload();
    } catch (err) {
      fail(err);
    } finally {
      save.disabled = false;
    }
  });
  edit(null);
  void reload().catch(fail);
  return h('div', { class: 'sys-browser__vault' },
    h('h3', {}, icon('bx-lock-alt'), m.system_browser_passwords_title()),
    h('p', { class: 'dash-muted' }, m.system_browser_passwords_hint()),
    list,
    form);
}

function noticesCard(client: OrqestriaClient, info: SystemInfo, windows: boolean): HTMLElement {
  const enabled = info.settings['notices.mac'] !== false;
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const status = h('p', { class: 'dash-muted', 'aria-live': 'polite', style: 'margin:8px 0 0' });
  const onOff = (on: boolean) => (on ? m.common_on() : m.common_off());
  const state = h('span', { class: `kb-pill kb-pill--${enabled ? 'green' : 'gray'}` }, onOff(enabled));
  const toggle = h('input', { type: 'checkbox', role: 'switch', class: 'int-switch', checked: enabled, 'aria-label': m.system_notices_title(), title: onOff(enabled) });
  toggle.addEventListener('change', async () => {
    const on = toggle.checked;
    toggle.disabled = true;
    error.textContent = '';
    try {
      await client.updateSettings({ 'notices.mac': on });
      toggle.title = onOff(on);
      state.className = `kb-pill kb-pill--${on ? 'green' : 'gray'}`;
      state.textContent = onOff(on);
    } catch (err) {
      toggle.checked = !on;
      error.textContent = err instanceof ApiError ? err.message : String(err);
    } finally {
      toggle.disabled = false;
    }
  });
  /** A button that asks the runtime, then says what came of it. */
  const action = (name: string, label: string, work: () => Promise<string | null>) => {
    const button = h('button', { type: 'button', class: 'cai-button cai-button--small' }, icon(name), label);
    button.addEventListener('click', async () => {
      button.disabled = true;
      error.textContent = '';
      status.textContent = '';
      try {
        status.textContent = (await work()) ?? '';
      } catch (err) {
        error.textContent = err instanceof ApiError ? err.message : String(err);
      } finally {
        button.disabled = false;
      }
    });
    return button;
  };
  return h('section', { class: 'int-card sys-notices', 'aria-label': m.system_notices_title() },
    h('div', { class: 'sys-notices__head' }, h('h2', {}, icon('bx-bell'), m.system_notices_title()), state, toggle),
    h('p', { class: 'dash-muted', style: 'margin:0 0 6px' }, m.system_notices_intro()),
    h('p', { class: 'dash-muted', style: 'margin:0 0 10px' }, windows ? m.system_notices_windows_hint() : m.system_notices_allow_hint()),
    h('div', { class: 'kb-actions' },
      action('bx-bell', m.system_notices_test(), async () => SENT[(await client.testNotices()).route]()),
      windows ? null : action('bx-check-shield', m.system_notices_allow(), async () => ASKED[(await client.allowNotices()).route]()),
      action('bx-cog', m.system_notices_open_settings(), async () => {
        await client.openNoticeSettings();
        return null;
      })),
    status,
    error);
}
