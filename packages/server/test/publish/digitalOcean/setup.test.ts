import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateToken, rotateOwnerToken } from '../../../src/auth.ts';
import { createHttpServer } from '../../../src/http.ts';
import type { Runtime } from '../../../src/runtime.ts';
import { defaultDoPolicy, doSettings } from '../../../src/publish/digitalOcean/permissions.ts';
import type { DigitalOceanSetup } from '../../../src/publish/digitalOcean/setup.ts';
import type { DoApi, DoGrant, DoImageBuilder, DoOAuthService, DoSelection, DoSetupView } from '../../../src/publish/digitalOcean/types.ts';
import type { ProjectAnalysis } from '../../../src/publish/analysis/types.ts';
import type { Json } from '../../../src/publish/types.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../../helpers.ts';

let dir: string, rt: Runtime, server: Server, base: string, owner: string, targetId: string;
let price: number, docker: boolean, accountId: string, badToken: boolean, failedLogin: boolean;
let enable: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
let oauth: DoOAuthService, callback: (id: string, grant: DoGrant) => Promise<void>, loginNo: number;
let calls: string[];
let duringQuote: (() => void) | null;
const field = <T>(value: T | null) => ({ value, source: 'detected' as const, certainty: 'sure' as const, evidence: [] });
const selection: DoSelection = { appName: 'orqestria-site', region: 'fra', instanceSize: 'apps-s-1vcpu-0.5gb', registryName: 'orqestria-site', registryRegion: 'fra1', registryTier: 'starter', createRegistry: true, database: { mode: 'none' } };
function analysis(): ProjectAnalysis { return { commitSha: 'a'.repeat(40), runtime: field('static'), runtimeVersion: field(null), framework: field(null), packageManager: field(null), root: field('.'), packages: [], build: field(null), start: field(null), port: field(null), outputDir: field('.'), needsServerProcess: field(false), workers: field([]), cron: field([]), persistentFiles: field([]), database: field(null), websockets: field(false), envNames: [], healthPath: field('/'), existingConfig: [] }; }
beforeEach(async () => {
  dir = scratchDir(); price = 5; docker = true; accountId = 'team-one'; badToken = false; failedLogin = false; loginNo = 0; calls = []; duringQuote = null;
  const api: DoApi = { async request<T>(_token: string, method: string, path: string): Promise<T> {
    calls.push(`${method} ${path}`);
    if (badToken) throw new Error('Rejected fixture credential');
    if (path === '/v2/apps/propose') duringQuote?.();
    const values: Record<string, unknown> = {
      '/v2/account': { account: { uuid: 'user-one', status: 'active', email: 'owner@example.com', team: { uuid: accountId, name: 'My team' } } },
      '/v2/apps/regions': { regions: [{ slug: 'fra', label: 'Frankfurt' }, { slug: 'closed', disabled: true }] },
      '/v2/apps/tiers/instance_sizes': { instance_sizes: [{ slug: selection.instanceSize, usd_per_month: '5', memory_bytes: 512 * 1024 * 1024 }] },
      '/v2/registries': { registries: [] }, '/v2/registries/options': { options: { available_regions: ['fra1'], subscription_tiers: [{ slug: 'starter', monthly_price_in_cents: 0, eligible: true }] } },
      '/v2/apps/propose': { app_cost: price, app_name_available: true },
      '/v2/databases': { databases: [{ id: 'db-one', name: 'my-database', engine: 'pg', status: 'online', region: 'fra1', connection: { password: 'never-expose-db-password' } }] },
    };
    if (!Object.hasOwn(values, path) || method !== (path === '/v2/apps/propose' ? 'POST' : 'GET')) throw new Error(`Unexpected fixture effect: ${method} ${path}`);
    return values[path] as T;
  } };
  oauth = { start: vi.fn(async (_id, onGrant) => { if (failedLogin) throw new Error('DCR unavailable'); callback = onGrant; loginNo++; return { id: `login-${loginNo}`, url: 'https://cloud.digitalocean.com/v1/oauth/authorize?fixture=1', expiresAt: new Date(Date.now() + 300000).toISOString() }; }),
    refresh: vi.fn(async () => ({ accessToken: 'renewed-secret', refreshToken: 'renewed-refresh', expiresAt: new Date(Date.now() + 3600000).toISOString() })), cancel: vi.fn(), close: vi.fn() };
  const images: DoImageBuilder = { available: async () => docker, build: async () => { throw new Error('Setup cannot build'); }, push: async () => { throw new Error('Setup cannot push'); } };
  let managed = false;
  enable = vi.fn(async () => { if (managed) return false; managed = true; writeFileSync(join(rt.config.home, '.managed-ssh-isolation'), '1\n'); rotateOwnerToken(rt.config.tokenPath); return true; });
  rt = makeRuntime(dir, {}, { publishDoApi: api, publishDoOAuth: oauth, publishDoImages: images, enableManagedSsh: enable });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 'owner');
  const saved = rt.publish.store.saveAnalysis({ projectId: project.id, commitSha: 'a'.repeat(40), state: 'done', result: analysis() as unknown as Json });
  const target = rt.publish.store.createTarget({ projectId: project.id, environment: 'test', provider: 'do_app' }); targetId = target.id;
  rt.publish.store.updateTarget(target.id, { analysisId: saved.id });
  owner = loadOrCreateToken(rt.config.tokenPath);
  const ui = join(dir, 'ui'); mkdirSync(join(ui, 'app'), { recursive: true }); writeFileSync(join(ui, 'app', 'index.html'), '<meta content="%ORQESTRIA_TOKEN%">');
  server = createHttpServer(rt, { token: owner, uiDir: ui }); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => { server?.closeAllConnections(); if (server) await new Promise<void>(resolve => server.close(() => resolve())); if (rt) { await rt.publish.idle(); rt.close(); } if (dir) cleanup(dir); });
const action = (body: unknown) => fetch(`${base}/api/publish/targets/${targetId}/digitalocean/actions`, { method: 'POST', headers: { Authorization: `Bearer ${owner}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'never-persist-this-credential' }, body: JSON.stringify(body) });
async function connect() { const response = await action({ action: 'credential', token: 'private-digitalocean-token' }); expect(response.status).toBe(200); owner = readFileSync(rt.config.tokenPath, 'utf8').trim(); return await response.json() as DoSetupView; }
const view = () => rt.publish.digitalOceanSetup(targetId);
const setup = () => (rt.publish as unknown as { digitalOcean: DigitalOceanSetup }).digitalOcean;

describe('DigitalOcean owner wizard integration', () => {
  it('applies an owner-reviewed proposal when its approved target stays unchanged', async () => {
    await connect(); const projectId = rt.publish.store.target(targetId)!.projectId;
    const request = rt.publish.setupRequests.propose(projectId, 'agent-one', { type: 'conversation', id: 'conversation-one' }, { provider: 'do_app', environment: 'test', settings: selection });
    const applied = await rt.publish.setupRequests.apply(projectId, request.id, request.requestHash, 'user');
    expect(applied.status).toBe('applied'); expect(applied.targetId).toBe(targetId);
    const settings = doSettings(rt.publish.store.target(targetId)!);
    expect(settings.selection).toEqual(selection); expect(settings.quote?.totalMonthlyUsd).toBe(5);
    expect(settings.ready).toBe(false); expect(settings.policyConfirmed).toBe(false);
    expect(calls.every(call => call.startsWith('GET ') || call === 'POST /v2/apps/propose')).toBe(true);
  });
  it('refuses a stale owner-reviewed proposal when target values change while the quote is awaited', async () => {
    await connect(); const projectId = rt.publish.store.target(targetId)!.projectId;
    const request = rt.publish.setupRequests.propose(projectId, 'agent-one', { type: 'conversation', id: 'conversation-one' }, { provider: 'do_app', environment: 'test', settings: selection });
    duringQuote = () => { rt.publish.store.updateTarget(targetId, { secretRefs: { APP_KEY: 'owner-replaced-reference' } }); };
    const applied = await rt.publish.setupRequests.apply(projectId, request.id, request.requestHash, 'user');
    expect(applied.status).toBe('needs_attention'); expect(applied.continueUrl).toBe('#/publish/setup/test');
    expect(doSettings(rt.publish.store.target(targetId)!).selection).toBeUndefined();
    expect(rt.publish.store.target(targetId)!.secretRefs).toEqual({ APP_KEY: 'owner-replaced-reference' });
    const quoted = calls.filter(call => call === 'POST /v2/apps/propose').length;
    expect((await rt.publish.setupRequests.apply(projectId, request.id, request.requestHash, 'user')).status).toBe('needs_attention');
    expect(calls.filter(call => call === 'POST /v2/apps/propose')).toHaveLength(quoted);
  });
  it('connects, quotes, chooses permissions, and resumes with public metadata only', async () => {
    const connected = await connect(); expect(connected.stage).toBe('resources'); expect(connected.ownerSessionPath).toMatch(/^\/owner-session\?ticket=/);
    expect(connected.options.regions).toEqual([{ slug: 'fra', name: 'Frankfurt' }]);
    expect((await action({ action: 'configure', selection })).status).toBe(200); expect((await view()).stage).toBe('permissions');
    expect((await view()).quote?.totalMonthlyUsd).toBe(5);
    expect((await action({ action: 'policy', policy: { ...defaultDoPolicy(), publish: 'allow', databaseChanges: 'deny' } })).status).toBe(200);
    expect((await view()).stage).toBe('ready');
    const text = JSON.stringify([await view(), rt.publish.store.target(targetId), rt.events.readAfter({ after: 0, limit: 1000 })]);
    expect(text).not.toContain('private-digitalocean-token'); expect(calls.every(call => call.startsWith('GET ') || call === 'POST /v2/apps/propose')).toBe(true);
    expect((await action({ action: 'delete', id: 'other-app' })).status).toBe(400);
  });
  it('preserves owner access when credential validation or browser registration fails before isolation', async () => {
    badToken = true; expect((await action({ action: 'credential', token: 'invalid' })).status).toBeGreaterThanOrEqual(400);
    expect(enable).not.toHaveBeenCalled(); expect(readFileSync(rt.config.tokenPath, 'utf8').trim()).toBe(owner);
    badToken = false; failedLogin = true; expect((await action({ action: 'oauth_start' })).status).toBeGreaterThanOrEqual(400); expect(enable).not.toHaveBeenCalled();
  });
  it('opens browser OAuth with owner-session recovery, then fences late callbacks after disconnect', async () => {
    const old = owner, response = await action({ action: 'oauth_start' }); expect(response.status).toBe(200);
    const started = await response.json() as DoSetupView; owner = readFileSync(rt.config.tokenPath, 'utf8').trim();
    expect(started.login?.id).toBe('login-1'); expect(started.pendingLogin?.id).toBe('login-1'); expect(started.ownerSessionPath).toBeTruthy();
    expect((await fetch(`${base}/api/projects`, { headers: { Authorization: `Bearer ${old}` } })).status).toBe(401);
    expect(await (await fetch(base + started.ownerSessionPath!)).text()).toContain(owner);
    await callback('login-1', { accessToken: 'oauth-private', refreshToken: 'refresh-private' });
    expect((await view()).account?.id).toBe('team-one'); expect((await view()).pendingLogin).toBeUndefined();
    await action({ action: 'oauth_start' }); const late = callback; await action({ action: 'disconnect' });
    await expect(late('login-2', { accessToken: 'late-secret' })).rejects.toBeDefined(); expect((await view()).stage).toBe('account');
  });
  it('refreshes a single-use OAuth token once across concurrent requests without invalidating authority', async () => {
    await action({ action: 'oauth_start' }); owner = readFileSync(rt.config.tokenPath, 'utf8').trim();
    await callback('login-1', { accessToken: 'expired-secret', refreshToken: 'once-only', expiresAt: new Date(Date.now() - 1000).toISOString() });
    const target = rt.publish.store.target(targetId)!, before = doSettings(target).auth!;
    expect(await Promise.all([setup().token(target), setup().token(target)])).toEqual(['renewed-secret', 'renewed-secret']);
    expect(oauth.refresh).toHaveBeenCalledTimes(1); const after = doSettings(rt.publish.store.target(targetId)!).auth!;
    expect(after.grantId).toBe(before.grantId); expect(after.ref).not.toBe(before.ref); expect(rt.secrets.get(before.ref)).toBeNull();
  });
  it('durably burns a refresh token before an unknown refresh result and never retries it', async () => {
    await action({ action: 'oauth_start' }); owner = readFileSync(rt.config.tokenPath, 'utf8').trim();
    await callback('login-1', { accessToken: 'expired-secret', refreshToken: 'once-only', expiresAt: new Date(Date.now() - 1000).toISOString() });
    vi.mocked(oauth.refresh).mockRejectedValue(new Error('Response lost'));
    const target = rt.publish.store.target(targetId)!; await expect(setup().token(target)).rejects.toThrow(); await expect(setup().token(target)).rejects.toThrow();
    expect(oauth.refresh).toHaveBeenCalledTimes(1); const saved = doSettings(rt.publish.store.target(targetId)!); expect(rt.secrets.get(saved.auth!.ref)).not.toContain('once-only');
  });
  it('requires Docker and a reviewed current quote before allowing finish', async () => {
    docker = false; await connect(); expect((await action({ action: 'configure', selection })).status).toBe(400);
    docker = true; await action({ action: 'check' }); expect((await action({ action: 'configure', selection })).status).toBe(200);
    price = 9; expect((await action({ action: 'policy', policy: defaultDoPolicy() })).status).toBe(409); expect((await view()).quote?.totalMonthlyUsd).toBe(9); expect((await view()).stage).toBe('permissions');
    expect((await action({ action: 'policy', policy: defaultDoPolicy() })).status).toBe(200);
  });
  it('can reconnect its original account after disconnect without losing app ownership', async () => {
    await connect(); rt.publish.store.updateTarget(targetId, { remoteResourceId: 'owned-app' });
    expect((await action({ action: 'disconnect' })).status).toBe(200); expect((await view()).account).toBeNull();
    expect((await action({ action: 'credential', token: 'replacement-token' })).status).toBe(200);
    expect((await view()).account?.id).toBe('team-one'); expect(rt.publish.store.target(targetId)?.remoteResourceId).toBe('owned-app');
  });
  it('refuses fabricated regions and any account swap once an owned app exists', async () => {
    await connect(); expect((await action({ action: 'configure', selection: { ...selection, region: 'closed' } })).status).toBe(400);
    rt.publish.store.updateTarget(targetId, { remoteResourceId: 'owned-app' }); accountId = 'another-team';
    expect((await action({ action: 'credential', token: 'another-token' })).status).toBe(409); expect((await view()).account?.id).toBe('team-one');
  });
});
