import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDoOAuthService, DO_BASE_SCOPES, DO_DATABASE_SCOPES } from '../../../src/publish/digitalOcean/oauth.ts';
import { withLocale } from '../../../src/locale.ts';
import type { DoGrant, DoOAuthService } from '../../../src/publish/digitalOcean/types.ts';

const services: DoOAuthService[] = [];
afterEach(() => { for (const service of services.splice(0)) service.close(); });
const tokenResponse = { access_token: 'doo_v1_fixture-access', refresh_token: 'dor_v1_fixture-refresh', token_type: 'Bearer', expires_in: 3600, scope: DO_BASE_SCOPES.join(' ') };
function fixture(options: { token?: () => Promise<Response>; now?: () => number } = {}) {
  const request = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toMatch(/^https:\/\/cloud\.digitalocean\.com\/v1\/oauth\/(register|token)$/);
    expect(init?.redirect).toBe('error');
    if (String(url).endsWith('/register')) return Response.json({ client_id: 'fixture-client', registration_access_token: 'never-return-this' });
    return options.token ? options.token() : Response.json(tokenResponse);
  });
  const service = createDoOAuthService({ fetch: request, now: options.now }); services.push(service);
  return { request, service };
}
function callback(login: { url: string }, patch: Record<string, string> = {}): string {
  const authorization = new URL(login.url); const url = new URL(authorization.searchParams.get('redirect_uri')!);
  url.search = new URLSearchParams({ state: authorization.searchParams.get('state')!, code: 'fixture-code', ...patch }).toString();
  return url.href;
}

describe('DigitalOcean public-client OAuth', () => {
  it('uses a loopback callback, secret-free DCR and S256 PKCE, with no database or deletion authority by default', async () => {
    const f = fixture(); const received = vi.fn<(id: string, grant: DoGrant) => Promise<void>>(async () => {});
    const login = await withLocale('hu', () => f.service.start('target', received)); const authorization = new URL(login.url);
    const registration = JSON.parse(f.request.mock.calls[0]![1]!.body as string);
    expect(registration).toMatchObject({ token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] });
    expect(registration.redirect_uris[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/digitalocean\/callback$/);
    expect(authorization.origin).toBe('https://cloud.digitalocean.com');
    expect(authorization.searchParams.get('scope')!.split(' ')).toEqual(DO_BASE_SCOPES);
    expect(login).not.toHaveProperty('registration_access_token');
    const response = await fetch(callback(login)); const html = await response.text();
    expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(html).toContain('DigitalOcean összekapcsolva');
    expect(html).not.toMatch(/doo_v1_|dor_v1_|fixture-code|never-return-this/);
    expect(received).toHaveBeenCalledExactlyOnceWith(login.id, expect.objectContaining({ accessToken: tokenResponse.access_token, refreshToken: tokenResponse.refresh_token, clientId: 'fixture-client' }));
    const exchange = new URLSearchParams(f.request.mock.calls[1]![1]!.body as string);
    expect(exchange.has('client_secret')).toBe(false);
    expect(createHash('sha256').update(exchange.get('code_verifier')!).digest('base64url')).toBe(authorization.searchParams.get('code_challenge'));
  });

  it('adds database authority only for a login that explicitly needs a database', async () => {
    const f = fixture(); const login = await f.service.start('target', async () => {}, { database: true });
    const scopes = new URL(login.url).searchParams.get('scope')!.split(' ');
    expect(scopes).toEqual([...DO_BASE_SCOPES, ...DO_DATABASE_SCOPES]); expect(scopes.some(scope => scope.endsWith(':delete'))).toBe(false);
  });

  it('rejects a bad state, Host, path and duplicate state without consuming the real login', async () => {
    const f = fixture(); const received = vi.fn(async () => {}); const login = await f.service.start('target', received);
    expect((await fetch(callback(login, { state: 'wrong' }))).status).toBe(400);
    const badHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      httpRequest(callback(login), { headers: { Host: 'attacker.test' } }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject).end();
    });
    expect(badHostStatus).toBe(400);
    expect((await fetch(callback(login).replace('/digitalocean/callback', '/wrong'))).status).toBe(400);
    expect((await fetch(callback(login) + '&state=duplicate')).status).toBe(400);
    expect(received).not.toHaveBeenCalled(); expect(f.request).toHaveBeenCalledTimes(1);
    expect((await fetch(callback(login))).status).toBe(200); expect(received).toHaveBeenCalledTimes(1);
  });

  it('consumes state before exchanging a code so simultaneous callbacks cannot exchange twice', async () => {
    let resolve!: (response: Response) => void;
    const f = fixture({ token: () => new Promise(done => { resolve = done; }) });
    const received = vi.fn(async () => {}); const login = await f.service.start('target', received);
    const first = fetch(callback(login)); await vi.waitFor(() => expect(f.request).toHaveBeenCalledTimes(2));
    expect((await fetch(callback(login))).status).toBe(400);
    resolve(Response.json(tokenResponse)); expect((await first).status).toBe(200);
    expect(received).toHaveBeenCalledTimes(1); expect(f.request).toHaveBeenCalledTimes(2);
  });

  it('never reflects OAuth denial or token-provider errors into the callback HTML', async () => {
    const f = fixture(); const received = vi.fn(async () => {}); const login = await f.service.start('target', received);
    const response = await fetch(callback(login, { error: 'access_denied', error_description: '<script>fixture-secret</script>' }));
    expect(response.status).toBe(400); expect(await response.text()).not.toMatch(/fixture-secret|<script>/);
    expect(f.request).toHaveBeenCalledTimes(1); expect(received).not.toHaveBeenCalled();
  });

  it('expires authorization after five minutes', async () => {
    let now = Date.now(); const f = fixture({ now: () => now }); const received = vi.fn(async () => {});
    const login = await f.service.start('target', received); now += 5 * 60_000;
    expect((await fetch(callback(login))).status).toBe(400); expect(f.request).toHaveBeenCalledTimes(1); expect(received).not.toHaveBeenCalled();
  });

  it('cancel and restarting a target invalidate the old callback listener', async () => {
    const f = fixture(); const received = vi.fn(async () => {}); const first = await f.service.start('target', received);
    const second = await f.service.start('target', received);
    await expect(fetch(callback(first))).rejects.toThrow(); f.service.cancel('target');
    await expect(fetch(callback(second))).rejects.toThrow(); expect(received).not.toHaveBeenCalled();
  });

  it('does not deliver a grant after cancellation while its exchange is pending', async () => {
    let resolve!: (response: Response) => void;
    const f = fixture({ token: () => new Promise(done => { resolve = done; }) });
    const received = vi.fn(async () => {}); const login = await f.service.start('target', received);
    const response = fetch(callback(login)).catch(() => undefined);
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledTimes(2)); f.service.cancel('target');
    resolve(Response.json(tokenResponse)); await response; await new Promise(done => setTimeout(done, 10));
    expect(received).not.toHaveBeenCalled();
  });

  it('refreshes once, rotates both tokens and requires a new login if the old token is reused', async () => {
    const f = fixture(); const grant = { accessToken: 'old-access', refreshToken: 'old-refresh', clientId: 'fixture-client' };
    const refreshed = await f.service.refresh(grant);
    expect(refreshed).toMatchObject({ accessToken: tokenResponse.access_token, refreshToken: tokenResponse.refresh_token });
    const body = new URLSearchParams(f.request.mock.calls[0]![1]!.body as string);
    expect(body.get('grant_type')).toBe('refresh_token'); expect(body.get('refresh_token')).toBe('old-refresh');
    await expect(f.service.refresh(grant)).rejects.toMatchObject({ details: { reason: 'do_oauth_refresh_required' } });
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it('does not retry a refresh with an unknown outcome, including a later call with the same token', async () => {
    const f = fixture({ token: async () => { throw new Error('old-refresh private-response'); } });
    const grant = { accessToken: 'old-access', refreshToken: 'old-refresh', clientId: 'fixture-client' };
    for (let i = 0; i < 2; i++) {
      const failure = await f.service.refresh(grant).catch(error => error);
      expect(failure.details).toEqual({ reason: 'do_oauth_refresh_required' }); expect(failure.message).not.toMatch(/old-refresh|private-response/);
    }
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed token responses without persisting any grant', async () => {
    const f = fixture({ token: async () => Response.json({ ...tokenResponse, expires_in: -1 }) });
    const received = vi.fn(async () => {}); const login = await f.service.start('target', received);
    expect((await fetch(callback(login))).status).toBe(400); expect(received).not.toHaveBeenCalled();
  });

  it('does not promote a narrow scope response into the requested publishing authority', async () => {
    const f = fixture({ token: async () => Response.json({ ...tokenResponse, scope: 'app:read' }) });
    const received = vi.fn(async () => {}); const login = await f.service.start('target', received);
    expect((await fetch(callback(login))).status).toBe(400); expect(received).not.toHaveBeenCalled();
    await expect(f.service.refresh({ accessToken: 'old', refreshToken: 'old-refresh', clientId: 'client', scopes: DO_BASE_SCOPES.join(' ') }))
      .rejects.toMatchObject({ details: { reason: 'do_oauth_refresh_required' } });
  });

  it('requires database consent when requested and never fills in missing granted scopes', async () => {
    const f = fixture(); const received = vi.fn(async () => {});
    const login = await f.service.start('target', received, { database: true });
    expect((await fetch(callback(login))).status).toBe(400); expect(received).not.toHaveBeenCalled();
  });

  it('sanitizes DCR failures and closes its listener without exposing provider text', async () => {
    let callbackUrl = '';
    const service = createDoOAuthService({ fetch: vi.fn<typeof fetch>(async (_url, init) => {
      callbackUrl = JSON.parse(init!.body as string).redirect_uris[0];
      return new Response('private-provider-response', { status: 500 });
    }) }); services.push(service);
    const failure = await service.start('target', async () => {}).catch(error => error);
    expect(failure.message).not.toContain('private-provider-response');
    await expect(fetch(callbackUrl)).rejects.toThrow();
  });

  it('does not return refreshed authority after the OAuth service closes', async () => {
    let resolve!: (response: Response) => void;
    const f = fixture({ token: () => new Promise(done => { resolve = done; }) });
    const pending = f.service.refresh({ accessToken: 'old', refreshToken: 'old-refresh', clientId: 'client' });
    f.service.close(); resolve(Response.json(tokenResponse));
    await expect(pending).rejects.toMatchObject({ details: { reason: 'do_oauth_refresh_required' } });
  });
});
