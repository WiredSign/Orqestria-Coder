/**
 * verifyApp (design D18): a publish counts only when the app really answers. Every test talks to an
 * in-process `node:http` server on 127.0.0.1; no test reaches the network. Where a redirect would
 * leave the machine, the fetch is wrapped so that a regression fails the test instead of calling out.
 */
import { readFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ERROR_PAGE_SIGNATURES,
  MAX_BODY_BYTES,
  MAX_REDIRECTS,
  verifyApp,
} from '../../src/publish/verify.ts';
import type { VerificationResult } from '../../src/publish/adapters/contract.ts';

const VERCEL_FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/publish/vercel');

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});

/** Starts a server on a free loopback port; `url` is its origin. */
async function serve(handler: RequestListener): Promise<{ url: string; host: string; port: number }> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}`, port };
}

function reply(res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
  res.end(body);
}

/** The check with `code`, which must be there. */
function check(result: VerificationResult, code: string) {
  const found = result.checks.find((c) => c.code === code);
  expect(found, `a "${code}" check in ${JSON.stringify(result.checks)}`).toBeDefined();
  return found!;
}
const codes = (result: VerificationResult) => result.checks.map((c) => c.code);

/** A fetch that only talks to loopback and records what it was asked for. */
function loopbackOnly(): { fetch: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const guarded: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    if (new URL(url).hostname !== '127.0.0.1') throw new Error(`the test must not reach ${url}`);
    return fetch(input, init);
  };
  return { fetch: guarded, urls };
}

describe('verifyApp: what counts as success', () => {
  it('a 200 with the platform error page is not success', async () => {
    const app = await serve((_req, res) => reply(res, 200, '<h1>The deployment could not be found</h1><code>DEPLOYMENT_NOT_FOUND</code>'));
    const result = await verifyApp({ url: app.url, healthPath: '/' });
    expect(result.ok).toBe(false);
    expect(check(result, 'status_ok').ok).toBe(true);
    expect(check(result, 'not_error_page')).toMatchObject({ ok: false, params: { reason: 'error_page', signature: 'DEPLOYMENT_NOT_FOUND' } });
  });

  it('a 404 error page fails the status and the error-page check', async () => {
    const app = await serve((_req, res) => reply(res, 404, 'DEPLOYMENT_NOT_FOUND'));
    const result = await verifyApp({ url: app.url, healthPath: '/health' });
    expect(result.ok).toBe(false);
    expect(check(result, 'status_ok')).toMatchObject({ ok: false, params: { status: 404 } });
    expect(check(result, 'not_error_page').ok).toBe(false);
  });

  it('Vercel\'s login page, answered with 200 for a protected deployment, is not success', async () => {
    // The title is what spike S1 saw (spikes doc 15.3); the rest of the page is made up.
    const page = '<!doctype html><html><head><title>Login – Vercel</title></head><body>Continue with Email</body></html>';
    const app = await serve((_req, res) => reply(res, 200, page));
    for (const provider of [undefined, 'vercel'] as const) {
      const result = await verifyApp({ url: app.url, healthPath: null, ...(provider ? { provider } : {}) });
      expect(result.ok, `provider ${provider}`).toBe(false);
      expect(check(result, 'status_ok').ok).toBe(true);
      expect(check(result, 'not_error_page')).toMatchObject({ ok: false, params: { reason: 'error_page', signature: 'vercel_login_page' } });
    }
  });

  it('keys the signatures by provider: another provider\'s list does not apply the Vercel page', async () => {
    const page = '<title>Login – Vercel</title>';
    const app = await serve((_req, res) => reply(res, 200, page));
    const result = await verifyApp({ url: app.url, healthPath: '/', provider: 'sftp' });
    expect(check(result, 'not_error_page').ok).toBe(true);
    expect(ERROR_PAGE_SIGNATURES.vercel.map((s) => s.id)).toContain('vercel_login_page');
    expect(ERROR_PAGE_SIGNATURES.generic.map((s) => s.id)).toContain('DEPLOYMENT_NOT_FOUND');
  });

  it('a health path answering 204 is success', async () => {
    const seen: string[] = [];
    const app = await serve((req, res) => {
      seen.push(req.url ?? '');
      res.writeHead(204).end();
    });
    const result = await verifyApp({ url: app.url, healthPath: '/healthz' });
    expect(result.ok).toBe(true);
    expect(seen).toEqual(['/healthz']);
    expect(check(result, 'status_ok')).toMatchObject({ ok: true, params: { status: 204 } });
    expect(check(result, 'not_error_page').ok).toBe(true);
    expect(codes(result)).not.toContain('health_path_missing');
  });

  it('a 500 is not success', async () => {
    const app = await serve((_req, res) => reply(res, 500, 'Internal Server Error'));
    const result = await verifyApp({ url: app.url, healthPath: '/' });
    expect(result.ok).toBe(false);
    expect(check(result, 'status_ok')).toMatchObject({ ok: false, params: { status: 500 } });
  });

  it('checks the expected text in the body', async () => {
    const app = await serve((_req, res) => reply(res, 200, '<p>Status: all systems ready</p>'));
    const found = await verifyApp({ url: app.url, healthPath: '/', expectText: 'all systems ready' });
    expect(found.ok).toBe(true);
    expect(check(found, 'text_found').ok).toBe(true);
    const missing = await verifyApp({ url: app.url, healthPath: '/', expectText: 'welcome home' });
    expect(missing.ok).toBe(false);
    expect(check(missing, 'text_found').ok).toBe(false);
    expect(check(missing, 'status_ok').ok).toBe(true);
  });

  it('adds no text check when no text is expected', async () => {
    const app = await serve((_req, res) => reply(res, 200, 'ok'));
    const result = await verifyApp({ url: app.url, healthPath: '/' });
    expect(codes(result)).toEqual(['status_ok', 'not_error_page']);
  });
});

describe('verifyApp: no health path', () => {
  it('warns and checks the root for a non-empty body', async () => {
    const seen: string[] = [];
    const app = await serve((req, res) => {
      seen.push(req.url ?? '');
      reply(res, 200, '<h1>Hello</h1>');
    });
    const result = await verifyApp({ url: app.url, healthPath: null });
    expect(result.ok).toBe(true);
    expect(seen).toEqual(['/']);
    expect(check(result, 'health_path_missing')).toEqual({ code: 'health_path_missing', ok: true });
    expect(check(result, 'status_ok').ok).toBe(true);
    expect(check(result, 'not_error_page').ok).toBe(true);
  });

  it('fails on an empty or blank root, and still carries the warning', async () => {
    for (const body of ['', '  \n ']) {
      const app = await serve((_req, res) => reply(res, 200, body));
      const result = await verifyApp({ url: app.url, healthPath: null });
      expect(result.ok, JSON.stringify(body)).toBe(false);
      expect(check(result, 'not_error_page')).toMatchObject({ ok: false, params: { reason: 'empty_body' } });
      expect(check(result, 'health_path_missing').ok).toBe(true);
    }
  });

  it('accepts an empty body where a health path is configured', async () => {
    const app = await serve((_req, res) => reply(res, 200, ''));
    const result = await verifyApp({ url: app.url, healthPath: '/up' });
    expect(result.ok).toBe(true);
  });
});

describe('verifyApp: the version that was just shipped', () => {
  const answerWith = (headers: Record<string, string>) => serve((_req, res) => reply(res, 200, '<p>app</p>', headers));

  it('passes when the header carries the expected value', async () => {
    const app = await answerWith({ 'x-deployment-id': 'dpl_new' });
    const result = await verifyApp({ url: app.url, healthPath: '/', versionMarker: { header: 'X-Deployment-Id', value: 'dpl_new' } });
    expect(result.ok).toBe(true);
    expect(check(result, 'version_matches').ok).toBe(true);
  });

  it('a wrong version marker fails with version_matches false', async () => {
    const app = await answerWith({ 'x-deployment-id': 'dpl_old' });
    const result = await verifyApp({ url: app.url, healthPath: '/', versionMarker: { header: 'x-deployment-id', value: 'dpl_new' } });
    expect(result.ok).toBe(false);
    expect(check(result, 'version_matches')).toMatchObject({ ok: false, params: { source: 'header', name: 'x-deployment-id', expected: 'dpl_new', found: 'dpl_old' } });
    expect(check(result, 'status_ok').ok).toBe(true);
  });

  it('fails when the header is absent', async () => {
    const app = await answerWith({});
    const result = await verifyApp({ url: app.url, healthPath: '/', versionMarker: { header: 'x-deployment-id', value: 'dpl_new' } });
    const version = check(result, 'version_matches');
    expect(version.ok).toBe(false);
    expect(version.params).not.toHaveProperty('found');
  });

  it('finds a body attribute, as in the script Vercel injects into previews', async () => {
    // Recorded by spike S1 (curl-protected-ok.stdout.txt): the marker sits after </html>.
    const body = readFileSync(join(VERCEL_FIXTURES, 'curl-protected-ok.stdout.txt'), 'utf8');
    const app = await serve((_req, res) => reply(res, 200, body));
    const marker = (value: string) => ({ bodyAttribute: 'data-deployment-id', value });
    const right = await verifyApp({ url: app.url, healthPath: '/', provider: 'vercel', versionMarker: marker('dpl_GPDEz9Mww2LbF1SwpUrESmG4P7qY') });
    expect(right.ok).toBe(true);
    expect(check(right, 'version_matches').ok).toBe(true);
    const wrong = await verifyApp({ url: app.url, healthPath: '/', provider: 'vercel', versionMarker: marker('dpl_somethingelse') });
    expect(wrong.ok).toBe(false);
    expect(check(wrong, 'version_matches')).toMatchObject({
      ok: false,
      params: { source: 'body', name: 'data-deployment-id', expected: 'dpl_somethingelse', found: 'dpl_GPDEz9Mww2LbF1SwpUrESmG4P7qY' },
    });
  });

  it('reads single-quoted and unquoted attributes, and takes the first occurrence', async () => {
    const pages: Array<[string, boolean]> = [
      ["<main data-build='b1'></main>", true],
      ['<main data-build=b1></main>', true],
      ['<main data-build = "b1"></main>', true],
      ['<main data-build="b2"></main><i data-build="b1"></i>', false],
      ['<main xdata-build="b1"></main>', false],
      ['<main></main>', false],
    ];
    for (const [page, expected] of pages) {
      const app = await serve((_req, res) => reply(res, 200, page));
      const result = await verifyApp({ url: app.url, healthPath: '/', versionMarker: { bodyAttribute: 'data-build', value: 'b1' } });
      expect(check(result, 'version_matches').ok, page).toBe(expected);
    }
  });

  it('adds no version check when no marker is given', async () => {
    const app = await answerWith({ 'x-deployment-id': 'dpl_new' });
    const result = await verifyApp({ url: app.url, healthPath: '/' });
    expect(codes(result)).not.toContain('version_matches');
  });

  it('refuses a marker that names both or neither of header and bodyAttribute, or no value', async () => {
    const base = { url: 'http://127.0.0.1:1', healthPath: '/' };
    const bad = [
      { header: 'x-id', bodyAttribute: 'data-id', value: 'v' },
      { value: 'v' },
      { header: 'x-id', value: '' },
      { header: 'not a header name', value: 'v' },
      { bodyAttribute: 'a b', value: 'v' },
    ];
    for (const versionMarker of bad) {
      await expect(verifyApp({ ...base, versionMarker: versionMarker as never }), JSON.stringify(versionMarker)).rejects.toThrow();
    }
  });
});

describe('verifyApp: failures are checks, not throws', () => {
  it('a timeout is a failed check, not a throw', async () => {
    const app = await serve(() => { /* never answers */ });
    const started = Date.now();
    const result = await verifyApp({ url: app.url, healthPath: '/', timeoutMs: 150 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.ok).toBe(false);
    expect(check(result, 'status_ok')).toMatchObject({ ok: false, params: { reason: 'timeout' } });
  });

  it('a body that stalls after the headers also times out', async () => {
    const app = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('first part, then silence');
    });
    const result = await verifyApp({ url: app.url, healthPath: '/', timeoutMs: 150 });
    expect(result.ok).toBe(false);
    expect(check(result, 'status_ok')).toMatchObject({ ok: false, params: { reason: 'timeout' } });
  });

  it('a refused connection is a failed check that names the error code', async () => {
    const app = await serve((_req, res) => reply(res, 200, 'ok'));
    const server = servers.pop()!; // close it now: the port is then free, so nothing listens
    await new Promise<void>((done) => server.close(() => done()));
    const result = await verifyApp({ url: app.url, healthPath: '/' });
    expect(result.ok).toBe(false);
    expect(check(result, 'status_ok')).toMatchObject({ ok: false, params: { reason: 'network', errorCode: 'ECONNREFUSED' } });
  });

  it('a fetch that throws is a failed check', async () => {
    const result = await verifyApp({ url: 'http://app.test', healthPath: '/', fetch: () => { throw new Error('boom'); } });
    expect(result.ok).toBe(false);
    expect(check(result, 'status_ok')).toMatchObject({ ok: false, params: { reason: 'network' } });
    expect(JSON.stringify(result)).not.toContain('boom');
  });

  it('an address that is not an http(s) URL is a failed check', async () => {
    for (const url of ['not a url', 'ftp://example.com', 'file:///etc/passwd']) {
      const result = await verifyApp({ url, healthPath: '/', fetch: () => { throw new Error('must not be called'); } });
      expect(result.ok, url).toBe(false);
      expect(check(result, 'status_ok')).toMatchObject({ ok: false, params: { reason: 'invalid_url' } });
    }
  });

  it('a health path that would leave the origin is a failed check and nothing is fetched', async () => {
    let called = false;
    const spy: typeof fetch = async () => { called = true; return new Response('x'); };
    for (const healthPath of ['//evil.example/x', 'https://evil.example/', '/\\evil.example', 'health']) {
      const result = await verifyApp({ url: 'https://app.example', healthPath, fetch: spy });
      expect(result.ok, healthPath).toBe(false);
      expect(check(result, 'status_ok').params).toMatchObject({ reason: 'invalid_url' });
    }
    expect(called).toBe(false);
  });
});

describe('verifyApp: redirects', () => {
  it('follows redirects within the origin, sending the headers on each hop', async () => {
    const seen: Array<{ url: string; auth: string | undefined }> = [];
    const app = await serve((req, res) => {
      seen.push({ url: req.url ?? '', auth: req.headers['x-bypass'] as string | undefined });
      if (req.url === '/health') return reply(res, 308, '', { location: '/health/' });
      if (req.url === '/health/') return reply(res, 302, '', { location: `${app.url}/ready` });
      reply(res, 200, 'ready');
    });
    const result = await verifyApp({ url: app.url, healthPath: '/health', headers: { 'x-bypass': 'k' } });
    expect(result.ok).toBe(true);
    expect(seen.map((s) => s.url)).toEqual(['/health', '/health/', '/ready']);
    expect(seen.every((s) => s.auth === 'k')).toBe(true);
  });

  it(`follows ${MAX_REDIRECTS} redirects and no more`, async () => {
    const count = { n: 0 };
    const chain = (hops: number) => serve((req, res) => {
      count.n++;
      const step = Number(req.url!.slice(1)) || 0;
      if (step < hops) return reply(res, 302, '', { location: `/${step + 1}` });
      reply(res, 200, 'arrived');
    });

    const reachable = await chain(MAX_REDIRECTS);
    const ok = await verifyApp({ url: reachable.url, healthPath: '/0' });
    expect(ok.ok).toBe(true);
    expect(count.n).toBe(MAX_REDIRECTS + 1);

    count.n = 0;
    const tooLong = await chain(MAX_REDIRECTS + 1);
    const failed = await verifyApp({ url: tooLong.url, healthPath: '/0' });
    expect(failed.ok).toBe(false);
    expect(check(failed, 'status_ok')).toMatchObject({ ok: false, params: { status: 302, reason: 'too_many_redirects' } });
    expect(count.n).toBe(MAX_REDIRECTS + 1);
  });

  it('a redirect loop ends as a failed check', async () => {
    const app = await serve((_req, res) => reply(res, 301, '', { location: '/' }));
    const result = await verifyApp({ url: app.url, healthPath: '/' });
    expect(result.ok).toBe(false);
    expect(check(result, 'status_ok').params).toMatchObject({ reason: 'too_many_redirects' });
  });

  it('a redirect without a usable Location is just a non-2xx answer', async () => {
    const none = await serve((_req, res) => reply(res, 302, ''));
    const noneResult = await verifyApp({ url: none.url, healthPath: '/' });
    expect(check(noneResult, 'status_ok')).toMatchObject({ ok: false, params: { status: 302 } });
    const odd = await serve((_req, res) => reply(res, 302, '', { location: 'http://[bad' }));
    const oddResult = await verifyApp({ url: odd.url, healthPath: '/' });
    expect(check(oddResult, 'status_ok')).toMatchObject({ ok: false, params: { status: 302 } });
  });

  it('a redirect to another origin fails with the target host and is not followed', async () => {
    let otherHits = 0;
    const other = await serve((_req, res) => { otherHits++; reply(res, 200, 'the other service'); });
    const app = await serve((_req, res) => reply(res, 302, '', { location: `${other.url}/landing` }));
    const result = await verifyApp({ url: app.url, healthPath: '/', headers: { 'x-vercel-protection-bypass': 'k' } });
    expect(result.ok).toBe(false);
    expect(check(result, 'redirected_elsewhere')).toMatchObject({ ok: false, params: { host: other.host } });
    expect(codes(result)).not.toContain('not_error_page');
    expect(otherHits).toBe(0);
  });

  it('a protected Vercel deployment (302 to vercel.com) fails without contacting vercel.com', async () => {
    // Spike S1 (spikes doc 15.3): the protected preview answers 302 to https://vercel.com/sso-api?url=…
    const app = await serve((_req, res) => reply(res, 302, '', { location: 'https://vercel.com/sso-api?url=https%3A%2F%2Fapp-abc.vercel.app%2F&nonce=1' }));
    const guarded = loopbackOnly();
    const result = await verifyApp({ url: app.url, healthPath: null, provider: 'vercel', fetch: guarded.fetch });
    expect(result.ok).toBe(false);
    expect(check(result, 'redirected_elsewhere')).toMatchObject({ ok: false, params: { host: 'vercel.com' } });
    expect(guarded.urls).toEqual([`${app.url}/`]);
  });

  it('a redirect that downgrades the scheme, changes the port or changes the host is another origin', async () => {
    const answers: Array<[string, string]> = [
      ['https://app.test', 'http://app.test/'],
      ['http://app.test', 'http://app.test:8080/'],
      ['https://app.test', 'https://other.test/'],
      ['https://app.test', 'https://app.test.evil.example/'],
    ];
    for (const [from, to] of answers) {
      const fake: typeof fetch = async () => new Response(null, { status: 302, headers: { location: to } });
      const result = await verifyApp({ url: from, healthPath: null, fetch: fake });
      expect(check(result, 'redirected_elsewhere').ok, `${from} -> ${to}`).toBe(false);
    }
  });

  it('lets a plain http address upgrade to https on the same host', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fake: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return String(input).startsWith('http:')
        ? new Response(null, { status: 301, headers: { location: 'https://app.test/health' } })
        : new Response('ok', { status: 200 });
    };
    const result = await verifyApp({ url: 'http://app.test', healthPath: '/health', fetch: fake, headers: { 'x-k': 'v' } });
    expect(result.ok).toBe(true);
    expect(calls.map((c) => c.url)).toEqual(['http://app.test/health', 'https://app.test/health']);
    // The injected fetch is told not to follow redirects itself, to stop on a timeout, and what headers to send.
    for (const { init } of calls) {
      expect(init?.redirect).toBe('manual');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(init?.headers).toEqual({ 'x-k': 'v' });
    }
  });
});

describe('verifyApp: headers', () => {
  const SECRET = 'bypass-secret-7f3a9c1e5b';

  it('sends the headers as given and never reports them', async () => {
    const received: Array<string | undefined> = [];
    const app = await serve((req, res) => {
      received.push(req.headers['x-vercel-protection-bypass'] as string | undefined);
      if (req.url === '/moved') return reply(res, 302, '', { location: 'https://vercel.com/login' });
      if (req.url === '/slow') return;
      reply(res, 200, '<p>app</p>', { 'x-deployment-id': 'dpl_old' });
    });
    const headers = { 'x-vercel-protection-bypass': SECRET };
    const results = await Promise.all([
      verifyApp({ url: app.url, healthPath: '/', headers }),
      verifyApp({ url: app.url, healthPath: '/', headers, versionMarker: { header: 'x-deployment-id', value: 'dpl_new' }, expectText: 'nope' }),
      verifyApp({ url: app.url, healthPath: '/moved', headers, fetch: loopbackOnly().fetch }),
      verifyApp({ url: app.url, healthPath: '/slow', headers, timeoutMs: 100 }),
      verifyApp({ url: app.url, healthPath: null, headers, fetch: async () => { throw new Error(`failed with ${SECRET}`); } }),
    ]);
    expect(received.filter((v) => v === SECRET).length).toBe(4); // every request that reached the server carried it
    expect(results.map((r) => r.ok)).toEqual([true, false, false, false, false]);
    for (const result of results) expect(JSON.stringify(result)).not.toContain(SECRET);
  });
});

describe('verifyApp: bounded body', () => {
  it('reads at most 1 MiB of an endless body and treats it as non-empty', async () => {
    let written = 0;
    let closed!: () => void;
    const connectionClosed = new Promise<void>((done) => { closed = done; });
    const app = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      const chunk = Buffer.alloc(64 * 1024, 'a');
      const pump = () => {
        while (!res.destroyed) {
          written += chunk.length;
          if (!res.write(chunk)) return void res.once('drain', pump);
        }
      };
      res.on('close', closed);
      pump();
    });
    const result = await verifyApp({ url: app.url, healthPath: null, timeoutMs: 3000 });
    expect(result.ok).toBe(true);
    expect(check(result, 'not_error_page').ok).toBe(true);
    await connectionClosed; // the check let go of the connection instead of draining it
    expect(written).toBeGreaterThanOrEqual(MAX_BODY_BYTES);
    expect(written).toBeLessThan(32 * 1024 * 1024);
  });

  it('judges only the first MiB, and says so when expected text or a marker lies beyond it', async () => {
    const head = 'a'.repeat(MAX_BODY_BYTES);
    const app = await serve((_req, res) => reply(res, 200, `${head}<i data-build="b1">THE END</i>`));
    const beyond = await verifyApp({
      url: app.url, healthPath: '/', expectText: 'THE END', versionMarker: { bodyAttribute: 'data-build', value: 'b1' },
    });
    expect(beyond.ok).toBe(false);
    expect(check(beyond, 'text_found')).toMatchObject({ ok: false, params: { limitBytes: MAX_BODY_BYTES } });
    expect(check(beyond, 'version_matches')).toMatchObject({ ok: false, params: { limitBytes: MAX_BODY_BYTES } });
  });

  it('reads a body of exactly 1 MiB in full', async () => {
    const body = `${'a'.repeat(MAX_BODY_BYTES - 8)}THE END`.padEnd(MAX_BODY_BYTES, '.');
    expect(Buffer.byteLength(body)).toBe(MAX_BODY_BYTES);
    const app = await serve((_req, res) => reply(res, 200, body));
    const result = await verifyApp({ url: app.url, healthPath: '/', expectText: 'THE END' });
    expect(result.ok).toBe(true);
  });
});
