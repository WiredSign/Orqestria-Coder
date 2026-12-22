/** Bitbucket Cloud API and browser handoff. Provider refresh tokens never leave the broker. */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { DomainError } from './errors.ts';
import { SecretStore } from './secrets.ts';
import type { HostingAuthSession, HostingRepository } from './gitHosting.ts';

type Json = Record<string, unknown>;
export interface HostingWorkspace { id: string; slug: string; name: string }
export interface BitbucketCredential { accessToken: string; expiresAt?: number; connectionId?: string; connectionSecret?: string; username: string }
interface Account { id: string; authorizationId: string; login: string; secretRef: string; method: 'token' | 'browser'; tokenPurpose?: 'existing' | 'create'; broker?: string; reauthorize?: boolean }
interface Session { value: HostingAuthSession; brokerId: string; verifier: string; controller: AbortController; timer?: NodeJS.Timeout; deadline?: NodeJS.Timeout; failures: number; credential?: BitbucketCredential }
interface Options { dataDir: string; fetch?: typeof globalThis.fetch; now?: () => number; brokerBase?: string }
interface Result { body: Json; status: number }
const API = 'https://api.bitbucket.org/2.0';
const UUID = /^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/i;
const obj = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const str = (value: unknown): string => typeof value === 'string' ? value : '';
const secret = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/[\s\x00-\x1f\x7f]/.test(value);
const name = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 255 && !/[\x00-\x1f\x7f]/.test(value);
const slug = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(value);
const opaque = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
class Failure extends Error { readonly status: number; readonly transient: boolean; constructor(status: number, transient = false) { super('bitbucket_request_failed'); this.status = status; this.transient = transient; } }
const invalid = () => new DomainError('validation_error', m.srv_githost_invalid_repository());
const unavailable = () => new DomainError('forbidden', m.srv_githost_repository_unavailable());
const signedOut = () => new DomainError('unauthorized', m.srv_githost_sign_in_required());
function safeError(error: unknown): DomainError {
  if (error instanceof DomainError) return error;
  if (error instanceof Failure && error.status === 401) return signedOut();
  if (error instanceof Failure && (error.status === 403 || error.status === 404)) return unavailable();
  return new DomainError('git_error', m.srv_githost_request_failed());
}

export class BitbucketHosting {
  private readonly dir: string;
  private readonly secrets: SecretStore;
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly broker: string;
  private saved?: Account;
  private readonly sessions = new Map<string, Session>();
  private starting?: Promise<HostingAuthSession>;
  private refreshing?: Promise<BitbucketCredential>;
  private readonly creating = new Map<string, Promise<HostingRepository>>();
  private readonly pendingCreates: Set<string>;
  private closed = false;
  private authorizationGeneration = 0;

  constructor(options: Options) {
    this.dir = join(options.dataDir, 'git-hosting');
    this.secrets = new SecretStore(join(this.dir, 'secrets'));
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    try {
      const url = new URL(options.brokerBase ?? process.env.ORQESTRIA_BITBUCKET_BROKER_URL ?? 'https://orqestria.com/api/desktop/bitbucket');
      if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) || url.username || url.password || url.search || url.hash) throw invalid();
      this.broker = url.href.replace(/\/+$/, '');
    } catch { throw new DomainError('validation_error', m.srv_githost_bitbucket_broker_invalid()); }
    const saved = obj(this.read('bitbucket-account.json'));
    if (UUID.test(str(saved.id)) && name(saved.login) && typeof saved.secretRef === 'string' && (saved.method === 'token' || saved.method === 'browser')) this.saved = { ...saved, authorizationId: opaque(saved.authorizationId) ? saved.authorizationId : createHash('sha256').update(saved.secretRef).digest('hex') } as unknown as Account;
    const pending = this.read('bitbucket-creates.json');
    this.pendingCreates = new Set(Array.isArray(pending) ? pending.filter((p): p is string => typeof p === 'string') : []);
  }

  async provider(): Promise<{ provider: 'bitbucket'; configured: boolean; authMethods: ('browser' | 'token')[]; account: { login: string; authMethod: 'browser' | 'token'; tokenPurpose?: 'existing' | 'create' } | null }> {
    let configured = false;
    try { const result = await this.request(`${this.broker}/status`, undefined, undefined, undefined, 4000); configured = result.status === 200 && result.body.configured === true; } catch { /* Token sign-in stays available during broker outages. */ }
    const account = this.account();
    return { provider: 'bitbucket', configured, authMethods: ['browser', 'token'], account: account ? { login: account.login, authMethod: account.method, ...(account.method === 'token' ? { tokenPurpose: account.tokenPurpose ?? 'existing' } : {}) } : null };
  }

  async token(value: string, purpose: 'existing' | 'create' = 'existing'): Promise<{ login: string; authMethod: 'token'; tokenPurpose: 'existing' | 'create' }> {
    if (!secret(value)) throw new DomainError('validation_error', m.srv_githost_bitbucket_invalid_token());
    const generation = ++this.authorizationGeneration;
    try {
      const identity = this.identity((await this.api('/user', value)).body);
      if (this.closed) throw signedOut();
      if (generation !== this.authorizationGeneration) throw new DomainError('conflict', m.srv_githost_account_changed());
      // Replace a pending browser sign-in before it can overwrite this explicit token connection.
      for (const entry of this.sessions.values()) if (entry.value.status === 'pending') this.cancel(entry.value.id);
      this.save({ ...identity, authorizationId: randomUUID(), secretRef: '', method: 'token', tokenPurpose: purpose }, { accessToken: value, username: 'x-bitbucket-api-token-auth' });
      return { login: identity.login, authMethod: 'token', tokenPurpose: purpose };
    } catch (error) { throw safeError(error); }
  }

  async start(locale?: string): Promise<HostingAuthSession> {
    if (this.closed) throw new DomainError('conflict', m.srv_githost_session_missing());
    for (const entry of this.sessions.values()) if (this.session(entry.value.id).status === 'pending') return { ...entry.value };
    if (this.starting) return this.starting;
    this.starting = this.startBrowser(locale);
    try { return await this.starting; } finally { this.starting = undefined; }
  }

  session(id: string): HostingAuthSession {
    const entry = this.sessions.get(id);
    if (!entry) throw new DomainError('not_found', m.srv_githost_session_missing());
    if (entry.value.status === 'pending' && this.now() >= entry.value.expiresAt) this.settle(entry, 'expired');
    return { ...entry.value };
  }

  cancel(id: string): void {
    const entry = this.sessions.get(id);
    if (!entry || entry.value.status !== 'pending') return;
    const verifier = entry.verifier;
    this.settle(entry, 'cancelled');
    void this.request(`${this.broker}/sessions/${entry.brokerId}/cancel`, { verifier }).catch(() => undefined);
  }

  close(): void { this.closed = true; for (const entry of this.sessions.values()) this.cancel(entry.value.id); }

  binding(): string {
    const account = this.saved;
    // The persisted reauthorization marker also covers an in-flight refresh. A live refresh
    // keeps its authorization identity; only a failed/abandoned exchange requires new consent.
    if (!account || (account.reauthorize && !this.refreshing) || (account.method === 'browser' && account.broker !== this.broker) || !this.secrets.get(account.secretRef)) throw signedOut();
    return `${account.id}:${account.authorizationId}`;
  }

  async credential(): Promise<BitbucketCredential> {
    if (this.refreshing) return this.refreshing;
    const account = this.account(); if (!account) throw signedOut();
    let credential: BitbucketCredential;
    try { credential = JSON.parse(this.secrets.get(account.secretRef)!); } catch { throw signedOut(); }
    if (!secret(credential.accessToken)) throw signedOut();
    if (account.method === 'token') return { accessToken: credential.accessToken, username: 'x-bitbucket-api-token-auth' };
    if (!opaque(credential.connectionId) || !secret(credential.connectionSecret) || !Number.isFinite(credential.expiresAt)) throw signedOut();
    if (credential.expiresAt! > this.now() + 60_000) return { ...credential, username: 'x-token-auth' };
    this.refreshing = this.refresh(account, credential);
    try { return await this.refreshing; } finally { this.refreshing = undefined; }
  }

  async workspaces(page = 1): Promise<{ workspaces: HostingWorkspace[]; nextPage: number | null }> {
    this.page(page);
    try {
      const context = await this.context();
      const result = await context.request(`/user/workspaces?pagelen=100&page=${page}`);
      const workspaces = this.values(result.body).map((value) => this.workspace(obj(value.workspace)));
      context.check();
      return { workspaces, nextPage: this.next(result.body, page) };
    } catch (error) { throw safeError(error); }
  }

  async repositories(search = '', page = 1, workspace?: string): Promise<{ repositories: HostingRepository[]; nextPage: number | null }> {
    this.page(page); this.workspaceId(workspace);
    if (search.length > 100) throw invalid();
    try {
      const context = await this.context();
      // role=contributor is Bitbucket's documented effective write/admin filter and returns
      // complete repository objects, avoiding one detail request for every listed repository.
      const query = new URLSearchParams({ pagelen: '25', page: String(page), role: 'contributor', sort: '-updated_on' });
      if (search) query.set('q', `name ~ ${JSON.stringify(search)}`);
      const result = await context.request(`/repositories/${encodeURIComponent(workspace!)}?${query}`);
      const repositories = this.values(result.body).map((value) => this.repositoryValue(value, workspace!, str(value.uuid)));
      context.check();
      return { repositories, nextPage: this.next(result.body, page) };
    } catch (error) { throw safeError(error); }
  }

  async repository(id: string): Promise<HostingRepository> {
    const [workspace, uuid, ...rest] = id.split('/');
    this.workspaceId(workspace); if (rest.length || !UUID.test(uuid ?? '')) throw invalid();
    try {
      const context = await this.context();
      await this.requireWrite(context.request, workspace!, uuid!, context.account.id);
      const result = await context.request(`/repositories/${encodeURIComponent(workspace!)}/${encodeURIComponent(uuid!)}`);
      const repository = this.repositoryValue(result.body, workspace!, uuid!);
      context.check();
      return repository;
    } catch (error) { throw safeError(error); }
  }

  async createRepository(value: string, workspace?: string): Promise<HostingRepository> {
    this.workspaceId(workspace);
    if (!slug(value) || value.endsWith('.git')) throw new DomainError('validation_error', m.srv_githost_invalid_name());
    const account = this.account(); if (!account) throw signedOut();
    const key = `${account.id}/${workspace}/${value.toLowerCase()}`;
    const pending = this.creating.get(key); if (pending) return pending;
    const work = this.create(value, workspace!, key, account.id);
    this.creating.set(key, work);
    try { return await work; } finally { this.creating.delete(key); }
  }

  private async create(name: string, workspace: string, key: string, accountId: string): Promise<HostingRepository> {
    try {
      const context = await this.context();
      if (context.account.id !== accountId) throw new DomainError('conflict', m.srv_githost_account_changed());
      // Membership and provider identity are checked again immediately before the write. Bitbucket
      // enforces project-specific create permissions; do not invent an owner-only restriction.
      const membership = await context.request(`/user/workspaces/${encodeURIComponent(workspace)}/permission`);
      if (str(obj(membership.body.workspace).uuid).toLowerCase() !== workspace.toLowerCase() || str(obj(membership.body.user).uuid).toLowerCase() !== context.account.id.toLowerCase()) throw unavailable();
      const path = `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(name.toLowerCase())}`;
      const lookup = async () => {
        try {
          const value = (await context.request(path)).body;
          const result = this.repositoryValue(value, workspace, str(value.uuid));
          if (!result.private || str(value.slug).toLowerCase() !== name.toLowerCase()) throw new DomainError('conflict', m.srv_githost_create_conflict());
          await this.requireWrite(context.request, workspace, str(value.uuid), context.account.id);
          return result;
        } catch (error) { if (error instanceof Failure && error.status === 404) return null; throw error; }
      };
      const existing = await lookup(); context.check();
      if (existing) { this.clearCreate(key); return existing; }
      if (this.pendingCreates.has(key)) throw new DomainError('conflict', m.srv_githost_create_unknown());
      this.pendingCreates.add(key); this.write('bitbucket-creates.json', [...this.pendingCreates]);
      try {
        context.check();
        const value = (await context.request(path, { scm: 'git', name, is_private: true })).body;
        const result = this.repositoryValue(value, workspace, str(value.uuid));
        if (!result.private || str(value.slug).toLowerCase() !== name.toLowerCase()) throw new Failure(0);
        await this.requireWrite(context.request, workspace, str(value.uuid), context.account.id);
        context.check(); this.clearCreate(key); return result;
      } catch (error) {
        // HTTP rejections are definite; timeouts, malformed success and 5xx are uncertain writes.
        if (error instanceof Failure && error.status >= 400 && error.status < 500) this.clearCreate(key);
        try { const reconciled = await lookup(); context.check(); if (reconciled) { this.clearCreate(key); return reconciled; } } catch { /* Preserve uncertain intent across restarts. */ }
        if (this.pendingCreates.has(key)) throw new DomainError('conflict', m.srv_githost_create_unknown());
        throw error;
      }
    } catch (error) { throw safeError(error); }
  }

  private async context() {
    const credential = await this.credential();
    const account = this.account(); if (!account) throw signedOut();
    const check = () => { if (this.saved?.secretRef !== account.secretRef || this.saved.id !== account.id || this.saved.reauthorize) throw new DomainError('conflict', m.srv_githost_account_changed()); };
    const request = (path: string, body?: Json) => this.api(path, credential.accessToken, body);
    const identity = this.identity((await request('/user')).body);
    if (identity.id.toLowerCase() !== account.id.toLowerCase()) throw new DomainError('conflict', m.srv_githost_account_changed());
    check();
    return { credential, account, check, request };
  }

  private async startBrowser(locale?: string): Promise<HostingAuthSession> {
    const generation = ++this.authorizationGeneration;
    try {
      const availability = await this.provider();
      if (!availability.configured) throw new DomainError('conflict', m.srv_githost_bitbucket_browser_unavailable());
      const verifier = randomBytes(32).toString('hex');
      const result = await this.request(`${this.broker}/sessions`, { challenge: createHash('sha256').update(verifier).digest('hex'), locale: ['en', 'hu', 'de'].includes(locale ?? '') ? locale : 'en' });
      if (result.status >= 300) throw new Failure(result.status);
      const { body } = result;
      const uri = new URL(str(body.authorizationUrl));
      if (uri.origin !== 'https://bitbucket.org' || uri.pathname !== '/site/oauth2/authorize' || uri.username || uri.password || uri.hash || uri.searchParams.get('response_type') !== 'code' || !uri.searchParams.get('client_id') || !opaque(body.id) || typeof body.expiresAt !== 'number' || body.expiresAt <= this.now() || body.expiresAt > this.now() + 660_000) throw new Failure(0);
      if (this.closed || generation !== this.authorizationGeneration) { void this.request(`${this.broker}/sessions/${body.id}/cancel`, { verifier }).catch(() => undefined); throw new DomainError('conflict', m.srv_githost_session_missing()); }
      const value: HostingAuthSession = { id: randomUUID(), provider: 'bitbucket', flow: 'browser', status: 'pending', verificationUri: uri.href, expiresAt: Math.min(body.expiresAt, this.now() + 600_000) };
      const entry: Session = { value, brokerId: body.id, verifier, controller: new AbortController(), failures: 0 };
      this.sessions.set(value.id, entry);
      for (const [id, previous] of this.sessions) if (this.sessions.size > 20 && previous.value.status !== 'pending') this.sessions.delete(id);
      entry.deadline = setTimeout(() => this.settle(entry, 'expired'), value.expiresAt - this.now()); entry.deadline.unref?.();
      this.schedule(entry);
      return { ...value };
    } catch (error) { throw safeError(error); }
  }

  private schedule(entry: Session): void { if (entry.value.status === 'pending') { entry.timer = setTimeout(() => void this.poll(entry), 2000 + entry.failures * 2000); entry.timer.unref?.(); } }

  private async poll(entry: Session): Promise<void> {
    if (entry.value.status !== 'pending') return;
    if (this.now() >= entry.value.expiresAt) return this.settle(entry, 'expired');
    try {
      if (!entry.credential) {
        const result = await this.request(`${this.broker}/sessions/${entry.brokerId}/poll`, { verifier: entry.verifier }, undefined, entry.controller.signal);
        if (entry.value.status !== 'pending') return;
        if (result.status >= 300) throw new Failure(result.status, result.status === 409 && result.body.error === 'oauth_busy');
        if (result.body.status === 'pending') { entry.failures = 0; this.schedule(entry); return; }
        if (result.body.status === 'cancelled' || result.body.status === 'expired') return this.settle(entry, result.body.status);
        if (result.body.status !== 'authorized') return this.settle(entry, 'failed', m.srv_githost_access_denied());
        entry.credential = this.browserCredential(obj(result.body.credentials));
      }
      const identity = this.identity((await this.api('/user', entry.credential.accessToken, undefined, entry.controller.signal)).body);
      if (entry.value.status !== 'pending' || this.now() >= entry.value.expiresAt) { if (entry.value.status === 'pending') this.settle(entry, 'expired'); return; }
      this.save({ ...identity, authorizationId: randomUUID(), secretRef: '', method: 'browser', broker: this.broker }, entry.credential);
      this.settle(entry, 'authorized');
    } catch (error) {
      if (entry.value.status !== 'pending') return;
      if (++entry.failures < 3 && (!(error instanceof Failure) || error.transient || error.status === 0 || error.status >= 500 || error.status === 429)) this.schedule(entry);
      else this.settle(entry, 'failed', safeError(error).message);
    }
  }

  private settle(entry: Session, status: HostingAuthSession['status'], error?: string): void {
    if (entry.value.status !== 'pending') return;
    entry.value.status = status; if (error) entry.value.error = error;
    clearTimeout(entry.timer); clearTimeout(entry.deadline); entry.controller.abort(); entry.verifier = ''; delete entry.credential;
  }

  private browserCredential(value: Json): BitbucketCredential {
    if (!secret(value.accessToken) || !opaque(value.connectionId) || !secret(value.connectionSecret) || typeof value.expiresIn !== 'number' || !Number.isFinite(value.expiresIn) || value.expiresIn < 1 || value.expiresIn > 86400) throw new Failure(0);
    return { accessToken: value.accessToken, connectionId: value.connectionId, connectionSecret: value.connectionSecret, expiresAt: this.now() + value.expiresIn * 1000, username: 'x-token-auth' };
  }

  private async refresh(account: Account, current: BitbucketCredential): Promise<BitbucketCredential> {
    try {
      this.saved = { ...account, reauthorize: true }; this.write('bitbucket-account.json', this.saved);
      const result = await this.request(`${this.broker}/connections/${current.connectionId}/refresh`, { secret: current.connectionSecret });
      if (result.status >= 300) throw new Failure(result.status);
      const next = this.browserCredential({ ...result.body, connectionId: current.connectionId, connectionSecret: current.connectionSecret });
      if (this.saved?.secretRef !== account.secretRef) {
        const fresh = this.account();
        if (!fresh) throw signedOut();
        const credential = JSON.parse(this.secrets.get(fresh.secretRef)!);
        if (!secret(credential.accessToken)) throw signedOut();
        return { ...credential, username: fresh.method === 'token' ? 'x-bitbucket-api-token-auth' : 'x-token-auth' };
      }
      this.save(account, next); return next;
    } catch (error) { throw safeError(error); }
  }

  private account(): Account | undefined {
    const account = this.saved;
    return account && !account.reauthorize && (account.method === 'token' || account.broker === this.broker) && this.secrets.get(account.secretRef) ? account : undefined;
  }

  private save(account: Account, credential: BitbucketCredential): void {
    const previous = this.saved; let reference: string | undefined;
    try {
      reference = this.secrets.put(JSON.stringify(credential));
      const saved = { ...account, secretRef: reference, reauthorize: false };
      this.write('bitbucket-account.json', saved); this.saved = saved;
      if (previous) this.secrets.delete(previous.secretRef);
    } catch {
      if (reference && this.saved?.secretRef !== reference) this.secrets.delete(reference);
      throw new DomainError('internal_error', m.srv_githost_storage_failed());
    }
  }

  private identity(value: Json): { id: string; login: string } {
    const login = str(value.display_name) || str(value.nickname) || str(value.username);
    if (!UUID.test(str(value.uuid)) || !name(login)) throw new Failure(0);
    return { id: str(value.uuid).toLowerCase(), login };
  }
  private workspaceId(value: unknown): asserts value is string { if (!UUID.test(str(value))) throw new DomainError('validation_error', m.srv_githost_bitbucket_workspace_required()); }
  private workspace(value: Json): HostingWorkspace {
    this.workspaceId(value.uuid); if (!slug(value.slug)) throw invalid();
    return { id: value.uuid.toLowerCase(), slug: value.slug, name: name(value.name) ? value.name : value.slug };
  }
  private repositoryValue(value: Json, workspace: string, uuid: string): HostingRepository {
    const space = this.workspace(obj(value.workspace));
    if (!UUID.test(uuid) || str(value.uuid).toLowerCase() !== uuid.toLowerCase() || space.id.toLowerCase() !== workspace.toLowerCase() || !slug(value.slug) || !name(value.name) || value.scm !== 'git' || typeof value.is_private !== 'boolean' || str(value.full_name) !== `${space.slug}/${value.slug}`) throw invalid();
    const clones = obj(value.links).clone;
    const clone = Array.isArray(clones) ? clones.map(obj).find((link) => link.name === 'https') : undefined;
    let url: URL;
    try { url = new URL(str(clone?.href)); } catch { throw invalid(); }
    // Bitbucket's canonical clone URL commonly includes the account username. Strip that public
    // hint, but reject passwords, redirects and any disagreement with canonical provider fields.
    if (url.origin !== 'https://bitbucket.org' || url.password || url.search || url.hash || url.pathname !== `/${space.slug}/${value.slug}.git`) throw invalid();
    url.username = '';
    return { id: `${space.id}/${uuid.toLowerCase()}`, provider: 'bitbucket', name: value.name, fullName: str(value.full_name), url: url.href, private: value.is_private, defaultBranch: str(obj(value.mainbranch).name) || null };
  }
  private async requireWrite(request: (path: string) => Promise<Result>, workspace: string, uuid: string, account: string): Promise<void> {
    const query = new URLSearchParams({ pagelen: '100', q: `repository.uuid = ${JSON.stringify(uuid)}` });
    const permissions = await request(`/user/workspaces/${encodeURIComponent(workspace)}/permissions/repositories?${query}`);
    if (!this.values(permissions.body).some((value) => str(obj(value.repository).uuid).toLowerCase() === uuid.toLowerCase() && this.writable(value, account))) throw unavailable();
  }
  private writable(value: Json, account: string): boolean {
    return (value.permission === 'write' || value.permission === 'admin') && str(obj(value.user).uuid).toLowerCase() === account.toLowerCase();
  }
  private page(value: number): void { if (!Number.isSafeInteger(value) || value < 1 || value > 1000) throw invalid(); }
  private values(value: Json): Json[] { if (!Array.isArray(value.values) || value.values.length > 100) throw new Failure(0); return value.values.map(obj); }
  private next(value: Json, page: number): number | null { return typeof value.next === 'string' && value.next.length > 0 && page < 1000 ? page + 1 : null; }
  private clearCreate(key: string): void { if (this.pendingCreates.delete(key)) this.write('bitbucket-creates.json', [...this.pendingCreates]); }

  private async api(path: string, token: string, body?: Json, signal?: AbortSignal): Promise<Result> {
    const result = await this.request(`${API}${path}`, body, token, signal);
    if (result.status >= 300) throw new Failure(result.status);
    return result;
  }
  private async request(url: string, body?: Json, token?: string, signal?: AbortSignal, timeoutMs = 20_000): Promise<Result> {
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'Orqestria' };
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body) headers['Content-Type'] = 'application/json';
      const response = await this.fetch(url, { method: body ? 'POST' : 'GET', headers, redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout, ...(body ? { body: JSON.stringify(body) } : {}) });
      const reader = response.body?.getReader(); let raw = ''; let length = 0;
      if (reader) {
        const decoder = new TextDecoder();
        try { while (true) { const chunk = await reader.read(); if (chunk.done) break; length += chunk.value.length; if (length > 4 * 1024 * 1024) { await reader.cancel(); throw new Failure(0); } raw += decoder.decode(chunk.value, { stream: true }); } raw += decoder.decode(); }
        finally { reader.releaseLock(); }
      }
      let parsed: unknown; try { parsed = JSON.parse(raw); } catch { throw new Failure(response.status >= 300 ? response.status : 0); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Failure(0);
      return { body: parsed as Json, status: response.status };
    } catch (error) { if (error instanceof Failure) throw error; throw new Failure(0); }
  }
  private read(file: string): unknown { try { return JSON.parse(readFileSync(join(this.dir, file), 'utf8')); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw new DomainError('internal_error', m.srv_githost_storage_failed()); } }
  private write(file: string, value: unknown): void {
    let temporary: string | undefined;
    try { mkdirSync(this.dir, { recursive: true, mode: 0o700 }); chmodSync(this.dir, 0o700); temporary = join(this.dir, `${file}.${randomUUID()}.tmp`); writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' }); renameSync(temporary, join(this.dir, file)); }
    catch { throw new DomainError('internal_error', m.srv_githost_storage_failed()); }
    finally { if (temporary) rmSync(temporary, { force: true }); }
  }
}
