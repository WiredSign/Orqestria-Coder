import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { getLocale, m, type Locale } from '@orqestria/i18n';
import { DomainError } from '../../errors.ts';
import { readDoJson } from './client.ts';
import type { DoGrant, DoOAuthService } from './types.ts';

const OAUTH_ORIGIN = 'https://cloud.digitalocean.com';
const LOGIN_LIFETIME_MS = 5 * 60_000;
// app:create/update and database:update/view_credentials also require these read prerequisites.
// https://docs.digitalocean.com/reference/api/scopes/app/create/
export const DO_BASE_SCOPES = ['account:read', 'app:read', 'app:create', 'app:update', 'registry:read',
  'registry:create', 'registry:update', 'regions:read', 'sizes:read', 'actions:read'] as const;
export const DO_DATABASE_SCOPES = ['database:read', 'database:update', 'database:view_credentials', 'database:create'] as const;

interface Login {
  id: string; targetId: string; state: string; verifier: string; expires: number; locale: Locale;
  server: Server; controller: AbortController; timer?: ReturnType<typeof setTimeout>; consumed: boolean;
}
function oauthError(reason = 'do_oauth_failed'): DomainError {
  return new DomainError('validation_error', reason === 'do_oauth_refresh_required'
    ? m.srv_do_oauth_reconnect() : m.srv_do_oauth_failed(), { reason });
}
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function secret(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/[\s\x00-\x1f\x7f]/.test(value); }
function grantFrom(value: unknown, clientId: string, now: number): DoGrant {
  if (!object(value) || !secret(value.access_token) || !secret(value.refresh_token)
    || typeof value.token_type !== 'string' || value.token_type.toLowerCase() !== 'bearer'
    || typeof value.expires_in !== 'number' || !Number.isFinite(value.expires_in) || value.expires_in <= 0 || value.expires_in > 31 * 86400
    || (value.scope !== undefined && (typeof value.scope !== 'string' || value.scope.length > 4096 || /[\x00-\x1f\x7f]/.test(value.scope)))) throw oauthError();
  return { accessToken: value.access_token, refreshToken: value.refresh_token, clientId,
    expiresAt: new Date(now + value.expires_in * 1000).toISOString(), ...(typeof value.scope === 'string' ? { scopes: value.scope } : {}) };
}
function checkedScopes(grant: DoGrant, required: readonly string[]): DoGrant {
  const granted = new Set(grant.scopes?.split(' ').filter(Boolean) ?? []);
  if (required.some(scope => !granted.has(scope))) {
    throw new DomainError('forbidden', m.srv_do_api_permissions(), { reason: 'do_oauth_permissions' });
  }
  return grant;
}
function escapeHtml(value: string): string { return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!)); }
function page(response: ServerResponse, locale: Locale, success: boolean, status = success ? 200 : 400): void {
  const title = success ? m.srv_do_oauth_success_title({}, { locale }) : m.srv_do_oauth_failure_title({}, { locale });
  const body = success ? m.srv_do_oauth_success_body({}, { locale }) : m.srv_do_oauth_failure_body({}, { locale });
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', Connection: 'close' });
  response.end(`<!doctype html><html lang="${locale}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></html>`);
}

/** Owner-runtime OAuth only. Tokens never enter the browser page, an event or an agent prompt. */
export function createDoOAuthService(options: { fetch?: typeof fetch; timeoutMs?: number; now?: () => number } = {}): DoOAuthService {
  const request = options.fetch ?? fetch; const now = options.now ?? Date.now;
  const timeoutMs = Math.min(60_000, Math.max(1, options.timeoutMs ?? 30_000));
  const lifetime = new AbortController();
  const pending = new Map<string, Login>(); const usedRefresh = new Set<string>(); let closed = false;
  function dispose(login: Login, abort = true): void {
    if (pending.get(login.targetId) === login) pending.delete(login.targetId);
    clearTimeout(login.timer); if (abort) login.controller.abort();
    login.state = ''; login.verifier = '';
    login.server.close(); if (abort) login.server.closeAllConnections();
  }
  async function post(path: '/register' | '/token', body: Record<string, string | string[]>, signal?: AbortSignal): Promise<unknown> {
    const json = path === '/register';
    try {
      const deadline = AbortSignal.timeout(timeoutMs);
      const response = await request(`${OAUTH_ORIGIN}/v1/oauth${path}`, { method: 'POST', redirect: 'error',
        signal: AbortSignal.any([lifetime.signal, deadline, ...(signal ? [signal] : [])]),
        headers: { Accept: 'application/json', 'Content-Type': json ? 'application/json' : 'application/x-www-form-urlencoded' },
        body: json ? JSON.stringify(body) : new URLSearchParams(body as Record<string, string>).toString() });
      if (!response.ok) { await response.body?.cancel().catch(() => {}); throw oauthError(); }
      const data = await readDoJson(response, 64 * 1024);
      if (lifetime.signal.aborted || signal?.aborted) throw oauthError();
      return data;
    } catch { throw oauthError(); }
  }
  return {
    async start(targetId, onGrant, loginOptions) {
      if (closed || !targetId || targetId.length > 256) throw oauthError();
      const previous = pending.get(targetId); if (previous) dispose(previous);
      if (pending.size >= 16) throw oauthError();
      const login: Login = { id: randomUUID(), targetId, state: randomBytes(32).toString('base64url'),
        verifier: randomBytes(48).toString('base64url'), expires: now() + LOGIN_LIFETIME_MS, locale: getLocale(),
        server: createServer(), controller: new AbortController(), consumed: false };
      pending.set(targetId, login);
      login.server.requestTimeout = 10_000; login.server.headersTimeout = 10_000;
      login.server.maxHeadersCount = 32; login.server.keepAliveTimeout = 1;
      login.timer = setTimeout(() => dispose(login), LOGIN_LIFETIME_MS); login.timer.unref();
      try {
        await new Promise<void>((resolve, reject) => {
          login.server.once('error', reject); login.server.listen(0, '127.0.0.1', () => { login.server.off('error', reject); resolve(); });
        });
        login.server.unref(); login.server.on('error', () => dispose(login));
        const address = login.server.address();
        if (!address || typeof address === 'string' || login.controller.signal.aborted) throw oauthError();
        const callback = `http://127.0.0.1:${address.port}/digitalocean/callback`;
        const registered = await post('/register', { client_name: 'Orqestria', client_uri: 'https://orqestria.com',
          redirect_uris: [callback], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }, login.controller.signal);
        // Registration-management tokens are intentionally discarded: this client never edits registrations.
        if (!object(registered) || !secret(registered.client_id) || login.controller.signal.aborted) throw oauthError();
        const clientId = registered.client_id;
        const requestedScopes = [...DO_BASE_SCOPES, ...(loginOptions?.database ? DO_DATABASE_SCOPES : [])];
        login.server.on('request', (req, res) => {
          void (async () => {
            if (req.method !== 'GET' || req.headers.host !== `127.0.0.1:${address.port}`
              || req.socket.remoteAddress !== '127.0.0.1' || !req.url || req.url.length > 16_384 || !req.url.startsWith('/')) {
              page(res, login.locale, false); return;
            }
            const url = new URL(req.url, callback);
            const received = url.searchParams.get('state') ?? '';
            if (url.origin !== new URL(callback).origin || url.pathname !== '/digitalocean/callback' || url.searchParams.getAll('state').length !== 1
              || login.consumed || login.controller.signal.aborted || now() >= login.expires
              || Buffer.byteLength(received) !== Buffer.byteLength(login.state) || !timingSafeEqual(Buffer.from(received), Buffer.from(login.state))) {
              page(res, login.locale, false); return;
            }
            login.consumed = true; login.state = '';
            try {
              const code = url.searchParams.get('code');
              if (url.searchParams.has('error') || url.searchParams.getAll('code').length !== 1 || !secret(code)) throw oauthError();
              const data = await post('/token', { grant_type: 'authorization_code', client_id: clientId, code,
                code_verifier: login.verifier, redirect_uri: callback }, login.controller.signal);
              if (login.controller.signal.aborted || now() >= login.expires || pending.get(targetId) !== login) throw oauthError();
              await onGrant(login.id, checkedScopes(grantFrom(data, clientId, now()), requestedScopes));
              page(res, login.locale, true);
            } catch { if (!res.destroyed) page(res, login.locale, false); }
            finally { dispose(login, false); }
          })().catch(() => { if (!res.destroyed) page(res, login.locale, false); });
        });
        const url = new URL('/v1/oauth/authorize', OAUTH_ORIGIN);
        url.search = new URLSearchParams({ client_id: clientId, redirect_uri: callback, response_type: 'code',
          scope: requestedScopes.join(' '),
          state: login.state, code_challenge: createHash('sha256').update(login.verifier).digest('base64url'), code_challenge_method: 'S256' }).toString();
        return { id: login.id, url: url.href, expiresAt: new Date(login.expires).toISOString() };
      } catch { dispose(login); throw oauthError(); }
    },
    async refresh(grant) {
      if (closed || !secret(grant.refreshToken) || !secret(grant.clientId)) throw oauthError('do_oauth_refresh_required');
      const hash = createHash('sha256').update(grant.refreshToken).digest('hex');
      // A lost refresh response may have consumed the old token. Never send it a second time.
      if (usedRefresh.has(hash) || usedRefresh.size >= 4096) throw oauthError('do_oauth_refresh_required');
      usedRefresh.add(hash);
      try {
        const refreshed = grantFrom(await post('/token', { grant_type: 'refresh_token', refresh_token: grant.refreshToken }), grant.clientId, now());
        return checkedScopes(refreshed, grant.scopes?.split(' ').filter(Boolean) ?? DO_BASE_SCOPES);
      } catch { throw oauthError('do_oauth_refresh_required'); }
    },
    cancel(targetId) { const login = pending.get(targetId); if (login) dispose(login); },
    close() { closed = true; lifetime.abort(); for (const login of [...pending.values()]) dispose(login); },
  };
}
