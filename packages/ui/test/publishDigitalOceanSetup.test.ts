import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublishWizard } from '../app/publish/wizard';
import { renderPlanSummary } from '../app/publish/planSummary';
import type { DoSelection, DoSetupAction, DoSetupView } from '../app/publish/types';
import { ApiError } from '../src/client/api';
import { aDraft, aPlan, aQuestion, LOCALES, setLocale, settle, stubClient } from './publishFixtures';

const SELECTION: DoSelection = { appName: 'my-app', region: 'fra', instanceSize: 'small', registryName: 'my-storage', registryRegion: 'fra1', registryTier: 'starter', createRegistry: true, database: { mode: 'none' } };
const QUOTE = { appMonthlyUsd: 5, registryMonthlyUsd: 0, totalMonthlyUsd: 5, databaseBilledSeparately: false, checkedAt: 'now', specHash: 'a' };
function setup(over: Partial<DoSetupView> = {}): DoSetupView {
  return { targetId: 'target-live', stage: 'account', account: null, selection: SELECTION, quote: null, docker: { ready: true },
    policy: { version: 1, publish: 'ask', createResources: 'ask', databaseChanges: 'ask', rollback: 'ask' },
    check: { state: 'unchecked', checkedAt: null }, options: { regions: [{ slug: 'fra', name: 'Frankfurt' }], sizes: [{ slug: 'small', name: 'Small', monthlyUsd: 5, memoryBytes: 512 }],
      registries: [], registryRegions: ['fra1'], registryTiers: [{ slug: 'starter', monthlyUsd: 0, eligible: true }], databases: [] }, databaseRequired: null, staticSite: false, ...over };
}
function mount(view: DoSetupView, over: Record<string, unknown> = {}, environment: 'test' | 'live' = 'live') {
  const draft = aDraft(aQuestion({ id: 'connect.do', phase: 'connect', kind: 'do_setup' }), { environment });
  const client = stubClient({ publishDraft: vi.fn(async () => draft), publishDoSetup: vi.fn(async () => view), publishDoAction: vi.fn(async () => view), answerPublishQuestion: vi.fn(async () => draft), ...over });
  const go = vi.fn(); const wizard = new PublishWizard({ client, go }); document.body.append(wizard.el);
  return { client, go, wizard, el: wizard.el, next: () => wizard.el.querySelector<HTMLButtonElement>('#publish-next')!,
    button: (text: string) => [...wizard.el.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.trim() === text)!,
    show: async () => { await wizard.show('p1', environment); await settle(); } };
}
function fill(id: string, value: string, event = 'input') { const input = document.getElementById(id) as HTMLInputElement; input.value = value; input.dispatchEvent(new Event(event, { bubbles: true })); }
afterEach(() => { document.body.replaceChildren(); localStorage.clear(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('DigitalOcean setup', () => {
  it('does not label an existing separately billed managed database as free', () => {
    const summary = renderPlanSummary(aPlan({ resourceDiff: [{ action: 'change', item: 'do_database', name: 'existing-db', paid: false }], cost: [{ kind: 'billed_elsewhere', item: 'do_existing_database' }] }),
      { primaryLabel: m.publish_approve_test(), onApprove: async () => {}, onCancel: () => {}, provider: 'do_app' });
    expect(summary.querySelector('.pub-mark--free')).toBeNull(); expect(summary.textContent).toContain(m.pub_do_cost_database());
  });
  it.each(['resources', 'permissions', 'ready'] as const)('can reconnect from %s without disconnecting the owned application', async stage => {
    const w = mount(setup({ stage, account: { id: 'a', name: 'Owner' }, quote: QUOTE })); await w.show();
    const reconnect = w.button(m.pub_do_reconnect()); expect(reconnect).toBeDefined(); reconnect.click();
    expect(w.el.querySelector('[data-do-stage]')?.getAttribute('data-do-stage')).toBe('account');
    expect(w.client.publishDoAction).not.toHaveBeenCalled(); w.wizard.hide();
  });
  it.each(['permissions', 'ready'] as const)('can edit hosting directly from %s with saved selections intact', async stage => {
    const w = mount(setup({ stage, quote: QUOTE })); await w.show();
    const edit = w.button(m.pub_do_edit_settings()); expect(edit).toBeDefined(); edit.click();
    expect(w.el.querySelector<HTMLInputElement>('#pub-do-name')?.value).toBe(SELECTION.appName);
    expect(w.client.publishDoAction).not.toHaveBeenCalled(); w.wizard.hide();
  });
  it('opens the OAuth tab before owner-session recovery and ignores repeated connect clicks', async () => {
    const order: string[] = [];
    const tab = { opener: {}, location: { set href(value: string) { order.push(value); } }, close: vi.fn() };
    const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    vi.spyOn(window.location, 'replace').mockImplementation(path => { order.push(String(path)); });
    const login = { id: 'login', url: 'https://cloud.digitalocean.com/v1/oauth/authorize?state=random', expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const ownerSessionPath = `/owner-session?ticket=${'a'.repeat(64)}`;
    const w = mount(setup(), { publishDoAction: vi.fn(async () => setup({ login, reloadRequired: true, ownerSessionPath })) }); await w.show();
    const next = w.next(); next.click(); next.click(); await settle();
    expect(open).toHaveBeenCalledTimes(1); expect(tab.opener).toBeNull();
    expect(order).toEqual([login.url, ownerSessionPath + window.location.hash]);
    expect(w.client.publishDoAction).toHaveBeenCalledExactlyOnceWith('target-live', { action: 'oauth_start' }); w.wizard.hide();
  });
  it('keeps a visible sign-in action when the browser blocks the new tab', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null); const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
    const login = { id: 'login', url: 'https://cloud.digitalocean.com/v1/oauth/authorize?state=random', expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const w = mount(setup(), { publishDoAction: vi.fn(async () => setup({ login, reloadRequired: true })) }); await w.show();
    w.next().click(); await settle(); expect(reload).not.toHaveBeenCalled(); expect(w.next().textContent).toBe(m.pub_do_open_login());
    w.next().click(); expect(reload).toHaveBeenCalledOnce(); w.wizard.hide();
  });
  it('refuses an unexpected OAuth destination without forwarding owner authority', async () => {
    const tab = { opener: {}, location: { href: '' }, close: vi.fn() }; vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    const replace = vi.spyOn(window.location, 'replace').mockImplementation(() => {});
    const w = mount(setup(), { publishDoAction: vi.fn(async () => setup({ login: { id: 'login', url: 'https://attacker.invalid/', expiresAt: '2099-01-01' }, reloadRequired: true, ownerSessionPath: `/owner-session?ticket=${'a'.repeat(64)}` })) }); await w.show();
    w.next().click(); await settle(); expect(tab.location.href).toBe(''); expect(tab.close).toHaveBeenCalled(); expect(replace).not.toHaveBeenCalled();
    expect(w.el.textContent).toContain(m.pub_do_request_failed()); w.wizard.hide();
  });
  it('resumes OAuth polling after reload and advances when the provider connection arrives', async () => {
    const pending = setup({ pendingLogin: { id: 'login', expiresAt: new Date(Date.now() + 60_000).toISOString() } });
    const w = mount(pending, { publishDoSetup: vi.fn().mockResolvedValueOnce(pending).mockResolvedValue(setup({ stage: 'resources', account: { id: 'a', name: 'Owner' } })) });
    await w.show(); expect(w.el.textContent).toContain(m.pub_do_waiting());
    await new Promise(resolve => setTimeout(resolve, 2100)); await settle();
    expect(w.el.querySelector('[data-do-stage]')?.getAttribute('data-do-stage')).toBe('resources'); w.wizard.hide();
  });
  it('ignores a late connection response after leaving the wizard', async () => {
    let finish!: (view: DoSetupView) => void; const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
    const w = mount(setup(), { publishDoAction: vi.fn(() => new Promise<DoSetupView>(resolve => { finish = resolve; })) }); await w.show();
    fill('pub-do-token', 'private-token'); w.button(m.pub_do_save_token()).click(); w.wizard.hide();
    finish(setup({ stage: 'resources', reloadRequired: true })); await settle(); expect(reload).not.toHaveBeenCalled(); expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
  });
  it.each(LOCALES)('offers a simple browser connection with concealed token fallback in %s', async locale => {
    setLocale(locale); const w = mount(setup()); await w.show();
    expect(w.el.querySelectorAll('.pub-do-progress li')).toHaveLength(3);
    expect(w.next().textContent).toBe(m.pub_do_connect());
    expect(w.el.querySelector<HTMLDetailsElement>('.pub-do-token')?.open).toBe(false);
    expect(w.el.querySelector<HTMLInputElement>('#pub-do-token')?.type).toBe('password');
    expect(w.el.textContent).toContain(m.pub_do_activate_hint()); w.wizard.hide();
  });
  it('clears a token before saving and ignores a second click', async () => {
    let finish!: (view: DoSetupView) => void;
    const action = vi.fn(() => new Promise<DoSetupView>(resolve => { finish = resolve; }));
    const w = mount(setup(), { publishDoAction: action }); await w.show();
    fill('pub-do-token', 'private-token'); const input = document.getElementById('pub-do-token') as HTMLInputElement;
    const button = w.button(m.pub_do_save_token()); button.click(); button.click(); expect(input.value).toBe('');
    expect(action).toHaveBeenCalledExactlyOnceWith('target-live', { action: 'credential', token: 'private-token' });
    finish(setup({ stage: 'resources', account: { id: 'a', name: 'Owner' } })); await settle(); expect(w.el.textContent).not.toContain('private-token'); w.wizard.hide();
  });
  it('shows Docker recovery and cannot continue until Docker is ready', async () => {
    const w = mount(setup({ stage: 'resources', docker: { ready: false }, check: { state: 'docker_required', checkedAt: 'now' } })); await w.show();
    expect(w.el.textContent).toContain(m.pub_do_docker_body()); expect(w.next().textContent).toBe(m.pub_do_check_again());
    w.next().click(); await settle(); expect(w.client.publishDoAction).toHaveBeenCalledExactlyOnceWith('target-live', { action: 'check' }); w.wizard.hide();
  });
  it('uses suggested hosting defaults and shows exact quoted costs before permissions', async () => {
    const start = setup({ stage: 'resources', account: { id: 'a', name: 'Owner' } });
    const w = mount(start, { publishDoAction: vi.fn(async () => ({ ...start, stage: 'permissions', quote: QUOTE })) }); await w.show();
    expect(w.el.querySelector<HTMLDetailsElement>('.pub-do-advanced')?.open).toBe(false);
    w.next().click(); await settle(); expect(w.client.publishDoAction).toHaveBeenCalledExactlyOnceWith('target-live', { action: 'configure', selection: SELECTION });
    expect(w.el.textContent).toContain(m.pub_do_price_registry()); expect(w.el.textContent).toContain(m.pub_do_price_usage());
    for (const op of ['publish', 'createResources', 'databaseChanges', 'rollback']) expect(w.el.querySelector<HTMLSelectElement>(`#pub-do-${op}`)?.value).toBe('ask');
    w.wizard.hide();
  });
  it('suggests stable names and reuses existing storage when no selection has been saved', async () => {
    const initial = setup({ stage: 'resources', selection: null });
    initial.options.registries = [{ name: 'existing-storage', region: 'fra1', tier: 'starter' }];
    const w = mount(initial); await w.show(); w.next().click(); await settle();
    expect(w.client.publishDoAction).toHaveBeenCalledWith('target-live', { action: 'configure', selection: { ...SELECTION, appName: 'orqestria-targetlive', registryName: 'existing-storage', createRegistry: false } }); w.wizard.hide();
  });
  it('allows a development database only for PostgreSQL Test and guides Live to provider setup', async () => {
    for (const [environment, engine, allowed] of [['test', 'PG', true], ['live', 'PG', false], ['test', 'MYSQL', false]] as const) {
      const w = mount(setup({ stage: 'resources', databaseRequired: engine }), {}, environment); await w.show();
      expect(w.el.querySelector('#pub-do-database option[value="development"]') !== null).toBe(allowed);
      if (environment === 'live') expect(w.el.textContent).toContain(m.pub_do_database_live_hint());
      w.wizard.hide(); w.el.remove();
    }
  });
  it('persists permissions before save later and can resume ready', async () => {
    const start = setup({ stage: 'permissions', quote: { ...QUOTE, databaseBilledSeparately: true } });
    const w = mount(start, { publishDoAction: vi.fn(async () => setup({ stage: 'ready', quote: QUOTE, check: { state: 'ready', checkedAt: 'now' } })) }); await w.show();
    expect(w.el.textContent).toContain(m.pub_do_price_separate()); fill('pub-do-createResources', 'deny', 'change'); fill('pub-do-publish', 'allow', 'change');
    w.button(m.publish_wizard_later()).click(); await settle();
    expect(w.client.publishDoAction).toHaveBeenCalledWith('target-live', { action: 'policy', policy: { ...start.policy, createResources: 'deny', publish: 'allow' } });
    expect(w.go).toHaveBeenCalledWith('#/publish'); w.wizard.hide();
  });
  it('refreshes the draft version before Finish and only answers once when verified', async () => {
    const draft = aDraft(aQuestion({ id: 'connect.do', phase: 'connect', kind: 'do_setup' }));
    const w = mount(setup({ stage: 'ready', quote: QUOTE, check: { state: 'ready', checkedAt: 'now' } }), { publishDraft: vi.fn().mockResolvedValueOnce(draft).mockResolvedValue({ ...draft, version: 8 }) });
    await w.show(); const next = w.next(); next.click(); next.click(); await settle();
    expect(w.client.answerPublishQuestion).toHaveBeenCalledExactlyOnceWith('p1', 'live', 'app', 'connect.do', true, 8); w.wizard.hide();
  });
  it('keeps a failed request recoverable and hides generic error details', async () => {
    const w = mount(setup({ stage: 'resources' }), { publishDoAction: vi.fn(async () => { throw new Error('private diagnostic'); }) }); await w.show();
    w.next().click(); await settle(); expect(w.el.textContent).toContain(m.pub_do_request_failed()); expect(w.el.textContent).not.toContain('private diagnostic'); expect(w.next().disabled).toBe(false); w.wizard.hide();
  });
  it('refreshes a changed quote and requires a new permission review', async () => {
    const start = setup({ stage: 'permissions', quote: QUOTE });
    const latest = { ...start, quote: { ...QUOTE, appMonthlyUsd: 10, totalMonthlyUsd: 10 } };
    const w = mount(start, { publishDoSetup: vi.fn().mockResolvedValueOnce(start).mockResolvedValue(latest), publishDoAction: vi.fn(async () => { throw new ApiError(409, 'conflict', m.srv_do_setup_price_changed(), null); }) }); await w.show();
    w.next().click(); await settle(); expect(w.el.textContent).toContain(m.srv_do_setup_price_changed()); expect(w.el.querySelector('[data-do-stage]')?.getAttribute('data-do-stage')).toBe('permissions');
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled(); w.wizard.hide();
  });
});
