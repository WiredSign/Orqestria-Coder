import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { GitHosting } from '../src/gitHosting.ts';
import { withConfig } from '../src/git.ts';
import type { GitOptions } from '../src/git.ts';

const hosts: GitHosting[] = [];
const directories: string[] = [];
const response = (body: unknown, status = 200, headers?: Record<string, string>) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const device = (provider = 'github', overrides = {}) => ({ device_code: 'private-device-code', user_code: 'ABCD-1234', verification_uri: provider === 'github' ? 'https://github.com/login/device' : 'https://gitlab.com/oauth/device', expires_in: 300, interval: 5, ...overrides });
const ghRepo = (overrides = {}) => ({ id: 12, name: 'demo', full_name: 'alice/demo', clone_url: 'https://github.com/alice/demo.git', private: true, default_branch: null, permissions: { push: true }, ...overrides });
const glRepo = (overrides = {}) => ({ id: 12, name: 'demo', path_with_namespace: 'alice/demo', http_url_to_repo: 'https://gitlab.com/alice/demo.git', visibility: 'private', default_branch: null, permissions: { project_access: { access_level: 40 }, group_access: null }, ...overrides });
function setup(fetch: typeof globalThis.fetch, clientIds = { github: 'test-public-client', gitlab: 'test-public-client' }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'orqestria-githost-test-'));
  directories.push(dataDir); // Own fixture contains credential files only, never a database.
  const deviceFetch = ((input: string | URL | Request, init?: RequestInit) => String(input).endsWith('/api/desktop/bitbucket/status') ? Promise.resolve(response({ configured: false })) : fetch(input, init)) as typeof globalThis.fetch;
  const host = new GitHosting({ dataDir, fetch: deviceFetch, clientIds });
  hosts.push(host);
  return { host, dataDir };
}
afterEach(() => { for (const host of hosts.splice(0)) host.close(); for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); vi.useRealTimers(); });

async function signedIn(provider: 'github' | 'gitlab' = 'github', rest?: (url: string, init?: RequestInit) => Promise<Response>, expires = 7200) {
  vi.useFakeTimers();
  const request = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/login/device/code') || url.endsWith('/oauth/authorize_device')) return response(device(provider));
    if ((url.endsWith('/login/oauth/access_token') || url.endsWith('/oauth/token')) && !String(init?.body).includes('refresh_token')) return response({ access_token: 'private-access-token', refresh_token: 'private-refresh-token', token_type: 'bearer', expires_in: expires });
    if (url.endsWith('/user')) return response(provider === 'github' ? { id: 7, login: 'alice' } : { id: 7, username: 'alice' });
    if (rest) return rest(url, init);
    throw new Error('Unexpected test request');
  });
  const value = setup(request as typeof fetch);
  const session = await value.host.start(provider);
  await vi.advanceTimersByTimeAsync(5000);
  expect(value.host.session(session.id).status).toBe('authorized');
  return { ...value, request, session };
}

describe('GitHosting', () => {
  it('exposes configuration availability without a client ID or secret in the result', async () => {
    const { host } = setup(vi.fn() as unknown as typeof fetch, { github: '', gitlab: 'public-configured-id' });
    expect(await host.providers()).toEqual([{ provider: 'github', configured: false, account: null }, { provider: 'gitlab', configured: true, account: null }, { provider: 'bitbucket', configured: false, authMethods: ['browser', 'token'], account: null }]);
    await expect(host.start('github')).rejects.toMatchObject({ code: 'conflict' });
  });

  it('verifies whoami before authorization and only persists protected secret references', async () => {
    const { host, dataDir, session, request } = await signedIn();
    const publicData = JSON.stringify([await host.providers(), host.session(session.id)]);
    expect(publicData).not.toMatch(/private-(?:access|refresh|device)/);
    expect(await host.providers()).toContainEqual({ provider: 'github', configured: true, account: { login: 'alice' } });
    const metadata = readFileSync(join(dataDir, 'git-hosting', 'accounts.json'), 'utf8');
    expect(metadata).not.toContain('private-access-token');
    expect(metadata).toContain('file:');
    expect(statSync(join(dataDir, 'git-hosting')).mode & 0o777).toBe(0o700);
    expect(statSync(join(dataDir, 'git-hosting', 'accounts.json')).mode & 0o777).toBe(0o600);
    for (const file of readdirSync(join(dataDir, 'git-hosting', 'secrets'))) expect(statSync(join(dataDir, 'git-hosting', 'secrets', file)).mode & 0o777).toBe(0o600);
    expect(request.mock.calls.every(([, init]) => init?.redirect === 'error')).toBe(true);
  });

  it('honors device slow_down, expiry and cancellation without saving a late token', async () => {
    vi.useFakeTimers();
    const request = vi.fn(async (input: string | URL | Request) => String(input).endsWith('/code') ? response(device('github', { expires_in: 17 })) : response({ error: 'slow_down' }));
    const { host } = setup(request as typeof fetch);
    const session = await host.start('github');
    await vi.advanceTimersByTimeAsync(5000);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(9999);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(2000);
    expect(host.session(session.id).status).toBe('expired');
    const second = await host.start('github');
    host.cancel(second.id);
    await vi.advanceTimersByTimeAsync(30000);
    expect(host.session(second.id).status).toBe('cancelled');
    expect(await host.providers()).toContainEqual({ provider: 'github', configured: true, account: null });
  });

  it('never trusts a provider error body or browser URL from another host', async () => {
    const { host } = setup(vi.fn(async () => response(device('github', { verification_uri: 'https://attacker.invalid/token' }))) as typeof fetch);
    await expect(host.start('github')).rejects.toMatchObject({ code: 'git_error' });
    const denied = setup(vi.fn(async () => response({ error: 'bad', error_description: 'private-access-token' }, 500)) as typeof fetch).host;
    await expect(denied.start('github')).rejects.not.toThrow('private-access-token');
  });

  it('lists only writable GitHub repositories and maps pagination without following links', async () => {
    const { host } = await signedIn('github', async () => response([ghRepo(), ghRepo({ id: 13, permissions: { push: false } }), ghRepo({ id: 14, archived: true })], 200, { link: '<https://attacker.invalid/?page=2>; rel="next"' }));
    expect(await host.repositories('github')).toEqual({ repositories: [{ id: '12', provider: 'github', name: 'demo', fullName: 'alice/demo', url: 'https://github.com/alice/demo.git', private: true, defaultBranch: null }], nextPage: 2 });
  });

  it('refreshes an expired GitLab credential once across concurrent requests and rotates its secret', async () => {
    let refreshes = 0;
    const { host, request } = await signedIn('gitlab', async (url, init) => {
      if (url.endsWith('/oauth/token')) { refreshes++; return response({ access_token: 'rotated-token', refresh_token: 'rotated-refresh', expires_in: 7200, token_type: 'bearer' }); }
      return response([glRepo()]);
    }, 65);
    await vi.advanceTimersByTimeAsync(6000);
    await Promise.all([host.repositories('gitlab'), host.repositories('gitlab')]);
    expect(refreshes).toBe(1);
    expect(request.mock.calls.filter(([url]) => String(url).includes('/projects?')).every(([, init]) => (init?.headers as Record<string, string>)?.Authorization === 'Bearer rotated-token')).toBe(true);
  });

  it('reconciles a timed-out private create by exact owner/name and never repeats the POST', async () => {
    let creates = 0; let lookups = 0;
    const { host } = await signedIn('github', async (url, init) => {
      if (init?.method === 'POST') { creates++; expect(JSON.parse(String(init.body))).toMatchObject({ name: 'demo', private: true, auto_init: false }); throw new Error('network timeout'); }
      if (url.endsWith('/repos/alice/demo')) { lookups++; return lookups === 1 ? response({}, 404) : response(ghRepo()); }
      throw new Error('Unexpected request');
    });
    expect((await host.createRepository('github', 'demo')).fullName).toBe('alice/demo');
    expect(creates).toBe(1);
    expect((await host.createRepository('github', 'demo')).fullName).toBe('alice/demo');
    expect(creates).toBe(1);
  });

  it('binds askpass to one exact HTTPS repository, disables helpers and removes temporary credentials', async () => {
    const { host } = await signedIn();
    let helper = '';
    await host.withCredentials('github', 'https://github.com/alice/demo.git', async (options) => {
      helper = options.env!.GIT_ASKPASS!;
      const serialized = JSON.stringify(options);
      expect(serialized).not.toContain('private-access-token');
      expect(options.config).toContainEqual(['credential.helper', '']);
      expect(options.config).toContainEqual(['credential.interactive', 'true']);
      expect(options.env!.GIT_TERMINAL_PROMPT).toBe('0');
      expect(options.config).toContainEqual(['http.followRedirects', 'false']);
      const env = { ...process.env, ...options.env };
      expect(execFileSync(helper, ["Username for 'https://github.com/alice/demo.git': "], { env, encoding: 'utf8' }).trim()).toBe('x-access-token');
      expect(execFileSync(helper, ["Password for 'https://x-access-token@github.com/alice/demo.git': "], { env, encoding: 'utf8' }).trim()).toBe('private-access-token');
      expect(() => execFileSync(helper, ["Password for 'https://x-access-token@github.com/other/repo.git': "], { env, stdio: 'pipe' })).toThrow();
      expect(() => execFileSync(helper, ["Password for 'https://x-access-token@attacker.invalid/alice/demo.git': "], { env, stdio: 'pipe' })).toThrow();
      const filled = execFileSync('git', ['credential', 'fill'], { input: 'protocol=https\nhost=github.com\npath=alice/demo.git\n\n', env: { ...withConfig(process.env, options.config!), ...options.env }, encoding: 'utf8' });
      expect(filled).toContain('password=private-access-token');
      expect(filled).toContain('username=x-access-token');
      return true;
    });
    expect(() => statSync(helper)).toThrow();
    await expect(host.withCredentials('github', 'https://github.com.attacker.invalid/alice/demo.git', async () => true)).rejects.toMatchObject({ code: 'validation_error' });
    await expect(host.withCredentials('github', 'https://secret@github.com/alice/demo.git', async () => true)).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('discards a late token after cancelling an in-flight poll', async () => {
    vi.useFakeTimers();
    let resolveToken!: (response: Response) => void;
    const request = vi.fn(async (input: string | URL | Request) => String(input).endsWith('/code') ? response(device()) : new Promise<Response>((resolve) => { resolveToken = resolve; }));
    const { host } = setup(request as typeof fetch);
    const session = await host.start('github');
    await vi.advanceTimersByTimeAsync(5000);
    host.cancel(session.id);
    resolveToken(response({ access_token: 'late-private-token', token_type: 'bearer' }));
    await vi.advanceTimersByTimeAsync(1);
    expect(host.session(session.id).status).toBe('cancelled');
    expect(request).toHaveBeenCalledTimes(2);
    expect((await host.providers())[0]?.account).toBeNull();
  });

  it('retries identity verification only, without consuming the device code a second time', async () => {
    vi.useFakeTimers();
    let polls = 0; let who = 0;
    const request = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/code')) return response(device());
      if (url.endsWith('/access_token')) { polls++; return response({ access_token: 'private-access-token', token_type: 'bearer' }); }
      who++;
      return who === 1 ? response({}, 503) : response({ id: 7, login: 'alice' });
    });
    const { host } = setup(request as typeof fetch);
    const session = await host.start('github');
    await vi.advanceTimersByTimeAsync(5000);
    expect(host.session(session.id).status).toBe('pending');
    expect((await host.providers())[0]?.account).toBeNull();
    await vi.advanceTimersByTimeAsync(10000);
    expect(host.session(session.id).status).toBe('authorized');
    expect(polls).toBe(1);
    expect(who).toBe(2);
  });

  it('reports denied authorization safely and stops polling', async () => {
    vi.useFakeTimers();
    const request = vi.fn(async (input: string | URL | Request) => String(input).endsWith('/code') ? response(device()) : response({ error: 'access_denied', error_description: 'private-access-token' }, 400));
    const { host } = setup(request as typeof fetch);
    const session = await host.start('github');
    await vi.advanceTimersByTimeAsync(5000);
    expect(host.session(session.id)).toMatchObject({ status: 'failed' });
    expect(host.session(session.id).error).not.toContain('private-access-token');
    await vi.advanceTimersByTimeAsync(60000);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('does not replay an uncertain rotating-token refresh even after restart', async () => {
    let refreshes = 0;
    const { host, dataDir, request } = await signedIn('gitlab', async (url) => {
      if (url.endsWith('/oauth/token')) { refreshes++; throw new Error('timeout after rotation'); }
      return response([]);
    }, 65);
    await vi.advanceTimersByTimeAsync(6000);
    await expect(host.repositories('gitlab')).rejects.toMatchObject({ code: 'git_error' });
    await expect(host.repositories('gitlab')).rejects.toMatchObject({ code: 'unauthorized' });
    const restarted = new GitHosting({ dataDir, fetch: request as typeof fetch, clientIds: { gitlab: 'test-public-client' } }); hosts.push(restarted);
    await expect(restarted.repositories('gitlab')).rejects.toMatchObject({ code: 'unauthorized' });
    expect(refreshes).toBe(1);
    expect((await restarted.providers())[1]?.account).toBeNull();
  });

  it('keeps an uncertain create read-only across restart until exact repository reconciliation succeeds', async () => {
    let creates = 0;
    const { host, dataDir, request } = await signedIn('github', async (_url, init) => {
      if (init?.method === 'POST') { creates++; throw new Error('timeout after creation'); }
      return response({}, 404);
    });
    await expect(host.createRepository('github', 'demo')).rejects.toMatchObject({ code: 'conflict' });
    await expect(host.createRepository('github', 'demo')).rejects.toMatchObject({ code: 'conflict' });
    const restarted = new GitHosting({ dataDir, fetch: request as typeof fetch, clientIds: { github: 'test-public-client' } }); hosts.push(restarted);
    await expect(restarted.createRepository('github', 'demo')).rejects.toMatchObject({ code: 'conflict' });
    expect(creates).toBe(1);
  });

  it('supports personal GitLab ownership and creates only a private uninitialized personal project', async () => {
    const { host, request } = await signedIn('gitlab', async (url, init) => {
      if (url.includes('/projects?')) return response([glRepo({ permissions: { project_access: null, group_access: null }, owner: { id: 7 } })], 200, { 'x-next-page': '2' });
      if (url.includes('/projects/alice%2Fdemo')) return response({}, 404);
      if (init?.method === 'POST') {
        expect(JSON.parse(String(init.body))).toEqual({ name: 'demo', path: 'demo', visibility: 'private', initialize_with_readme: false });
        return response(glRepo(), 201);
      }
      return response(glRepo());
    });
    expect((await host.repositories('gitlab')).repositories).toHaveLength(1);
    expect((await host.createRepository('gitlab', 'demo')).private).toBe(true);
    expect((await host.repository('gitlab', '12')).fullName).toBe('alice/demo');
    expect(request.mock.calls.some(([url]) => String(url).includes('min_access_level=30'))).toBe(true);
    expect(new URLSearchParams(String(request.mock.calls[0]?.[1]?.body)).get('scope')).toBe('api write_repository');
  });

  it('prevents credential echoes in Git errors and results and cleans up after failure', async () => {
    const { host } = await signedIn();
    let saved: GitOptions | undefined;
    await expect(host.withCredentials('github', 'https://github.com/alice/demo.git', async (options) => { saved = options; throw new Error('private-access-token'); })).rejects.not.toThrow('private-access-token');
    expect(() => statSync(saved!.env!.GIT_ASKPASS!)).toThrow();
    await expect(host.withCredentials('github', 'https://github.com/alice/demo.git', async () => ({ stdout: 'private-access-token', stderr: '', exitCode: 0 }))).rejects.toMatchObject({ code: 'git_error' });
  });


  it('requests GitHub workflow permission so the first push can include CI configuration', async () => {
    const { request } = await signedIn();
    expect(new URLSearchParams(String(request.mock.calls[0]?.[1]?.body)).get('scope')).toBe('repo workflow');
  });

  it('never creates a repository in an account switched during the existence check', async () => {
    vi.useFakeTimers();
    let identity = 'alice'; let creates = 0; let lookups = 0;
    let releaseLookup!: (value: Response) => void;
    const request = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/code')) return response(device());
      if (url.endsWith('/access_token')) return response({ access_token: `private-${identity}-token`, token_type: 'bearer' });
      if (url.endsWith('/user')) return response({ id: identity === 'alice' ? 7 : 8, login: identity });
      if (url.endsWith('/repos/alice/demo')) return ++lookups === 1 ? new Promise<Response>((resolve) => { releaseLookup = resolve; }) : response({}, 404);
      if (init?.method === 'POST') { creates++; return response(ghRepo({ full_name: 'bob/demo', clone_url: 'https://github.com/bob/demo.git' })); }
      throw new Error('Unexpected test request');
    });
    const { host } = setup(request as typeof fetch);
    await host.start('github'); await vi.advanceTimersByTimeAsync(5000);
    const creation = host.createRepository('github', 'demo');
    const rejected = expect(creation).rejects.toMatchObject({ code: 'conflict' });
    await vi.advanceTimersByTimeAsync(0);
    identity = 'bob'; await host.start('github'); await vi.advanceTimersByTimeAsync(5000);
    releaseLookup(response({}, 404));
    await rejected;
    expect(creates).toBe(0);
  });


  it('keeps inherited TLS bypass and recursive submodule transports out of credential-bearing Git', async () => {
    const { host } = await signedIn();
    let captured: GitOptions | undefined;
    await host.withCredentials('github', 'https://github.com/alice/demo.git', async (options) => { captured = options; return true; });
    const options = captured!;
    expect(Object.hasOwn(options.env!, 'GIT_SSL_NO_VERIFY')).toBe(true);
    expect(options.env!.GIT_SSL_NO_VERIFY).toBeUndefined();
    const env = { ...withConfig({ ...process.env, GIT_SSL_NO_VERIFY: '1' }, options.config!), ...options.env };
    for (const [key, expected] of [['submodule.recurse', 'false'], ['fetch.recurseSubmodules', 'false'], ['push.recurseSubmodules', 'no'], ['push.followTags', 'false'], ['push.gpgSign', 'false']]) {
      const actual = execFileSync('git', ['config', '--get', key!], { env, encoding: 'utf8' }).trim();
      expect(actual).toBe(expected);
    }
  });

});
