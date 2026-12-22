/** A resumable owner connection; no provider credentials enter wizard answers or agent context. */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError } from '../../src/client/api';
import { h, icon } from '../../src/dom';
import type { QuestionContext, Screen } from './questions';
import type { DoPolicy, DoSelection, DoSetupAction, DoSetupView } from './types';

const STEPS = ['account', 'resources', 'permissions'] as const;
const names = { account: m.pub_do_stage_account, resources: m.pub_do_stage_resources, permissions: m.pub_do_stage_permissions };
const titles = { account: m.pub_do_account_title, resources: m.pub_do_resources_title, permissions: m.pub_do_permissions_title, ready: m.pub_do_ready_title };
const bodies = { account: m.pub_do_account_body, resources: m.pub_do_resources_body, permissions: m.pub_do_permissions_body, ready: m.pub_do_ready_body };
const LINKS = {
  billing: 'https://cloud.digitalocean.com/account/billing', // i18n-ignore: provider URL
  tokens: 'https://cloud.digitalocean.com/account/api/tokens', // i18n-ignore: provider URL
  databases: 'https://cloud.digitalocean.com/databases', // i18n-ignore: provider URL
  docker: 'https://www.docker.com/products/docker-desktop/', // i18n-ignore: official installation URL
};
interface Memo {
  requested?: boolean; busy?: boolean; redirecting?: boolean; pollScheduled?: boolean; error?: string;
  data?: DoSetupView; stage?: DoSetupView['stage']; form?: DoSelection; policy?: DoPolicy; advanced?: boolean; tokenOpen?: boolean;
}
const money = (amount: number): string => new Intl.NumberFormat(getLocale(), { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(amount);
const monthly = (amount: number): string => m.pub_do_price_monthly({ amount: money(amount) });
function link(label: string, href: string): HTMLAnchorElement { return h('a', { class: 'pub-btn', href, target: '_blank', rel: 'noopener noreferrer' }, label); } // i18n-ignore: link relationship attribute
function button(label: string, click: () => void, disabled = false): HTMLButtonElement {
  const el = h('button', { class: 'pub-btn', type: 'button', disabled }, label); el.addEventListener('click', click); return el;
}
function field(label: string, input: HTMLInputElement | HTMLSelectElement): HTMLElement { return h('div', { class: 'pub-files-field' }, h('label', { for: input.id }, label), input); }
function safeLogin(url: string): boolean {
  try { const parsed = new URL(url); return parsed.origin === 'https://cloud.digitalocean.com' && parsed.pathname === '/v1/oauth/authorize' && !parsed.username && !parsed.password; } catch { return false; }
}
function suggested(data: DoSetupView, test: boolean): DoSelection {
  const registry = data.options.registries[0];
  const database = data.options.databases.find(db => db.engine === data.databaseRequired && db.status === 'online');
  const suffix = data.targetId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(-12);
  return { appName: `orqestria-${suffix}`, region: data.options.regions[0]?.slug ?? '', instanceSize: data.options.sizes[0]?.slug ?? '',
    registryName: registry?.name ?? `orqestria-${suffix}`, registryRegion: registry?.region ?? data.options.registryRegions[0] ?? '',
    registryTier: registry?.tier ?? data.options.registryTiers.find(tier => tier.eligible)?.slug ?? '', createRegistry: !registry,
    database: database ? { mode: 'existing', id: database.id, name: database.name, engine: database.engine }
      : test && data.databaseRequired === 'PG' ? { mode: 'development', name: 'db', engine: 'PG' } : { mode: 'none' } };
}

export function renderDigitalOceanSetup(ctx: QuestionContext): Screen {
  const state = (ctx.memo.digitalOcean ??= {}) as Memo;
  const data = state.data; const stage = state.stage ?? data?.stage ?? 'account';
  const handoff = (view: DoSetupView): void => {
    if (!view.reloadRequired) return;
    state.redirecting = true;
    if (view.ownerSessionPath && /^\/owner-session\?ticket=[a-f0-9]{64}$/.test(view.ownerSessionPath)) window.location.replace(view.ownerSessionPath + window.location.hash);
    else window.location.reload();
  };
  const apply = (view: DoSetupView, recover = true): void => {
    state.data = view; state.stage = view.stage; state.policy = structuredClone(view.policy);
    if (recover) handoff(view);
  };
  const load = async (): Promise<void> => { const view = await ctx.client.publishDoSetup(ctx.view.targetId); if (ctx.live()) apply(view); };
  const work = async (fn: () => Promise<void>): Promise<boolean> => {
    if (state.busy || state.redirecting) return false;
    state.busy = true; state.error = undefined; ctx.redraw();
    try { await fn(); return ctx.live() && !state.redirecting; }
    catch (error) {
      if (ctx.live() && error instanceof ApiError && ['conflict', 'version_conflict'].includes(error.code)) {
        try { await load(); } catch { /* Preserve the original error. */ }
      }
      if (ctx.live()) state.error = error instanceof ApiError ? error.message : m.pub_do_request_failed();
      return false;
    } finally { state.busy = false; if (ctx.live() && !state.redirecting) ctx.redraw(); }
  };
  const action = async (input: DoSetupAction): Promise<void> => {
    const view = await ctx.client.publishDoAction(ctx.view.targetId, input); if (!ctx.live()) return;
    if (['configure', 'disconnect', 'credential'].includes(input.action)) state.form = undefined;
    apply(view);
  };
  const act = (input: DoSetupAction): void => { void work(() => action(input)); };
  if (!state.requested) { state.requested = true; void work(load); }
  const position = stage === 'ready' ? STEPS.length : STEPS.indexOf(stage);
  const content = h('div', { class: 'pub-ssh pub-do', 'data-do-stage': stage, 'aria-busy': state.busy ? 'true' : 'false' },
    h('ol', { class: 'pub-ssh-progress pub-do-progress', 'aria-label': m.pub_do_progress() }, ...STEPS.map((step, index) =>
      h('li', { 'aria-current': step === stage ? 'step' : undefined, title: names[step](), class: index < position ? 'is-done' : '' },
        h('span', { class: 'pub-ssh-progress__number', 'aria-hidden': 'true' }, index < position ? icon('bx-check') : new Intl.NumberFormat(getLocale()).format(index + 1)), h('span', {}, names[step]())))));
  const screen: Screen = { glyph: 'bx-cloud', title: titles[stage](), sentence: bodies[stage](), body: [content], backDisabled: state.busy || state.redirecting,
    back: position > 0 ? () => { if (state.busy) return; state.stage = STEPS[position - 1]; state.error = undefined; ctx.redraw(); document.getElementById('publish-q-title')?.focus(); } : undefined };
  const primary = (label: string, click: () => void, disabled = false): void => {
    screen.primary = { label: state.busy ? m.publish_ssh_working() : label, disabled: disabled || !!state.busy || !!state.redirecting, onClick: () => { if (!state.busy && !state.redirecting) click(); } };
  };
  if (!data) { content.append(h('p', { role: 'status' }, state.error ?? m.common_loading())); if (state.error) primary(m.pub_do_check_again(), () => { void work(load); }); return screen; }
  if (state.error) content.append(h('p', { role: 'alert', class: 'pub-problem' }, state.error));
  if (data.account) content.append(h('p', { class: 'pub-ssh-note' }, m.pub_do_connected_as({ name: data.account.name })));
  const revisit = (next: DoSetupView['stage']): void => { if (state.busy || state.redirecting) return; state.stage = next; state.error = undefined; ctx.redraw(); document.getElementById('publish-q-title')?.focus(); };
  if (stage !== 'account') content.append(button(m.pub_do_reconnect(), () => revisit('account'), !!state.busy));
  if (stage === 'permissions' || stage === 'ready') content.append(button(m.pub_do_edit_settings(), () => revisit('resources'), !!state.busy));
  const quote = (): void => {
    if (!data.quote) { content.append(h('p', { class: 'pub-problem', role: 'status' }, m.pub_do_price_missing())); return; }
    const row = (label: string, amount: number): HTMLElement => h('div', {}, h('dt', {}, label), h('dd', {}, monthly(amount)));
    content.append(h('section', { class: 'pub-do-quote', 'aria-label': m.pub_do_price_title() }, h('h3', {}, m.pub_do_price_title()),
      h('dl', {}, row(m.pub_do_price_app(), data.quote.appMonthlyUsd), row(m.pub_do_price_registry(), data.quote.registryMonthlyUsd), row(m.pub_do_price_total(), data.quote.totalMonthlyUsd)),
      data.quote.databaseBilledSeparately ? h('p', { class: 'pub-ssh-note' }, m.pub_do_price_separate()) : null, h('p', { class: 'pub-ssh-note' }, m.pub_do_price_usage())));
  };
  if (stage === 'account') {
    const pending = data.pendingLogin ?? data.login;
    const expired = pending && Date.parse(pending.expiresAt) <= Date.now();
    if (pending) content.append(h('p', { role: 'status', class: 'pub-ssh-note' }, expired ? m.pub_do_login_expired() : m.pub_do_waiting()));
    if (pending && !expired && !state.busy && !state.redirecting && !data.reloadRequired && !state.pollScheduled) {
      state.pollScheduled = true;
      ctx.later(2000, () => { state.pollScheduled = false; if (ctx.live()) void work(load); });
    }
    const begin = (): void => {
      // Reserve the tab during the click, before the API await, so popup blockers do not strand the handoff.
      const tab = window.open('about:blank', '_blank'); if (tab) tab.opener = null;
      void work(async () => {
        try {
          const view = await ctx.client.publishDoAction(ctx.view.targetId, { action: 'oauth_start' });
          if (!ctx.live()) { tab?.close(); return; }
          if (!view.login || !safeLogin(view.login.url)) throw new Error();
          if (tab) tab.location.href = view.login.url;
          apply(view, !!tab);
        } catch (error) { tab?.close(); throw error; }
      });
    };
    if (data.login && safeLogin(data.login.url) && !expired) {
      const open = (): void => { window.open(data.login!.url, '_blank', 'noopener,noreferrer'); handoff(data); };
      primary(m.pub_do_open_login(), open);
      content.append(button(m.pub_do_restart_login(), begin, !!state.busy));
    } else primary(pending ? m.pub_do_restart_login() : m.pub_do_connect(), begin);
    const token = h('input', { id: 'pub-do-token', class: 'pub-input', type: 'password', autocomplete: 'new-password', spellcheck: 'false', disabled: state.busy });
    const saveToken = async (): Promise<boolean> => {
      if (state.busy || state.redirecting) return false;
      const value = token.value; token.value = '';
      if (!value.trim()) { state.error = m.pub_do_token_required(); ctx.redraw(); return false; }
      return work(() => action({ action: 'credential', token: value }));
    };
    const manual = h('details', { class: 'pub-ssh-details pub-do-token', open: state.tokenOpen }, h('summary', {}, m.pub_do_manual()),
      h('p', { class: 'pub-ssh-note' }, m.pub_do_token_hint()), link(m.pub_do_token_help(), LINKS.tokens), field(m.pub_do_token(), token), button(m.pub_do_save_token(), () => { void saveToken(); }, !!state.busy));
    manual.addEventListener('toggle', () => { state.tokenOpen = manual.open; }); content.append(manual);
    content.append(h('p', { class: 'pub-ssh-note' }, m.pub_do_activate_hint()), link(m.pub_do_activate(), LINKS.billing));
    if (data.account) content.append(button(m.pub_do_check_again(), () => act({ action: 'check' }), !!state.busy), button(m.pub_do_disconnect(), () => act({ action: 'disconnect' }), !!state.busy));
    screen.saveLater = () => { if (state.busy || state.redirecting) return; if (!token.value) ctx.saveLater(); else void saveToken().then(saved => { if (saved) ctx.saveLater(); }); };
  } else if (stage === 'resources') {
    if (!data.docker.ready) {
      content.append(h('section', { class: 'pub-do-recovery' }, h('h3', {}, m.pub_do_docker_title()), h('p', {}, m.pub_do_docker_body()), link(m.pub_do_docker_install(), LINKS.docker)));
      primary(m.pub_do_check_again(), () => act({ action: 'check' })); return screen;
    }
    const form = state.form ??= structuredClone(data.selection ?? suggested(data, ctx.view.environment === 'test'));
    const input = (id: string, value: string, change: (value: string) => void): HTMLInputElement => {
      const el = h('input', { class: 'pub-input', id, type: 'text', autocomplete: 'off', spellcheck: 'false', disabled: state.busy }); el.value = value;
      el.addEventListener('input', () => change(el.value)); return el;
    };
    const select = (id: string, value: string, options: Array<{ value: string; label: string; disabled?: boolean }>, change: (value: string) => void): HTMLSelectElement => {
      const el = h('select', { class: 'pub-input', id, disabled: state.busy }, ...options.map(option => h('option', { value: option.value, disabled: option.disabled }, option.label))); el.value = value;
      el.addEventListener('change', () => change(el.value)); return el;
    };
    const overview = h('dl', { class: 'pub-do-defaults' }, h('dt', {}, m.pub_do_app_name()), h('dd', {}, form.appName), h('dt', {}, m.pub_do_region()), h('dd', {}, data.options.regions.find(r => r.slug === form.region)?.name ?? form.region));
    content.append(overview);
    const advanced = h('details', { class: 'pub-ssh-details pub-do-advanced', open: state.advanced }, h('summary', {}, m.pub_do_advanced()),
      field(m.pub_do_app_name(), input('pub-do-name', form.appName, value => { form.appName = value; })),
      field(m.pub_do_region(), select('pub-do-region', form.region, data.options.regions.map(r => ({ value: r.slug, label: r.name })), value => { form.region = value; })),
      field(m.pub_do_size(), select('pub-do-size', form.instanceSize, data.options.sizes.map(size => ({ value: size.slug, label: `${size.name} · ${monthly(size.monthlyUsd)}` })), value => { form.instanceSize = value; })),
      h('p', { class: 'pub-ssh-note' }, m.pub_do_registry_hint()));
    advanced.addEventListener('toggle', () => { state.advanced = advanced.open; });
    if (data.options.registries.length) advanced.append(field(m.pub_do_registry(), select('pub-do-registry', form.registryName, data.options.registries.map(r => ({ value: r.name, label: r.name })), value => {
      const registry = data.options.registries.find(r => r.name === value)!; Object.assign(form, { registryName: registry.name, registryRegion: registry.region, registryTier: registry.tier, createRegistry: false });
    })));
    else advanced.append(h('p', { class: 'pub-ssh-note' }, m.pub_do_registry_new()), field(m.pub_do_registry_name(), input('pub-do-registry-name', form.registryName, value => { form.registryName = value; })),
      field(m.pub_do_registry_region(), select('pub-do-registry-region', form.registryRegion, data.options.registryRegions.map(region => ({ value: region, label: region })), value => { form.registryRegion = value; })),
      field(m.pub_do_registry_tier(), select('pub-do-registry-tier', form.registryTier, data.options.registryTiers.filter(t => t.eligible).map(t => ({ value: t.slug, label: `${t.slug} · ${monthly(t.monthlyUsd)}` })), value => { form.registryTier = value; })));
    content.append(advanced);
    const compatible = data.options.databases.filter(db => !data.databaseRequired || db.engine === data.databaseRequired);
    const dbOptions = [{ value: 'none', label: data.databaseRequired ? m.pub_do_database_choose() : m.pub_do_database_none() },
      ...compatible.map(db => ({ value: db.id, label: db.status === 'online' ? db.name : `${db.name} · ${m.pub_do_database_not_ready()}`, disabled: db.status !== 'online' }))];
    if (ctx.view.environment === 'test' && data.databaseRequired === 'PG') dbOptions.push({ value: 'development', label: m.pub_do_database_dev() });
    if (data.databaseRequired || compatible.length) {
      if (data.databaseRequired) content.append(h('p', { class: 'pub-ssh-note' }, m.pub_do_database_required({ engine: data.databaseRequired === 'PG' ? 'PostgreSQL' : 'MySQL' })));
      content.append(field(m.pub_do_database(), select('pub-do-database', form.database.mode === 'existing' ? form.database.id ?? 'none' : form.database.mode, dbOptions, value => {
        const db = compatible.find(db => db.id === value);
        form.database = db ? { mode: 'existing', id: db.id, name: db.name, engine: db.engine }
          : value === 'development' ? { mode: 'development', name: 'db', engine: 'PG' } : { mode: 'none' }; ctx.redraw();
      })));
      if (form.database.mode === 'development') content.append(h('p', { class: 'pub-ssh-note' }, m.pub_do_database_dev_hint()));
      if (ctx.view.environment === 'live' || !dbOptions.some(option => option.value === 'development')) content.append(h('p', { class: 'pub-ssh-note' }, m.pub_do_database_live_hint()));
      content.append(h('div', { class: 'pub-ssh-actions' }, link(m.pub_do_database_create(), LINKS.databases), button(m.pub_do_check_again(), () => act({ action: 'check' }), !!state.busy)));
    }
    const save = async (): Promise<boolean> => {
      if (![form.appName, form.region, form.instanceSize, form.registryName, form.registryRegion, form.registryTier].every(value => value.trim()) || (data.databaseRequired && form.database.mode === 'none')) {
        state.error = m.pub_do_selection_required(); ctx.redraw(); return false;
      }
      return work(() => action({ action: 'configure', selection: structuredClone(form) }));
    };
    primary(m.pub_do_show_price(), () => { void save(); });
    screen.saveLater = () => { void save().then(saved => { if (saved) ctx.saveLater(); }); };
  } else if (stage === 'permissions') {
    quote(); const policy = state.policy ??= structuredClone(data.policy);
    const labels = { publish: m.pub_do_op_publish, createResources: m.pub_do_op_create, databaseChanges: m.pub_do_op_database, rollback: m.pub_do_op_rollback };
    const automatic = h('p', { class: 'pub-ssh-note pub-ssh-warning' });
    const sync = (): void => { automatic.textContent = Object.values(policy).includes('allow') ? m.pub_do_automatic_hint() : ''; }; sync();
    content.append(h('div', { class: 'pub-ssh-permission-rows' }, ...(['publish', 'createResources', 'databaseChanges', 'rollback'] as const).map(operation => {
      const input = h('select', { class: 'pub-input', id: `pub-do-${operation}`, disabled: state.busy }, h('option', { value: 'ask' }, m.pub_do_permission_ask()), h('option', { value: 'allow' }, m.pub_do_permission_allow()), h('option', { value: 'deny' }, m.pub_do_permission_deny()));
      input.value = policy[operation]; input.addEventListener('change', () => { policy[operation] = input.value as DoPolicy[typeof operation]; sync(); });
      return h('div', { class: 'pub-ssh-permission-row' }, h('label', { for: input.id }, labels[operation]()), input);
    })), automatic, h('p', { class: 'pub-ssh-note' }, m.pub_do_scope()));
    primary(m.publish_wizard_continue(), () => act({ action: 'policy', policy }), !data.quote);
    screen.saveLater = () => { if (data.quote) void work(() => action({ action: 'policy', policy })).then(saved => { if (saved) ctx.saveLater(); }); };
  } else {
    const ready = data.check.state === 'ready' && !!data.quote;
    content.append(h('p', { class: ready ? 'pub-ssh-success' : 'pub-ssh-note', role: 'status' }, ready ? m.pub_do_ready_verified() : m.pub_do_notice_setup_required())); quote();
    primary(m.pub_do_finish(), () => void work(async () => { await ctx.reload(); if (ctx.live() && ctx.current()?.question.id === 'connect.do') await ctx.answer(true); }), !ready);
  }
  return screen;
}
