import { describe, expect, it, vi } from 'vitest';
import { createDoApi } from '../../../src/publish/digitalOcean/client.ts';

describe('DigitalOcean REST authority boundary', () => {
  it('sends one bounded request to the fixed HTTPS origin without following redirects', async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json({ app: { id: 'app-id' } }));
    const api = createDoApi({ fetch: request });
    expect(await api.request('fixture-secret', 'POST', '/v2/apps', { spec: { name: 'example' } })).toEqual({ app: { id: 'app-id' } });
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0]!;
    expect(String(url)).toBe('https://api.digitalocean.com/v2/apps');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer fixture-secret' }, body: '{"spec":{"name":"example"}}' });
    expect(init!.signal).toBeInstanceOf(AbortSignal);
  });

  it.each(['https://elsewhere.test/v2/apps', '//elsewhere.test/v2/apps', '/v2/apps/../../secrets', '/v2/apps/%2e%2e/secret',
    '/v2/apps\\elsewhere', '/v2/apps#fragment', '/v2/droplets', '/v2/apps\n'])('rejects unsafe API path %s before sending authority', async path => {
    const request = vi.fn<typeof fetch>();
    await expect(createDoApi({ fetch: request }).request('fixture-secret', 'GET', path)).rejects.toMatchObject({ details: { reason: 'do_api_request_invalid' } });
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects deletion, credential control characters and oversized request data before sending', async () => {
    const request = vi.fn<typeof fetch>(); const api = createDoApi({ fetch: request });
    await expect(api.request('secret', 'DELETE', '/v2/apps/app-id')).rejects.toMatchObject({ outcomeUnknown: false });
    await expect(api.request('secret\r\nX: leaked', 'GET', '/v2/apps')).rejects.toMatchObject({ outcomeUnknown: false });
    await expect(api.request('secret', 'POST', '/v2/apps', { value: 'x'.repeat(4 * 1024 * 1024) })).rejects.toMatchObject({ outcomeUnknown: false });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([401, 403, 404, 409, 429, 500])('never echoes provider response bodies or retries HTTP %d', async status => {
    const request = vi.fn<typeof fetch>(async () => Response.json({ message: 'fixture-secret password credential' }, { status }));
    const failure = await createDoApi({ fetch: request }).request('fixture-secret', 'POST', '/v2/apps', {}).catch(error => error);
    expect(failure.providerStatus).toBe(status); expect(failure.outcomeUnknown).toBe(status >= 500);
    expect(JSON.stringify(failure)).not.toMatch(/fixture-secret|password|credential/);
    expect(failure.message).not.toMatch(/fixture-secret|password|credential/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('classifies lost writes as unknown while reads and pre-aborted writes remain harmless', async () => {
    const request = vi.fn<typeof fetch>(async () => { throw new Error('Bearer fixture-secret'); });
    const api = createDoApi({ fetch: request });
    await expect(api.request('secret', 'PUT', '/v2/apps/app-id', {})).rejects.toMatchObject({ outcomeUnknown: true });
    await expect(api.request('secret', 'GET', '/v2/apps')).rejects.toMatchObject({ outcomeUnknown: false });
    await expect(api.request('secret', 'POST', '/v2/apps', {}, AbortSignal.abort())).rejects.toMatchObject({ outcomeUnknown: false });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([new Response('not-json-secret'), Response.json({ data: 'x'.repeat(100) }), new Response('{}', { headers: { 'content-length': '99999' } })])('bounds and sanitizes invalid successful responses', async response => {
    const request = vi.fn<typeof fetch>(async () => response);
    await expect(createDoApi({ fetch: request, maxResponseBytes: 64 }).request('secret', 'POST', '/v2/apps', {}))
      .rejects.toMatchObject({ outcomeUnknown: true, details: { reason: 'do_api_response_invalid' } });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('accepts an empty success for rollback commit and encodes no credentials in the URL', async () => {
    const request = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    expect(await createDoApi({ fetch: request }).request('secret', 'POST', '/v2/apps/app-id/rollback/commit')).toBeUndefined();
    expect(String(request.mock.calls[0]![0])).not.toContain('secret');
  });

  it('aborts a stalled provider call at its deadline without retrying a write', async () => {
    const request = vi.fn<typeof fetch>(async (_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('private network detail')), { once: true });
    }));
    await expect(createDoApi({ fetch: request, timeoutMs: 5 }).request('secret', 'POST', '/v2/apps', {}))
      .rejects.toMatchObject({ outcomeUnknown: true, details: { reason: 'do_api_transport_failed' } });
    expect(request).toHaveBeenCalledTimes(1);
  });
});
