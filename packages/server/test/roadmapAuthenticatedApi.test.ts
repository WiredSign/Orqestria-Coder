import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { findChrome } from '../src/preview.ts';
import { runApiCheck, runBrowserCheck } from '../src/roadmap/checks.ts';
import type { BrowserStep, CheckDef } from '../src/roadmap/types.ts';
import { DEFAULT_CHECK_RUNNERS, runCheckList, TryoutService } from '../src/tryout.ts';
import type { Project } from '../src/projects.ts';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
});
const email = 'check-user@example.test';
const password = 'private-password';
const before: BrowserStep[] = [{ goto: '/login' }, { fill: 'Email', value: email }, { fill: 'Password', value: password }, { click: 'Log in' }, { expectUrl: '/dashboard' }];
const signal = () => new AbortController().signal;
const check = (requests: Extract<CheckDef, { kind: 'api' }>['requests'], login = true): Extract<CheckDef, { kind: 'api' }> => ({ criterionId: 'c1', kind: 'api', ...(login ? { login: true } : {}), requests });

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function app(options: { redirect?: string; loginRedirect?: string; intermediateRedirect?: boolean; onHang?: () => void } = {}) {
  const sessions = new Map<string, string>();
  const seen = { api: 0, loginCookies: [] as string[], sessions: [] as string[], posted: [] as unknown[] };
  const url = await listen(createServer((req, res) => {
    if (req.url === '/login' && req.method === 'GET') {
      seen.loginCookies.push(req.headers.cookie ?? '');
      res.writeHead(200, { 'content-type': 'text/html' }).end('<form method="post" action="/login"><label>Email<input name="email"></label><label>Password<input type="password" name="password"></label><button>Log in</button></form>');
      return;
    }
    if (req.url === '/login') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const values = new URLSearchParams(body);
        if (values.get('email') !== email || values.get('password') !== password) { res.writeHead(401).end('Login failed'); return; }
        const sid = `private-session-${seen.sessions.length + 1}`;
        seen.sessions.push(sid);
        sessions.set(sid, '');
        res.writeHead(303, { 'set-cookie': `session=${sid}; HttpOnly; Path=/; SameSite=Lax`, location: options.intermediateRedirect ? '/login-hop' : options.loginRedirect ?? '/dashboard' }).end();
      });
      return;
    }
    if (req.url === '/login-hop') { res.writeHead(302, { location: options.loginRedirect! }).end(); return; }
    if (req.url === '/dashboard') { res.end('<h1>Dashboard</h1>'); return; }
    seen.api++;
    const sid = /(?:^|; )session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    if (!sid || !sessions.has(sid)) { res.writeHead(401).end('{}'); return; }
    if (req.url === '/api/redirect') { res.writeHead(302, { location: options.redirect! }).end(); return; }
    if (req.url === '/api/hang') { options.onHang?.(); return; }
    if (req.url === '/api/private') { res.end(JSON.stringify({ credentials: { email, password, session: sid, accessToken: 'private-response-token' } })); return; }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        let json: unknown;
        try { json = JSON.parse(body); } catch { res.writeHead(400).end('{}'); return; }
        if (req.url === '/api/echo') { res.writeHead(200).end(JSON.stringify({ value: json, contentType: req.headers['content-type'] })); return; }
        seen.posted.push(json);
        sessions.set(sid, (json as { text: string }).text);
        res.writeHead(201, { 'set-cookie': 'sequence=next; Path=/api; HttpOnly' }).end('{}');
      });
      return;
    }
    res.end(JSON.stringify({ text: sessions.get(sid), sequence: req.headers.cookie?.includes('sequence=next') === true }));
  }));
  return { url, seen };
}

const saved: Extract<CheckDef, { kind: 'api' }>['requests'] = [
  { method: 'POST', path: '/api/notes', json: { text: 'Kept' }, expectStatus: 201 },
  { method: 'GET', path: '/api/notes', expectStatus: 200, expectJson: { text: 'Kept', sequence: true } },
];

describe.skipIf(!findChrome())('authenticated Roadmap API checks', () => {
  it('logs in before executing a cookie-authenticated POST and read-back sequence', async () => {
    const server = await app();
    const [result] = await runCheckList([check(saved)], DEFAULT_CHECK_RUNNERS, { baseUrl: server.url, cwd: '/', signal: signal(), notStarted: '', login: { before, mask: [email, password] } });
    expect(result?.outcome, result?.outcome.reason ?? '').toMatchObject({ result: 'passed', failedStep: null, pictures: [] });
    expect(server.seen.posted).toEqual([{ text: 'Kept' }]);
    expect(result!.outcome.log).toHaveLength(2);
  }, 30_000);

  it('preserves JSON strings, numbers and null in authenticated request bodies', async () => {
    const server = await app();
    const outcome = await runApiCheck(check(['hello', 12, null].map((value) => ({ method: 'POST', path: '/api/echo', json: value, expectStatus: 200, expectJson: { value, contentType: 'application/json' } }))), { baseUrl: server.url, signal: signal(), before });
    expect(outcome, outcome.reason ?? '').toMatchObject({ result: 'passed' });
    expect(outcome.log).toHaveLength(3);
  }, 30_000);

  it('keeps every check session separate and leaves a public check unauthenticated', async () => {
    const server = await app();
    const results = await runCheckList([check(saved), check([{ method: 'GET', path: '/api/notes', expectStatus: 401 }], false), check([{ method: 'GET', path: '/api/notes', expectJson: { text: '', sequence: false } }])], DEFAULT_CHECK_RUNNERS, { baseUrl: server.url, cwd: '/', signal: signal(), notStarted: '', login: { before, mask: [email, password] } });
    expect(results.map((r) => r.outcome.result)).toEqual(['passed', 'passed', 'passed']);
    expect(server.seen.loginCookies).toEqual(['', '']);
    expect(server.seen.sessions).toEqual(['private-session-1', 'private-session-2']);
  }, 30_000);

  it('stops before API calls after a failed login and keeps login pictures out of evidence', async () => {
    const server = await app();
    const outcome = await runApiCheck(check(saved), { baseUrl: server.url, signal: signal(), before: before.map((step) => 'fill' in step && step.fill === 'Password' ? { ...step, value: 'wrong-password' } : step), mask: [email, password, 'wrong-password'] });
    expect(outcome).toMatchObject({ result: 'failed', pictures: [] });
    expect(outcome.reason).toMatch(/log in/i);
    expect(server.seen.api).toBe(0);
    expect(JSON.stringify(outcome)).not.toContain('wrong-password');
  }, 30_000);

  it('does not record session cookies or arbitrary authenticated response values on an assertion failure', async () => {
    const server = await app();
    const outcome = await runApiCheck(check([{ method: 'GET', path: '/api/private', expectJson: { credentials: {} } }]), { baseUrl: server.url, signal: signal(), before, mask: [email, password] });
    expect(outcome).toMatchObject({ result: 'failed', failedStep: 0 });
    expect(server.seen.sessions).toHaveLength(1);
    expect(outcome.reason).toContain('credentials');
    for (const secret of [email, password, 'private-session-1', 'private-response-token']) expect(JSON.stringify(outcome)).not.toContain(secret);
  }, 30_000);

  it('blocks an external API redirect even when the check expects its redirect status', async () => {
    let received = 0;
    const outside = await listen(createServer((_req, res) => { received++; res.end('{}'); }));
    const server = await app({ redirect: `${outside}/capture` });
    const outcome = await runApiCheck(check([{ method: 'GET', path: '/api/redirect', expectStatus: 302 }]), { baseUrl: server.url, signal: signal(), before });
    expect(outcome.result).toBe('failed');
    expect(outcome.reason).toMatch(/app/i);
    expect(received).toBe(0);
  }, 30_000);

  it.each([false, true])('blocks an external login redirect, including a local intermediate hop (%s)', async (intermediateRedirect) => {
    let received = 0;
    const outside = await listen(createServer((_req, res) => { received++; res.end('Dashboard'); }));
    const server = await app({ loginRedirect: `${outside}/capture`, intermediateRedirect });
    const outcome = await runApiCheck(check(saved), { baseUrl: server.url, signal: signal(), before });
    expect(outcome.result).toBe('failed');
    expect(received).toBe(0);
    expect(server.seen.api).toBe(0);
  }, 30_000);

  it.each(['browser', 'login'] as const)('fails a frameless external popup during %s without an unhandled rejection', async (mode) => {
    let received = 0;
    let apiRequests = 0;
    const outside = await listen(createServer((_req, res) => { received++; res.end('External'); }));
    const baseUrl = await listen(createServer((req, res) => {
      if (req.url === '/api/probe') { apiRequests++; res.end('{}'); return; }
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<button onclick="window.open('${outside}/capture');this.textContent='Done'">Open</button>`);
    }));
    const steps: BrowserStep[] = [{ goto: '/' }, { click: 'Open' }, { expectText: 'Done' }];
    const unhandled: unknown[] = [];
    const capture = (error: unknown) => { unhandled.push(error); };
    process.on('unhandledRejection', capture);
    try {
      const outcome = mode === 'browser'
        ? await runBrowserCheck({ criterionId: 'c1', kind: 'browser', steps }, { baseUrl, signal: signal() })
        : await runApiCheck(check([{ method: 'GET', path: '/api/probe', expectStatus: 200 }]), { baseUrl, signal: signal(), before: steps });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(outcome.result).toBe('failed');
      expect(received).toBe(0);
      expect(apiRequests).toBe(0);
    } finally { process.off('unhandledRejection', capture); }
  }, 30_000);

  it('cancels a pending authenticated request and closes its session before returning', async () => {
    const controller = new AbortController();
    const server = await app({ onHang: () => controller.abort() });
    const outcome = await runApiCheck(check([{ method: 'GET', path: '/api/notes', expectStatus: 200 }, { method: 'GET', path: '/api/hang', expectStatus: 200 }]), { baseUrl: server.url, signal: controller.signal, before });
    expect(outcome.result).toBe('failed');
    expect(outcome.reason).toMatch(/stopp/i);
    expect(outcome.failedStep).toBe(1);
  }, 30_000);

  it('uses the preview database-copy login preparation for API-only try-outs', async () => {
    const server = await app();
    const project: Project = { id: 'p', name: 'App', repoPath: '/', defaultBranch: 'main', priority: 0, settings: {}, status: 'active', createdAt: '', updatedAt: '' };
    const prepared: unknown[] = [];
    const released: string[] = [];
    const service = new TryoutService({
      previews: { enabled: () => true, capture: async () => [], run: async () => { throw new Error('Unexpected preview runner'); } },
      launch: () => ({ hasRecipe: () => true, startForPreview: async () => ({ state: 'running', environmentId: 'copy', url: server.url, dbCopy: true, env: { DB_DATABASE: 'copied-db' } }), release: async (id) => { released.push(id); } }),
      changedFiles: async () => [],
      login: { prepare: async (_project, input) => { prepared.push({ dbCopy: input.dbCopy, env: input.env }); return { before, mask: [email, password], values: { email, password } }; } },
    });
    const result = await service.run({ project, workItemId: 'w', cwd: '/', screens: [], named: true, signal: signal(), checks: [check(saved)] });
    expect(result.checks?.[0]?.outcome.result).toBe('passed');
    expect(prepared).toEqual([{ dbCopy: true, env: { DB_DATABASE: 'copied-db' } }]);
    expect(released).toEqual(['copy']);
  }, 30_000);

  it('starts the app with a sign-in kept in its settings, made before the start, and logs in with it', async () => {
    const server = await app();
    const project: Project = { id: 'p', name: 'App', repoPath: '/', defaultBranch: 'main', priority: 0, settings: {}, status: 'active', createdAt: '', updatedAt: '' };
    const starts: unknown[] = [];
    const prepare = vi.fn();
    const service = new TryoutService({
      previews: { enabled: () => true, capture: async () => [], run: async () => { throw new Error('Unexpected preview runner'); } },
      launch: () => ({ hasRecipe: () => true, startForPreview: async (_p, _w, _s, options) => { starts.push(options); return { state: 'running', environmentId: 'copy', url: server.url, dbCopy: false, env: {} }; }, release: async () => undefined }),
      changedFiles: async () => [],
      login: { prepare, beforeStart: async () => ({ env: { STAFF_TOKEN_HASH: 'hash-of-this-run' }, login: { before, mask: [email, password], values: { email, password } } }) },
    });
    const result = await service.run({ project, workItemId: 'w', cwd: '/', screens: [], named: true, signal: signal(), checks: [check(saved)] });
    expect(starts).toEqual([{ signIn: { STAFF_TOKEN_HASH: 'hash-of-this-run' } }]);
    expect(prepare).not.toHaveBeenCalled();
    expect(result.checks?.[0]?.outcome.result).toBe('passed');
  }, 30_000);
});

it('preserves the actual preparation refusal and never sends API traffic without a database copy', async () => {
  const server = await app();
  const [result] = await runCheckList([check(saved)], DEFAULT_CHECK_RUNNERS, { baseUrl: server.url, cwd: '/', signal: signal(), notStarted: '', login: { reason: 'No database copy is available.' } });
  expect(result!.outcome).toMatchObject({ result: 'not_run', reason: 'No database copy is available.' });
  expect(server.seen.api).toBe(0);
  expect(server.seen.sessions).toEqual([]);
});
