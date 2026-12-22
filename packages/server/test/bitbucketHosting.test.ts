import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitHosting } from '../src/gitHosting.ts';

const workspaceId = '{11111111-1111-4111-8111-111111111111}';
const userId = '{22222222-2222-4222-8222-222222222222}';
const repoUuid = '{33333333-3333-4333-8333-333333333333}';
const repoId = `${workspaceId}/${repoUuid}`;
const broker = 'https://accounts.example.test/api/desktop/bitbucket';
const token = 'private-api-token';
const identity = { uuid: userId, nickname: 'Alice Example', display_name: 'Alice Example' };
const workspace = { uuid: workspaceId, slug: 'alice-team', name: 'Alice team' };
const repo = { uuid: repoUuid, workspace, slug: 'demo', name: 'demo', full_name: 'alice-team/demo', is_private: true, scm: 'git', mainbranch: null, links: { clone: [{ name: 'https', href: 'https://alice@bitbucket.org/alice-team/demo.git' }] } };
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const hosts: GitHosting[] = [];
const dirs: string[] = [];
function setup(extra?: (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined) {
  const dataDir = mkdtempSync(join(tmpdir(), 'orq-bb-test-')); dirs.push(dataDir);
  const request = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const overridden = await extra?.(url, init); if (overridden) return overridden;
    if (url.href === `${broker}/status`) return response({ configured: true });
    if (url.pathname === '/2.0/user') return response(identity);
    if (url.pathname === '/2.0/user/workspaces') return response({ values: [{ workspace }], next: 'https://attacker.test/next?page=2' });
    if (decodeURIComponent(url.pathname) === `/2.0/user/workspaces/${workspaceId}/permission`) return response({ workspace, user: identity, permission: 'owner' });
    if (decodeURIComponent(url.pathname) === `/2.0/workspaces/${workspaceId}`) return response(workspace);
    if (decodeURIComponent(url.pathname) === `/2.0/user/workspaces/${workspaceId}/permissions/repositories`) return response({ values: [{ permission: 'write', user: identity, repository: repo }] });
    if (decodeURIComponent(url.pathname) === `/2.0/repositories/${workspaceId}`) return response({ values: [repo] });
    if (decodeURIComponent(url.pathname) === `/2.0/repositories/${workspaceId}/${repoUuid}`) return response(repo);
    throw new Error(`Unexpected test URL ${url.origin}${url.pathname}`);
  });
  const host = new GitHosting({ dataDir, fetch: request as typeof fetch, bitbucketBrokerBase: broker }); hosts.push(host);
  return { host, dataDir, request };
}
afterEach(() => { for (const h of hosts.splice(0)) h.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); vi.useRealTimers(); });

describe('Bitbucket hosting', () => {
  it('keeps API tokens available while browser broker is unconfigured', async () => {
    const { host } = setup((url) => url.href === `${broker}/status` ? response({ configured: false }) : undefined);
    expect((await host.providers()).find((p) => p.provider === 'bitbucket')).toMatchObject({ configured: false, authMethods: ['browser', 'token'], account: null });
    await expect(host.bitbucketToken(token)).resolves.toEqual({ login: 'Alice Example', authMethod: 'token', tokenPurpose: 'existing' });
  });

  it('validates tokens only at Bitbucket and keeps secrets out of account metadata and replies', async () => {
    const { host, request, dataDir } = setup();
    expect(await host.bitbucketToken(token)).toEqual({ login: 'Alice Example', authMethod: 'token', tokenPurpose: 'existing' });
    const apiCalls = request.mock.calls.filter(([input]) => new URL(String(input)).host === 'api.bitbucket.org');
    expect(apiCalls.length).toBeGreaterThan(0);
    expect(apiCalls.every(([, init]) => (init?.headers as Record<string, string>).Authorization === `Bearer ${token}`)).toBe(true);
    expect(request.mock.calls.some(([input, init]) => new URL(String(input)).host === 'accounts.example.test' && String(init?.body).includes(token))).toBe(false);
    expect(readFileSync(join(dataDir, 'git-hosting', 'bitbucket-account.json'), 'utf8')).not.toContain(token);
    expect(JSON.stringify(await host.providers())).not.toContain(token);
  });

  it('uses current workspace endpoints, bounded pagination and stable repository identities', async () => {
    const { host, request } = setup(); await host.bitbucketToken(token);
    expect(await host.workspaces()).toEqual({ workspaces: [{ id: workspaceId, slug: 'alice-team', name: 'Alice team' }], nextPage: 2 });
    const repos = await host.repositories('bitbucket', 'demo', 1, workspaceId);
    expect(repos.repositories[0]).toMatchObject({ id: repoId, provider: 'bitbucket', url: 'https://bitbucket.org/alice-team/demo.git', private: true });
    const listRequest = request.mock.calls.find(([input]) => decodeURIComponent(new URL(String(input)).pathname) === `/2.0/repositories/${workspaceId}`);
    expect(listRequest).toBeDefined();
    expect(new URL(String(listRequest![0])).searchParams.get('role')).toBe('contributor');
    expect(await host.repository('bitbucket', repoId)).toMatchObject({ id: repoId });
    expect(request.mock.calls.every(([input]) => !String(input).includes('attacker.test') && !String(input).includes('/user/permissions/'))).toBe(true);
  });

  it('rejects read-only permissions and a switched provider identity before upload', async () => {
    let readOnly = false; let switched = false;
    const { host } = setup((url) => {
      if (switched && url.pathname === '/2.0/user') return response({ ...identity, uuid: '{44444444-4444-4444-8444-444444444444}' });
      if (readOnly && url.pathname.endsWith('/permissions/repositories')) return response({ values: [{ permission: 'read', user: identity, repository: repo }] });
    });
    await host.bitbucketToken(token); readOnly = true;
    await expect(host.repository('bitbucket', repoId)).rejects.toMatchObject({ code: 'forbidden' });
    readOnly = false; switched = true;
    await expect(host.repository('bitbucket', repoId)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('rejects forged canonical repository URLs and IDs', async () => {
    const { host } = setup((url) => decodeURIComponent(url.pathname) === `/2.0/repositories/${workspaceId}/${repoUuid}` ? response({ ...repo, full_name: 'elsewhere/demo' }) : undefined);
    await host.bitbucketToken(token);
    await expect(host.repository('bitbucket', repoId)).rejects.toMatchObject({ code: 'validation_error' });
    await expect(host.repository('bitbucket', '12')).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('creates only a private repository in the selected workspace and reconciles an uncertain write once', async () => {
    let posts = 0; let lookups = 0;
    const { host } = setup((url, init) => {
      if (decodeURIComponent(url.pathname) === `/2.0/repositories/${workspaceId}/demo`) {
        if (init?.method === 'POST') { posts++; expect(JSON.parse(String(init.body))).toEqual({ scm: 'git', name: 'demo', is_private: true }); throw new Error('uncertain create'); }
        return ++lookups === 1 ? response({}, 404) : response(repo);
      }
    });
    await host.bitbucketToken(token);
    expect(await host.createRepository('bitbucket', 'demo', workspaceId)).toMatchObject({ id: repoId });
    expect(posts).toBe(1);
  });

  it('persists uncertain creates across restart without replaying the write', async () => {
    let posts = 0;
    const { host, request, dataDir } = setup((url, init) => {
      if (decodeURIComponent(url.pathname) === `/2.0/repositories/${workspaceId}/demo`) { if (init?.method === 'POST') { posts++; throw new Error('unknown'); } return response({}, 404); }
    });
    await host.bitbucketToken(token);
    await expect(host.createRepository('bitbucket', 'demo', workspaceId)).rejects.toMatchObject({ code: 'conflict' });
    const restarted = new GitHosting({ dataDir, fetch: request as typeof fetch, bitbucketBrokerBase: broker }); hosts.push(restarted);
    await expect(restarted.createRepository('bitbucket', 'demo', workspaceId)).rejects.toMatchObject({ code: 'conflict' });
    expect(posts).toBe(1);
  });

  it('binds browser proof to the session and stores only opaque broker refresh credentials', async () => {
    vi.useFakeTimers(); let challenge = ''; let verifier = '';
    const { host, request, dataDir } = setup((url, init) => {
      if (url.href === `${broker}/sessions`) { const body = JSON.parse(String(init?.body)); challenge = body.challenge; expect(body.locale).toBe('hu'); return response({ id: 'session-123', authorizationUrl: 'https://bitbucket.org/site/oauth2/authorize?client_id=test&response_type=code&state=opaque', expiresAt: Date.now() + 600000 }); }
      if (url.href === `${broker}/sessions/session-123/poll`) { verifier = JSON.parse(String(init?.body)).verifier; return response({ status: 'authorized', credentials: { accessToken: 'browser-access-token', expiresIn: 3600, connectionId: 'connection-123', connectionSecret: 'opaque-broker-secret' } }); }
    });
    const session = await host.start('bitbucket', 'hu');
    expect(session).toMatchObject({ flow: 'browser', provider: 'bitbucket', status: 'pending' });
    expect(session.userCode).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2000);
    expect(host.session(session.id).status).toBe('authorized');
    expect(createHash('sha256').update(verifier).digest('hex')).toBe(challenge);
    expect(verifier).toMatch(/^[a-f0-9]{64}$/);
    const metadata = readFileSync(join(dataDir, 'git-hosting', 'bitbucket-account.json'), 'utf8');
    expect(metadata).not.toContain('opaque-broker-secret');
    expect(metadata).not.toContain('browser-access-token');
    expect(request.mock.calls.some(([, init]) => String(init?.body).includes('refresh_token'))).toBe(false);
  });

  it('cancels browser authorization and discards a late handoff', async () => {
    vi.useFakeTimers(); let release!: (r: Response) => void;
    const { host, request } = setup((url) => {
      if (url.href === `${broker}/sessions`) return response({ id: 'session-cancel', authorizationUrl: 'https://bitbucket.org/site/oauth2/authorize?client_id=test&response_type=code', expiresAt: Date.now() + 600000 });
      if (url.pathname.endsWith('/poll')) return new Promise<Response>((resolve) => { release = resolve; });
      if (url.pathname.endsWith('/cancel')) return response({ cancelled: true });
    });
    const session = await host.start('bitbucket'); await vi.advanceTimersByTimeAsync(2000);
    host.cancel(session.id);
    release(response({ status: 'authorized', credentials: { accessToken: 'late-token', expiresIn: 3600, connectionId: 'connection-late', connectionSecret: 'late-secret' } }));
    await vi.advanceTimersByTimeAsync(1);
    expect(host.session(session.id).status).toBe('cancelled');
    expect(request.mock.calls.some(([url]) => String(url).endsWith('/cancel'))).toBe(true);
    expect((await host.providers()).find((p) => p.provider === 'bitbucket')?.account).toBeNull();
  });

  it('recovers a browser handoff after a transient broker session lock collision', async () => {
    vi.useFakeTimers(); let polls = 0;
    const { host, request } = setup((url) => {
      if (url.href === `${broker}/sessions`) return response({ id: 'session-busy', authorizationUrl: 'https://bitbucket.org/site/oauth2/authorize?client_id=test&response_type=code', expiresAt: Date.now() + 600000 });
      if (url.pathname.endsWith('/poll')) return ++polls === 1 ? response({ error: 'oauth_busy' }, 409) : response({ status: 'authorized', credentials: { accessToken: 'browser-token', expiresIn: 3600, connectionId: 'busy-connection', connectionSecret: 'broker-secret' } });
    });
    const session = await host.start('bitbucket'); await vi.advanceTimersByTimeAsync(2000);
    expect(host.session(session.id).status).toBe('pending');
    await vi.advanceTimersByTimeAsync(4000);
    expect(host.session(session.id).status).toBe('authorized');
    expect(polls).toBe(2);
    expect(request.mock.calls.filter(([url]) => String(url) === `${broker}/sessions`)).toHaveLength(1);
  });

  it('bounds repeated broker session lock retries', async () => {
    vi.useFakeTimers(); let polls = 0;
    const { host } = setup((url) => {
      if (url.href === `${broker}/sessions`) return response({ id: 'session-always-busy', authorizationUrl: 'https://bitbucket.org/site/oauth2/authorize?client_id=test&response_type=code', expiresAt: Date.now() + 600000 });
      if (url.pathname.endsWith('/poll')) { polls++; return response({ error: 'oauth_busy' }, 409); }
    });
    const session = await host.start('bitbucket'); await vi.advanceTimersByTimeAsync(20000);
    expect(host.session(session.id).status).toBe('failed');
    expect(polls).toBe(3);
  });

  it.each([{ status: 409, error: 'oauth_reauthorize' }, { status: 403, error: 'oauth_busy' }])('does not retry terminal broker poll errors ($status $error)', async ({ status, error }) => {
    vi.useFakeTimers(); let polls = 0;
    const { host } = setup((url) => {
      if (url.href === `${broker}/sessions`) return response({ id: 'session-terminal', authorizationUrl: 'https://bitbucket.org/site/oauth2/authorize?client_id=test&response_type=code', expiresAt: Date.now() + 600000 });
      if (url.pathname.endsWith('/poll')) { polls++; return response({ error }, status); }
    });
    const session = await host.start('bitbucket'); await vi.advanceTimersByTimeAsync(20000);
    expect(host.session(session.id).status).toBe('failed');
    expect(polls).toBe(1);
  });

  it('marks uncertain broker refresh as requiring authorization and never repeats it after restart', async () => {
    vi.useFakeTimers(); let refreshes = 0;
    const { host, request, dataDir } = setup((url) => {
      if (url.href === `${broker}/sessions`) return response({ id: 'session-refresh', authorizationUrl: 'https://bitbucket.org/site/oauth2/authorize?client_id=test&response_type=code', expiresAt: Date.now() + 600000 });
      if (url.pathname.endsWith('/poll')) return response({ status: 'authorized', credentials: { accessToken: 'short-token', expiresIn: 65, connectionId: 'connection-refresh', connectionSecret: 'refresh-secret' } });
      if (url.pathname.endsWith('/refresh')) { refreshes++; throw new Error('provider outcome unknown'); }
    });
    await host.start('bitbucket'); await vi.advanceTimersByTimeAsync(8000);
    await expect(host.workspaces()).rejects.toMatchObject({ code: 'git_error' });
    const restarted = new GitHosting({ dataDir, fetch: request as typeof fetch, bitbucketBrokerBase: broker }); hosts.push(restarted);
    await expect(restarted.workspaces()).rejects.toMatchObject({ code: 'unauthorized' });
    expect(refreshes).toBe(1);
  });

  it('uses the API token Git username without exposing tokens to command arguments', async () => {
    const { host } = setup(); await host.bitbucketToken(token);
    await host.withCredentials('bitbucket', 'https://bitbucket.org/alice-team/demo.git', async (options) => {
      expect(options.config).toContainEqual(['credential.username', 'x-bitbucket-api-token-auth']);
      expect(JSON.stringify(options)).not.toContain(token);
      return true;
    });
  });

  it('rejects unsafe broker overrides and secret-bearing provider error details', async () => {
    expect(() => new GitHosting({ dataDir: dirs[0] ?? tmpdir(), bitbucketBrokerBase: 'http://attacker.test' })).toThrow();
    const { host, dataDir } = setup((url) => url.pathname === '/2.0/user' ? response({ message: token }, 401) : undefined);
    await expect(host.bitbucketToken(token)).rejects.toMatchObject({ code: 'unauthorized' });
    expect(readdirSync(dataDir)).not.toContain('bitbucket-account.json');
  });
  it('does not overwrite token sign-in when an older browser start returns late', async () => {
    let release!: (r: Response) => void;
    const { host } = setup((url) => {
      if (url.href === `${broker}/sessions`) return new Promise<Response>((resolve) => { release = resolve; });
      if (url.pathname.endsWith('/cancel')) return response({ cancelled: true });
    });
    const browser = host.start('bitbucket');
    while (!release) await new Promise((resolve) => setTimeout(resolve, 0));
    await host.bitbucketToken(token, 'create');
    const assertion = expect(browser).rejects.toMatchObject({ code: 'conflict' });
    release(response({ id: 'late-session', authorizationUrl: 'https://bitbucket.org/site/oauth2/authorize?client_id=test&response_type=code', expiresAt: Date.now() + 600000 }));
    await assertion;
    expect((await host.providers()).find((p) => p.provider === 'bitbucket')?.account).toMatchObject({ authMethod: 'token', tokenPurpose: 'create' });
  });

  it('keeps a newer token connection when an older broker refresh completes', async () => {
    vi.useFakeTimers(); let release!: (r: Response) => void;
    const { host } = setup((url) => {
      if (url.href === `${broker}/sessions`) return response({ id: 'refresh-race', authorizationUrl: 'https://bitbucket.org/site/oauth2/authorize?client_id=test&response_type=code', expiresAt: Date.now() + 600000 });
      if (url.pathname.endsWith('/poll')) return response({ status: 'authorized', credentials: { accessToken: 'short-token', expiresIn: 65, connectionId: 'connection-race', connectionSecret: 'race-secret' } });
      if (url.pathname.endsWith('/refresh')) return new Promise<Response>((resolve) => { release = resolve; });
    });
    await host.start('bitbucket'); await vi.advanceTimersByTimeAsync(8000);
    const reading = host.workspaces(); await vi.advanceTimersByTimeAsync(0);
    await host.bitbucketToken(token);
    release(response({ accessToken: 'old-connection-refreshed-token', expiresIn: 3600 }));
    await expect(reading).resolves.toMatchObject({ workspaces: [{ id: workspaceId }] });
    expect((await host.providers()).find((p) => p.provider === 'bitbucket')?.account?.authMethod).toBe('token');
  });

  it('does not accept an existing private repository when permission is read-only', async () => {
    const { host } = setup((url) => {
      if (decodeURIComponent(url.pathname) === `/2.0/repositories/${workspaceId}/demo`) return response(repo);
      if (url.pathname.endsWith('/permissions/repositories')) return response({ values: [{ permission: 'read', user: identity, repository: repo }] });
    });
    await host.bitbucketToken(token);
    await expect(host.createRepository('bitbucket', 'demo', workspaceId)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('refreshes browser access once for concurrent callers and preserves the opaque capability', async () => {
    vi.useFakeTimers(); let refreshes = 0;
    const { host, request } = setup((url, init) => {
      if (url.href === `${broker}/sessions`) return response({ id: 'session-success', authorizationUrl: 'https://bitbucket.org/site/oauth2/authorize?client_id=test&response_type=code', expiresAt: Date.now() + 600000 });
      if (url.pathname.endsWith('/poll')) return response({ status: 'authorized', credentials: { accessToken: 'short-token', expiresIn: 65, connectionId: 'connection-success', connectionSecret: 'broker-capability-secret' } });
      if (url.pathname.endsWith('/refresh')) { refreshes++; expect(JSON.parse(String(init?.body))).toEqual({ secret: 'broker-capability-secret' }); return response({ accessToken: 'fresh-browser-token', expiresIn: 3600 }); }
    });
    await host.start('bitbucket'); await vi.advanceTimersByTimeAsync(8000);
    const beforeRefreshBinding = host.credentialBinding('bitbucket');
    await Promise.all([host.workspaces(), host.workspaces()]);
    expect(host.credentialBinding('bitbucket')).toBe(beforeRefreshBinding);
    expect(refreshes).toBe(1);
    const workspaces = request.mock.calls.filter(([input]) => new URL(String(input)).pathname === '/2.0/user/workspaces');
    expect(workspaces.every(([, init]) => (init?.headers as Record<string, string>).Authorization === 'Bearer fresh-browser-token')).toBe(true);
    await host.withCredentials('bitbucket', 'https://bitbucket.org/alice-team/demo.git', async (options) => {
      expect(options.config).toContainEqual(['credential.username', 'x-token-auth']);
      expect(JSON.stringify(options)).not.toMatch(/fresh-browser-token|broker-capability-secret/);
      return true;
    });
  });

  it('binds Git credentials to the reviewed account authorization, including a refresh/login race', async () => {
    vi.useFakeTimers(); let release!: (r: Response) => void;
    const { host } = setup((url) => {
      if (url.href === `${broker}/sessions`) return response({ id: 'bound-session', authorizationUrl: 'https://bitbucket.org/site/oauth2/authorize?client_id=test&response_type=code', expiresAt: Date.now() + 600000 });
      if (url.pathname.endsWith('/poll')) return response({ status: 'authorized', credentials: { accessToken: 'short-token', expiresIn: 65, connectionId: 'bound-connection', connectionSecret: 'bound-secret' } });
      if (url.pathname.endsWith('/refresh')) return new Promise<Response>((resolve) => { release = resolve; });
    });
    await host.start('bitbucket'); await vi.advanceTimersByTimeAsync(2000);
    const binding = host.credentialBinding('bitbucket');
    await vi.advanceTimersByTimeAsync(6000);
    const run = vi.fn(async () => true);
    const operation = host.withCredentials('bitbucket', 'https://bitbucket.org/alice-team/demo.git', run, binding);
    const rejection = expect(operation).rejects.toMatchObject({ code: 'conflict' });
    await vi.advanceTimersByTimeAsync(0);
    await host.bitbucketToken(token);
    release(response({ accessToken: 'old-refreshed-token', expiresIn: 3600 }));
    await rejection;
    expect(run).not.toHaveBeenCalled();
    await expect(host.withCredentials('bitbucket', 'https://bitbucket.org/alice-team/demo.git', run, binding)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('tolerates bounded server clock skew while retaining a ten-minute local browser deadline', async () => {
    vi.useFakeTimers();
    const { host } = setup((url) => {
      if (url.href === `${broker}/sessions`) return response({ id: 'skew-session', authorizationUrl: 'https://bitbucket.org/site/oauth2/authorize?client_id=test&response_type=code', expiresAt: Date.now() + 630000 });
      if (url.pathname.endsWith('/poll')) return response({ status: 'pending' });
    });
    const startTime = Date.now();
    const session = await host.start('bitbucket');
    expect(session.expiresAt).toBe(startTime + 600000);
    await vi.advanceTimersByTimeAsync(600000);
    expect(host.session(session.id).status).toBe('expired');
  });

});
