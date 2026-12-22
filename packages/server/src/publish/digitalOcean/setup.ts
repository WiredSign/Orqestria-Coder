/** Owner-only DigitalOcean account setup. Provider credentials never enter agent context. */
import { randomUUID } from 'node:crypto';
import { m } from '@orqestria/i18n';
import { DomainError } from '../../errors.ts';
import { analysisOf, isObject, notFound, targetChanged, type PublishCore } from '../service/core.ts';
import type { DeploymentTarget, Json } from '../types.ts';
import { defaultDoPolicy, doSettings, parseDoPolicy } from './permissions.ts';
import { quoteDoApp, validDoSelection } from './spec.ts';
import type { DoApi, DoGrant, DoImageBuilder, DoOAuthService, DoSettings, DoSetupAction, DoSetupView } from './types.ts';

const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;
const invalid = () => new DomainError('validation_error', m.srv_do_setup_invalid());
const emptyOptions = (): DoSetupView['options'] => ({ regions: [], sizes: [], registries: [], registryRegions: [], registryTiers: [], databases: [] });
const array = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.filter(isObject) : [];
const str = (value: unknown): string => typeof value === 'string' ? value : '';

export class DigitalOceanSetup {
  private readonly options = new Map<string, DoSetupView['options']>();
  private readonly docker = new Map<string, boolean>();
  private readonly logins = new Map<string, string>();
  private readonly core: PublishCore;
  private readonly api: DoApi;
  private readonly images: DoImageBuilder;
  private readonly oauth: DoOAuthService;
  private readonly enableManaged: () => Promise<boolean>;
  constructor(core: PublishCore, api: DoApi, images: DoImageBuilder, oauth: DoOAuthService, enableManaged: () => Promise<boolean>) {
    this.core = core; this.api = api; this.images = images; this.oauth = oauth; this.enableManaged = enableManaged;
  }

  async view(id: string): Promise<DoSetupView> {
    const target = this.target(id), settings = doSettings(target), analysis = analysisOf(this.core, target);
    const check = settings.check ?? { state: 'unchecked' as const, checkedAt: null };
    // A restart keeps the wizard progress; rehydrate only public choices, never credentials.
    if (settings.auth && !this.options.has(id)) {
      try { await this.discover(target); } catch { /* Check again provides the actionable provider error. */ }
    }
    return { targetId: id, stage: !settings.auth || !settings.account || ['authentication_failed', 'unchecked'].includes(check.state) ? 'account'
      : !settings.selection || !settings.quote || !this.docker.get(id) ? 'resources' : !settings.policyConfirmed ? 'permissions' : settings.ready ? 'ready' : 'resources',
      ...(settings.pendingLogin && this.logins.get(id) === settings.pendingLogin.id && Date.parse(settings.pendingLogin.expiresAt) > this.core.now().getTime() ? { pendingLogin: settings.pendingLogin } : {}),
      account: settings.auth ? settings.account ?? null : null, selection: settings.selection ?? null, policy: parseDoPolicy(settings.policy) ?? defaultDoPolicy(), quote: settings.quote ?? null,
      check, docker: { ready: this.docker.get(id) === true }, options: this.options.get(id) ?? emptyOptions(),
      databaseRequired: analysis?.database.value?.kind === 'postgres' ? 'PG' : analysis?.database.value?.kind === 'mysql' ? 'MYSQL' : null,
      staticSite: analysis?.runtime.value === 'static' && analysis.needsServerProcess.value !== true };
  }

  async action(id: string, action: DoSetupAction, actor: string, guard?: () => void): Promise<DoSetupView> {
    const extra = await this.core.locks.run(`publish:${id}`, async (): Promise<Partial<DoSetupView>> => {
      guard?.();
      let target = this.target(id), settings = doSettings(target);
      if (this.core.store.activeRunFor(id)) throw new DomainError('conflict', m.srv_publish_run_active());
      if (action.action === 'disconnect') {
        this.oauth.cancel(id); this.logins.delete(id); this.options.delete(id); this.docker.delete(id);
        this.save(target, { ...settings, auth: undefined, pendingLogin: undefined, ready: false, policyConfirmed: false, check: { state: 'unchecked', checkedAt: null } }, actor, true); this.core.secrets.delete(settings.auth?.ref);
      } else if (action.action === 'oauth_start') {
        const login = await this.oauth.start(id, (loginId, grant) => this.acceptLogin(id, loginId, grant, actor),
          { database: !!analysisOf(this.core, target)?.database.value });
        let reloadRequired: boolean;
        try { reloadRequired = await this.enableManaged(); } catch (error) { this.oauth.cancel(id); throw error; }
        this.logins.set(id, login.id);
        this.save(target, { ...settings, pendingLogin: { id: login.id, expiresAt: login.expiresAt } }, actor, false);
        return { login, ...(reloadRequired ? { reloadRequired: true } : {}) };
      } else if (action.action === 'credential') {
        if (!action.token.trim() || action.token.length > 8192 || /[\r\n\0]/.test(action.token)) throw invalid();
        const grant = { accessToken: action.token.trim() };
        const account = await this.account(grant.accessToken);
        if (target.remoteResourceId && settings.account?.id !== account.id) throw new DomainError('conflict', m.srv_do_setup_account_changed());
        const reloadRequired = await this.enableManaged();
        this.oauth.cancel(id); this.logins.delete(id);
        await this.acceptGrant(target, grant, actor, account);
        return reloadRequired ? { reloadRequired: true } : {};
      } else if (action.action === 'check') {
        try {
          await this.discover(target); target = this.target(id); settings = doSettings(target);
          const ready = !!settings.selection && !!settings.quote && settings.policyConfirmed === true && this.docker.get(id) === true;
          this.save(target, { ...settings, ready, check: { state: !this.docker.get(id) ? 'docker_required' : ready ? 'ready' : 'connected', checkedAt: this.core.now().toISOString() } }, actor, false);
        } catch (error) {
          target = this.target(id); settings = doSettings(target);
          this.save(target, { ...settings, ready: false, check: { state: 'unreachable', checkedAt: this.core.now().toISOString() } }, actor, true);
          throw error;
        }
      } else if (action.action === 'configure') {
        if (!validDoSelection(action.selection)) throw invalid();
        const options = await this.discover(target), s = action.selection;
        if (!this.docker.get(id)) throw new DomainError('validation_error', m.srv_do_setup_docker());
        if (!options.regions.some(r => r.slug === s.region) || !options.sizes.some(r => r.slug === s.instanceSize)
          || !options.registryRegions.includes(s.registryRegion)) throw invalid();
        if (s.createRegistry ? options.registries.length > 0 || !options.registryTiers.some(t => t.slug === s.registryTier && t.eligible)
          : !options.registries.some(r => r.name === s.registryName && r.region === s.registryRegion && r.tier === s.registryTier)) throw invalid();
        if (s.database.mode === 'existing' && !options.databases.some(db => db.id === s.database.id && db.name === s.database.name && db.engine === s.database.engine && db.status === 'online')) throw invalid();
        const analysis = analysisOf(this.core, target); if (!analysis) throw invalid();
        const quote = await quoteDoApp({ api: this.api, token: await this.token(target), target, analysis, selection: s });
        target = this.target(id); settings = doSettings(target);
        // Draft values and analyses use their own locks; recheck the exact owner-reviewed target after provider waits.
        guard?.();
        this.save(target, { ...settings, selection: s, quote, ready: false, policyConfirmed: false,
          check: { state: 'connected', checkedAt: this.core.now().toISOString() } }, actor, true);
      } else if (action.action === 'policy') {
        const policy = parseDoPolicy(action.policy), old = parseDoPolicy(settings.policy) ?? defaultDoPolicy();
        if (!policy || policy.version !== old.version) throw new DomainError('conflict', m.srv_do_setup_policy_changed());
        if (!settings.selection || !settings.quote || !settings.auth || !this.docker.get(id)) throw invalid();
        const analysis = analysisOf(this.core, target); if (!analysis) throw invalid();
        const quote = await quoteDoApp({ api: this.api, token: await this.token(target), target, analysis, selection: settings.selection });
        if (quote.totalMonthlyUsd !== settings.quote.totalMonthlyUsd || quote.specHash !== settings.quote.specHash) {
          this.save(this.target(id), { ...doSettings(this.target(id)), quote, ready: false, policyConfirmed: false }, actor, true);
          throw new DomainError('conflict', m.srv_do_setup_price_changed());
        }
        target = this.target(id); settings = doSettings(target);
        this.save(target, { ...settings, quote, policy: { ...policy, version: old.version + 1 }, policyConfirmed: true, ready: true,
          check: { state: 'ready', checkedAt: this.core.now().toISOString() } }, actor, true);
      } else throw invalid();
      return {};
    });
    return { ...await this.view(id), ...extra };
  }

  /** Serialize rotating single-use refresh tokens separately from the publish mutex. */
  async token(target: DeploymentTarget): Promise<string> {
    return this.core.locks.run(`digitalocean-token:${target.id}`, async () => {
      const current = this.target(target.id), settings = doSettings(current);
      if (!settings.auth || settings.auth.grantId !== doSettings(target).auth?.grantId) throw new DomainError('forbidden', m.srv_do_setup_login_required());
      let grant: DoGrant;
      try { grant = JSON.parse(this.core.secrets.get(settings.auth.ref) ?? 'null') as DoGrant; } catch { throw invalid(); }
      if (!grant?.accessToken) throw new DomainError('forbidden', m.srv_do_setup_login_required());
      if (grant.expiresAt && Date.parse(grant.expiresAt) <= this.core.now().getTime() + 90_000) {
        if (!grant.refreshToken) throw new DomainError('forbidden', m.srv_do_setup_login_required());
        // Burn the old refresh token durably before exchanging: an unknown response cannot be retried after restart.
        const exhaustedRef = this.core.secrets.put(JSON.stringify({ ...grant, refreshToken: undefined }));
        this.save(current, { ...settings, auth: { ...settings.auth, ref: exhaustedRef } }, 'publish', false);
        this.core.secrets.delete(settings.auth.ref);
        const refreshed = await this.oauth.refresh(grant);
        const latest = this.target(target.id), latestSettings = doSettings(latest);
        if (latestSettings.auth?.grantId !== settings.auth.grantId) throw new DomainError('forbidden', m.srv_do_setup_login_required());
        const ref = this.core.secrets.put(JSON.stringify(refreshed));
        this.save(latest, { ...latestSettings, auth: { ...latestSettings.auth, ref } }, 'publish', false);
        this.core.secrets.delete(exhaustedRef); grant = refreshed;
      }
      return grant.accessToken;
    });
  }

  close(): void { this.oauth.close(); }

  private async acceptLogin(id: string, loginId: string, grant: DoGrant, actor: string): Promise<void> {
    await this.core.locks.run(`publish:${id}`, async () => {
      const target = this.target(id), pending = doSettings(target).pendingLogin;
      if (!pending || pending.id !== loginId || Date.parse(pending.expiresAt) <= this.core.now().getTime() || this.core.store.activeRunFor(id)) throw invalid();
      await this.acceptGrant(target, grant, actor); this.logins.delete(id);
    });
  }
  private async account(token: string): Promise<{ id: string; name: string }> {
    const response = await this.api.request(token, 'GET', '/v2/account'), a = response.account;
    if (!isObject(a) || a.status !== 'active') throw new DomainError('forbidden', m.srv_do_setup_account_inactive());
    const team = isObject(a.team) ? a.team : null;
    const id = str(team?.uuid) || str(a.uuid), name = str(team?.name) || str(a.email);
    if (!id || !name) throw invalid(); return { id, name };
  }
  private async acceptGrant(target: DeploymentTarget, grant: DoGrant, actor: string, knownAccount?: { id: string; name: string }): Promise<void> {
    const account = knownAccount ?? await this.account(grant.accessToken), settings = doSettings(target);
    if (target.remoteResourceId && settings.account?.id !== account.id) throw new DomainError('conflict', m.srv_do_setup_account_changed());
    const ref = this.core.secrets.put(JSON.stringify(grant));
    this.save(target, { ...settings, account, auth: { ref, grantId: randomUUID() }, pendingLogin: undefined, ready: false, quote: undefined,
      selection: settings.account?.id === account.id ? settings.selection : undefined,
      policyConfirmed: false, check: { state: 'connected', checkedAt: this.core.now().toISOString() } }, actor, true);
    this.core.secrets.delete(settings.auth?.ref); this.options.delete(target.id);
  }
  private async discover(target: DeploymentTarget): Promise<DoSetupView['options']> {
    const token = await this.token(target), settings = doSettings(this.target(target.id));
    const account = await this.account(token);
    if (account.id !== settings.account?.id) throw new DomainError('conflict', m.srv_do_setup_account_changed());
    const [regions, sizes, registries, registryOptions, dbs, docker] = await Promise.all([
      this.api.request(token, 'GET', '/v2/apps/regions'), this.api.request(token, 'GET', '/v2/apps/tiers/instance_sizes'),
      this.api.request(token, 'GET', '/v2/registries'), this.api.request(token, 'GET', '/v2/registries/options'),
      analysisOf(this.core, target)?.database.value ? this.databaseChoices(token) : Promise.resolve([]), this.images.available(),
    ]);
    const opts = isObject(registryOptions.options) ? registryOptions.options : {};
    const result: DoSetupView['options'] = {
      regions: array(regions.regions).filter(r => !r.disabled && str(r.slug)).map(r => ({ slug: str(r.slug), name: str(r.label) || str(r.slug) })),
      sizes: array(sizes.instance_sizes).filter(s => !s.deprecated && str(s.slug) && Number.isFinite(Number(s.usd_per_month)) && Number(s.usd_per_month) >= 0)
        .map(s => ({ slug: str(s.slug), name: str(s.name) || str(s.slug), monthlyUsd: Number(s.usd_per_month), memoryBytes: Number(s.memory_bytes) || 0 })).sort((a, b) => a.monthlyUsd - b.monthlyUsd),
      registries: array(registries.registries).map(r => ({ name: str(r.name), region: str(r.region), tier: str(isObject(r.subscription) && isObject(r.subscription.tier) ? r.subscription.tier.slug : r.subscription_tier_slug) })),
      registryRegions: Array.isArray(opts.available_regions) ? opts.available_regions.map(r => typeof r === 'string' ? r : isObject(r) ? str(r.slug) : '').filter(Boolean) : [],
      registryTiers: array(opts.subscription_tiers).filter(t => str(t.slug) && Number.isSafeInteger(t.monthly_price_in_cents) && Number(t.monthly_price_in_cents) >= 0)
        .map(t => ({ slug: str(t.slug), monthlyUsd: Number(t.monthly_price_in_cents) / 100, eligible: t.eligible === true })).sort((a, b) => a.monthlyUsd - b.monthlyUsd),
      databases: dbs,
    };
    // Registry subscriptions are team-wide; older responses carry the tier only on this endpoint.
    if (result.registries.some(r => !r.tier)) {
      const response = await this.api.request(token, 'GET', '/v2/registries/subscription');
      const subscription = isObject(response.subscription) ? response.subscription : {};
      const tier = str(isObject(subscription.tier) ? subscription.tier.slug : subscription.tier_slug);
      for (const registry of result.registries) if (!registry.tier) registry.tier = tier;
    }
    this.options.set(target.id, result); this.docker.set(target.id, docker); return result;
  }
  private async databaseChoices(token: string): Promise<DoSetupView['options']['databases']> {
    const choices: DoSetupView['options']['databases'] = [];
    for (let page = 1; page <= 20; page++) {
      const response = await this.api.request(token, 'GET', page === 1 ? '/v2/databases' : `/v2/databases?page=${page}`);
      if (!Array.isArray(response.databases) || response.databases.length > 200) throw invalid();
      for (const d of array(response.databases)) if (['pg', 'mysql'].includes(str(d.engine))) {
        choices.push({ id: str(d.id), name: str(d.name), engine: d.engine === 'pg' ? 'PG' : 'MYSQL', region: str(d.region), status: str(d.status) });
      }
      const links = isObject(response.links) ? response.links : {}, pages = isObject(links.pages) ? links.pages : {};
      if (!pages.next) return choices;
    }
    throw invalid();
  }
  private target(id: string): DeploymentTarget {
    const target = this.core.store.target(id); if (!target) throw notFound({ targetId: id });
    if (target.provider !== 'do_app' || target.state === 'archived') throw invalid(); return target;
  }
  private save(target: DeploymentTarget, settings: DoSettings, actor: string, invalidate: boolean): DeploymentTarget {
    const wizard = invalidate ? { ...target.wizard, version: target.wizard.version + 1,
      answers: Object.fromEntries(Object.entries(target.wizard.answers).filter(([id]) => !['review.plan', 'connect.do'].includes(id))),
      history: target.wizard.history.filter(id => !['review.plan', 'connect.do'].includes(id)), current: null } : target.wizard;
    const saved = this.core.store.updateTarget(target.id, { configuration: { ...(isObject(target.configuration) ? target.configuration : {}), digitalOcean: json(settings) },
      wizard, region: settings.selection?.region ?? null, accountRef: settings.auth && settings.account ? json(settings.account) : null });
    if (invalidate) for (const plan of this.core.store.plansFor(target.id, ['awaiting_approval', 'approved'])) this.core.store.setPlanState(plan.id, 'superseded');
    targetChanged(this.core, saved, { change: 'digitalocean_setup' }, actor); return saved;
  }
}
