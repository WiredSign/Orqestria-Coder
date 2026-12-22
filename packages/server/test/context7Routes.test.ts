/**
 * The HTTP routes of the built-in Context7: its switch, its CLIs and its API key. Nothing here starts
 * a real CLI or reaches the network: Antigravity is a fake runner and a fake list, and the key is a
 * sentinel that must not be found in any answer, event, table or log.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { m } from '@orqestria/i18n';
import type { listMcp, McpServerInfo } from '@orqestria/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import { withRequestLocale } from '../src/locale.ts';
import type { ExecutionBackend } from '../src/execution/backend.ts';
import type { CliRunner } from '../src/mcpInstall.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeListModels, fakeProbe, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

/** The key a test sends: easy to find in a dump of every answer, table, event and log. */
const KEY = 'ctx7sk-SENTINEL-6d1f0b92-do-not-leak';
const OTHER_KEY = 'ctx7sk-SENTINEL-a4417c05-second-key';
const URL = 'https://mcp.context7.com/mcp';
const RESOLVE = 'mcp(context7/resolve-library-id)';
const QUERY = 'mcp(context7/query-docs)';
const ALL_ON = { enabled: true, providers: { 'claude-code': true, codex: true, antigravity: true }, hasApiKey: false };

type Probe = NonNullable<typeof fakeProbe>;
interface Exit { exitCode: number | null; stderr?: string; timedOut?: boolean }

const agyServer = (): McpServerInfo => ({ name: 'context7', kind: 'own', transport: 'http', host: 'mcp.context7.com', status: 'on' });

/** A backend that says it runs the real CLIs, as the person's own server does; no agent runs in these tests. */
const realClis: ExecutionBackend = {
  name: 'cli',
  run: async () => {
    throw new Error('no agent runs in the Context7 route tests');
  },
};

/**
 * A runtime whose Antigravity is a fake (its list, and a runner that adds and removes servers in it)
 * behind the real HTTP server. The test runtime starts with Context7 off; `defaults` puts back the
 * production default (on), so the first answer is what a person gets on a fresh install.
 *
 * By default it stands for the person's own server: a backend on the real CLIs, and its data folder
 * taken for Orqestria's default one. `scratch` makes it a server on another data folder (a branch or a
 * dev run), `scripted` one whose agents run on the scripted backend.
 */
async function setup(options: { defaults?: boolean; probe?: Probe; hold?: Promise<void>; scratch?: boolean; scripted?: boolean } = {}) {
  dir = scratchDir();
  const home = join(dir, 'mcp-home');
  const agy: { servers: McpServerInfo[]; exits: Exit[] } = { servers: [], exits: [] };
  const lister = vi.fn<typeof listMcp>(async (adapter) => ({
    provider: adapter.id,
    servers: adapter.id === 'antigravity' ? agy.servers.map((server) => ({ ...server })) : [],
    skipped: 0,
    checkedAt: new Date().toISOString(),
  }));
  const runner = vi.fn<CliRunner>(async (_binary, args) => {
    await options.hold;
    const exit = agy.exits.shift() ?? { exitCode: 0 };
    if (exit.exitCode === 0) {
      if (args[1] === 'add') agy.servers.push(agyServer());
      if (args[1] === 'remove') agy.servers = agy.servers.filter((server) => server.name !== args.at(-1));
    }
    return { exitCode: exit.exitCode, stdout: '', stderr: exit.stderr ?? '', timedOut: exit.timedOut ?? false };
  });
  const providers = new ProviderHealthService({ cwd: dir, ttlMs: 0, probeFn: options.probe ?? fakeProbe!, listModelsFn: fakeListModels! });
  const rt = makeRuntime(dir, {}, { mcpList: lister, mcpRun: runner, mcpHome: home, providers, ...(options.scripted ? {} : { backend: realClis }) });
  runtimes.push(rt);
  if (options.defaults) rt.db.prepare("DELETE FROM settings WHERE key = 'context7.enabled'").run();
  const call = await serve(rt, options.scratch ? join(dir, 'the-default-home') : rt.config.home);
  const settingsFile = join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const allow = (): string[] => (existsSync(settingsFile) ? (JSON.parse(readFileSync(settingsFile, 'utf8')) as { permissions?: { allow?: string[] } }).permissions?.allow ?? [] : []);
  const writeSettings = (value: unknown): void => {
    mkdirSync(dirname(settingsFile), { recursive: true });
    writeFileSync(settingsFile, `${JSON.stringify(value)}\n`);
  };
  const commands = (): string[][] => runner.mock.calls.map(([, args]) => args);
  return { rt, agy, lister, runner, call, allow, writeSettings, commands, home };
}

/** The real HTTP server over `rt`, with `defaultHome` as the data folder it takes for Orqestria's default one. */
async function serve(rt: Runtime, defaultHome: string) {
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
    return { status: res.status, headers: res.headers, body: JSON.parse(text) as any, text };
  };
  call.base = base;
  return call;
}

const closeServer = (http: Server) => new Promise<void>((resolve) => {
  http.closeAllConnections();
  http.close(() => resolve());
});

/** Every value of every table, as text, to prove a string is in none of them. */
function dumpOfDatabase(rt: Runtime): string {
  const tables = rt.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  const parts: string[] = [];
  for (const { name } of tables) {
    for (const row of rt.db.prepare(`SELECT * FROM "${name}"`).all()) parts.push(JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v)));
  }
  return parts.join('\n');
}

const eventsOf = (rt: Runtime, type: string) => rt.events.readAfter({ limit: 10_000 }).filter((event) => event.type === type);
const inLanguage = <T>(language: string, fn: () => T): T => withRequestLocale(language, fn);

describe('GET /api/integrations/context7', () => {
  it('answers with the defaults of a fresh install: on for every CLI, no key, Antigravity not set up yet', async () => {
    const f = await setup({ defaults: true });
    const res = await f.call('GET', '/api/integrations/context7');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ...ALL_ON, antigravity: { state: 'pending' } });
    // Reading it starts nothing.
    expect(f.runner).not.toHaveBeenCalled();
    expect(f.lister).not.toHaveBeenCalled();
  });

  it('is the view of the service', async () => {
    const f = await setup();
    f.rt.context7.update({ providers: { codex: false }, apiKey: KEY }, 'gabor');
    const res = await f.call('GET', '/api/integrations/context7');
    expect(res.body).toEqual(f.rt.context7.view());
    expect(res.body).toEqual({ enabled: false, providers: { 'claude-code': true, codex: false, antigravity: true }, hasApiKey: true, antigravity: { state: 'off' } });
  });

  it('needs the token, as every route does', async () => {
    const f = await setup();
    expect((await fetch(`${f.call.base}/api/integrations/context7`)).status).toBe(401);
    expect((await fetch(`${f.call.base}/api/integrations/context7`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(401);
  });
});

describe('POST /api/integrations/context7', () => {
  it('changes the switch and the ticks, and answers with the view', async () => {
    const f = await setup({ defaults: true });
    const res = await f.call('POST', '/api/integrations/context7', { providers: { codex: false, 'claude-code': false, antigravity: false } });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: true, providers: { 'claude-code': false, codex: false, antigravity: false }, hasApiKey: false, antigravity: { state: 'off' } });
    expect(f.rt.settings.get('context7.codex')).toBe(false);

    const off = await f.call('POST', '/api/integrations/context7', { enabled: false });
    expect(off.body).toMatchObject({ enabled: false, providers: { 'claude-code': false, codex: false, antigravity: false } });
    expect(eventsOf(f.rt, 'context7.changed').map((event) => [event.actor, event.projectId])).toEqual([['user', null], ['user', null]]);
    expect((await f.call('GET', '/api/integrations/context7')).body).toEqual(off.body);
  });

  it('takes an empty body or an empty object as nothing to change', async () => {
    const f = await setup({ defaults: true });
    f.rt.context7.update({ providers: { antigravity: false } }, 'gabor');
    const before = (await f.call('GET', '/api/integrations/context7')).body;
    const changed = eventsOf(f.rt, 'context7.changed').length;

    const empty = await f.call('POST', '/api/integrations/context7', {});
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual(before);
    const bare = await fetch(`${f.call.base}/api/integrations/context7`, { method: 'POST', headers: { Authorization: `Bearer ${loadOrCreateToken(f.rt.config.tokenPath)}` } });
    expect(bare.status).toBe(200);
    expect(eventsOf(f.rt, 'context7.changed')).toHaveLength(changed);
    expect(f.runner).not.toHaveBeenCalled();
  });

  it('never has the key in any answer, event, table or log, though it keeps it for the runs', async () => {
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    try {
      const f = await setup({ defaults: true });
      f.rt.context7.update({ providers: { antigravity: false } }, 'gabor');
      const set = await f.call('POST', '/api/integrations/context7', { apiKey: KEY });
      expect(set.status).toBe(200);
      expect(set.body.hasApiKey).toBe(true);
      expect(set.text).not.toContain('SENTINEL');
      const again = await f.call('GET', '/api/integrations/context7');
      expect(again.body.hasApiKey).toBe(true);
      expect(again.text).not.toContain('SENTINEL');

      // Replaced, and sent along with something else.
      const replaced = await f.call('POST', '/api/integrations/context7', { apiKey: OTHER_KEY, providers: { codex: false } });
      expect(replaced.text).not.toContain('SENTINEL');
      expect(f.rt.context7.apiKey()).toBe(OTHER_KEY);

      expect(JSON.stringify(f.rt.events.readAfter({ limit: 10_000 }))).not.toContain('SENTINEL');
      expect(dumpOfDatabase(f.rt)).not.toContain('SENTINEL');
      expect((await f.call('GET', '/api/events')).text).not.toContain('SENTINEL');
      expect((await f.call('GET', '/api/system')).text).not.toContain('SENTINEL');
      expect((await f.call('GET', '/api/settings')).text).not.toContain('SENTINEL');
      for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain('SENTINEL');
    } finally {
      for (const log of logs) log.mockRestore();
    }
  });

  it('removes the key with null, and has no key to remove without one', async () => {
    const f = await setup({ defaults: true });
    f.rt.context7.update({ providers: { antigravity: false } }, 'gabor');
    await f.call('POST', '/api/integrations/context7', { apiKey: KEY });
    expect(f.rt.context7.apiKey()).toBe(KEY);

    const removed = await f.call('POST', '/api/integrations/context7', { apiKey: null });
    expect(removed.status).toBe(200);
    expect(removed.body.hasApiKey).toBe(false);
    expect(f.rt.context7.apiKey()).toBeNull();
    expect((await f.call('GET', '/api/integrations/context7')).body.hasApiKey).toBe(false);

    expect((await f.call('POST', '/api/integrations/context7', { apiKey: null })).body.hasApiKey).toBe(false);
  });

  it('keeps the key when only a CLI changes', async () => {
    const f = await setup({ defaults: true });
    f.rt.context7.update({ providers: { antigravity: false } }, 'gabor');
    await f.call('POST', '/api/integrations/context7', { apiKey: KEY });
    await f.call('POST', '/api/integrations/context7', { providers: { codex: false } });
    expect(f.rt.context7.apiKey()).toBe(KEY);
  });

  const bad: Array<[string, unknown]> = [
    ['a switch that is not a boolean', { enabled: 'yes' }],
    ['a CLI that does not exist', { providers: { gemini: true } }],
    ['a tick that is not a boolean', { providers: { codex: 'no' } }],
    ['ticks that are a list', { providers: ['codex'] }],
    ['a field it does not know', { enabled: true, extra: 1 }],
    ['an empty key', { apiKey: '' }],
    ['a key of the wrong type', { apiKey: 7 }],
    ['a key above 500 characters', { apiKey: `SENTINEL${'k'.repeat(500)}` }],
    ['a key with a space in it', { apiKey: 'SENTINEL key' }],
    ['a key with an accent', { apiKey: 'SENTINELkulcsé' }],
    ['a key of only spaces', { apiKey: '   ' }],
    ['a body that is a list', ['enabled']],
  ];
  it.each(bad)('refuses %s with 400, and changes nothing', async (_label, body) => {
    const f = await setup({ defaults: true });
    f.rt.context7.update({ providers: { antigravity: false }, apiKey: OTHER_KEY }, 'gabor');
    const before = f.rt.context7.view();
    const eventsBefore = eventsOf(f.rt, 'context7.changed').length;

    const res = await f.call('POST', '/api/integrations/context7', body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    expect(res.text).not.toContain('SENTINEL');
    expect(f.rt.context7.view()).toEqual(before);
    expect(f.rt.context7.apiKey()).toBe(OTHER_KEY);
    expect(eventsOf(f.rt, 'context7.changed')).toHaveLength(eventsBefore);
    expect(f.runner).not.toHaveBeenCalled();
  });

  it('says why a key was refused in the language of the page', async () => {
    const f = await setup({ defaults: true });
    const res = await f.call('POST', '/api/integrations/context7', { apiKey: 'a b' }, { 'Accept-Language': 'hu' });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe(inLanguage('hu', () => String(m.srv_mcp_context7_key_invalid())));
    expect(res.body.error.message).not.toBe(String(m.srv_mcp_context7_key_invalid()));
  });

  it('ignores an Idempotency-Key, so nothing of the body or the answer is kept', async () => {
    const f = await setup({ defaults: true });
    f.rt.context7.update({ providers: { antigravity: false } }, 'gabor');
    const headers = { 'Idempotency-Key': 'context7-key-0001' };

    const first = await f.call('POST', '/api/integrations/context7', { apiKey: KEY }, headers);
    expect(first.status).toBe(200);
    // The same key with another body is not a conflict, and the same body is not a replay: both are done.
    const second = await f.call('POST', '/api/integrations/context7', { apiKey: OTHER_KEY }, headers);
    expect(second.status).toBe(200);
    expect(second.headers.get('Idempotent-Replay')).toBeNull();
    expect(f.rt.context7.apiKey()).toBe(OTHER_KEY);
    const third = await f.call('POST', '/api/integrations/context7', { apiKey: OTHER_KEY }, headers);
    expect(third.headers.get('Idempotent-Replay')).toBeNull();

    expect(f.rt.db.prepare('SELECT COUNT(*) AS n FROM http_idempotency').get()).toEqual({ n: 0 });
    expect(dumpOfDatabase(f.rt)).not.toContain('SENTINEL');
  });
});

describe('POST /api/integrations/context7 and Antigravity', () => {
  it('sets Antigravity up before it answers, and answers with the state it came to', async () => {
    const f = await setup({ defaults: true });
    const res = await f.call('POST', '/api/integrations/context7', { apiKey: KEY });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ...ALL_ON, hasApiKey: true, antigravity: { state: 'ready' } });
    expect(res.text).not.toContain('SENTINEL');

    // The sync had run when the answer came: the key went to agy's own config, once, and the grants are in.
    expect(f.commands()).toEqual([['mcp', 'add', '--header', `Authorization: Bearer ${KEY}`, 'context7', URL]]);
    expect(f.allow()).toEqual([RESOLVE, QUERY]);
    expect((await f.call('GET', '/api/integrations/context7')).body).toEqual(res.body);
    expect(eventsOf(f.rt, 'context7.antigravity').map((event) => [event.payload, event.actor])).toEqual([[{ state: 'ready' }, 'user']]);
  });

  it('brings Antigravity in step even when the save changes nothing, as long as it was not set up yet', async () => {
    const f = await setup({ defaults: true });
    expect((await f.call('GET', '/api/integrations/context7')).body.antigravity).toEqual({ state: 'pending' });
    const res = await f.call('POST', '/api/integrations/context7', {});
    expect(res.body.antigravity).toEqual({ state: 'ready' });
    expect(f.commands()).toEqual([['mcp', 'add', 'context7', URL]]);
  });

  it('waits for the sync, and does not answer before it ends', async () => {
    let release!: () => void;
    const f = await setup({ defaults: true, hold: new Promise<void>((resolve) => { release = resolve; }) });
    let answered = false;
    const pending = f.call('POST', '/api/integrations/context7', { apiKey: KEY }).then((res) => {
      answered = true;
      return res;
    });
    await vi.waitFor(() => expect(f.runner).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(answered).toBe(false);
    release();
    const res = await pending;
    expect(res.body.antigravity).toEqual({ state: 'ready' });
  });

  it('takes Antigravity back when it is switched off, and says off', async () => {
    const f = await setup({ defaults: true });
    await f.call('POST', '/api/integrations/context7', {});
    const on = await f.call('POST', '/api/integrations/context7', { apiKey: KEY });
    expect(on.body.antigravity).toEqual({ state: 'ready' });

    const off = await f.call('POST', '/api/integrations/context7', { enabled: false });
    expect(off.body.antigravity).toEqual({ state: 'off' });
    expect(f.commands().at(-1)).toEqual(['mcp', 'remove', 'context7']);
    expect(f.agy.servers).toEqual([]);
    expect(f.allow()).toEqual([]);
  });

  it('runs no sync for a change that is not about Antigravity', async () => {
    const f = await setup({ defaults: true });
    await f.call('POST', '/api/integrations/context7', {});
    expect(f.rt.context7.view().antigravity.state).toBe('ready');
    const calls = f.runner.mock.calls.length;
    const listed = f.lister.mock.calls.length;

    const res = await f.call('POST', '/api/integrations/context7', { providers: { codex: false } });
    expect(res.status).toBe(200);
    expect(res.body.antigravity).toEqual({ state: 'ready' });
    expect(f.runner.mock.calls).toHaveLength(calls);
    expect(f.lister.mock.calls).toHaveLength(listed);
  });

  it('answers 200 with the failure in the view, not an HTTP error, in the language of the page', async () => {
    const f = await setup({ defaults: true });
    f.agy.exits.push({ exitCode: 1, stderr: 'agy: settings are locked' });
    const res = await f.call('POST', '/api/integrations/context7', { apiKey: KEY }, { 'Accept-Language': 'hu' });
    expect(res.status).toBe(200);
    expect(res.body.antigravity).toEqual({ state: 'failed', error: inLanguage('hu', () => String(m.srv_mcp_context7_agy_add_failed({ reason: 'agy: settings are locked' }))) });
    expect(res.body.antigravity.error).toContain('agy: settings are locked');
    expect(res.text).not.toContain('SENTINEL');

    // Kept as it happened, and shown to whoever looks next in their own language.
    const english = await f.call('GET', '/api/integrations/context7');
    expect(english.body.antigravity).toEqual({ state: 'failed', error: String(m.srv_mcp_context7_agy_add_failed({ reason: 'agy: settings are locked' })) });
    const german = await f.call('GET', '/api/integrations/context7', undefined, { 'Accept-Language': 'de' });
    expect(german.body.antigravity.error).toBe(inLanguage('de', () => String(m.srv_mcp_context7_agy_add_failed({ reason: 'agy: settings are locked' }))));
    expect(german.body.antigravity.error).not.toBe(english.body.antigravity.error);
  });

  it('says Antigravity is not installed, quietly: not a failure', async () => {
    const probe: Probe = async (adapter) => ({ provider: adapter.id, installed: adapter.id !== 'antigravity', version: 'test', auth: { state: 'logged_in', source: 'test' } });
    const f = await setup({ defaults: true, probe });
    const res = await f.call('POST', '/api/integrations/context7', {});
    expect(res.status).toBe(200);
    expect(res.body.antigravity).toEqual({ state: 'not_installed' });
    expect(f.runner).not.toHaveBeenCalled();
    expect(f.lister).not.toHaveBeenCalled();
    expect(f.allow()).toEqual([]);
  });
});

// Ruling C10b: a page that opens asks again with an empty save (C16). That is no click: like the start, it sets
// nothing up in the person's real Antigravity from a server on another data folder, or one on the scripted backend.
describe('POST /api/integrations/context7 from a server that is not the person\'s own', () => {
  const servers: Array<[string, { scratch?: boolean; scripted?: boolean }]> = [
    ['on another data folder (a branch or a dev run)', { scratch: true }],
    ['whose agents run on the scripted backend', { scripted: true }],
  ];

  it.each(servers)('sets nothing up for a save that changes nothing, from a server %s: Antigravity stays pending', async (_label, kind) => {
    const f = await setup({ defaults: true, ...kind });
    expect((await f.call('GET', '/api/integrations/context7')).body.antigravity).toEqual({ state: 'pending' });

    // The re-check of a page that opens, and saves that set what is already set.
    for (const body of [{}, { enabled: true }, { providers: { antigravity: true } }, { apiKey: null }]) {
      const res = await f.call('POST', '/api/integrations/context7', body);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ...ALL_ON, antigravity: { state: 'pending' } });
    }
    expect(f.runner).not.toHaveBeenCalled();
    expect(f.lister).not.toHaveBeenCalled();
    expect(f.allow()).toEqual([]);
    expect(existsSync(join(f.home, '.gemini'))).toBe(false);
    expect(eventsOf(f.rt, 'context7.antigravity')).toEqual([]);
  });

  it.each(servers)('still sets Antigravity up for a change the person makes, from a server %s', async (_label, kind) => {
    const f = await setup({ defaults: true, ...kind });
    const key = await f.call('POST', '/api/integrations/context7', { apiKey: KEY });
    expect(key.body.antigravity).toEqual({ state: 'ready' });
    expect(f.commands()).toEqual([['mcp', 'add', '--header', `Authorization: Bearer ${KEY}`, 'context7', URL]]);
    expect(f.allow()).toEqual([RESOLVE, QUERY]);

    const off = await f.call('POST', '/api/integrations/context7', { enabled: false });
    expect(off.body.antigravity).toEqual({ state: 'off' });
    expect(f.commands().at(-1)).toEqual(['mcp', 'remove', 'context7']);
    expect(f.allow()).toEqual([]);
  });

  it.each(servers)('takes a tick of another CLI for a change too, made while Antigravity is not set up, from a server %s', async (_label, kind) => {
    const f = await setup({ defaults: true, ...kind });
    const tick = await f.call('POST', '/api/integrations/context7', { providers: { codex: false } });
    expect(tick.body.antigravity).toEqual({ state: 'ready' });
    expect(f.commands()).toEqual([['mcp', 'add', 'context7', URL]]);
  });

  it('asks again for the person\'s own server: its data folder is the default one and its agents run on the real CLIs', async () => {
    const f = await setup({ defaults: true });
    const res = await f.call('POST', '/api/integrations/context7', {});
    expect(res.body.antigravity).toEqual({ state: 'ready' });
    expect(f.commands()).toEqual([['mcp', 'add', 'context7', URL]]);
  });
});

describe('PATCH /api/settings and Context7', () => {
  it.each(['context7.enabled', 'context7.claude-code', 'context7.codex', 'context7.antigravity'])('refuses %s: it changes through the Context7 route only', async (key) => {
    const f = await setup({ defaults: true });
    const res = await f.call('PATCH', '/api/settings', { [key]: false });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    expect(res.body.error.message).toBe(String(m.srv_mcp_context7_settings_route({ key })));
    expect(f.rt.settings.get(key as 'context7.enabled')).toBe(true);
    expect(eventsOf(f.rt, 'settings.changed')).toHaveLength(0);
    expect(eventsOf(f.rt, 'context7.changed')).toHaveLength(0);
  });

  it('refuses the whole request when one key is Context7\'s, in the language of the page', async () => {
    const f = await setup({ defaults: true });
    const res = await f.call('PATCH', '/api/settings', { 'previews.enabled': false, 'context7.codex': false }, { 'Accept-Language': 'de' });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe(inLanguage('de', () => String(m.srv_mcp_context7_settings_route({ key: 'context7.codex' }))));
    expect(res.body.error.message).not.toBe(String(m.srv_mcp_context7_settings_route({ key: 'context7.codex' })));
    expect(f.rt.settings.get('previews.enabled')).toBe(true);
    expect(f.rt.settings.get('context7.codex')).toBe(true);
  });

  it('still changes the other settings, and still lists Context7\'s', async () => {
    const f = await setup({ defaults: true });
    const res = await f.call('PATCH', '/api/settings', { 'previews.enabled': false });
    expect(res.status).toBe(200);
    expect(res.body['previews.enabled']).toBe(false);
    const listed = await f.call('GET', '/api/settings');
    expect(listed.body).toMatchObject({ 'previews.enabled': false, 'context7.enabled': true, 'context7.claude-code': true, 'context7.codex': true, 'context7.antigravity': true });
  });
});
