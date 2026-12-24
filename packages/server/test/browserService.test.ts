/**
 * The browser tools over the real HTTP server and in the runs' MCP setup: only a run's own token opens
 * them, a held wait is answered through the person's routes, and the Claude and Codex runs get them while
 * Chrome is there. A fake driver stands in for Chrome.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- JSON-RPC answers are asserted field by field */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { RunClock, type TaskMode } from '@orqestria/providers';
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { loadOrCreateToken } from '../src/auth.ts';
import type { BrowserDriver, BrowserTab } from '../src/browser/driver.ts';
import { BROWSER_MCP_PATH } from '../src/browser/mcpServer.ts';
import type { OverlayInit } from '../src/browser/overlay.ts';
import { browserToolsFor } from '../src/browser/tools.ts';
import { createHttpServer } from '../src/http.ts';
import { snapshotWorktree } from '../src/launch/agentTry.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); });
  for (const rt of runtimes.splice(0)) {
    await rt.chat.idle();
    await rt.orchestrator.waitForIdle();
    rt.close();
  }
  if (dir) cleanup(dir);
  dir = undefined;
});

class FakeDriver implements BrowserDriver {
  readonly tabs: (BrowserTab & { closed: boolean; fronted: number })[] = [];
  readonly inits: (OverlayInit | null)[] = [];
  chrome = true;
  available() { return this.chrome; }
  profileDir() { return '/h/browser/profile'; }
  async close() {}
  async open(url: string, init: OverlayInit | null) {
    this.inits.push(init);
    const closers: (() => void)[] = [];
    const tab = {
      id: `t_${String(this.tabs.length + 1).padStart(8, '0')}`, closed: false, fronted: 0,
      url: () => url, goto: async () => {}, back: async () => {}, snapshot: async () => '', screenshot: async () => Buffer.from(''), resize: async () => null,
      box: async () => ({ x: 0, y: 0, width: 10, height: 10 }), isPassword: async () => true, click: async () => 'done' as const, type: async () => 'done' as const,
      press: async () => 'done' as const, select: async () => 'done' as const, scroll: async () => {}, overlay: async () => {},
      front: async () => { tab.fronted++; }, close: async () => { tab.closed = true; for (const c of closers) c(); }, onClosed: (l: () => void) => closers.push(l),
    };
    this.tabs.push(tab);
    return tab;
  }
}

async function setup(o: { chrome?: boolean; script?: ScriptFn; waitLimitMs?: number } = {}) {
  dir = scratchDir();
  const driver = new FakeDriver();
  driver.chrome = o.chrome ?? true;
  const backend = o.script ? new ScriptedBackend({ script: o.script }) : undefined;
  const rt = makeRuntime(dir, {}, { browserDriver: driver, ...(backend ? { backend } : {}), ...(o.waitLimitMs ? { browserWaitLimitMs: o.waitLimitMs } : {}) });
  runtimes.push(rt);
  const repo = await makeRepo(dir);
  const project = await rt.projects.register({ repoPath: repo, name: 'Demo' }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Set up the droplet' }, 'test');
  const apiToken = loadOrCreateToken(rt.config.tokenPath);
  const server = createHttpServer(rt, { token: apiToken, defaultHome: join(dir, 'the-default-home') });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const agent = rt.agents.create({ name: 'Nova', role: 'Lead developer', provider: 'claude-code', preferredModel: null, fallbackModels: [] } as never, 'test');
  const access = (mode: TaskMode = 'workspace_write', clock?: RunClock) => rt.browser.runAccess({ ...agent, provider: 'claude-code' }, project.id, {
    mode, owner: { type: 'work_item', workItemId: item.id }, ...(clock ? { clock } : {}),
    roadmap: { runId: 'r1', attemptId: 'at1', role: 'lead', taskFingerprint: 'f', signal: new AbortController().signal },
  })!;
  const tokenOf = (a: ReturnType<typeof access>) => (a.claude.headers as { Authorization: string }).Authorization.slice(7);
  let id = 0;
  const rpc = async (token: string | null, method: string, params?: unknown) => {
    const res = await fetch(`${base}${BROWSER_MCP_PATH}`, {
      method: 'POST',
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, ...(params ? { params } : {}) }),
    });
    const text = await res.text();
    const data = res.headers.get('content-type')?.startsWith('text/event-stream') ? /data: (.*)/.exec(text)?.[1] : text;
    return { status: res.status, body: data ? JSON.parse(data) : null };
  };
  const api = (method: string, path: string, body?: unknown) => fetch(`${base}${path}`, {
    method, headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { rt, driver, project, item, agent, access, tokenOf, rpc, api, apiToken, base, backend };
}

describe('the browser service', () => {
  it('answers only a live run token', async () => {
    const f = await setup();
    const a = f.access();
    expect((await f.rpc(f.tokenOf(a), 'ping')).status).toBe(200);
    expect((await f.rpc(null, 'ping')).status).toBe(401);
    expect((await f.rpc(f.apiToken, 'ping')).status).toBe(401);
    a.release();
    expect((await f.rpc(f.tokenOf(a), 'ping')).status).toBe(401);
  });

  it('a held wait is answered over the person\'s route, and the clock waits with it', async () => {
    const f = await setup();
    const clock = new RunClock();
    const a = f.access('workspace_write', clock);
    const token = f.tokenOf(a);
    const opened = await f.rpc(token, 'tools/call', { name: 'browser_open', arguments: { url: 'https://cloud.digitalocean.com' } });
    const tab = opened.body.result.structuredContent.tab;
    const waiting = f.rpc(token, 'tools/call', { name: 'browser_wait_for_user', arguments: { tab, kind: 'approval', reason: 'Create a droplet', cost: '$6/mo' } });
    let listed: any[] = [];
    for (let i = 0; i < 50 && !listed.length; i++) {
      listed = await (await f.api('GET', `/api/browser/waits?projectId=${f.project.id}`)).json() as any[];
      if (!listed.length) await new Promise((r) => setTimeout(r, 20));
    }
    expect(listed).toMatchObject([{ kind: 'approval', reason: 'Create a droplet', cost: '$6/mo', tabId: tab, runId: 'r1', agentName: f.agent.name }]);
    expect(clock.held).toBe(true);
    expect((await f.api('POST', `/api/browser/waits/${listed[0].id}/show`, {})).status).toBe(200);
    expect(f.driver.tabs[0]!.fronted).toBeGreaterThan(0);
    expect((await f.api('POST', `/api/browser/waits/${listed[0].id}/answer`, { answer: 'approved' })).status).toBe(200);
    expect((await waiting).body.result.structuredContent).toEqual({ answer: 'approved' });
    expect(clock.held).toBe(false);
    const again = await f.api('POST', `/api/browser/waits/${listed[0].id}/answer`, { answer: 'approved' });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: { message: string } }).error.message).toBe(m.srv_mcp_browser_wait_over());
    const posted = f.rt.events.readAfter({ after: 0, limit: 10_000 }).filter((e) => e.type === 'notice.posted').map((e) => e.payload.notice as any);
    expect(posted).toMatchObject([{ type: 'needs_you', what: 'browser', title: 'Create a droplet', subject: { kind: 'run', runId: 'r1', workItemId: expect.any(String), title: 'Set up the droplet' } }]);
  });

  it('a wait still reaches the person when its work item is gone', async () => {
    const f = await setup();
    const a = f.rt.browser.runAccess({ ...f.agent }, f.project.id, { mode: 'workspace_write', owner: { type: 'work_item', workItemId: 'no-such-item' } })!;
    const token = f.tokenOf(a);
    const tab = (await f.rpc(token, 'tools/call', { name: 'browser_open', arguments: { url: 'https://example.com' } })).body.result.structuredContent.tab;
    const waiting = f.rpc(token, 'tools/call', { name: 'browser_wait_for_user', arguments: { tab, kind: 'handover', reason: 'Solve the CAPTCHA' } });
    let listed: any[] = [];
    for (let i = 0; i < 50 && !listed.length; i++) {
      listed = f.rt.browser.waits.list(f.project.id);
      if (!listed.length) await new Promise((r) => setTimeout(r, 20));
    }
    f.rt.browser.answer(listed[0].id, 'done');
    expect((await waiting).body.result.structuredContent).toEqual({ answer: 'done' });
  });

  /** Opens a tab and starts a held wait on it; resolves once the person's list shows it. */
  async function waiting(f: Awaited<ReturnType<typeof setup>>, clock: RunClock, signal?: AbortSignal) {
    const token = f.tokenOf(f.access('workspace_write', clock));
    const tab = (await f.rpc(token, 'tools/call', { name: 'browser_open', arguments: { url: 'https://example.com' } })).body.result.structuredContent.tab;
    const call = fetch(f.base + BROWSER_MCP_PATH, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'browser_wait_for_user', arguments: { tab, kind: 'handover', reason: 'Type the code' } } }),
      ...(signal ? { signal } : {}),
    }).then(async (res) => JSON.parse(/data: (.*)/.exec(await res.text())![1]!)).catch(() => null);
    for (let i = 0; i < 50 && !f.rt.browser.waits.list(f.project.id).length; i++) await new Promise((r) => setTimeout(r, 20));
    expect(f.rt.browser.waits.list(f.project.id)).toHaveLength(1);
    return { token, tab, call };
  }

  it('closing the tab during a wait tells the agent and ends the wait', async () => {
    const f = await setup();
    const clock = new RunClock();
    const w = await waiting(f, clock);
    await f.driver.tabs[0]!.close();
    const reply = await w.call;
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toBe(m.srv_mcp_browser_closed());
    expect(f.rt.browser.waits.list(f.project.id)).toEqual([]);
    expect(clock.held).toBe(false);
  });

  it('a CLI that drops the call ends the wait', async () => {
    const f = await setup();
    const clock = new RunClock();
    const drop = new AbortController();
    await waiting(f, clock, drop.signal);
    drop.abort();
    for (let i = 0; i < 50 && f.rt.browser.waits.list(f.project.id).length; i++) await new Promise((r) => setTimeout(r, 20));
    expect(f.rt.browser.waits.list(f.project.id)).toEqual([]);
    expect(clock.held).toBe(false);
  });

  it('a cancelled request ends the wait', async () => {
    const f = await setup();
    const clock = new RunClock();
    const w = await waiting(f, clock);
    expect((await f.rpc(w.token, 'notifications/cancelled', { requestId: 77, reason: 'user stopped' })).status).toBe(202);
    for (let i = 0; i < 50 && f.rt.browser.waits.list(f.project.id).length; i++) await new Promise((r) => setTimeout(r, 20));
    expect(f.rt.browser.waits.list(f.project.id)).toEqual([]);
    expect(clock.held).toBe(false);
  });

  it('an answer that is not one of the three is refused', async () => {
    const f = await setup();
    expect((await f.api('POST', '/api/browser/waits/x/answer', { answer: 'maybe' })).status).toBe(400);
  });

  it('the run\'s tabs close when it ends, and the window keeps the agent\'s look', async () => {
    const f = await setup();
    // A 1x1 PNG, saved as the agent's uploaded portrait.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const { url } = await f.rt.avatars.save(png);
    const a = f.rt.browser.runAccess({ ...f.agent, avatarUrl: url }, f.project.id, { mode: 'workspace_write', owner: { type: 'work_item', workItemId: f.item.id } })!;
    const token = f.tokenOf(a);
    await f.rpc(token, 'tools/call', { name: 'browser_open', arguments: { url: 'https://bitbucket.org' } });
    expect(f.driver.inits[0]).toEqual({ agentName: f.agent.name, portrait: `data:image/png;base64,${png.toString('base64')}`, waitingLabel: m.srv_mcp_browser_waiting_label() });
    a.release();
    await new Promise((r) => setTimeout(r, 10));
    expect(f.driver.tabs[0]!.closed).toBe(true);
  });

  it('shows whether Chrome is there and opens the window for the person', async () => {
    const f = await setup();
    expect(await (await f.api('GET', '/api/browser/status')).json()).toEqual({ chrome: true, profileDir: '/h/browser/profile' });
    expect((await f.api('POST', '/api/browser/open', {})).status).toBe(200);
    expect(f.driver.inits).toEqual([null]);
  });

  it('stores sign-ins by name and never lists a password or a key', async () => {
    const f = await setup();
    const key = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    expect((await f.api('PUT', '/api/browser/passwords/do', { value: 'pw1', site: 'cloud.digitalocean.com', username: 'me', totp: key })).status).toBe(200);
    const listed = await (await f.api('GET', '/api/browser/passwords')).text();
    expect(JSON.parse(listed)).toEqual({ names: ['do'], logins: [{ name: 'do', site: 'cloud.digitalocean.com', username: 'me', totp: true }] });
    expect(listed).not.toContain('pw1');
    expect(listed).not.toContain(key);
    expect(f.rt.browser.secrets.value('do')).toBe('pw1');
    expect((await f.api('PUT', '/api/browser/passwords/do', { username: 'you', totp: null })).status).toBe(200);
    expect(((await (await f.api('GET', '/api/browser/passwords')).json()) as { logins: unknown }).logins).toEqual([{ name: 'do', site: 'cloud.digitalocean.com', username: 'you', totp: false }]);
    expect(f.rt.browser.secrets.value('do')).toBe('pw1');
    expect((await f.api('PUT', '/api/browser/passwords/x', { value: 'pw1' })).status).toBe(400);
    expect((await f.api('DELETE', '/api/browser/passwords/do')).status).toBe(200);
    expect(await (await f.api('GET', '/api/browser/passwords')).json()).toEqual({ names: [], logins: [] });
  });

  it('records a chat sign-in request and marks it saved when the sign-in is stored', async () => {
    const f = await setup();
    const a = f.rt.browser.runAccess({ ...f.agent }, f.project.id, { mode: 'read_only', owner: { type: 'chat_reply', conversationId: 'conv-1', messageId: 'm1' } })!;
    const token = f.tokenOf(a);
    const res = await f.rpc(token, 'tools/call', { name: 'browser_request_login', arguments: { name: 'do', site: 'https://cloud.digitalocean.com', reason: 'Sign in to DigitalOcean' } });
    expect(res.body.result.structuredContent).toMatchObject({ projectId: f.project.id, agentName: f.agent.name, name: 'do', site: 'cloud.digitalocean.com', reason: 'Sign in to DigitalOcean', saved: false });
    const pending = await (await f.api('GET', `/api/browser/login-requests?projectId=${f.project.id}&conversationId=conv-1`)).json() as { requests: unknown[] };
    expect(pending.requests).toMatchObject([{ projectId: f.project.id, owner: { type: 'chat_reply', conversationId: 'conv-1' }, agentName: f.agent.name, name: 'do', site: 'cloud.digitalocean.com', reason: 'Sign in to DigitalOcean', saved: false }]);
    expect((await f.api('PUT', '/api/browser/passwords/do', { value: 'pw1', site: 'cloud.digitalocean.com', username: 'ops@example.com' })).status).toBe(200);
    const after = await (await f.api('GET', `/api/browser/login-requests?projectId=${f.project.id}&conversationId=conv-1`)).json() as { requests: unknown[] };
    expect(after.requests).toMatchObject([{ name: 'do', site: 'cloud.digitalocean.com', saved: true }]);
    a.release();
  });

  it('a kept screenshot becomes a picture beside the task, named as the agent asked', async () => {
    const f = await setup();
    const token = f.tokenOf(f.access());
    const opened = await f.rpc(token, 'tools/call', { name: 'browser_open', arguments: { url: 'https://example.com' } });
    const tab = (opened.body as any).result.structuredContent.tab;
    (f.driver.tabs[0] as any).screenshot = async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const shot = await f.rpc(token, 'tools/call', { name: 'browser_screenshot', arguments: { tab, keep: 'Hét telefonon' } });
    expect((shot.body as any).result.content[1].text).toContain('Hét telefonon.png');
    expect(f.rt.attachments.forOwner('work_item', f.item.id).map((a) => a.name)).toEqual(['Hét telefonon.png']);
  });

  it('names its tools, so a scoped Claude run can allow them one by one', async () => {
    const f = await setup();
    // A Claude reply that may also publish allows only server/tool entries; a bare server name fails the run.
    expect(f.access('read_only').server.tools).toEqual(browserToolsFor('read_only').map((t) => t.name));
    expect(f.access('workspace_write').server.tools).toEqual(browserToolsFor('workspace_write').map((t) => t.name));
  });

  it('no Chrome, no browser in any run', async () => {
    const f = await setup({ chrome: false });
    expect(f.rt.browser.runAccess({ ...f.agent, provider: 'claude-code' }, f.project.id, { mode: 'workspace_write', owner: { type: 'work_item', workItemId: f.item.id } })).toBeNull();
  });

  it('a wait that runs out blocks the run, and its clock was held meanwhile', async () => {
    const seen: { clock: boolean; heldDuringWait: boolean; answer: unknown } = { clock: false, heldDuringWait: false, answer: null };
    let base = '';
    const script: ScriptFn = async (req) => {
      if (req.role === 'reviewer') return { answer: JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] }) };
      if (req.mode !== 'workspace_write') return { answer: `# ${req.phase}\n\nContent.` };
      seen.clock = req.clock instanceof RunClock;
      const definition = (req.mcp?.claude?.definitions as Record<string, { headers: { Authorization: string } }>).orqestria_browser!;
      const call = async (name: string, args: unknown) => {
        const res = await fetch(`${base}${BROWSER_MCP_PATH}`, { method: 'POST', headers: { Authorization: definition.headers.Authorization, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
        return ((await res.json()) as any).result.structuredContent;
      };
      const { tab } = await call('browser_open', { url: 'https://cloud.digitalocean.com' });
      const answer = call('browser_wait_for_user', { tab, kind: 'handover', reason: 'Solve the CAPTCHA' });
      await new Promise((r) => setTimeout(r, 5));
      seen.heldDuringWait = req.clock?.held === true;
      seen.answer = (await answer).answer;
      return { answer: 'Stopped: the wait ran out.' };
    };
    const f = await setup({ script, waitLimitMs: 40 });
    base = f.base;
    const item = f.rt.workItems.create({ projectId: f.project.id, type: 'subtask', title: 'Create a droplet', acceptance: ['a droplet exists'] }, 'gabor');
    await f.rt.orchestrator.start(item.id, 'gabor');
    await f.rt.orchestrator.waitForIdle();
    expect(seen).toEqual({ clock: true, heldDuringWait: true, answer: 'timed_out' });
    const run = f.rt.orchestrator.latestRun(item.id)!;
    expect(run.state).toBe('blocked');
    expect(run.blockedDetail).toEqual({ code: 'browser_wait_timed_out' });
    // The tab stays for the person to finish in.
    expect(f.driver.tabs[0]!.closed).toBe(false);
  });

  it('starts the project like Open when an agent opens a stopped localhost URL, and releases the server when the run ends', async () => {
    const f = await setup();
    const repoPath = f.rt.projects.get(f.project.id).repoPath;
    mkdirSync(join(repoPath, '.orqestria'), { recursive: true });
    writeFileSync(
      join(repoPath, 'app.cjs'),
      "require('node:http').createServer((q,s)=>{s.statusCode=200;s.end('ok')}).listen(Number(process.env.PORT),'127.0.0.1')",
    );
    writeFileSync(
      join(repoPath, '.orqestria', 'launch.json'),
      JSON.stringify({
        url: 'http://127.0.0.1:{port}/docs/elokeszites/ux/index.html',
        services: [{ id: 'web', kind: 'web', run: ['node', 'app.cjs'], ready: { http: 'http://127.0.0.1:{port}/' } }],
        env: { PORT: '{port}' },
        readyTimeoutSeconds: 5,
      }),
    );

    const a = f.access('read_only');
    const token = f.tokenOf(a);
    const res = await f.rpc(token, 'tools/call', {
      name: 'browser_open',
      arguments: { url: 'http://127.0.0.1:49241/docs/elokeszites/keret/index.html#/levelek?ugyfel=kovacs-kft-41' },
    });

    const openedUrl = res.body.result.structuredContent.url as string;
    expect(openedUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/docs\/elokeszites\/keret\/index\.html#\/levelek\?ugyfel=kovacs-kft-41$/);
    expect(openedUrl).not.toContain(':49241');
    const check = await fetch(openedUrl.split('#')[0]!);
    expect(check.status).toBe(200);

    a.release();
    for (let i = 0; i < 40; i++) {
      const copies = readdirSync(join(f.rt.config.worktreeRoot, f.project.id)).filter((name) => name.startsWith('_browser-try-'));
      if (copies.length === 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const copies = readdirSync(join(f.rt.config.worktreeRoot, f.project.id)).filter((name) => name.startsWith('_browser-try-'));
    expect(copies).toEqual([]);
  });

  it('asks a writing task run that opens its own local app to make the project openable, once, while no recipe starts it', async () => {
    const f = await setup();
    const tree = await f.rt.worktrees.create(f.item.id, { actor: 'test' });
    // The agent started the app by hand: it answers, but nothing tells Open project how to start it.
    const { createServer } = await import('node:http');
    const app = createServer((_q, s) => s.end('hand-started')).listen(0, '127.0.0.1');
    await new Promise((r) => app.once('listening', r));
    const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}/`;
    const open = async (a: ReturnType<typeof f.access>) => (await f.rpc(f.tokenOf(a), 'tools/call', { name: 'browser_open', arguments: { url } })).body.result.structuredContent;
    try {
      const reader = f.access('read_only');
      expect((await open(reader)).openProject).toBeUndefined();
      reader.release();

      const writer = f.access('workspace_write');
      const first = await open(writer);
      expect(first.openProject).toContain('.orqestria/launch.json');
      expect(first.openProject).toContain('try_launch');
      expect((await open(writer)).openProject).toBeUndefined();
      writer.release();

      mkdirSync(join(tree.path, '.orqestria'), { recursive: true });
      writeFileSync(join(tree.path, '.orqestria', 'launch.json'), JSON.stringify({
        url: 'http://127.0.0.1:{port}/', env: { PORT: '{port}' },
        services: [{ id: 'web', kind: 'web', run: ['node', 'app.cjs'], ready: { http: 'http://127.0.0.1:{port}/' } }],
      }));
      const later = f.access('workspace_write');
      expect((await open(later)).openProject).toBeUndefined();
      later.release();
    } finally {
      app.close();
    }
  });

  it('lets an isolated reviewer interact with its task app while other origins remain read-only', async () => {
    const f = await setup();
    const tree = await f.rt.worktrees.create(f.item.id, { actor: 'test' });
    mkdirSync(join(tree.path, '.orqestria'), { recursive: true });
    writeFileSync(join(tree.path, 'app.cjs'), "require('node:http').createServer((q,s)=>s.end('reviewed report')).listen(Number(process.env.PORT),'127.0.0.1')");
    writeFileSync(join(tree.path, '.orqestria', 'launch.json'), JSON.stringify({
      url: 'http://127.0.0.1:{port}/', env: { PORT: '{port}' }, readyTimeoutSeconds: 5,
      services: [{ id: 'web', run: ['node', 'app.cjs'], ready: { http: 'http://127.0.0.1:{port}/' } }],
    }));
    const reviewCopy = await snapshotWorktree(f.project.repoPath, tree.path, join(dir!, 'review-copy'));
    writeFileSync(join(tree.path, 'app.cjs'), "require('node:http').createServer((q,s)=>s.end('later unreviewed content')).listen(Number(process.env.PORT),'127.0.0.1')");
    const access = f.rt.browser.runAccess(f.agent, f.project.id, {
      mode: 'read_only', browserVerification: { cwd: reviewCopy.cwd }, owner: { type: 'work_item', workItemId: f.item.id },
      roadmap: { runId: 'r1', attemptId: 'at1', role: 'reviewer', taskFingerprint: 'f', signal: new AbortController().signal },
    })!;
    const call = (name: string, args: object) => f.rpc(f.tokenOf(access), 'tools/call', { name, arguments: args });
    try {
      expect(access.server.tools).toContain('browser_click');
      const local = (await call('browser_open', { url: 'http://127.0.0.1:49242/' })).body.result.structuredContent;
      expect(await (await fetch(local.url)).text()).toBe('reviewed report');
      expect((await call('browser_click', { tab: local.tab, ref: 'e1' })).body.result.isError).not.toBe(true);
      expect((await call('browser_type', { tab: local.tab, ref: 'e1', text: '250' })).body.result.isError).not.toBe(true);
      const remote = (await call('browser_open', { url: 'https://example.com/' })).body.result.structuredContent;
      expect((await call('browser_click', { tab: remote.tab, ref: 'e1' })).body.result.isError).toBe(true);
      expect((await call('browser_type', { tab: local.tab, ref: 'e1', secret: 'saved-account' })).body.result.isError).toBe(true);
      expect((await call('browser_snapshot', { tab: remote.tab })).body.result.isError).not.toBe(true);
      const currentUrl = f.driver.tabs[0]!.url;
      f.driver.tabs[0]!.url = () => 'https://example.com/redirected';
      expect((await call('browser_press', { tab: local.tab, key: 'Enter' })).body.result.isError).toBe(true);
      f.driver.tabs[0]!.url = currentUrl;
    } finally { access.release(); await reviewCopy.dispose(); }
  });

  it('tells a reviewer why the app did not start instead of opening an address nothing answers at', async () => {
    const f = await setup();
    const tree = await f.rt.worktrees.create(f.item.id, { actor: 'test' });
    mkdirSync(join(tree.path, '.orqestria'), { recursive: true });
    writeFileSync(join(tree.path, 'app.cjs'), "console.error('the tide table is missing'); process.exit(3)");
    writeFileSync(join(tree.path, '.orqestria', 'launch.json'), JSON.stringify({
      url: 'http://127.0.0.1:{port}/', env: { PORT: '{port}' }, readyTimeoutSeconds: 5,
      services: [{ id: 'web', run: ['node', 'app.cjs'], ready: { http: 'http://127.0.0.1:{port}/' } }],
    }));
    const reviewCopy = await snapshotWorktree(f.project.repoPath, tree.path, join(dir!, 'review-copy'));
    const access = f.rt.browser.runAccess(f.agent, f.project.id, {
      mode: 'read_only', browserVerification: { cwd: reviewCopy.cwd }, owner: { type: 'work_item', workItemId: f.item.id },
      roadmap: { runId: 'r1', attemptId: 'at1', role: 'reviewer', taskFingerprint: 'f', signal: new AbortController().signal },
    })!;
    try {
      const result = (await f.rpc(f.tokenOf(access), 'tools/call', { name: 'browser_open', arguments: { url: 'http://127.0.0.1:49244/' } })).body.result;
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('the tide table is missing');
      expect(f.driver.tabs).toHaveLength(0);
    } finally { access.release(); await reviewCopy.dispose(); }
  });

  it('gives a reviewer a test sign-in its preview was started with, typed by name and never shown', async () => {
    // A staff page whose token hash the app reads from its settings: the sign-in is made before the start.
    const recipe = { beforeStart: true, createCommand: ['node', '-e', "console.log('STAFF_TOKEN_HASH=' + require('node:crypto').createHash('sha256').update(process.argv[1]).digest('hex'))", '{{password}}'], loginSteps: [{ goto: '/staff' }, { fill: 'Token', value: '{{password}}' }, { click: 'Open' }, { expectText: 'Today' }] };
    const f = await setup({ script: () => ({ answer: '```json\n' + JSON.stringify(recipe) + '\n```' }) });
    const tree = await f.rt.worktrees.create(f.item.id, { actor: 'test' });
    mkdirSync(join(tree.path, '.orqestria'), { recursive: true });
    writeFileSync(join(tree.path, 'app.cjs'), "require('node:http').createServer((q,s)=>s.end(process.env.STAFF_TOKEN_HASH||'none')).listen(Number(process.env.PORT),'127.0.0.1')");
    writeFileSync(join(tree.path, '.orqestria', 'launch.json'), JSON.stringify({
      url: 'http://127.0.0.1:{port}/', env: { PORT: '{port}' }, readyTimeoutSeconds: 5,
      services: [{ id: 'web', run: ['node', 'app.cjs'], ready: { http: 'http://127.0.0.1:{port}/' } }],
    }));
    const reviewCopy = await snapshotWorktree(f.project.repoPath, tree.path, join(dir!, 'review-copy'));
    const access = f.rt.browser.runAccess(f.agent, f.project.id, {
      mode: 'read_only', browserVerification: { cwd: reviewCopy.cwd }, owner: { type: 'work_item', workItemId: f.item.id },
      roadmap: { runId: 'r1', attemptId: 'at1', role: 'reviewer', taskFingerprint: 'f', signal: new AbortController().signal },
    })!;
    const call = async (name: string, args: object) => (await f.rpc(f.tokenOf(access), 'tools/call', { name, arguments: args })).body.result;
    const typed: string[] = [];
    try {
      expect(access.server.instruction).toContain('secret "preview"');
      const first = (await call('browser_open', { url: 'http://127.0.0.1:49243/' })).structuredContent;
      expect(await (await fetch(first.url)).text()).toBe('none');
      // No recipe yet: the first use writes one that keeps the sign-in in the settings, so the preview starts again.
      const restart = await call('browser_type', { tab: first.tab, ref: 'e1', secret: 'preview' });
      expect(restart.isError).toBe(true);
      expect(JSON.stringify(restart)).toContain(m.srv_mcp_browser_preview_restarted());
      const second = (await call('browser_open', { url: 'http://127.0.0.1:49243/' })).structuredContent;
      const tab = f.driver.tabs.at(-1)!;
      tab.type = async (_ref: string, value: string) => { typed.push(value); return 'done' as const; };
      const result = await call('browser_type', { tab: second.tab, ref: 'e1', secret: 'preview' });
      expect(result.isError).not.toBe(true);
      expect(typed).toHaveLength(1);
      expect(await (await fetch(second.url)).text()).toBe(createHash('sha256').update(typed[0]!).digest('hex'));
      expect(JSON.stringify(result)).not.toContain(typed[0]);
      expect((await call('browser_type', { tab: second.tab, ref: 'e1', secret: 'preview', field: 'username' })).isError).toBe(true);
      expect((await call('browser_type', { tab: second.tab, ref: 'e1', secret: 'saved-account' })).isError).toBe(true);
    } finally { access.release(); await reviewCopy.dispose(); }
  });

  it.each(['main', 'other-task'])('does not substitute a running %s preview for the task being checked', async foreign => {
    const f = await setup();
    const ownTree = await f.rt.worktrees.create(f.item.id, { actor: 'test' });
    const other = f.rt.workItems.create({ projectId: f.project.id, type: 'task', title: 'Independent booking change' }, 'test');
    const otherTree = await f.rt.worktrees.create(other.id, { actor: 'test' });
    const writeApp = (folder: string, marker: string) => {
      mkdirSync(join(folder, '.orqestria'), { recursive: true });
      writeFileSync(join(folder, 'app.cjs'), `require('node:http').createServer((q,s)=>s.end(${JSON.stringify(marker)})).listen(Number(process.env.PORT),'127.0.0.1')`);
      writeFileSync(join(folder, '.orqestria', 'launch.json'), JSON.stringify({
        url: 'http://127.0.0.1:{port}/', env: { PORT: '{port}' }, readyTimeoutSeconds: 5,
        services: [{ id: 'web', kind: 'web', run: ['node', 'app.cjs'], ready: { http: 'http://127.0.0.1:{port}/' } }],
      }));
    };
    writeApp(ownTree.path, 'the requested inventory revision');
    writeApp(foreign === 'main' ? f.project.repoPath : otherTree.path, 'a different revision');
    const started = await f.rt.launch.startForPreview(f.project.id, foreign === 'main' ? null : other.id, new AbortController().signal);
    expect(started.state).toBe('running');
    const access = f.access('read_only');
    try {
      const reply = await f.rpc(f.tokenOf(access), 'tools/call', { name: 'browser_open', arguments: { url: 'http://127.0.0.1:49241/' } });
      const url = reply.body.result.structuredContent.url as string;
      expect(await (await fetch(url)).text()).toBe('the requested inventory revision');
    } finally {
      access.release();
      if (started.state === 'running') await f.rt.launch.release(started.environmentId, started.token);
    }
  });
});
