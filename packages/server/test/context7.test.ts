import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { m } from '@orqestria/i18n';
import { adapters, type listMcp, type McpServerInfo, type McpStatus, type ProviderId } from '@orqestria/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgyGrantWriter } from '../src/agyGrants.ts';
import { CONTEXT7_NAME, CONTEXT7_PROMPT_LINE, CONTEXT7_TOOLS, CONTEXT7_URL, Context7Service } from '../src/context7.ts';
import { openDatabase, type Db } from '../src/db.ts';
import { DomainError } from '../src/errors.ts';
import { EventStore } from '../src/events.ts';
import { withRequestLocale } from '../src/locale.ts';
import type { CliRunner } from '../src/mcpInstall.ts';
import { migrations } from '../src/migrations.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import { SecretStore } from '../src/secrets.ts';
import { SETTING_DEFAULTS, SettingsStore } from '../src/settings.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeListModels, fakeMcpList, fakeProbe, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
/** Every folder a test made, when it made more than one. */
const dirs: string[] = [];
const runtimes: Runtime[] = [];
const databases: Db[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  for (const db of databases.splice(0)) if (db.isOpen) db.close();
  if (dir) cleanup(dir);
  for (const made of dirs.splice(0)) cleanup(made);
  dir = undefined;
});

/** What a service is built from. Not the test runtime, whose Context7 state a test may set up its own way. */
interface Fixture {
  db: Db;
  events: EventStore;
  settings: SettingsStore;
  secrets: SecretStore;
  home: string;
  context7: Context7Service;
}

const serviceOver = (f: Pick<Fixture, 'db' | 'events' | 'settings' | 'secrets' | 'home'>): Context7Service => new Context7Service({
  db: f.db,
  events: f.events,
  settings: f.settings,
  secrets: f.secrets,
  // Not used here: the Antigravity setup has its own tests below, over a runtime with fake CLIs.
  agy: {
    install: { exclusive: (task) => task(), cli: async () => ({ ok: true }) },
    grants: new AgyGrantWriter(join(f.home, 'mcp-home')),
    dataDir: f.home,
    providers: { get: async () => [] },
    list: fakeMcpList,
  },
});

function setup(): Fixture {
  dir = scratchDir();
  const db = openDatabase(join(dir, 'home', 'orqestria.db'));
  databases.push(db);
  const events = new EventStore(db);
  const settings = new SettingsStore(db, events);
  const home = join(dir, 'home');
  const secrets = new SecretStore(join(home, 'secrets'));
  return { db, events, settings, secrets, home, context7: serviceOver({ db, events, settings, secrets, home }) };
}

/** A second service over the same database and files, as a restarted server would build it. */
const again = serviceOver;

/** The key a test stores: easy to find in a dump of every table and every event. */
const KEY = 'ctx7sk-SENTINEL-9f3a1c7e-do-not-leak';
const OTHER_KEY = 'ctx7sk-SENTINEL-2b8d4e60-second-key';

/** Every value of every table, as text, to prove a string is in none of them. */
function dumpOfDatabase(f: Pick<Fixture, 'db'>): string {
  const tables = f.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  const parts: string[] = [];
  for (const { name } of tables) {
    for (const row of f.db.prepare(`SELECT * FROM "${name}"`).all()) parts.push(JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v)));
  }
  return parts.join('\n');
}

const secretFiles = (f: Fixture): string[] => (existsSync(join(f.home, 'secrets')) ? readdirSync(join(f.home, 'secrets')) : []);

const refRow = (rt: Pick<Fixture, 'db'>): { value: string } | undefined => rt.db.prepare("SELECT value FROM context7_state WHERE key = 'apiKeyRef'").get() as { value: string } | undefined;

describe('Context7 constants', () => {
  it('are the verified server facts', () => {
    expect(CONTEXT7_URL).toBe('https://mcp.context7.com/mcp');
    expect(CONTEXT7_NAME).toBe('context7');
    expect(CONTEXT7_TOOLS).toEqual(['resolve-library-id', 'query-docs']);
    expect(CONTEXT7_PROMPT_LINE).toContain('before every library or API decision');
    expect(CONTEXT7_PROMPT_LINE).toContain('the shared execution policy says what else to check');
  });
});

describe('Context7 settings', () => {
  it('lists the switch and the three CLIs as booleans that are on by default', () => {
    for (const key of ['context7.enabled', 'context7.claude-code', 'context7.codex', 'context7.antigravity'] as const) expect(SETTING_DEFAULTS[key]).toBe(true);
  });

  it('refuses a value that is not a boolean', () => {
    const rt = setup();
    expect(() => rt.settings.update({ 'context7.enabled': 'yes' }, 't')).toThrow(DomainError);
    expect(rt.settings.get('context7.enabled')).toBe(true);
  });
});

describe('The context7_state migration', () => {
  it('creates the table for the bookkeeping, after the migrations before it', () => {
    const ids = migrations.map((migration) => migration.id);
    expect(ids).toContain('0030_context7');
    expect(new Set(ids).size).toBe(ids.length);
    const rt = setup();
    expect(rt.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'context7_state'").all()).toEqual([{ name: 'context7_state' }]);
    expect(rt.db.prepare('PRAGMA table_info(context7_state)').all().map((c) => (c as { name: string; notnull: number; pk: number }).name)).toEqual(['key', 'value', 'updated_at']);
  });
});

describe('Context7Service', () => {
  it('is part of the runtime, over its settings, database and secrets', () => {
    dir = scratchDir();
    const rt = makeRuntime(dir);
    runtimes.push(rt);
    expect(rt.context7).toBeInstanceOf(Context7Service);
    rt.context7.update({ enabled: false, apiKey: KEY }, 'gabor');
    expect(rt.settings.get('context7.enabled')).toBe(false);
    expect(rt.context7.apiKey()).toBe(KEY);
    expect(rt.secrets.get((rt.db.prepare("SELECT value FROM context7_state WHERE key = 'apiKeyRef'").get() as { value: string }).value)).toBe(KEY);
  });

  it('is on for every CLI and has no key by default', () => {
    const rt = setup();
    expect(rt.context7.view()).toEqual({
      enabled: true,
      providers: { 'claude-code': true, codex: true, antigravity: true },
      hasApiKey: false,
      antigravity: { state: 'pending' },
    });
    for (const provider of ['claude-code', 'codex', 'antigravity'] as ProviderId[]) expect(rt.context7.activeFor(provider)).toBe(true);
    expect(rt.context7.apiKey()).toBeNull();
  });

  it('toggles the switch and the CLIs, and keeps them across a new service', () => {
    const rt = setup();
    const view = rt.context7.update({ providers: { codex: false } }, 'gabor');
    expect(view).toEqual({ enabled: true, providers: { 'claude-code': true, codex: false, antigravity: true }, hasApiKey: false, antigravity: { state: 'pending' } });

    rt.context7.update({ enabled: false, providers: { 'claude-code': false } }, 'gabor');
    const restarted = again(rt);
    expect(restarted.view()).toEqual({
      enabled: false,
      providers: { 'claude-code': false, codex: false, antigravity: true },
      hasApiKey: false,
      antigravity: { state: 'off' },
    });

    // The person's choices are the context7.* booleans of the settings store.
    expect(rt.settings.get('context7.enabled')).toBe(false);
    expect(rt.settings.get('context7.claude-code')).toBe(false);
    expect(rt.settings.get('context7.codex')).toBe(false);
    expect(rt.settings.get('context7.antigravity')).toBe(true);

    restarted.update({ enabled: true, providers: { codex: true } }, 'gabor');
    expect(again(rt).view().providers).toEqual({ 'claude-code': false, codex: true, antigravity: true });
  });

  it('is active for a CLI only while the switch is on and the CLI is ticked', () => {
    const rt = setup();
    rt.context7.update({ providers: { codex: false } }, 'gabor');
    expect(rt.context7.activeFor('codex')).toBe(false);
    expect(rt.context7.activeFor('claude-code')).toBe(true);
    expect(rt.context7.activeFor('antigravity')).toBe(true);

    rt.context7.update({ enabled: false }, 'gabor');
    for (const provider of ['claude-code', 'codex', 'antigravity'] as ProviderId[]) expect(rt.context7.activeFor(provider)).toBe(false);
    // Switching off keeps the ticks, so switching on again restores them.
    expect(rt.context7.view().providers).toEqual({ 'claude-code': true, codex: false, antigravity: true });

    rt.context7.update({ enabled: true }, 'gabor');
    expect(rt.context7.activeFor('codex')).toBe(false);
    expect(rt.context7.activeFor('claude-code')).toBe(true);
  });

  it('shows Antigravity as off while it is off there, and pending while it is on', () => {
    const rt = setup();
    expect(rt.context7.view().antigravity).toEqual({ state: 'pending' });
    rt.context7.update({ providers: { antigravity: false } }, 'gabor');
    expect(rt.context7.view().antigravity).toEqual({ state: 'off' });
  });

  it('keeps the key in the secret store, never in the database or in an event', () => {
    const rt = setup();
    const view = rt.context7.update({ apiKey: KEY }, 'gabor');
    expect(view.hasApiKey).toBe(true);
    expect(JSON.stringify(view)).not.toContain(KEY);
    expect(rt.context7.apiKey()).toBe(KEY);
    expect(again(rt).apiKey()).toBe(KEY);
    expect(again(rt).view().hasApiKey).toBe(true);

    // The database holds the reference, and the secret store the key.
    const ref = refRow(rt)!.value;
    expect(ref).toMatch(/^file:[0-9a-f-]{36}$/);
    expect(rt.secrets.get(ref)).toBe(KEY);

    expect(dumpOfDatabase(rt)).not.toContain('SENTINEL');
    const events = rt.events.readAfter({ limit: 1000 });
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain('SENTINEL');
  });

  it('writes context7.changed with the switch, the CLIs and whether a key is set, and nothing else', () => {
    const rt = setup();
    rt.context7.update({ apiKey: KEY, providers: { codex: false } }, 'gabor');
    const changed = rt.events.readAfter({ limit: 1000 }).filter((event) => event.type === 'context7.changed');
    expect(changed).toHaveLength(1);
    expect(changed[0]!.projectId).toBeNull();
    expect(changed[0]!.actor).toBe('gabor');
    expect(changed[0]!.payload).toEqual({ enabled: true, providers: { 'claude-code': true, codex: false, antigravity: true }, hasApiKey: true });
  });

  it('deletes the old secret when a key is replaced', () => {
    const rt = setup();
    rt.context7.update({ apiKey: KEY }, 'gabor');
    const firstRef = refRow(rt)!.value;
    expect(rt.secrets.get(firstRef)).toBe(KEY);

    rt.context7.update({ apiKey: OTHER_KEY }, 'gabor');
    const secondRef = refRow(rt)!.value;
    expect(secondRef).not.toBe(firstRef);
    expect(rt.secrets.get(firstRef)).toBeNull();
    expect(rt.secrets.get(secondRef)).toBe(OTHER_KEY);
    expect(rt.context7.apiKey()).toBe(OTHER_KEY);
    expect(dumpOfDatabase(rt)).not.toContain('SENTINEL');
    // Exactly one secret file is left on disk: the new key's.
    expect(secretFiles(rt)).toEqual([secondRef.slice('file:'.length)]);
  });

  it('removes the key with null', () => {
    const rt = setup();
    rt.context7.update({ apiKey: KEY }, 'gabor');
    const ref = refRow(rt)!.value;

    const view = rt.context7.update({ apiKey: null }, 'gabor');
    expect(secretFiles(rt)).toEqual([]);
    expect(view.hasApiKey).toBe(false);
    expect(rt.context7.apiKey()).toBeNull();
    expect(refRow(rt)).toBeUndefined();
    expect(rt.secrets.get(ref)).toBeNull();
    // Removing a key that is not there is not an error.
    expect(rt.context7.update({ apiKey: null }, 'gabor').hasApiKey).toBe(false);
  });

  it('keeps the key when only the switch or a CLI changes', () => {
    const rt = setup();
    rt.context7.update({ apiKey: KEY }, 'gabor');
    rt.context7.update({ enabled: false }, 'gabor');
    rt.context7.update({ providers: { codex: false } }, 'gabor');
    expect(rt.context7.apiKey()).toBe(KEY);
    expect(rt.context7.view().hasApiKey).toBe(true);
  });

  it('accepts every visible ASCII character in a key', () => {
    const rt = setup();
    const every = Array.from({ length: 0x7e - 0x21 + 1 }, (_unused, i) => String.fromCharCode(0x21 + i)).join('');
    rt.context7.update({ apiKey: every }, 'gabor');
    expect(rt.context7.apiKey()).toBe(every);
  });

  it('trims the key it is given, and a "Bearer " in front of it, since the header is built from the bare key', () => {
    const rt = setup();
    rt.context7.update({ apiKey: `  Bearer ${KEY}\n` }, 'gabor');
    expect(rt.context7.apiKey()).toBe(KEY);
  });

  it('rejects a key longer than 500 characters', () => {
    const rt = setup();
    expect(rt.context7.update({ apiKey: 'k'.repeat(500) }, 'gabor').hasApiKey).toBe(true);
    const tooLong = 'k'.repeat(501);
    let error: unknown;
    try {
      rt.context7.update({ apiKey: tooLong }, 'gabor');
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe('validation_error');
    expect(String((error as DomainError).message)).toBe(String(m.srv_mcp_context7_key_too_long({ max: 500 })));
    // The key before it is still there.
    expect(rt.context7.apiKey()).toBe('k'.repeat(500));
  });

  it.each([
    ['a line break inside', 'abc\ndef'],
    ['a carriage return inside', 'abc\rdef'],
    ['a null character', 'abc\u0000def'],
    ['a tab', 'abc\tdef'],
    ['a delete character', 'abc\u007fdef'],
    ['nothing', ''],
    ['only spaces', '   '],
    // It goes into an HTTP header: visible ASCII only (C7).
    ['a space inside', 'abc def'],
    ['a no-break space inside', 'abc\u00a0def'],
    ['a letter with an accent', 'kulcs\u00e9123'],
    ['a letter beyond Latin-1', '\u043a\u043b\u044e\u0447123'],
    ['an emoji', 'abc\u{1F600}'],
  ])('rejects a key with %s', (_label, apiKey) => {
    const rt = setup();
    rt.context7.update({ apiKey: KEY }, 'gabor');
    let error: unknown;
    try {
      rt.context7.update({ apiKey }, 'gabor');
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe('validation_error');
    expect(String((error as DomainError).message)).toBe(String(m.srv_mcp_context7_key_invalid()));
    expect(rt.context7.apiKey()).toBe(KEY);
  });

  it('changes nothing when one part of an update is refused', () => {
    const rt = setup();
    const before = rt.context7.view();
    const eventsBefore = rt.events.readAfter({ limit: 1000 }).length;
    expect(() => rt.context7.update({ enabled: false, providers: { codex: false }, apiKey: 'a\nb' }, 'gabor')).toThrow(DomainError);
    expect(rt.context7.view()).toEqual(before);
    expect(rt.events.readAfter({ limit: 1000 })).toHaveLength(eventsBefore);
    expect(refRow(rt)).toBeUndefined();
  });

  it('refuses an unknown CLI and a value that is not a boolean, writing nothing', () => {
    const rt = setup();
    const before = rt.context7.view();
    expect(() => rt.context7.update({ providers: { gemini: true } as unknown as Partial<Record<ProviderId, boolean>> }, 'gabor')).toThrow(DomainError);
    expect(() => rt.context7.update({ providers: { codex: 'no' } as unknown as Partial<Record<ProviderId, boolean>> }, 'gabor')).toThrow(DomainError);
    expect(() => rt.context7.update({ enabled: 'no' as unknown as boolean }, 'gabor')).toThrow(DomainError);
    expect(rt.context7.view()).toEqual(before);
  });

  it('does not write a key that arrives with a refused switch value, and leaves no secret file behind', () => {
    const rt = setup();
    expect(() => rt.context7.update({ enabled: 'no' as unknown as boolean, apiKey: KEY }, 'gabor')).toThrow(DomainError);
    expect(refRow(rt)).toBeUndefined();
    expect(rt.context7.view().hasApiKey).toBe(false);
    expect(secretFiles(rt)).toEqual([]);
  });

  it('does not count a key whose secret file is gone', () => {
    const rt = setup();
    rt.context7.update({ apiKey: KEY }, 'gabor');
    rt.secrets.delete(refRow(rt)!.value);
    expect(rt.context7.apiKey()).toBeNull();
    expect(rt.context7.view().hasApiKey).toBe(false);
  });
});

// --- Context7 in Antigravity ---------------------------------------------------------------------

type Probe = NonNullable<typeof fakeProbe>;

/** What the fake agy has and answers: its servers, an error for its list, and what its next commands exit with (0 when none is queued). */
interface FakeAgy {
  servers: McpServerInfo[];
  listError?: string;
  /** `applies`: the command did its part although it failed (a timeout after the add). */
  exits: Array<{ exitCode: number | null; stderr?: string; timedOut?: boolean; applies?: boolean }>;
}

const RESOLVE = 'mcp(context7/resolve-library-id)';
const QUERY = 'mcp(context7/query-docs)';

const agyServer = (status: McpStatus = 'on'): McpServerInfo => ({ name: 'context7', kind: 'own', transport: 'http', host: 'mcp.context7.com', status });

/**
 * A runtime whose CLIs are fakes: the runner answers from `agy.exits` and, like the real agy, adds the
 * server to (or removes it from) the list the lister gives. The grants go to the fixture home's
 * settings file. No CLI is ever started, and nothing reaches the network.
 */
function agySetup(options: { probe?: Probe } = {}) {
  dir = scratchDir();
  dirs.push(dir);
  const home = join(dir, 'mcp-home');
  const agy: FakeAgy = { servers: [], exits: [] };
  const lister = vi.fn<typeof listMcp>(async (adapter) => ({
    provider: adapter.id,
    servers: adapter.id === 'antigravity' ? agy.servers.map((server) => ({ ...server })) : [],
    skipped: 0,
    ...(adapter.id === 'antigravity' && agy.listError ? { error: agy.listError } : {}),
    checkedAt: new Date().toISOString(),
  }));
  const runner = vi.fn<CliRunner>(async (_binary, args) => {
    const exit = agy.exits.shift() ?? { exitCode: 0 };
    if (exit.exitCode === 0 || exit.applies) {
      if (args[1] === 'add') agy.servers.push(agyServer());
      if (args[1] === 'remove') agy.servers = agy.servers.filter((server) => server.name !== args.at(-1));
    }
    return { exitCode: exit.exitCode, stdout: '', stderr: exit.stderr ?? '', timedOut: exit.timedOut ?? false };
  });
  const providers = new ProviderHealthService({ cwd: dir, ttlMs: 0, probeFn: options.probe ?? fakeProbe!, listModelsFn: fakeListModels! });
  const rt = makeRuntime(dir, {}, { mcpList: lister, mcpRun: runner, mcpHome: home, providers });
  runtimes.push(rt);
  // On for Antigravity, whatever a test runtime starts with.
  rt.context7.update({ enabled: true, providers: { antigravity: true } }, 'gabor');
  const settingsFile = join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const writeSettings = (value: unknown): void => {
    mkdirSync(dirname(settingsFile), { recursive: true });
    writeFileSync(settingsFile, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
  };
  const allow = (): string[] => (JSON.parse(readFileSync(settingsFile, 'utf8')) as { permissions?: { allow?: string[] } }).permissions?.allow ?? [];
  const stateRows = (): Record<string, string> =>
    Object.fromEntries((rt.db.prepare('SELECT key, value FROM context7_state').all() as Array<{ key: string; value: string }>).map((row) => [row.key, row.value]));
  const commands = (): string[][] => runner.mock.calls.map(([, args]) => args);
  return { rt, agy, lister, runner, settingsFile, writeSettings, allow, stateRows, commands };
}

const eventsOf = (rt: Runtime, type: string) => rt.events.readAfter({ limit: 10_000 }).filter((event) => event.type === type);

describe('Context7 in Antigravity', () => {
  it("uses the person's own Antigravity context7 and only adds the two grants", async () => {
    const f = agySetup();
    f.agy.servers = [agyServer('on')];
    f.writeSettings({ theme: 'dark', permissions: { allow: ['mcp(github/*)'], deny: ['shell(rm)'] } });
    expect(f.rt.context7.needsAntigravitySync()).toBe(true);

    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'ready' });

    expect(f.runner).not.toHaveBeenCalled();
    // A fresh list, where Orqestria runs a CLI for no project: its data folder.
    expect(f.lister).toHaveBeenCalledWith(adapters.antigravity, f.rt.config.home);
    expect(JSON.parse(readFileSync(f.settingsFile, 'utf8'))).toEqual({ theme: 'dark', permissions: { allow: ['mcp(github/*)', RESOLVE, QUERY], deny: ['shell(rm)'] } });
    expect(f.rt.context7.view().antigravity).toEqual({ state: 'ready' });
    expect(f.stateRows()).toMatchObject({ agyGrants: JSON.stringify([RESOLVE, QUERY]), agyState: 'ready' });
    expect(f.stateRows()).not.toHaveProperty('agyAddedByOrqestria');
    expect(f.rt.context7.needsAntigravitySync()).toBe(false);

    // Off: the two rules come out again, and the person's server stays as it is.
    f.rt.context7.update({ enabled: false }, 'gabor');
    expect(f.rt.context7.needsAntigravitySync()).toBe(true);
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'off' });
    expect(f.runner).not.toHaveBeenCalled();
    expect(f.allow()).toEqual(['mcp(github/*)']);
    expect(f.agy.servers).toEqual([agyServer('on')]);
    expect(f.stateRows()).not.toHaveProperty('agyGrants');
    expect(f.rt.context7.needsAntigravitySync()).toBe(false);

    // Each sync says what it came to, and who asked.
    expect(eventsOf(f.rt, 'context7.antigravity').map((event) => [event.payload, event.actor, event.projectId])).toEqual([
      [{ state: 'ready' }, 'gabor', null],
      [{ state: 'off' }, 'gabor', null],
    ]);
  });

  it('adds context7 to Antigravity when it is missing, with the key as a header, and removes it again when switched off', async () => {
    const f = agySetup();
    f.rt.context7.update({ apiKey: KEY }, 'gabor');

    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'ready' });

    // Flags before the name (agy), 30 s, in the data folder.
    expect(f.runner.mock.calls).toEqual([['agy', ['mcp', 'add', '--header', `Authorization: Bearer ${KEY}`, 'context7', CONTEXT7_URL], f.rt.config.home, 30_000]]);
    expect(f.agy.servers.map((server) => server.name)).toEqual(['context7']);
    expect(f.allow()).toEqual([RESOLVE, QUERY]);
    expect(f.stateRows()).toMatchObject({ agyAddedByOrqestria: 'true', agyGrants: JSON.stringify([RESOLVE, QUERY]) });

    f.rt.context7.update({ providers: { antigravity: false } }, 'gabor');
    expect(f.rt.context7.view().antigravity).toEqual({ state: 'off' });
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'off' });

    expect(f.runner).toHaveBeenCalledTimes(2);
    expect(f.runner.mock.calls[1]).toEqual(['agy', ['mcp', 'remove', 'context7'], f.rt.config.home, 30_000]);
    expect(f.agy.servers).toEqual([]);
    expect(f.allow()).toEqual([]);
    expect(f.stateRows()).toMatchObject({ agyAddedByOrqestria: 'false', agyState: 'off' });
    expect(f.stateRows()).not.toHaveProperty('agyGrants');
  });

  it('adds it without a header when no key is set', async () => {
    const f = agySetup();
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(f.commands()).toEqual([['mcp', 'add', 'context7', CONTEXT7_URL]]);
  });

  it('never removes a server or a rule the person had', async () => {
    const f = agySetup();
    f.agy.servers = [agyServer('on')];
    f.writeSettings({ permissions: { allow: ['mcp(context7/*)', QUERY] } });

    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(f.allow()).toEqual(['mcp(context7/*)', QUERY, RESOLVE]);
    // Only the rule Orqestria wrote is its own.
    expect(f.stateRows().agyGrants).toBe(JSON.stringify([RESOLVE]));

    // A second sync finds both rules there and still owns only its own.
    f.rt.context7.update({ providers: { antigravity: false } }, 'gabor');
    f.rt.context7.update({ providers: { antigravity: true } }, 'gabor');
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(f.stateRows().agyGrants).toBe(JSON.stringify([RESOLVE]));

    // A key changes nothing in the person's own server.
    f.rt.context7.update({ apiKey: KEY }, 'gabor');
    expect(f.rt.context7.needsAntigravitySync()).toBe(false);
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'ready' });

    f.rt.context7.update({ enabled: false }, 'gabor');
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'off' });
    expect(f.allow()).toEqual(['mcp(context7/*)', QUERY]);
    expect(f.runner).not.toHaveBeenCalled();
    expect(f.agy.servers).toEqual([agyServer('on')]);
  });

  it('reports a broken settings file, a failed list and a server switched off in Antigravity on the tile, and changes nothing', async () => {
    const f = agySetup();

    // A settings file that is not JSON: nothing is written to it, and agy gets no server either.
    f.writeSettings('{ "permissions": ');
    const broken = await f.rt.context7.syncAntigravity('gabor');
    expect(broken).toEqual({ state: 'failed', error: String(m.srv_mcp_grants_malformed()) });
    expect(f.rt.context7.view().antigravity).toEqual(broken);
    expect(readFileSync(f.settingsFile, 'utf8')).toBe('{ "permissions": ');
    expect(f.runner).not.toHaveBeenCalled();
    expect(f.stateRows()).not.toHaveProperty('agyGrants');
    expect(f.stateRows()).not.toHaveProperty('agyAddedByOrqestria');
    expect(f.rt.context7.needsAntigravitySync()).toBe(true);

    // A list that cannot be read.
    rmSync(f.settingsFile);
    f.agy.listError = 'agy mcp list exited with 1: boom';
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'failed', error: String(m.srv_mcp_install_listing_failed({ cli: 'Antigravity' })) });
    expect(existsSync(f.settingsFile)).toBe(false);
    expect(f.runner).not.toHaveBeenCalled();

    // The person's context7, switched off in Antigravity: used as it is, so no grants.
    f.agy.listError = undefined;
    f.agy.servers = [agyServer('off')];
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'switched_off' });
    expect(f.rt.context7.view().antigravity).toEqual({ state: 'switched_off' });
    expect(existsSync(f.settingsFile)).toBe(false);
    expect(f.runner).not.toHaveBeenCalled();
    // The error went with the state that had it; a server switched off is looked at again next time.
    expect(f.stateRows()).not.toHaveProperty('agyError');
    expect(f.rt.context7.needsAntigravitySync()).toBe(true);
  });

  it('keeps its server and its grants when the settings file is broken as it switches off, and takes them back once it is fixed', async () => {
    const f = agySetup();
    await f.rt.context7.syncAntigravity('gabor');
    const text = `{"permissions":{"allow":"${QUERY}"}}`;
    f.writeSettings(text);

    f.rt.context7.update({ enabled: false }, 'gabor');
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'failed', error: String(m.srv_mcp_grants_malformed()) });
    expect(f.rt.context7.view().antigravity).toEqual({ state: 'failed', error: String(m.srv_mcp_grants_malformed()) });
    expect(readFileSync(f.settingsFile, 'utf8')).toBe(text);
    expect(f.commands()).toEqual([['mcp', 'add', 'context7', CONTEXT7_URL]]);
    expect(f.agy.servers.map((server) => server.name)).toEqual(['context7']);
    expect(f.stateRows()).toMatchObject({ agyAddedByOrqestria: 'true', agyGrants: JSON.stringify([RESOLVE, QUERY]) });
    expect(f.rt.context7.needsAntigravitySync()).toBe(true);

    f.writeSettings({ permissions: { allow: [RESOLVE, 'mcp(github/*)', QUERY] } });
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'off' });
    expect(f.allow()).toEqual(['mcp(github/*)']);
    expect(f.agy.servers).toEqual([]);
  });

  it('says Antigravity is not installed as a state of its own, not as a failure, and runs nothing', async () => {
    // The probe looks for the binary on the PATH: that is the signal, the one the setup page and the health check use too.
    let installed = false;
    const probe: Probe = async (adapter) => ({ provider: adapter.id, installed: adapter.id !== 'antigravity' || installed, version: 'test', auth: { state: 'logged_in', source: 'test' } });
    const f = agySetup({ probe });
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    try {
      expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'not_installed' });
      expect(f.rt.context7.view().antigravity).toEqual({ state: 'not_installed' });
      expect(f.lister).not.toHaveBeenCalled();
      expect(f.runner).not.toHaveBeenCalled();
      expect(existsSync(f.settingsFile)).toBe(false);
      expect(f.stateRows()).toMatchObject({ agyState: 'not_installed' });
      expect(f.stateRows()).not.toHaveProperty('agyError');
      expect(eventsOf(f.rt, 'context7.antigravity').map((event) => event.payload)).toEqual([{ state: 'not_installed' }]);
      for (const log of logs) expect(log).not.toHaveBeenCalled();
    } finally {
      for (const log of logs) log.mockRestore();
    }

    // Looked at again at the next start, and in the meantime Context7 is not offered to Antigravity runs.
    expect(f.rt.context7.needsAntigravitySync()).toBe(true);
    expect(f.rt.mcp.context7On('antigravity')).toBe(false);

    // Not ticked for Antigravity: the tile says off, not that it is missing.
    f.rt.context7.update({ providers: { antigravity: false } }, 'gabor');
    expect(f.rt.context7.view().antigravity).toEqual({ state: 'off' });
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'off' });
    expect(f.rt.context7.needsAntigravitySync()).toBe(false);

    // Installed later: the next sync sets it up.
    installed = true;
    f.rt.context7.update({ providers: { antigravity: true } }, 'gabor');
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(f.commands()).toEqual([['mcp', 'add', 'context7', CONTEXT7_URL]]);
  });

  it('takes its own server out and adds it again with the new key, or without one once the key is removed', async () => {
    const f = agySetup();
    f.rt.context7.update({ apiKey: KEY }, 'gabor');
    await f.rt.context7.syncAntigravity('gabor');
    expect(f.rt.context7.needsAntigravitySync()).toBe(false);

    f.rt.context7.update({ apiKey: OTHER_KEY }, 'gabor');
    // agy still has the old key: set up again.
    expect(f.rt.context7.view().antigravity).toEqual({ state: 'pending' });
    expect(f.rt.context7.needsAntigravitySync()).toBe(true);
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(f.commands().slice(1)).toEqual([
      ['mcp', 'remove', 'context7'],
      ['mcp', 'add', '--header', `Authorization: Bearer ${OTHER_KEY}`, 'context7', CONTEXT7_URL],
    ]);
    expect(f.rt.context7.needsAntigravitySync()).toBe(false);

    f.rt.context7.update({ apiKey: null }, 'gabor');
    expect(f.rt.context7.needsAntigravitySync()).toBe(true);
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(f.commands().slice(3)).toEqual([['mcp', 'remove', 'context7'], ['mcp', 'add', 'context7', CONTEXT7_URL]]);
    expect(f.allow()).toEqual([RESOLVE, QUERY]);
    expect(f.stateRows()).toMatchObject({ agyAddedByOrqestria: 'true' });

    // Only the switch, the Antigravity tick and the key matter here: another CLI's tick needs no sync.
    f.rt.context7.update({ providers: { codex: false } }, 'gabor');
    expect(f.rt.context7.needsAntigravitySync()).toBe(false);
  });

  it('keeps the server with the old key when agy does not remove it', async () => {
    const f = agySetup();
    f.rt.context7.update({ apiKey: KEY }, 'gabor');
    await f.rt.context7.syncAntigravity('gabor');
    f.rt.context7.update({ apiKey: OTHER_KEY }, 'gabor');
    f.agy.exits.push({ exitCode: 1, stderr: 'agy: settings are locked' });

    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'failed', error: String(m.srv_mcp_context7_agy_remove_failed({ reason: 'agy: settings are locked' })) });
    expect(f.commands().slice(1)).toEqual([['mcp', 'remove', 'context7']]);
    expect(f.stateRows()).toMatchObject({ agyAddedByOrqestria: 'true' });
    expect(f.rt.context7.needsAntigravitySync()).toBe(true);
  });

  it('forgets its server once agy refuses the remove and no longer lists it, and keeps it while agy still lists it', async () => {
    const f = agySetup();
    await f.rt.context7.syncAntigravity('gabor');
    f.rt.context7.update({ enabled: false }, 'gabor');

    // The remove fails while agy still lists the server: it stays Orqestria's, for the next try.
    f.agy.exits.push({ exitCode: 1, stderr: 'agy: settings are locked' });
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'failed', error: String(m.srv_mcp_context7_agy_remove_failed({ reason: 'agy: settings are locked' })) });
    expect(f.stateRows()).toMatchObject({ agyAddedByOrqestria: 'true' });

    // The person removed it by hand meanwhile: agy says no, and lists it no more.
    f.agy.servers = [];
    f.agy.exits.push({ exitCode: 1, stderr: 'agy: no server named context7' });
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'off' });
    expect(f.stateRows()).toMatchObject({ agyAddedByOrqestria: 'false' });

    // A remove that ran out of time proves nothing.
    f.rt.context7.update({ enabled: true }, 'gabor');
    await f.rt.context7.syncAntigravity('gabor');
    f.rt.context7.update({ enabled: false }, 'gabor');
    f.agy.servers = [];
    f.agy.exits.push({ exitCode: null, timedOut: true });
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'failed', error: String(m.srv_mcp_context7_agy_remove_failed({ reason: m.srv_mcp_install_timeout({ cli: 'Antigravity' }) })) });
    expect(f.stateRows()).toMatchObject({ agyAddedByOrqestria: 'true' });
  });

  it('counts a server agy added before it ran out of time, and reports an add that did not happen', async () => {
    const f = agySetup();
    f.agy.exits.push({ exitCode: null, timedOut: true, applies: true });
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(f.stateRows()).toMatchObject({ agyAddedByOrqestria: 'true' });

    const g = agySetup();
    g.agy.exits.push({ exitCode: null, timedOut: true });
    expect(await g.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'failed', error: String(m.srv_mcp_context7_agy_add_failed({ reason: m.srv_mcp_install_timeout({ cli: 'Antigravity' }) })) });
    expect(g.stateRows()).not.toHaveProperty('agyAddedByOrqestria');
    // The grants are written before the add (a server without them would stop a run), and stay Orqestria's.
    expect(g.allow()).toEqual([RESOLVE, QUERY]);
    expect(g.stateRows().agyGrants).toBe(JSON.stringify([RESOLVE, QUERY]));
  });

  it('waits for the install queue, and works for the settings as they are when its turn comes', async () => {
    const f = agySetup();
    let release!: () => void;
    const held = f.rt.mcpInstall.exclusive(() => new Promise<void>((resolve) => { release = resolve; }));
    const sync = f.rt.context7.syncAntigravity('gabor');
    // Switched off before the sync gets its turn: it sets nothing up.
    f.rt.context7.update({ enabled: false }, 'gabor');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.lister).not.toHaveBeenCalled();
    release();
    await held;

    expect(await sync).toEqual({ state: 'off' });
    expect(f.lister).not.toHaveBeenCalled();
    expect(f.runner).not.toHaveBeenCalled();
    expect(existsSync(f.settingsFile)).toBe(false);
  });

  it('catches up with a change made while it ran, also when nobody asked for another sync', async () => {
    const f = agySetup();
    await f.rt.context7.syncAntigravity('gabor');
    f.rt.context7.update({ enabled: false }, 'gabor');
    let release!: () => void;
    let entered!: () => void;
    const inRemove = new Promise<void>((resolve) => { entered = resolve; });
    f.runner.mockImplementationOnce(async () => {
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
      f.agy.servers = [];
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    });

    const sync = f.rt.context7.syncAntigravity('gabor');
    await inRemove;
    // Switched on again while agy removes the server: what was recorded still says ready, so no sync is asked for.
    f.rt.context7.update({ enabled: true }, 'gabor');
    expect(f.rt.context7.needsAntigravitySync()).toBe(false);
    release();

    expect(await sync).toEqual({ state: 'ready' });
    expect(f.commands()).toEqual([['mcp', 'add', 'context7', CONTEXT7_URL], ['mcp', 'remove', 'context7'], ['mcp', 'add', 'context7', CONTEXT7_URL]]);
    expect(f.agy.servers.map((server) => server.name)).toEqual(['context7']);
    expect(f.allow()).toEqual([RESOLVE, QUERY]);
    expect(f.rt.context7.needsAntigravitySync()).toBe(false);
  });

  it('never runs two syncs at once', async () => {
    const f = agySetup();
    let release!: () => void;
    let entered!: () => void;
    const inAdd = new Promise<void>((resolve) => { entered = resolve; });
    f.runner.mockImplementationOnce(async () => {
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
      f.agy.servers.push(agyServer());
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    });

    const first = f.rt.context7.syncAntigravity('gabor');
    await inAdd;
    // While agy adds the server, the person switches Context7 off and the route asks for a sync.
    f.rt.context7.update({ enabled: false }, 'gabor');
    const second = f.rt.context7.syncAntigravity('gabor');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.lister).toHaveBeenCalledTimes(1);
    release();

    // The first sees the switch off before it ends, and takes everything back.
    expect(await first).toEqual({ state: 'off' });
    expect(await second).toEqual({ state: 'off' });
    expect(f.commands()).toEqual([['mcp', 'add', 'context7', CONTEXT7_URL], ['mcp', 'remove', 'context7']]);
    expect(f.agy.servers).toEqual([]);
    expect(f.allow()).toEqual([]);
  });

  it('never stores or logs the key', async () => {
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    try {
      const f = agySetup();
      f.rt.context7.update({ apiKey: KEY }, 'gabor');
      // agy repeats the header it was given when it fails.
      f.agy.exits.push({ exitCode: 1, stderr: `error: cannot add context7 --header "Authorization: Bearer ${KEY}"\nkey ${KEY} refused` });
      const failed = await f.rt.context7.syncAntigravity('gabor');
      expect(failed).toEqual({ state: 'failed', error: String(m.srv_mcp_context7_agy_add_failed({ reason: 'error: cannot add context7 --header "••••"\nkey •••• refused' })) });

      await f.rt.context7.syncAntigravity('gabor');
      f.rt.context7.update({ apiKey: OTHER_KEY }, 'gabor');
      f.agy.exits.push({ exitCode: 0 }, { exitCode: 1, stderr: `bad header: Bearer ${OTHER_KEY}` });
      expect((await f.rt.context7.syncAntigravity('gabor')).error).toBe(String(m.srv_mcp_context7_agy_add_failed({ reason: 'bad header: ••••' })));
      f.rt.context7.update({ enabled: false }, 'gabor');
      await f.rt.context7.syncAntigravity('gabor');

      // The key went to agy's own config, through its argv, and nowhere else.
      expect(f.commands().filter((args) => args.join(' ').includes('SENTINEL'))).toHaveLength(3);
      expect(dumpOfDatabase(f.rt)).not.toContain('SENTINEL');
      expect(JSON.stringify(f.rt.events.readAfter({ limit: 10_000 }))).not.toContain('SENTINEL');
      expect(JSON.stringify(f.rt.context7.view())).not.toContain('SENTINEL');
      expect(existsSync(f.settingsFile) ? readFileSync(f.settingsFile, 'utf8') : '').not.toContain('SENTINEL');
      for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain('SENTINEL');
    } finally {
      for (const log of logs) log.mockRestore();
    }
  });

  it('records an unexpected error as a failure instead of throwing', async () => {
    const f = agySetup();
    f.lister.mockRejectedValueOnce(new Error(`exploded with ${KEY}`));
    // A lister that throws is a list that cannot be read.
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'failed', error: String(m.srv_mcp_install_listing_failed({ cli: 'Antigravity' })) });

    const g = agySetup();
    vi.spyOn(g.rt.mcpInstall, 'cli').mockRejectedValueOnce(new Error(`exploded with ${KEY}`));
    expect(await g.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'failed', error: String(m.srv_mcp_context7_agy_unexpected()) });
    expect(dumpOfDatabase(g.rt)).not.toContain('SENTINEL');
  });

  it('does not throw when the database fails as it reads what the sync came to', async () => {
    const f = agySetup();
    const exclusive = f.rt.mcpInstall.exclusive.bind(f.rt.mcpInstall);
    let broken: { mockRestore: () => void } | undefined;
    // The round itself goes through; the database fails only once the queue is done, as the state is read for the answer.
    vi.spyOn(f.rt.mcpInstall, 'exclusive').mockImplementationOnce(async (task) => {
      const done = await exclusive(task);
      broken = vi.spyOn(f.rt.db, 'prepare').mockImplementation(() => {
        throw new Error('disk I/O error');
      });
      return done;
    });
    try {
      expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'failed', error: String(m.srv_mcp_context7_agy_unexpected()) });
    } finally {
      broken?.mockRestore();
    }
    expect(broken).toBeDefined();
    // What the round came to was kept before the database failed.
    expect(f.rt.context7.view().antigravity).toEqual({ state: 'ready' });
  });

  it('says Antigravity is not installed, quietly, when it is switched off after agy was uninstalled, and takes its server back once agy is there again', async () => {
    let installed = true;
    const probe: Probe = async (adapter) => ({ provider: adapter.id, installed: adapter.id !== 'antigravity' || installed, version: 'test', auth: { state: 'logged_in', source: 'test' } });
    const f = agySetup({ probe });
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(f.stateRows()).toMatchObject({ agyAddedByOrqestria: 'true' });

    // agy is gone, then the person switches Context7 off: the rules come out of the settings file, no command runs, nothing is a failure.
    // The tile says off (Context7 is off for Antigravity); what the sync came to is kept as not_installed.
    installed = false;
    f.rt.context7.update({ enabled: false }, 'gabor');
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    try {
      expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'off' });
      for (const log of logs) expect(log).not.toHaveBeenCalled();
    } finally {
      for (const log of logs) log.mockRestore();
    }
    expect(f.commands()).toEqual([['mcp', 'add', 'context7', CONTEXT7_URL]]);
    expect(f.allow()).toEqual([]);
    expect(f.stateRows()).toMatchObject({ agyState: 'not_installed', agyAddedByOrqestria: 'true' });
    expect(f.stateRows()).not.toHaveProperty('agyError');
    expect(f.stateRows()).not.toHaveProperty('agyGrants');
    expect(eventsOf(f.rt, 'context7.antigravity').map((event) => event.payload).at(-1)).toEqual({ state: 'not_installed' });
    // The server agy may still have is taken back at a later sync.
    expect(f.rt.context7.view().antigravity).toEqual({ state: 'off' });
    expect(f.rt.context7.needsAntigravitySync()).toBe(true);

    installed = true;
    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'off' });
    expect(f.commands().at(-1)).toEqual(['mcp', 'remove', 'context7']);
    expect(f.stateRows()).toMatchObject({ agyState: 'off', agyAddedByOrqestria: 'false' });
    expect(f.rt.context7.needsAntigravitySync()).toBe(false);
  });

  // --- What the tile shows of a failure: kept as a message, shown in the language of whoever looks (C8) ---

  /** The text of a message in a language, as the server renders it for a request that asks for it. */
  const inLanguage = (language: string, text: () => unknown): string => withRequestLocale(language, () => String(text()));
  const viewIn = (f: ReturnType<typeof agySetup>, language: string) => withRequestLocale(language, () => f.rt.context7.view().antigravity);
  const LANGUAGES = ['en', 'hu', 'de'] as const;

  it('keeps a failure as a message and what goes into it, and shows it in the language of whoever looks', async () => {
    const f = agySetup();
    f.agy.exits.push({ exitCode: 1, stderr: 'agy: settings are locked' });
    // A startup sync has no request, so it runs in English; the tile of a Hungarian page must not show English for it.
    expect(await f.rt.context7.syncAntigravity('system')).toEqual({ state: 'failed', error: String(m.srv_mcp_context7_agy_add_failed({ reason: 'agy: settings are locked' })) });

    // What is kept is the message, with agy's own words inside it, not the English sentence.
    const stored = f.stateRows().agyError!;
    expect(stored).toContain('agy: settings are locked');
    expect(stored).not.toBe(String(m.srv_mcp_context7_agy_add_failed({ reason: 'agy: settings are locked' })));

    const shown = Object.fromEntries(LANGUAGES.map((language) => [language, viewIn(f, language)]));
    for (const language of LANGUAGES) {
      expect(shown[language]).toEqual({ state: 'failed', error: inLanguage(language, () => m.srv_mcp_context7_agy_add_failed({ reason: 'agy: settings are locked' })) });
    }
    // agy's text stays what agy said, in every language; the rest is translated.
    expect(new Set(LANGUAGES.map((language) => shown[language]!.error)).size).toBe(3);
    for (const language of LANGUAGES) expect(shown[language]!.error).toContain('agy: settings are locked');
    // Looking does not change what is kept.
    expect(f.stateRows().agyError).toBe(stored);
  });

  it('returns the state of a sync in the language of the request that waited for it', async () => {
    const f = agySetup();
    f.agy.exits.push({ exitCode: 1, stderr: 'agy: settings are locked' });
    const result = await withRequestLocale('hu', () => f.rt.context7.syncAntigravity('gabor'));
    expect(result).toEqual({ state: 'failed', error: inLanguage('hu', () => m.srv_mcp_context7_agy_add_failed({ reason: 'agy: settings are locked' })) });

    // Another request is waiting in the queue behind it, in another language: each gets its own.
    f.rt.context7.update({ enabled: false }, 'gabor');
    f.rt.context7.update({ enabled: true }, 'gabor');
    f.agy.exits.push({ exitCode: 1, stderr: 'agy: settings are locked' }, { exitCode: 1, stderr: 'agy: settings are locked' });
    const [hu, de] = await Promise.all([
      withRequestLocale('hu', () => f.rt.context7.syncAntigravity('gabor')),
      withRequestLocale('de', () => f.rt.context7.syncAntigravity('gabor')),
    ]);
    expect(hu.state).toBe('failed');
    expect(hu.error).toBe(inLanguage('hu', () => m.srv_mcp_context7_agy_add_failed({ reason: 'agy: settings are locked' })));
    expect(de.error).toBe(inLanguage('de', () => m.srv_mcp_context7_agy_add_failed({ reason: 'agy: settings are locked' })));
  });

  it('translates what is Orqestria\'s own inside agy\'s failure too: a timeout and an agy that said nothing', async () => {
    const timedOut = agySetup();
    timedOut.agy.exits.push({ exitCode: null, timedOut: true });
    await timedOut.rt.context7.syncAntigravity('system');
    const silent = agySetup();
    silent.agy.exits.push({ exitCode: 1 });
    await silent.rt.context7.syncAntigravity('system');
    const crashed = agySetup();
    crashed.runner.mockRejectedValueOnce(new Error(`could not start with ${KEY}`));
    await crashed.rt.context7.syncAntigravity('system');

    for (const language of LANGUAGES) {
      expect(viewIn(timedOut, language).error).toBe(inLanguage(language, () => m.srv_mcp_context7_agy_add_failed({ reason: m.srv_mcp_install_timeout({ cli: 'Antigravity' }) })));
      expect(viewIn(silent, language).error).toBe(inLanguage(language, () => m.srv_mcp_context7_agy_add_failed({ reason: m.srv_mcp_install_failed_silent({ cli: 'Antigravity' }) })));
      expect(viewIn(crashed, language).error).toBe(inLanguage(language, () => m.srv_mcp_context7_agy_add_failed({ reason: m.srv_mcp_install_failed_silent({ cli: 'Antigravity' }) })));
    }
    expect(viewIn(timedOut, 'hu').error).not.toBe(viewIn(timedOut, 'en').error);
    expect(dumpOfDatabase(crashed.rt)).not.toContain('SENTINEL');
  });

  it('translates every other reason a sync can fail for', async () => {
    // A settings file that is not JSON, and one that cannot be read.
    const malformed = agySetup();
    malformed.writeSettings('{ "permissions": ');
    await malformed.rt.context7.syncAntigravity('system');
    const unreadable = agySetup();
    mkdirSync(unreadable.settingsFile, { recursive: true });
    await unreadable.rt.context7.syncAntigravity('system');
    // A list agy cannot give, and an add that timed out with nobody able to say whether it happened.
    const listing = agySetup();
    listing.agy.listError = 'agy mcp list exited with 1: boom';
    await listing.rt.context7.syncAntigravity('system');
    const unknown = agySetup();
    unknown.agy.exits.push({ exitCode: null, timedOut: true });
    unknown.lister.mockImplementationOnce(async (adapter) => ({ provider: adapter.id, servers: [], skipped: 0, checkedAt: new Date().toISOString() }));
    unknown.lister.mockImplementationOnce(async (adapter) => ({ provider: adapter.id, servers: [], skipped: 0, error: 'boom', checkedAt: new Date().toISOString() }));
    await unknown.rt.context7.syncAntigravity('system');
    // A remove that failed.
    const removing = agySetup();
    await removing.rt.context7.syncAntigravity('system');
    removing.rt.context7.update({ enabled: false }, 'gabor');
    removing.agy.exits.push({ exitCode: 1, stderr: 'agy: settings are locked' });
    await removing.rt.context7.syncAntigravity('system');
    // Something nobody foresaw.
    const unexpected = agySetup();
    vi.spyOn(unexpected.rt.mcpInstall, 'cli').mockRejectedValueOnce(new Error('exploded'));
    await unexpected.rt.context7.syncAntigravity('system');

    const cases: Array<[string, ReturnType<typeof agySetup>, (language: string) => string]> = [
      ['malformed settings', malformed, (language) => inLanguage(language, () => m.srv_mcp_grants_malformed())],
      ['unreadable settings', unreadable, (language) => inLanguage(language, () => m.srv_mcp_grants_io())],
      ['a list that failed', listing, (language) => inLanguage(language, () => m.srv_mcp_install_listing_failed({ cli: 'Antigravity' }))],
      ['an add nobody could check', unknown, (language) => inLanguage(language, () => m.srv_mcp_install_timeout_unknown({ cli: 'Antigravity' }))],
      ['a remove that failed', removing, (language) => inLanguage(language, () => m.srv_mcp_context7_agy_remove_failed({ reason: 'agy: settings are locked' }))],
      ['something unexpected', unexpected, (language) => inLanguage(language, () => m.srv_mcp_context7_agy_unexpected())],
    ];
    for (const [label, f, expected] of cases) {
      for (const language of LANGUAGES) {
        expect({ label, shown: viewIn(f, language) }).toEqual({ label, shown: { state: 'failed', error: expected(language) } });
      }
      expect(viewIn(f, 'hu').error).not.toBe(viewIn(f, 'en').error);
    }
  });

  it('shows a failure an earlier version kept as plain text exactly as it is', () => {
    const f = agySetup();
    const at = new Date().toISOString();
    const keep = (text: string): void => {
      f.rt.db.prepare("INSERT INTO context7_state (key, value, updated_at) VALUES ('agyState', 'failed', ?), ('agyError', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(at, text, at);
    };
    // Plain English, and text that only looks like something else: a number, a string, an object it does not know.
    for (const text of ['Antigravity did not add Context7: agy: settings are locked', '42', '"quoted"', '{"id":"nope"}', '{"id":"add_failed"}', '{"id":"add_failed","reason":{"kind":"said"}}', 'null']) {
      keep(text);
      for (const language of LANGUAGES) expect(viewIn(f, language)).toEqual({ state: 'failed', error: text });
    }
  });

  it('says something went wrong when a failure kept no reason at all', () => {
    const f = agySetup();
    f.rt.db.prepare("INSERT INTO context7_state (key, value, updated_at) VALUES ('agyState', 'failed', ?)").run(new Date().toISOString());
    for (const language of LANGUAGES) expect(viewIn(f, language)).toEqual({ state: 'failed', error: inLanguage(language, () => m.srv_mcp_context7_agy_unexpected()) });
  });

  // --- The key a round works with (C11) ---

  it('adds the server with the key it recorded, also when the key changes while the round runs, and corrects it in the next round', async () => {
    const f = agySetup();
    f.rt.context7.update({ apiKey: KEY }, 'gabor');
    // The person replaces the key while agy lists its servers.
    f.lister.mockImplementationOnce(async (adapter) => {
      f.rt.context7.update({ apiKey: OTHER_KEY }, 'gabor');
      return { provider: adapter.id, servers: [], skipped: 0, checkedAt: new Date().toISOString() };
    });

    expect(await f.rt.context7.syncAntigravity('gabor')).toEqual({ state: 'ready' });

    // The first add has the key the round was for (and recorded); the next round puts the new one in.
    expect(f.commands()).toEqual([
      ['mcp', 'add', '--header', `Authorization: Bearer ${KEY}`, 'context7', CONTEXT7_URL],
      ['mcp', 'remove', 'context7'],
      ['mcp', 'add', '--header', `Authorization: Bearer ${OTHER_KEY}`, 'context7', CONTEXT7_URL],
    ]);
    expect(f.rt.context7.needsAntigravitySync()).toBe(false);
    expect(f.stateRows().agyKeyRef).toBe((f.rt.db.prepare("SELECT value FROM context7_state WHERE key = 'apiKeyRef'").get() as { value: string }).value);
  });
});

describe('A test runtime and the real CLIs', () => {
  const savedPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = savedPath;
  });

  it('runs no CLI command of its own: makeRuntime refuses each one unless the test passes its own runner', async () => {
    dir = scratchDir();
    // CLIs that only leave a mark, first on the PATH: a test runtime on the real runner would start them, not the real ones.
    const bin = join(dir, 'bin');
    const marks = join(dir, 'marks');
    mkdirSync(bin);
    mkdirSync(marks);
    for (const name of ['agy', 'claude', 'codex']) {
      writeFileSync(join(bin, name), `#!/bin/sh\necho "$@" > "${join(marks, name)}"\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const rt = makeRuntime(dir);
    runtimes.push(rt);
    process.env.PATH = `${bin}:${savedPath}`;

    // Antigravity lists no context7 (fakeMcpList), so the setup gets as far as `agy mcp add`, which is refused.
    rt.context7.update({ enabled: true }, 'test');
    expect((await rt.context7.syncAntigravity('test')).state).toBe('failed');
    expect(await rt.mcpInstall.cli('codex', ['mcp', 'get', 'freshdesk', '--json'], dir, [])).toMatchObject({ ok: false });
    expect(readdirSync(marks)).toEqual([]);
  });
});
