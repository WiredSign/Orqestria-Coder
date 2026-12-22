import { m } from '@orqestria/i18n';
import { DomainError, type ErrorCode } from '../../errors.ts';
import type { DoApi } from './types.ts';

const API_ORIGIN = 'https://api.digitalocean.com';
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;

/** Provider text can echo credentials or submitted secrets. Never retain it in errors. */
export class DoApiError extends DomainError {
  readonly providerStatus: number | undefined;
  readonly outcomeUnknown: boolean;
  constructor(status?: number, outcomeUnknown = false, reason = 'do_api_failed') {
    const code: ErrorCode = status === 401 ? 'unauthorized' : status === 403 ? 'forbidden'
      : status === 404 ? 'not_found' : status === 409 ? 'conflict' : 'validation_error';
    super(code, status === 401 ? m.srv_do_api_authentication() : status === 403 ? m.srv_do_api_permissions()
      : status === 404 ? m.srv_do_api_missing() : status === 429 ? m.srv_do_api_rate_limit()
        : outcomeUnknown ? m.srv_do_api_unknown() : m.srv_do_api_failed(),
    { reason, ...(status === undefined ? {} : { providerStatus: status }), outcomeUnknown });
    this.name = 'DoApiError'; this.providerStatus = status; this.outcomeUnknown = outcomeUnknown;
  }
}

/** Bounded JSON reader shared with OAuth. No response body is included in thrown errors. */
export async function readDoJson(response: Response, maxBytes: number): Promise<unknown> {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel().catch(() => {}); throw new DoApiError(undefined, false, 'do_api_response_invalid');
  }
  if (!response.body) return undefined;
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      length += value.byteLength;
      if (length > maxBytes) throw new DoApiError(undefined, false, 'do_api_response_invalid');
      chunks.push(value);
    }
    if (length === 0) return undefined;
    const result: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (result === null || typeof result !== 'object' || Array.isArray(result)) throw new Error();
    return result;
  } catch {
    await reader.cancel().catch(() => {}); throw new DoApiError(undefined, false, 'do_api_response_invalid');
  } finally { reader.releaseLock(); }
}

export function createDoApi(options: { fetch?: typeof fetch; timeoutMs?: number; maxResponseBytes?: number } = {}): DoApi {
  const request = options.fetch ?? fetch;
  const timeoutMs = Math.min(60_000, Math.max(1, options.timeoutMs ?? 30_000));
  const maxBytes = Math.min(16 * 1024 * 1024, Math.max(1, options.maxResponseBytes ?? 4 * 1024 * 1024));
  return {
    async request<T>(token: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
      // Accept relative REST paths only. Redirects cannot carry authority to another origin.
      if (!token || token.length > 8192 || /[\s\x00-\x1f\x7f]/.test(token)
        || !['GET', 'POST', 'PUT'].includes(method) || !/^\/v2\/(account|apps|registries|databases)(?:\/|\?|$)/.test(path)
        || path.length > 4096 || /[\\#\x00-\x20\x7f]/.test(path)
        || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|\?|$)/i.test(path)) throw new DoApiError(undefined, false, 'do_api_request_invalid');
      const url = new URL(path, API_ORIGIN);
      if (url.origin !== API_ORIGIN || !url.pathname.startsWith('/v2/') || (method === 'GET' && body !== undefined)) {
        throw new DoApiError(undefined, false, 'do_api_request_invalid');
      }
      let serialized: string | undefined;
      try {
        serialized = body === undefined ? undefined : JSON.stringify(body);
        if (serialized !== undefined && Buffer.byteLength(serialized) > MAX_REQUEST_BYTES) throw new Error();
      } catch { throw new DoApiError(undefined, false, 'do_api_request_invalid'); }
      if (signal?.aborted) throw new DoApiError(undefined, false, 'do_api_canceled');
      const deadline = AbortSignal.timeout(timeoutMs);
      const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
      let response: Response;
      try {
        response = await request(url, { method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json',
          ...(serialized === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: serialized, redirect: 'error', signal: combined });
      } catch { throw new DoApiError(undefined, method !== 'GET', 'do_api_transport_failed'); }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new DoApiError(response.status, method !== 'GET' && (response.status >= 500 || response.status === 408));
      }
      try { return await readDoJson(response, maxBytes) as T; }
      catch { throw new DoApiError(undefined, method !== 'GET', 'do_api_response_invalid'); }
    },
  };
}
