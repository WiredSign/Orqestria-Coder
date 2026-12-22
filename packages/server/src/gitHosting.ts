/** Provider authentication and scoped HTTPS credentials for guided repository connections. */
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { DomainError } from './errors.ts';
import type { GitOptions } from './git.ts';
import { SecretStore } from './secrets.ts';
import { BitbucketHosting, type HostingWorkspace } from './bitbucketHosting.ts';

export type GitHostingProvider = 'github' | 'gitlab' | 'bitbucket';
type DeviceProvider = Exclude<GitHostingProvider, 'bitbucket'>;
export interface HostingRepository {
  id: string; provider: GitHostingProvider; name: string; fullName: string;
  url: string; private: boolean; defaultBranch: string | null;
}
export interface HostingAuthSession {
  id: string; provider: GitHostingProvider;
  status: 'pending' | 'authorized' | 'cancelled' | 'expired' | 'failed';
  verificationUri: string; userCode?: string; flow?: 'device' | 'browser'; expiresAt: number; error?: string;
}
interface Account { id: string; login: string; secretRef: string; clientId: string; reauthorize?: boolean }
interface Credential { accessToken: string; refreshToken?: string; connectionSecret?: string; expiresAt?: number }
interface Live {
  session: HostingAuthSession; deviceCode: string; interval: number; failures: number; pendingCredential?: Credential;
  controller: AbortController; poll?: NodeJS.Timeout; deadline?: NodeJS.Timeout;
}
interface Options { dataDir: string; fetch?: typeof globalThis.fetch; now?: () => number; clientIds?: Partial<Record<GitHostingProvider, string>>; bitbucketBrokerBase?: string }
type Json = Record<string, unknown>;
const PROVIDERS: DeviceProvider[] = ['github', 'gitlab'];
const CONFIG = {
  github: { host: 'github.com', device: 'https://github.com/login/device/code', token: 'https://github.com/login/oauth/access_token', api: 'https://api.github.com', scope: 'repo workflow', username: 'x-access-token' },
  gitlab: { host: 'gitlab.com', device: 'https://gitlab.com/oauth/authorize_device', token: 'https://gitlab.com/oauth/token', api: 'https://gitlab.com/api/v4', scope: 'api write_repository', username: 'oauth2' },
} as const;
const object = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const text = (value: unknown): string => typeof value === 'string' ? value : '';
const positive = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
const safeToken = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/[\s\x00-\x1f\x7f]/.test(value);
const safeLogin = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/.test(value);
class ProviderFailure extends Error {
  readonly status: number;
  constructor(status: number) { super('git_hosting_provider_failure'); this.status = status; }
}

export class GitHosting {
  private readonly dir: string;
  private readonly bitbucket: BitbucketHosting;
  private readonly secrets: SecretStore;
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly clientIds: Partial<Record<GitHostingProvider, string>>;
  private readonly accounts: Partial<Record<DeviceProvider, Account>>;
  private readonly live = new Map<string, Live>();
  private readonly starting = new Map<GitHostingProvider, Promise<HostingAuthSession>>();
  private readonly refreshing = new Map<GitHostingProvider, Promise<Credential>>();
  private readonly creating = new Map<string, Promise<HostingRepository>>();
  private readonly pendingCreates: Set<string>;
  private closed = false;

  constructor(options: Options) {
    this.bitbucket = new BitbucketHosting({ dataDir: options.dataDir, fetch: options.fetch, now: options.now, brokerBase: options.bitbucketBrokerBase });
    this.dir = join(options.dataDir, 'git-hosting');
    this.secrets = new SecretStore(join(this.dir, 'secrets'));
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.clientIds = options.clientIds ?? { github: process.env.ORQESTRIA_GITHUB_CLIENT_ID, gitlab: process.env.ORQESTRIA_GITLAB_CLIENT_ID };
    this.accounts = {};
    const saved = object(this.read('accounts.json'));
    for (const provider of PROVIDERS) {
      const value = object(saved[provider]);
      if (safeLogin(value.login) && typeof value.id === 'string' && typeof value.secretRef === 'string' && typeof value.clientId === 'string') this.accounts[provider] = value as unknown as Account;
    }
    const pending = this.read('creates.json');
    this.pendingCreates = new Set(Array.isArray(pending) ? pending.filter((value): value is string => typeof value === 'string') : []);
  }

  async providers(): Promise<Array<{ provider: GitHostingProvider; configured: boolean; authMethods?: ('browser' | 'token')[]; account: { login: string; authMethod?: 'browser' | 'token'; tokenPurpose?: 'existing' | 'create' } | null }>> {
    return [...PROVIDERS.map((provider) => ({ provider, configured: Boolean(this.clientIds[provider]?.trim()), account: this.account(provider) ? { login: this.account(provider)!.login } : null })), await this.bitbucket.provider()];
  }

  bitbucketToken(token: string, purpose: 'existing' | 'create' = 'existing'): Promise<{ login: string; authMethod: 'token'; tokenPurpose: 'existing' | 'create' }> { return this.bitbucket.token(token, purpose); }
  workspaces(page = 1): Promise<{ workspaces: HostingWorkspace[]; nextPage: number | null }> { return this.bitbucket.workspaces(page); }

  async start(provider: GitHostingProvider, locale?: string): Promise<HostingAuthSession> {
    this.assertProvider(provider);
    if (provider === 'bitbucket') return this.bitbucket.start(locale);
    if (this.closed) throw new DomainError('conflict', m.srv_githost_session_missing());
    if (!this.clientIds[provider]?.trim()) throw new DomainError('conflict', m.srv_githost_not_configured());
    for (const entry of this.live.values()) if (entry.session.provider === provider && this.session(entry.session.id).status === 'pending') return { ...entry.session };
    const pending = this.starting.get(provider);
    if (pending) return pending;
    const work = this.startSession(provider);
    this.starting.set(provider, work);
    try { return await work; } finally { this.starting.delete(provider); }
  }

  session(id: string): HostingAuthSession {
    const entry = this.live.get(id);
    if (!entry) return this.bitbucket.session(id);
    if (entry.session.status === 'pending' && this.now() >= entry.session.expiresAt) this.settle(entry, 'expired');
    return { ...entry.session };
  }

  cancel(id: string): void {
    this.bitbucket.cancel(id);
    const entry = this.live.get(id);
    if (entry && entry.session.status === 'pending') this.settle(entry, 'cancelled');
  }

  close(): void {
    this.bitbucket.close();
    this.closed = true;
    for (const entry of this.live.values()) if (entry.session.status === 'pending') this.settle(entry, 'cancelled');
  }

  async repositories(provider: GitHostingProvider, search = '', page = 1, workspace?: string): Promise<{ repositories: HostingRepository[]; nextPage: number | null }> {
    this.assertProvider(provider);
    if (provider === 'bitbucket') return this.bitbucket.repositories(search, page, workspace);
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000 || search.length > 100) throw new DomainError('validation_error', m.srv_githost_invalid_repository());
    const query = new URLSearchParams({ per_page: '100', page: String(page) });
    let path: string;
    if (provider === 'github') {
      query.set('affiliation', 'owner,collaborator,organization_member'); query.set('sort', 'updated');
      path = `/user/repos?${query}`;
    } else {
      query.set('membership', 'true'); query.set('min_access_level', '30'); query.set('archived', 'false');
      if (search) query.set('search', search);
      path = `/projects?${query}`;
    }
    try {
      const result = await this.api(provider, path);
      if (!Array.isArray(result.body)) throw new ProviderFailure(0);
      const repositories = result.body.filter((value) => this.writable(provider, object(value))).map((value) => this.mapRepository(provider, object(value))).filter((repo) => !search || provider !== 'github' || repo.fullName.toLowerCase().includes(search.toLowerCase()));
      // Never follow a provider-supplied pagination URL; only increment our own bounded page.
      const hasNext = provider === 'github' ? /rel="next"/.test(result.headers.get('link') ?? '') : /^[1-9][0-9]*$/.test(result.headers.get('x-next-page') ?? '');
      return { repositories, nextPage: hasNext && page < 1000 ? page + 1 : null };
    } catch (error) { throw this.apiError(error); }
  }

  async repository(provider: GitHostingProvider, id: string): Promise<HostingRepository> {
    this.assertProvider(provider);
    if (provider === 'bitbucket') return this.bitbucket.repository(id);
    if (!/^[1-9][0-9]{0,19}$/.test(id)) throw new DomainError('validation_error', m.srv_githost_invalid_repository());
    try {
      const { body } = await this.api(provider, provider === 'github' ? `/repositories/${id}` : `/projects/${id}`);
      const value = object(body);
      if (!this.writable(provider, value)) throw new DomainError('forbidden', m.srv_githost_repository_unavailable());
      return this.mapRepository(provider, value);
    } catch (error) { throw this.apiError(error); }
  }

  async createRepository(provider: GitHostingProvider, name: string, workspace?: string): Promise<HostingRepository> {
    this.assertProvider(provider);
    if (provider === 'bitbucket') return this.bitbucket.createRepository(name, workspace);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(name) || name.endsWith('.git')) throw new DomainError('validation_error', m.srv_githost_invalid_name());
    const account = this.account(provider);
    if (!account) throw new DomainError('unauthorized', m.srv_githost_sign_in_required());
    const key = `${provider}:${account.login.toLowerCase()}/${name.toLowerCase()}`;
    const pending = this.creating.get(key);
    if (pending) return pending;
    const work = this.create(provider, account, name, key);
    this.creating.set(key, work);
    try { return await work; } finally { this.creating.delete(key); }
  }

  credentialBinding(provider: GitHostingProvider): string | undefined { return provider === 'bitbucket' ? this.bitbucket.binding() : undefined; }

  async withCredentials<T>(provider: GitHostingProvider, url: string, run: (options: GitOptions) => Promise<T>, expectedBinding?: string): Promise<T> {
    this.assertProvider(provider);
    this.validateUrl(provider, url);
    const checkBinding = () => { if (expectedBinding !== undefined && this.credentialBinding(provider) !== expectedBinding) throw new DomainError('conflict', m.srv_githost_account_changed()); };
    checkBinding();
    const credential = provider === 'bitbucket' ? await this.bitbucket.credential() : await this.credential(provider);
    checkBinding();
    const username = provider === 'bitbucket' ? ('username' in credential ? credential.username as string : '') : CONFIG[provider].username;
    this.ensureDir();
    const temporary = mkdtempSync(join(this.dir, 'git-credential-'));
    chmodSync(temporary, 0o700);
    const helper = join(temporary, 'askpass');
    const script = join(temporary, 'askpass.cjs');
    const secret = join(temporary, 'credential.json');
    try {
      writeFileSync(secret, JSON.stringify({ url, token: credential.accessToken, username }), { mode: 0o600, flag: 'wx' });
      writeFileSync(script, ASKPASS_SCRIPT, { mode: 0o600, flag: 'wx' });
      writeFileSync(helper, '#!/bin/sh\nexec "$ORQESTRIA_GIT_NODE" "$ORQESTRIA_GIT_ASKPASS_SCRIPT" "$@"\n', { mode: 0o700, flag: 'wx' });
      const env: Record<string, string | undefined> = {
        GIT_ASKPASS: helper, SSH_ASKPASS: helper, GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_PARAMETERS: undefined, GIT_SSL_NO_VERIFY: undefined, GIT_CURL_VERBOSE: undefined,
        GIT_TRACE: undefined, GIT_TRACE_PACKET: undefined, GIT_TRACE_CURL: undefined,
        GIT_TRACE2: undefined, GIT_TRACE2_EVENT: undefined, GIT_TRACE2_PERF: undefined,
        ORQESTRIA_GIT_NODE: process.execPath, ORQESTRIA_GIT_ASKPASS_SCRIPT: script,
        ORQESTRIA_GIT_CREDENTIAL_FILE: secret, ELECTRON_RUN_AS_NODE: '1',
      };
      for (const key of Object.keys(process.env)) if (key.startsWith('GIT_TRACE')) env[key] = undefined;
      const config: Array<readonly [string, string]> = [
        ['credential.helper', ''], [`credential.${url}.helper`, ''],
        ['credential.useHttpPath', 'true'], [`credential.${url}.useHttpPath`, 'true'],
        ['credential.username', username], [`credential.${url}.username`, username],
        ['http.followRedirects', 'false'], [`http.${url}.followRedirects`, 'false'],
        ['http.extraHeader', ''], [`http.${url}.extraHeader`, ''],
        ['http.proxy', ''], [`http.${url}.proxy`, ''],
        // Modern Git gates ASKPASS behind credential.interactive too. The scoped helper
        // is automatic; GIT_TERMINAL_PROMPT=0 still forbids an interactive terminal prompt.
        ['http.sslVerify', 'true'], [`http.${url}.sslVerify`, 'true'], ['credential.interactive', 'true'],
        // The reviewed operation concerns one branch in one repository. Do not start extra
        // transports or a repository-configured signing program with access to the credential file.
        ['submodule.recurse', 'false'], ['fetch.recurseSubmodules', 'false'],
        ['push.recurseSubmodules', 'no'], ['push.followTags', 'false'], ['push.gpgSign', 'false'],
      ];
      checkBinding();
      const result = await run({ env, config });
      if (containsCredential(result, credential)) throw new DomainError('git_error', m.srv_githost_git_failed());
      return result;
    } catch (error) {
      if (error instanceof DomainError && !containsCredential([error.message, error.details], credential)) throw error;
      throw new DomainError('git_error', m.srv_githost_git_failed());
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  }

  private async startSession(provider: DeviceProvider): Promise<HostingAuthSession> {
    try {
      const { body, status } = await this.request(CONFIG[provider].device, { client_id: this.clientIds[provider]!, scope: CONFIG[provider].scope });
      const value = object(body);
      if (status >= 300 || !safeToken(value.device_code) || !/^[A-Za-z0-9-]{4,64}$/.test(text(value.user_code))) throw new ProviderFailure(status);
      const uri = new URL(text(value.verification_uri_complete) || text(value.verification_uri));
      const expectedPath = provider === 'github' ? '/login/device' : '/oauth/device';
      if (uri.origin !== `https://${CONFIG[provider].host}` || uri.pathname !== expectedPath || uri.username || uri.password || uri.hash || [...uri.searchParams.keys()].some((key) => key !== 'user_code')) throw new ProviderFailure(0);
      const ttl = positive(value.expires_in);
      if (!ttl || ttl > 3600) throw new ProviderFailure(0);
      if (this.closed) throw new DomainError('conflict', m.srv_githost_session_missing());
      const session: HostingAuthSession = { id: randomUUID(), provider, status: 'pending', verificationUri: uri.href, userCode: text(value.user_code), expiresAt: this.now() + ttl * 1000 };
      const entry: Live = { session, deviceCode: value.device_code, interval: Math.max(5, positive(value.interval) ?? 5) * 1000, failures: 0, controller: new AbortController() };
      this.live.set(session.id, entry);
      for (const [id, previous] of this.live) if (this.live.size > 20 && previous.session.status !== 'pending') this.live.delete(id);
      entry.deadline = setTimeout(() => this.settle(entry, 'expired'), ttl * 1000); entry.deadline.unref?.();
      this.schedule(entry);
      return { ...session };
    } catch (error) { throw this.apiError(error); }
  }

  private schedule(entry: Live): void {
    if (entry.session.status !== 'pending') return;
    entry.poll = setTimeout(() => { void this.poll(entry); }, entry.interval); entry.poll.unref?.();
  }

  private async poll(entry: Live): Promise<void> {
    if (entry.session.status !== 'pending') return;
    if (this.now() >= entry.session.expiresAt) return this.settle(entry, 'expired');
    const provider = entry.session.provider;
    if (provider === 'bitbucket') return;
    try {
      const result = entry.pendingCredential ? null : await this.request(CONFIG[provider].token, { client_id: this.clientIds[provider]!, device_code: entry.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }, entry.controller.signal);
      if (entry.session.status !== 'pending') return;
      const body = object(result?.body);
      const error = text(body.error);
      if (error === 'authorization_pending' || error === 'slow_down') {
        if (error === 'slow_down') entry.interval += 5000;
        entry.failures = 0; this.schedule(entry); return;
      }
      if (error === 'expired_token' || error === 'token_expired') return this.settle(entry, 'expired');
      if (error === 'access_denied') return this.settle(entry, 'failed', m.srv_githost_access_denied());
      if ((result && result.status >= 300) || error) return this.settle(entry, 'failed', m.srv_githost_request_failed());
      const credential = entry.pendingCredential ?? this.parseCredential(body, provider);
      entry.pendingCredential = credential;
      const who = await this.request(`${CONFIG[provider].api}/user`, undefined, entry.controller.signal, credential.accessToken);
      if (entry.session.status !== 'pending') return;
      const identity = object(who.body);
      const login = provider === 'github' ? identity.login : identity.username;
      if (who.status >= 300 || !safeLogin(login) || !positive(identity.id)) throw new ProviderFailure(who.status);
      this.saveAccount(provider, { id: String(identity.id), login, secretRef: '', clientId: this.clientIds[provider]! }, credential);
      this.settle(entry, 'authorized');
    } catch (error) {
      if (entry.session.status !== 'pending') return;
      if (++entry.failures < 3 && !(error instanceof DomainError)) { entry.interval += 5000; this.schedule(entry); }
      else this.settle(entry, 'failed', error instanceof DomainError ? error.message : m.srv_githost_request_failed());
    }
  }

  private settle(entry: Live, status: HostingAuthSession['status'], error?: string): void {
    if (entry.session.status !== 'pending') return;
    entry.session.status = status;
    if (error) entry.session.error = error;
    clearTimeout(entry.poll); clearTimeout(entry.deadline); entry.controller.abort(); entry.deviceCode = ''; delete entry.pendingCredential;
  }

  private account(provider: DeviceProvider): Account | undefined {
    const account = this.accounts[provider];
    return account && !account.reauthorize && account.clientId === this.clientIds[provider] && this.secrets.get(account.secretRef) ? account : undefined;
  }

  private async credential(provider: DeviceProvider): Promise<Credential> {
    const refreshing = this.refreshing.get(provider);
    if (refreshing) return refreshing;
    const account = this.account(provider);
    if (!account) throw new DomainError('unauthorized', m.srv_githost_sign_in_required());
    let current: Credential;
    try { current = JSON.parse(this.secrets.get(account.secretRef)!); } catch { throw new DomainError('unauthorized', m.srv_githost_sign_in_required()); }
    if (!safeToken(current.accessToken)) throw new DomainError('unauthorized', m.srv_githost_sign_in_required());
    if (!current.expiresAt || current.expiresAt > this.now() + 60_000) return current;
    if (!safeToken(current.refreshToken)) throw new DomainError('unauthorized', m.srv_githost_sign_in_required());
    const work = this.refresh(provider, account, current.refreshToken);
    this.refreshing.set(provider, work);
    try { return await work; } finally { this.refreshing.delete(provider); }
  }

  private async refresh(provider: DeviceProvider, account: Account, refreshToken: string): Promise<Credential> {
    try {
      // Rotating a refresh token is an external effect. Persist its in-flight state before sending
      // it; after a crash or uncertain response a fresh sign-in replaces it instead of replaying.
      this.write('accounts.json', { ...this.accounts, [provider]: { ...account, reauthorize: true } });
      this.accounts[provider] = { ...account, reauthorize: true };
      const { body, status } = await this.request(CONFIG[provider].token, { client_id: account.clientId, grant_type: 'refresh_token', refresh_token: refreshToken });
      if (status >= 300 || object(body).error) throw new ProviderFailure(status === 400 ? 401 : status);
      const next = this.parseCredential(object(body), provider);
      // A re-login that completed during a refresh owns the account; never overwrite it.
      if (this.accounts[provider]?.secretRef !== account.secretRef) {
        const fresh = this.account(provider);
        if (!fresh) throw new DomainError('unauthorized', m.srv_githost_sign_in_required());
        return JSON.parse(this.secrets.get(fresh.secretRef)!);
      }
      this.saveAccount(provider, account, next);
      return next;
    } catch (error) { throw this.apiError(error); }
  }

  private parseCredential(body: Json, provider: DeviceProvider): Credential {
    if (!safeToken(body.access_token) || text(body.token_type).toLowerCase() !== 'bearer' || (body.refresh_token !== undefined && !safeToken(body.refresh_token))) throw new ProviderFailure(0);
    if (typeof body.scope === 'string') {
      const granted = new Set(body.scope.split(/[ ,]+/));
      if (CONFIG[provider].scope.split(' ').some((scope) => !granted.has(scope))) throw new DomainError('forbidden', m.srv_githost_repository_unavailable());
    }
    return { accessToken: body.access_token, ...(safeToken(body.refresh_token) ? { refreshToken: body.refresh_token } : {}), ...(positive(body.expires_in) ? { expiresAt: this.now() + positive(body.expires_in)! * 1000 } : {}) };
  }

  private saveAccount(provider: DeviceProvider, account: Account, credential: Credential): void {
    const previous = this.accounts[provider];
    let reference: string | undefined;
    try {
      reference = this.secrets.put(JSON.stringify(credential));
      const updated = { ...account, secretRef: reference, reauthorize: false };
      this.write('accounts.json', { ...this.accounts, [provider]: updated });
      this.accounts[provider] = updated;
      if (previous) this.secrets.delete(previous.secretRef);
    } catch {
      if (reference && this.accounts[provider]?.secretRef !== reference) this.secrets.delete(reference);
      throw new DomainError('internal_error', m.srv_githost_storage_failed());
    }
  }

  private async api(provider: DeviceProvider, path: string, body?: Json): Promise<{ body: unknown; headers: Headers }> {
    const credential = await this.credential(provider);
    const result = await this.request(`${CONFIG[provider].api}${path}`, body, undefined, credential.accessToken);
    if (result.status >= 300) throw new ProviderFailure(result.status);
    return result;
  }

  private async create(provider: DeviceProvider, account: Account, name: string, key: string): Promise<HostingRepository> {
    const path = provider === 'github' ? `/repos/${encodeURIComponent(account.login)}/${encodeURIComponent(name)}` : `/projects/${encodeURIComponent(`${account.login}/${name}`)}`;
    const credential = await this.credential(provider);
    const assertAccount = () => {
      const current = this.account(provider);
      if (!current || current.id !== account.id || current.login !== account.login) throw new DomainError('conflict', m.srv_githost_account_changed());
    };
    assertAccount();
    // Keep all existence checks, the POST and reconciliation on the approved account even if
    // another sign-in completes while a provider request is in flight.
    const request = async (path: string, body?: Json) => {
      const result = await this.request(`${CONFIG[provider].api}${path}`, body, undefined, credential.accessToken);
      if (result.status >= 300) throw new ProviderFailure(result.status);
      return result;
    };
    const lookup = async (): Promise<HostingRepository | null> => {
      try {
        const value = object((await request(path)).body);
        const repo = this.mapRepository(provider, value);
        if (repo.fullName.toLowerCase() !== `${account.login}/${name}`.toLowerCase() || !repo.private || !this.writable(provider, value)) throw new DomainError('conflict', m.srv_githost_create_conflict());
        return repo;
      } catch (error) { if (error instanceof ProviderFailure && error.status === 404) return null; throw error; }
    };
    try {
      const existing = await lookup();
      assertAccount();
      if (existing) { this.clearCreate(key); return existing; }
      // This intent survives restarts. A missing repository after an uncertain POST is not proof
      // that it never ran, so this name remains read-only until the provider confirms the result.
      if (this.pendingCreates.has(key)) throw new DomainError('conflict', m.srv_githost_create_unknown());
      this.pendingCreates.add(key); this.write('creates.json', [...this.pendingCreates]);
      let result: HostingRepository;
      try {
        const body = provider === 'github' ? { name, private: true, auto_init: false } : { name, path: name, visibility: 'private', initialize_with_readme: false };
        result = this.mapRepository(provider, object((await request(provider === 'github' ? '/user/repos' : '/projects', body)).body));
        if (!result.private || result.fullName.toLowerCase() !== `${account.login}/${name}`.toLowerCase()) throw new ProviderFailure(0);
      } catch (error) {
        if (error instanceof ProviderFailure && error.status >= 400 && error.status < 500) this.clearCreate(key);
        try { const reconciled = await lookup(); if (reconciled) { this.clearCreate(key); return reconciled; } } catch { /* Unknown stays unknown; provider errors contain no safe recovery proof. */ }
        if (this.pendingCreates.has(key)) throw new DomainError('conflict', m.srv_githost_create_unknown());
        throw error;
      }
      this.clearCreate(key);
      return result;
    } catch (error) { throw this.apiError(error); }
  }

  private clearCreate(key: string): void {
    if (this.pendingCreates.delete(key)) this.write('creates.json', [...this.pendingCreates]);
  }

  private writable(provider: DeviceProvider, value: Json): boolean {
    if (value.archived === true || value.disabled === true) return false;
    const permissions = object(value.permissions);
    const ownsPersonal = provider === 'gitlab' && String(object(value.owner).id ?? '') === this.account(provider)?.id;
    return provider === 'github' ? permissions.push === true : ownsPersonal || Math.max(Number(object(permissions.project_access).access_level ?? 0), Number(object(permissions.group_access).access_level ?? 0)) >= 30;
  }

  private mapRepository(provider: DeviceProvider, value: Json): HostingRepository {
    const url = text(provider === 'github' ? value.clone_url : value.http_url_to_repo);
    this.validateUrl(provider, url);
    const fullName = text(provider === 'github' ? value.full_name : value.path_with_namespace);
    if (!positive(value.id) || !text(value.name) || !fullName || new URL(url).pathname !== `/${fullName}.git`) throw new ProviderFailure(0);
    return { id: String(value.id), provider, name: text(value.name), fullName, url, private: provider === 'github' ? value.private === true : value.visibility === 'private', defaultBranch: text(value.default_branch) || null };
  }

  private validateUrl(provider: GitHostingProvider, raw: string): void {
    try {
      const url = new URL(raw);
      if (url.origin !== `https://${provider === 'bitbucket' ? 'bitbucket.org' : CONFIG[provider].host}` || url.username || url.password || url.search || url.hash || !validRepositoryPath(url.pathname) || raw !== url.href) throw new Error('invalid_git_url');
    } catch { throw new DomainError('validation_error', m.srv_githost_invalid_repository()); }
  }

  private assertProvider(provider: string): asserts provider is GitHostingProvider {
    if (provider !== 'bitbucket' && !PROVIDERS.includes(provider as DeviceProvider)) throw new DomainError('validation_error', m.srv_githost_invalid_repository());
  }

  private async request(url: string, body?: Json, signal?: AbortSignal, token?: string): Promise<{ body: unknown; status: number; headers: Headers }> {
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'Orqestria' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body) headers['Content-Type'] = token ? 'application/json' : 'application/x-www-form-urlencoded';
    const timeout = AbortSignal.timeout(20_000);
    try {
      const response = await this.fetch(url, { method: body ? 'POST' : 'GET', headers, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout, ...(body ? { body: token ? JSON.stringify(body) : new URLSearchParams(body as Record<string, string>).toString() } : {}) });
      const raw = await response.text();
      if (raw.length > 4 * 1024 * 1024) throw new ProviderFailure(0);
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { throw new ProviderFailure(response.status >= 300 ? response.status : 0); }
      return { body: parsed, status: response.status, headers: response.headers };
    } catch (error) { if (error instanceof ProviderFailure) throw error; throw new ProviderFailure(0); }
  }

  private apiError(error: unknown): DomainError {
    if (error instanceof DomainError) return error;
    if (error instanceof ProviderFailure && error.status === 401) return new DomainError('unauthorized', m.srv_githost_sign_in_required());
    if (error instanceof ProviderFailure && (error.status === 403 || error.status === 404)) return new DomainError('forbidden', m.srv_githost_repository_unavailable());
    return new DomainError('git_error', m.srv_githost_request_failed());
  }

  private ensureDir(): void { mkdirSync(this.dir, { recursive: true, mode: 0o700 }); chmodSync(this.dir, 0o700); }
  private read(file: string): unknown { try { return JSON.parse(readFileSync(join(this.dir, file), 'utf8')); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw new DomainError('internal_error', m.srv_githost_storage_failed()); } }
  private write(file: string, value: unknown): void {
    let temporary: string | undefined;
    try { this.ensureDir(); temporary = join(this.dir, `${file}.${randomUUID()}.tmp`); writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' }); renameSync(temporary, join(this.dir, file)); }
    catch { throw new DomainError('internal_error', m.srv_githost_storage_failed()); }
    finally { if (temporary) rmSync(temporary, { force: true }); }
  }
}

// Input is Git's LC_ALL=C prompt, never shell code. The token is emitted only after an exact origin,
// repository path and username match. It cannot be offered to a redirect, rewrite or another repo.
const ASKPASS_SCRIPT = `const fs = require('node:fs');
try {
  const prompt = process.argv[2] || '';
  const match = /^(Username|Password) for '([^']+)':\\s*$/.exec(prompt);
  if (!match) process.exit(1);
  const data = JSON.parse(fs.readFileSync(process.env.ORQESTRIA_GIT_CREDENTIAL_FILE, 'utf8'));
  const actual = new URL(match[2]);
  const expected = new URL(data.url);
  if (actual.origin !== expected.origin || actual.pathname !== expected.pathname || actual.password || actual.search || actual.hash || (actual.username && actual.username !== data.username)) process.exit(1);
  process.stdout.write((match[1] === 'Username' ? data.username : data.token) + '\\n');
} catch { process.exit(1); }
`;

/** Fail closed if Git/remote output echoes either secret; never serialize it into an API error. */
function containsCredential(value: unknown, credential: Credential, seen = new Set<object>()): boolean {
  if (typeof value === 'string') return value.includes(credential.accessToken) || Boolean(credential.refreshToken && value.includes(credential.refreshToken)) || Boolean(credential.connectionSecret && value.includes(credential.connectionSecret));
  if (!value || typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  return Object.values(value).some((part) => containsCredential(part, credential, seen));
}

function validRepositoryPath(pathname: string): boolean {
  if (!pathname.endsWith('.git')) return false;
  const segments = pathname.slice(1, -4).split('/');
  return segments.length >= 2 && segments.every((part) => /^[A-Za-z0-9_.-]+$/.test(part) && part !== '.' && part !== '..');
}
