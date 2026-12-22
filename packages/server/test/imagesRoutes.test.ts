/**
 * The HTTP routes of the built-in Images integration: its switch, whether Codex can make pictures
 * through the person's ChatGPT plan, and its setup in Antigravity. Nothing here starts a real CLI or an
 * image job: the probe is a fake whose Codex answer each test sets, agy is a fake list and runner, and
 * the image engine refuses to run.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { m } from '@orqestria/i18n';
import type { listMcp, McpServerInfo, ProbeResult, ProviderId } from '@orqestria/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import type { ExecutionBackend } from '../src/execution/backend.ts';
import { createHttpServer } from '../src/http.ts';
import { withRequestLocale } from '../src/locale.ts';
import type { ImageEngine } from '../src/images/engine.ts';
import type { CliRunner } from '../src/mcpInstall.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { agyConfigAfter, cleanup, fakeListModels, fakeProbe, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const CHATGPT: Partial<ProbeResult> = { auth: { state: 'logged_in', method: 'ChatGPT', source: 'test' } };
const ALL_PROVIDERS: ProviderId[] = ['claude-code', 'codex', 'antigravity'];

/** No image job runs in these tests. */
const noEngine: ImageEngine = {
  generate: async () => {
    throw new Error('no image job runs in the Images route tests');
  },
};

/**
 * A runtime behind the real HTTP server. Claude Code is installed and signed in, Antigravity is not
 * installed (its setup has tests of its own below); what Codex's probe answers is `codex.answer`, which
 * a test changes between calls (the probe is not cached: ttlMs 0).
 */
async function setup(answer: Partial<ProbeResult> = CHATGPT) {
  dir = scratchDir();
  const codex = { answer };
  const providers = new ProviderHealthService({
    cwd: dir,
    ttlMs: 0,
    probeFn: async (adapter, cwd) => (adapter.id === 'codex' ? { provider: 'codex', installed: true, version: 'test', auth: { state: 'logged_in', source: 'test' }, ...codex.answer }
      : adapter.id === 'antigravity' ? { provider: 'antigravity', installed: false, auth: { state: 'unknown', source: 'not installed' } }
        : fakeProbe!(adapter, cwd)),
    listModelsFn: fakeListModels!,
  });
  const rt = makeRuntime(dir, {}, { providers, imageEngine: noEngine });
  runtimes.push(rt);
  const call = await serve(rt);
  return { rt, codex, call };
}

/** The real HTTP server over `rt`, with `defaultHome` as the data folder it takes for Orqestria's default one. */
async function serve(rt: Runtime, defaultHome = join(dir!, 'the-default-home')) {
  const token = loadOrCreateToken(rt.config.tokenPath);
  const http = createHttpServer(rt, { token, defaultHome });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  closers.push(() => closeServer(http));
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text) as any, text };
  };
  call.base = base;
  return call;
}

const closeServer = (http: Server) => new Promise<void>((resolve) => {
  http.closeAllConnections();
  http.close(() => resolve());
});

const eventsOf = (rt: Runtime, type: string) => rt.events.readAfter({ limit: 10_000 }).filter((event) => event.type === type);

describe('GET /api/integrations/images', () => {
  it('says Images is ready when Codex is signed in with ChatGPT', async () => {
    const f = await setup();
    const res = await f.call('GET', '/api/integrations/images');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: true, state: 'ready', antigravity: { state: 'pending' } });
  });

  it('names why it is not available', async () => {
    const f = await setup();
    const cases: Array<[Partial<ProbeResult>, string]> = [
      [{ auth: { state: 'logged_in', method: 'an API key - sk-…', source: 'test' } }, 'api_key'],
      [{ auth: { state: 'logged_in', method: 'API key', source: 'test' } }, 'api_key'],
      // Signed in some other way, or without saying how: not known to be an API key.
      [{ auth: { state: 'logged_in', source: 'test' } }, 'unknown'],
      [{ auth: { state: 'logged_in', method: 'an access token', source: 'test' } }, 'unknown'],
      [{ auth: { state: 'logged_out', source: 'test' } }, 'not_signed_in'],
      [{ installed: false, auth: { state: 'unknown', source: 'not installed' } }, 'not_installed'],
      [{ auth: { state: 'unknown', source: 'test' } }, 'unknown'],
      [CHATGPT, 'ready'],
    ];
    for (const [answer, state] of cases) {
      f.codex.answer = answer;
      // Every read probes again, so the answer follows the CLI.
      expect((await f.call('GET', '/api/integrations/images')).body, state).toEqual({ enabled: true, state, antigravity: { state: 'pending' } });
    }
  });

  it('needs the token, as every route does', async () => {
    const f = await setup();
    expect((await fetch(`${f.call.base}/api/integrations/images`)).status).toBe(401);
    expect((await fetch(`${f.call.base}/api/integrations/images`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(401);
  });
});

describe('POST /api/integrations/images', () => {
  it('is on for a fresh install', async () => {
    const f = await setup();
    expect(f.rt.settings.get('images.enabled')).toBe(true);
  });

  it('saves the switch', async () => {
    const f = await setup();
    const off = await f.call('POST', '/api/integrations/images', { enabled: false });
    expect(off.status).toBe(200);
    expect(off.body).toEqual({ enabled: false, state: 'ready', antigravity: { state: 'off' } });
    expect(f.rt.settings.get('images.enabled')).toBe(false);
    expect((await f.call('GET', '/api/integrations/images')).body).toEqual({ enabled: false, state: 'ready', antigravity: { state: 'off' } });
    expect(eventsOf(f.rt, 'images.changed').map((event) => [event.actor, event.projectId, event.payload])).toEqual([['user', null, { enabled: false }]]);

    const on = await f.call('POST', '/api/integrations/images', { enabled: true });
    expect(on.body).toEqual({ enabled: true, state: 'ready', antigravity: { state: 'not_installed' } });
    expect(f.rt.settings.get('images.enabled')).toBe(true);
    expect(eventsOf(f.rt, 'images.changed')).toHaveLength(2);
  });

  it('refuses what is not a switch', async () => {
    const f = await setup();
    for (const body of [{ enabled: 'no' }, { other: 1 }, { enabled: false, other: 1 }]) {
      const res = await f.call('POST', '/api/integrations/images', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(f.rt.settings.get('images.enabled')).toBe(true);
    expect(eventsOf(f.rt, 'images.changed')).toHaveLength(0);
  });

  it('takes an empty object as nothing to change', async () => {
    const f = await setup();
    const res = await f.call('POST', '/api/integrations/images', {});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: true, state: 'ready', antigravity: { state: 'pending' } });
    expect(eventsOf(f.rt, 'images.changed')).toHaveLength(0);
  });
});

describe('POST /api/integrations/images and Antigravity', () => {
  const BRIDGE_ADD = ['mcp', 'add', 'orqestria_images', '--', process.execPath, join(import.meta.dirname, '..', 'src', 'images', 'agyBridge.ts')];

  /** A backend that says it runs the real CLIs, as the person's own server does; no agent runs here. */
  const realClis: ExecutionBackend = {
    name: 'cli',
    run: async () => {
      throw new Error('no agent runs in the Images route tests');
    },
  };

  /**
   * A runtime whose agy is a fake (its list, and a runner that adds and removes servers in it), with Codex
   * signed in with ChatGPT. By default it stands for the person's own server (real CLIs, the default data
   * folder); `scratch` makes it a server on another data folder, `scripted` one on the scripted backend.
   */
  async function agySetup(options: { scratch?: boolean; scripted?: boolean } = {}) {
    dir = scratchDir();
    const agy: { servers: McpServerInfo[]; exits: Array<{ exitCode: number; stderr?: string }> } = { servers: [], exits: [] };
    const lister = vi.fn<typeof listMcp>(async (adapter) => ({ provider: adapter.id, servers: adapter.id === 'antigravity' ? agy.servers.map((s) => ({ ...s })) : [], skipped: 0, checkedAt: new Date().toISOString() }));
    const runner = vi.fn<CliRunner>(async (_binary, args) => {
      const exit = agy.exits.shift() ?? { exitCode: 0 };
      if (exit.exitCode === 0 && args[1] === 'add') agy.servers.push({ name: 'orqestria_images', kind: 'own', transport: 'stdio', host: null, status: 'on' });
      if (exit.exitCode === 0 && args[1] === 'remove') agy.servers = [];
      if (exit.exitCode === 0) agyConfigAfter(join(dir!, 'mcp-home'), args);
      return { exitCode: exit.exitCode, stdout: '', stderr: exit.stderr ?? '', timedOut: false };
    });
    const providers = new ProviderHealthService({ cwd: dir, ttlMs: 0, probeFn: async (adapter, cwd) => (adapter.id === 'codex' ? { provider: 'codex', installed: true, version: 'test', ...CHATGPT } as ProbeResult : fakeProbe!(adapter, cwd)), listModelsFn: fakeListModels! });
    const rt = makeRuntime(dir, {}, { providers, imageEngine: noEngine, mcpList: lister, mcpRun: runner, ...(options.scripted ? {} : { backend: realClis }) });
    runtimes.push(rt);
    const call = await serve(rt, options.scratch ? join(dir, 'the-default-home') : rt.config.home);
    return { rt, agy, runner, call, commands: () => runner.mock.calls.map(([, args]) => args) };
  }

  it('sets the tool up in Antigravity at a click, answers with what it came to, and takes it back at the next', async () => {
    // A click always syncs, whatever server it is: the person asked for it.
    const f = await agySetup({ scratch: true, scripted: true });
    const off = await f.call('POST', '/api/integrations/images', { enabled: false });
    expect(off.body).toEqual({ enabled: false, state: 'ready', antigravity: { state: 'off' } });
    expect(f.runner).not.toHaveBeenCalled();

    const on = await f.call('POST', '/api/integrations/images', { enabled: true });
    expect(on.body).toEqual({ enabled: true, state: 'ready', antigravity: { state: 'ready' } });
    expect(f.commands()).toEqual([BRIDGE_ADD]);
    expect((await f.call('GET', '/api/integrations/images')).body.antigravity).toEqual({ state: 'ready' });

    const again = await f.call('POST', '/api/integrations/images', { enabled: false });
    expect(again.body.antigravity).toEqual({ state: 'off' });
    expect(f.commands()).toEqual([BRIDGE_ADD, ['mcp', 'remove', 'orqestria_images']]);
  });

  it("answers a failure in Antigravity in the view, in the page's language, not as an HTTP error", async () => {
    const f = await agySetup({ scratch: true });
    await f.call('POST', '/api/integrations/images', { enabled: false });
    f.agy.exits.push({ exitCode: 1, stderr: 'agy: settings are locked' });
    const res = await f.call('POST', '/api/integrations/images', { enabled: true }, { 'Accept-Language': 'hu' });
    expect(res.status).toBe(200);
    expect(res.body.antigravity).toEqual({ state: 'failed', error: withRequestLocale('hu', () => String(m.srv_mcp_images_agy_add_failed({ reason: 'agy: settings are locked' }))) });
  });

  it.each([['on another data folder', { scratch: true }], ['on the scripted backend', { scripted: true }]] as const)('sets nothing up for a save that changes nothing, from a server %s', async (_label, options) => {
    const f = await agySetup(options);
    const res = await f.call('POST', '/api/integrations/images', {});
    expect(res.body.antigravity).toEqual({ state: 'pending' });
    expect(f.runner).not.toHaveBeenCalled();
  });

  it("brings Antigravity in step for a save that changes nothing on the person's own server", async () => {
    const f = await agySetup();
    const res = await f.call('POST', '/api/integrations/images', {});
    expect(res.body).toEqual({ enabled: true, state: 'ready', antigravity: { state: 'ready' } });
    expect(f.commands()).toEqual([BRIDGE_ADD]);
    expect(eventsOf(f.rt, 'images.changed')).toHaveLength(0);
    // In step: the next one does nothing.
    await f.call('POST', '/api/integrations/images', {});
    expect(f.runner).toHaveBeenCalledTimes(1);
  });
});

describe('PATCH /api/settings and Images', () => {
  it('keeps images.* out of the general settings route', async () => {
    const f = await setup();
    const res = await f.call('PATCH', '/api/settings', { 'images.enabled': false });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    expect(res.body.error.message).toBe(String(m.srv_mcp_images_settings_route()));
    expect(f.rt.settings.get('images.enabled')).toBe(true);
    expect(eventsOf(f.rt, 'settings.changed')).toHaveLength(0);
  });

  it('refuses it in the language of the page, and refuses the whole request', async () => {
    const f = await setup();
    const res = await f.call('PATCH', '/api/settings', { 'previews.enabled': false, 'images.enabled': false }, { 'Accept-Language': 'de' });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe(withRequestLocale('de', () => String(m.srv_mcp_images_settings_route())));
    expect(res.body.error.message).not.toBe(String(m.srv_mcp_images_settings_route()));
    expect(f.rt.settings.get('previews.enabled')).toBe(true);
  });

  it('still changes the other settings, and lists the switch', async () => {
    const f = await setup();
    const res = await f.call('PATCH', '/api/settings', { 'previews.enabled': false });
    expect(res.status).toBe(200);
    expect((await f.call('GET', '/api/settings')).body).toMatchObject({ 'previews.enabled': false, 'images.enabled': true });
  });
});

describe('ImageService.availableFor', () => {
  const available = (rt: Runtime) => ALL_PROVIDERS.filter((provider) => rt.images.availableFor(provider));

  it('offers the tool only to Claude Code and Codex while on and ready', async () => {
    const f = await setup();
    await f.rt.providers.get();
    expect(available(f.rt)).toEqual(['claude-code', 'codex']);
    expect(f.rt.images.availableFor('antigravity')).toBe(false);
  });

  it('offers nothing after the switch is turned off, and again once it is on', async () => {
    const f = await setup();
    await f.rt.providers.get();
    await f.call('POST', '/api/integrations/images', { enabled: false });
    expect(available(f.rt)).toEqual([]);
    await f.call('POST', '/api/integrations/images', { enabled: true });
    expect(available(f.rt)).toEqual(['claude-code', 'codex']);
  });

  it('offers nothing with an API-key sign-in, a signed-out or a missing Codex', async () => {
    const f = await setup();
    for (const answer of [
      { auth: { state: 'logged_in', method: 'an API key - sk-…', source: 'test' } },
      { auth: { state: 'logged_out', source: 'test' } },
      { installed: false, auth: { state: 'unknown', source: 'not installed' } },
    ] satisfies Array<Partial<ProbeResult>>) {
      f.codex.answer = answer;
      await f.rt.providers.get();
      expect(available(f.rt), JSON.stringify(answer)).toEqual([]);
    }
  });

  it('offers nothing before Codex was probed: it never waits for a probe', async () => {
    const f = await setup();
    expect(f.rt.providers.cached('codex')).toBeNull();
    expect(available(f.rt)).toEqual([]);
  });
});

describe('the image engine at the start of a runtime', () => {
  it("removes the job and run folders an earlier process left, for a runtime that picked its own backend only", async () => {
    dir = scratchDir();
    const leftOver = join(dir, 'home', 'images', 'jobs', 'left-by-a-crash');
    const runLeftOver = join(dir, 'home', 'images', 'runs', 'left-by-a-crash');
    for (const folder of [leftOver, join(runLeftOver, 'some-id')]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(leftOver, 'image-1.png'), 'a picture of somebody');
    writeFileSync(join(runLeftOver, 'some-id', 'image-1.png'), 'a picture of somebody');

    // A one-off command's runtime (it is given a backend) runs beside a server whose job or run may be going: it leaves the folders alone.
    const command = makeRuntime(dir);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect([existsSync(leftOver), existsSync(runLeftOver)]).toEqual([true, true]);
    command.close();

    // The server's own runtime (no backend given) sweeps in the background.
    const server = makeRuntime(dir, {}, { backend: undefined });
    runtimes.push(server);
    await vi.waitFor(() => expect([existsSync(leftOver), existsSync(runLeftOver)]).toEqual([false, false]));
  });
});
