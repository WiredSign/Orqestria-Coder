import { describe, expect, it, vi } from 'vitest';
import { registerSentryRelease } from '../../../scripts/sentryRelease.ts';

describe('a published release in Sentry', () => {
  it('registers the version with its commit, so an issue resolved in the next release names it', async () => {
    const fetch = vi.fn(async () => new Response('{}', { status: 201 }));
    expect(await registerSentryRelease({ version: '0.5.2430', commit: 'abc123', token: 'sntryu_w', organization: 'acme', fetch })).toBe('registered');
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    // The organization lives in the US region; sentry.io routes to it (de.sentry.io answered 404, 2026-12-14).
    expect(url).toBe('https://sentry.io/api/0/organizations/acme/releases/');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sntryu_w');
    expect(JSON.parse(init.body as string)).toEqual({ version: 'orqestria@0.5.2430', projects: ['orqestria'], ref: 'abc123' });
  });

  it('skips without a token or an organization and calls nothing', async () => {
    const fetch = vi.fn();
    expect(await registerSentryRelease({ version: '0.5.2430', commit: 'abc123', token: undefined, organization: 'acme', fetch })).toBe('skipped');
    expect(await registerSentryRelease({ version: '0.5.2430', commit: 'abc123', token: 't', organization: undefined, fetch })).toBe('skipped');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports a Sentry error instead of throwing, and takes an existing release as registered', async () => {
    expect(await registerSentryRelease({ version: '0.5.2430', commit: 'a', token: 't', organization: 'acme', fetch: async () => new Response('no', { status: 403 }) })).toBe('failed');
    expect(await registerSentryRelease({ version: '0.5.2430', commit: 'a', token: 't', organization: 'acme', fetch: async () => { throw new Error('offline'); } })).toBe('failed');
    expect(await registerSentryRelease({ version: '0.5.2430', commit: 'a', token: 't', organization: 'acme', fetch: async () => new Response('{}', { status: 208 }) })).toBe('registered');
  });
});
