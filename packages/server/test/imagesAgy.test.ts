/**
 * Images in Antigravity (images/agy.ts): Orqestria adds its bridge to agy's config with the grants of the
 * two tools while Images is on, and takes back exactly what it added once it is off. Every CLI is a fake:
 * the runner answers from a list and, like the real agy, adds the server to (or removes it from) the list
 * the lister gives; the grants go to the fixture home's settings file. Nothing reaches the person's agy.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { m } from '@orqestria/i18n';
import { adapters, type listMcp, type McpServerInfo, type McpStatus, type ProbeResult } from '@orqestria/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultHome } from '../src/config.ts';
import { bridgeCommand, isOrqestriaBridgeFile, syncImagesAtStart } from '../src/images/agy.ts';
import type { ImagesView } from '../src/images/service.ts';
import { withRequestLocale } from '../src/locale.ts';
import type { CliRunner } from '../src/mcpInstall.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { agyConfigAfter, cleanup, fakeListModels, fakeProbe, makeRuntime, scratchDir } from './helpers.ts';

const dirs: string[] = [];
const runtimes: Runtime[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const rt of runtimes.splice(0)) rt.close();
  for (const made of dirs.splice(0)) cleanup(made);
});

type Probe = NonNullable<typeof fakeProbe>;

const NAME = 'orqestria_images';
const GENERATE = 'mcp(orqestria_images/generate_image)';
const SAVE = 'mcp(orqestria_images/save_image)';
const BRIDGE = join(import.meta.dirname, '..', 'src', 'images', 'agyBridge.ts');
const ADD = ['mcp', 'add', NAME, '--', process.execPath, BRIDGE];
const REMOVE = ['mcp', 'remove', NAME];
const CHATGPT: ProbeResult['auth'] = { state: 'logged_in', method: 'ChatGPT', source: 'test' };

/** What the fake agy has and answers: its servers, an error for its list, and what its next commands exit with (0 when none is queued). */
interface FakeAgy {
  servers: McpServerInfo[];
  listError?: string;
  /** `applies`: the command did its part although it failed (a timeout after the add). */
  exits: Array<{ exitCode: number | null; stderr?: string; timedOut?: boolean; applies?: boolean }>;
}

const agyServer = (name = NAME, status: McpStatus = 'on'): McpServerInfo => ({ name, kind: 'own', transport: 'stdio', host: null, status });

/**
 * A runtime whose CLIs are fakes, with Codex signed in with ChatGPT and agy installed unless `probe` says
 * otherwise. Like the real agy, the runner changes both agy's list and its mcp_config.json. `primary` makes
 * it the person's own Orqestria (its default data folder, agents on the real CLIs), the only one that takes
 * over a bridge another Orqestria added.
 */
function agySetup(options: { probe?: Probe; primary?: boolean } = {}) {
  const dir = scratchDir();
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
      if (args[1] === 'add') agy.servers.push(agyServer(args[args.indexOf('--') - 1]));
      if (args[1] === 'remove') agy.servers = agy.servers.filter((server) => server.name !== args.at(-1));
      agyConfigAfter(home, args);
    }
    return { exitCode: exit.exitCode, stdout: '', stderr: exit.stderr ?? '', timedOut: exit.timedOut ?? false };
  });
  const probe: Probe = options.probe ?? (async (adapter, cwd) => {
    const result = await fakeProbe!(adapter, cwd);
    return adapter.id === 'codex' ? { ...result, auth: CHATGPT } : result;
  });
  const providers = new ProviderHealthService({ cwd: dir, ttlMs: 0, probeFn: probe, listModelsFn: fakeListModels! });
  const rt = makeRuntime(dir, {}, { mcpList: lister, mcpRun: runner, mcpHome: home, providers, ...(options.primary ? { imagesAgyPrimary: true } : {}) });
  runtimes.push(rt);
  const settingsFile = join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const writeSettings = (value: unknown): void => {
    mkdirSync(dirname(settingsFile), { recursive: true });
    writeFileSync(settingsFile, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
  };
  const allow = (): string[] => (JSON.parse(readFileSync(settingsFile, 'utf8')) as { permissions?: { allow?: string[] } }).permissions?.allow ?? [];
  const stateRows = (): Record<string, string> =>
    Object.fromEntries((rt.db.prepare('SELECT key, value FROM images_state').all() as Array<{ key: string; value: string }>).map((row) => [row.key, row.value]));
  const commands = (): string[][] => runner.mock.calls.map(([, args]) => args);
  const agyView = async (): Promise<ImagesView['antigravity']> => (await rt.images.view()).antigravity;
  /** Puts `definition` in agy's mcp_config.json as `orqestria_images` (null takes it out), as the person or another Orqestria would. */
  const defineInAgy = (definition: unknown): void => {
    const path = join(home, '.gemini', 'config', 'mcp_config.json');
    const config = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as { mcpServers?: Record<string, unknown> } : {};
    const servers: Record<string, unknown> = { other: { command: 'npx', args: ['x'] }, ...config.mcpServers };
    if (definition === null) delete servers[NAME];
    else servers[NAME] = definition;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ mcpServers: servers }));
  };
  return { rt, dir, agy, lister, runner, settingsFile, writeSettings, allow, stateRows, commands, agyView, defineInAgy };
}

const eventsOf = (rt: Runtime, type: string) => rt.events.readAfter({ limit: 10_000 }).filter((event) => event.type === type);

describe('the bridge agy starts', () => {
  it("is this Orqestria's own bridge file, started with the node that runs Orqestria", () => {
    expect(bridgeCommand()).toEqual({ command: process.execPath, args: [BRIDGE] });
    expect(existsSync(bridgeCommand().args[0]!)).toBe(true);
  });
});

describe('Images in Antigravity', () => {
  it('adds the bridge and the grants of its two tools once, and takes exactly them back when Images is switched off', async () => {
    const f = agySetup();
    f.writeSettings({ theme: 'dark', permissions: { allow: ['mcp(github/*)'], deny: ['shell(rm)'] } });
    // On by default, and nothing set up yet.
    expect(f.rt.settings.get('images.enabled')).toBe(true);
    expect(await f.agyView()).toEqual({ state: 'pending' });
    expect(f.rt.images.needsAntigravitySync()).toBe(true);

    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    // A fresh list, then the add, both where Orqestria runs a CLI for no project: its data folder, 30 s.
    expect(f.lister).toHaveBeenCalledWith(adapters.antigravity, f.rt.config.home);
    expect(f.runner.mock.calls).toEqual([['agy', ADD, f.rt.config.home, 30_000]]);
    expect(JSON.parse(readFileSync(f.settingsFile, 'utf8'))).toEqual({ theme: 'dark', permissions: { allow: ['mcp(github/*)', GENERATE, SAVE], deny: ['shell(rm)'] } });
    expect(f.stateRows()).toMatchObject({ agyAddedByOrqestria: 'true', agyCommand: JSON.stringify([process.execPath, BRIDGE]), agyGrants: JSON.stringify([GENERATE, SAVE]), agyState: 'ready' });
    expect(await f.agyView()).toEqual({ state: 'ready' });
    expect(f.rt.images.needsAntigravitySync()).toBe(false);

    // Once is enough: a second sync finds everything there and changes nothing.
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(f.runner).toHaveBeenCalledTimes(1);
    expect(f.allow()).toEqual(['mcp(github/*)', GENERATE, SAVE]);

    // Off: the two rules out first, then the server Orqestria added.
    await f.rt.images.update({ enabled: false }, 'gabor');
    expect(await f.agyView()).toEqual({ state: 'off' });
    expect(f.rt.images.needsAntigravitySync()).toBe(true);
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'off' });
    expect(f.runner.mock.calls[1]).toEqual(['agy', REMOVE, f.rt.config.home, 30_000]);
    expect(f.agy.servers).toEqual([]);
    expect(JSON.parse(readFileSync(f.settingsFile, 'utf8'))).toEqual({ theme: 'dark', permissions: { allow: ['mcp(github/*)'], deny: ['shell(rm)'] } });
    expect(f.stateRows()).toMatchObject({ agyAddedByOrqestria: 'false', agyState: 'off' });
    expect(f.stateRows()).not.toHaveProperty('agyGrants');
    expect(f.stateRows()).not.toHaveProperty('agyCommand');
    expect(f.rt.images.needsAntigravitySync()).toBe(false);

    // Each sync says what it came to, and who asked; nothing else.
    expect(eventsOf(f.rt, 'images.antigravity').map((event) => [event.payload, event.actor, event.projectId])).toEqual([
      [{ state: 'ready' }, 'gabor', null],
      [{ state: 'ready' }, 'gabor', null],
      [{ state: 'off' }, 'gabor', null],
    ]);
  });

  it('owns only the rules it wrote, and leaves the rules the person had', async () => {
    const f = agySetup();
    f.writeSettings({ permissions: { allow: ['mcp(orqestria_images/*)', GENERATE] } });
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(f.allow()).toEqual(['mcp(orqestria_images/*)', GENERATE, SAVE]);
    expect(f.stateRows().agyGrants).toBe(JSON.stringify([SAVE]));

    await f.rt.images.update({ enabled: false }, 'gabor');
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'off' });
    expect(f.allow()).toEqual(['mcp(orqestria_images/*)', GENERATE]);
  });

  it("adds itself again with this Orqestria's bridge when it was added from another checkout, and when it was removed by hand", async () => {
    const f = agySetup();
    await f.rt.providers.get();
    await f.rt.images.syncAntigravity('gabor');
    // The same data folder, but Orqestria ran from another checkout when it added the bridge: agy starts that one.
    const OLD = { command: '/usr/local/bin/node', args: ['/Users/someone/Other/packages/server/src/images/agyBridge.ts'] };
    f.rt.db.prepare("UPDATE images_state SET value = ? WHERE key = 'agyCommand'").run(JSON.stringify([OLD.command, ...OLD.args]));
    f.defineInAgy(OLD);

    expect(await f.agyView()).toEqual({ state: 'pending' });
    expect(f.rt.images.needsAntigravitySync()).toBe(true);
    expect(f.rt.images.availableFor('antigravity')).toBe(false);
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(f.commands()).toEqual([ADD, REMOVE, ADD]);
    expect(f.stateRows().agyCommand).toBe(JSON.stringify([process.execPath, BRIDGE]));
    expect(f.allow()).toEqual([GENERATE, SAVE]);
    expect(f.rt.images.needsAntigravitySync()).toBe(false);
    expect(f.rt.images.availableFor('antigravity')).toBe(true);

    // Removed by hand in agy: agy's own config says so, so no run is given it and the next start or tile sets it up again.
    f.agy.servers = [];
    f.defineInAgy(null);
    expect(await f.agyView()).toEqual({ state: 'pending' });
    expect(f.rt.images.needsAntigravitySync()).toBe(true);
    expect(f.rt.images.availableFor('antigravity')).toBe(false);
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(f.commands().at(-1)).toEqual(ADD);
  });

  it("leaves a server of the same name that is the person's own alone, and gives no Antigravity run the tool", async () => {
    const f = agySetup();
    f.agy.servers = [agyServer(NAME)];
    f.defineInAgy({ command: 'npx', args: ['-y', 'my-images-mcp'] });
    await f.rt.providers.get();
    f.rt.images.listening(4317);

    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'name_taken' });
    expect(await f.agyView()).toEqual({ state: 'name_taken' });
    expect(f.runner).not.toHaveBeenCalled();
    expect(existsSync(f.settingsFile)).toBe(false);
    expect(f.stateRows()).not.toHaveProperty('agyAddedByOrqestria');
    expect(f.rt.images.availableFor('antigravity')).toBe(false);
    expect(f.rt.images.availableFor('codex')).toBe(true);
    // Looked at again at the next start: the person may have removed it since.
    expect(f.rt.images.needsAntigravitySync()).toBe(true);

    // Off: nothing of the person's is touched.
    await f.rt.images.update({ enabled: false }, 'gabor');
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'off' });
    expect(f.runner).not.toHaveBeenCalled();
    expect(f.agy.servers).toEqual([agyServer(NAME)]);

    // Gone, and on again: now it is set up.
    f.agy.servers = [];
    f.defineInAgy(null);
    await f.rt.images.update({ enabled: true }, 'gabor');
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(f.commands()).toEqual([ADD]);
  });

  it('takes a server of that name for an Orqestria bridge only when a node starts a file at …/packages/server/src/images/agyBridge.ts', async () => {
    for (const definition of [
      { command: 'npx', args: ['-y', 'my-images-mcp'] },
      { command: 'node', args: ['/Users/me/agyBridge.ts'] },
      { command: 'node', args: ['/Users/me/images/agyBridge.ts'] },
      { command: '/usr/bin/python3', args: ['/Users/someone/Other/packages/server/src/images/agyBridge.ts'] },
      { command: 'node', args: ['/Users/someone/Other/packages/server/src/images/agyBridge.ts', '--extra'] },
      { serverUrl: 'https://images.example.com/mcp' },
    ]) {
      // Even the person's own Orqestria, which takes over a bridge another one added.
      const f = agySetup({ primary: true });
      f.agy.servers = [agyServer(NAME)];
      f.defineInAgy(definition);
      expect(await f.rt.images.syncAntigravity('gabor'), JSON.stringify(definition)).toEqual({ state: 'name_taken' });
      expect(f.runner).not.toHaveBeenCalled();
    }
  });

  it("knows the installed app's bundled bridge as an Orqestria bridge", async () => {
    expect(isOrqestriaBridgeFile('/Users/someone/Other/packages/server/src/images/agyBridge.ts')).toBe(true);
    expect(isOrqestriaBridgeFile('/Applications/Orqestria Beta.app/Contents/Resources/runtime/agy-bridge.mjs')).toBe(true);
    expect(isOrqestriaBridgeFile('C:\\Users\\me\\orqestria-0.5.571\\runtime\\agy-bridge.mjs')).toBe(true);
    expect(isOrqestriaBridgeFile('/somewhere/else.mjs')).toBe(false);
    expect(isOrqestriaBridgeFile('/Users/me/agy-bridge.mjs')).toBe(false);

    // The person's own Orqestria takes it over like any other Orqestria's bridge.
    const APP = { args: ['/Applications/Orqestria Beta.app/Contents/Resources/runtime/agy-bridge.mjs'], command: '/Applications/Orqestria Beta.app/Contents/Resources/node/node', disabled: false, env: {} };
    const f = agySetup({ primary: true });
    f.agy.servers = [agyServer(NAME)];
    f.defineInAgy(APP);
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(f.commands()).toEqual([REMOVE, ADD]);
  });

  it("takes over a bridge another Orqestria added only as the person's own Orqestria, with the rules it came with", async () => {
    const OTHER = { args: ['/Users/someone/Other/packages/server/src/images/agyBridge.ts'], command: '/opt/node/bin/node', disabled: false, env: {} };

    // The person's own Orqestria: a scratch server's or another checkout's bridge becomes its own, replaced with this one.
    const f = agySetup({ primary: true });
    f.agy.servers = [agyServer(NAME)];
    f.defineInAgy(OTHER);
    // The other Orqestria wrote the two rules: they come along, so switching off takes them back too.
    f.writeSettings({ permissions: { allow: ['mcp(github/*)', GENERATE, SAVE] } });
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(f.commands()).toEqual([REMOVE, ADD]);
    expect(f.stateRows()).toMatchObject({ agyAddedByOrqestria: 'true', agyCommand: JSON.stringify([process.execPath, BRIDGE]), agyGrants: JSON.stringify([GENERATE, SAVE]) });
    await f.rt.images.update({ enabled: false }, 'gabor');
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'off' });
    expect(f.commands()).toEqual([REMOVE, ADD, REMOVE]);
    expect(f.allow()).toEqual(['mcp(github/*)']);

    // Its own bridge exactly, added from a scratch home: taken over as it is.
    const g = agySetup({ primary: true });
    g.agy.servers = [agyServer(NAME)];
    g.defineInAgy({ command: process.execPath, args: [BRIDGE] });
    expect(await g.rt.images.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(g.runner).not.toHaveBeenCalled();
    expect(g.stateRows()).toMatchObject({ agyAddedByOrqestria: 'true', agyCommand: JSON.stringify([process.execPath, BRIDGE]) });

    // Any other Orqestria (a scratch server, a branch under test) leaves it to the one it belongs to.
    const h = agySetup();
    await h.rt.providers.get();
    h.agy.servers = [agyServer(NAME)];
    h.defineInAgy(OTHER);
    expect(await h.rt.images.syncAntigravity('gabor')).toEqual({ state: 'other_orqestria' });
    expect(await h.agyView()).toEqual({ state: 'other_orqestria' });
    expect(h.runner).not.toHaveBeenCalled();
    expect(existsSync(h.settingsFile)).toBe(false);
    expect(h.stateRows()).not.toHaveProperty('agyAddedByOrqestria');
    expect(h.rt.images.availableFor('antigravity')).toBe(false);
    expect(h.rt.images.needsAntigravitySync()).toBe(true);
    await h.rt.images.update({ enabled: false }, 'gabor');
    expect(await h.rt.images.syncAntigravity('gabor')).toEqual({ state: 'off' });
    expect(h.runner).not.toHaveBeenCalled();
  });

  it("notices when its bridge was replaced, and never removes what took its place", async () => {
    // Another Orqestria took its place (the person's own took over this scratch server's bridge).
    const f = agySetup();
    await f.rt.providers.get();
    await f.rt.images.syncAntigravity('gabor');
    expect(f.rt.images.availableFor('antigravity')).toBe(true);
    f.defineInAgy({ command: '/opt/node/bin/node', args: ['/Users/someone/Other/packages/server/src/images/agyBridge.ts'] });
    expect(await f.agyView()).toEqual({ state: 'pending' });
    expect(f.rt.images.availableFor('antigravity')).toBe(false);
    expect(f.rt.images.needsAntigravitySync()).toBe(true);
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'other_orqestria' });
    // Its record goes, and the rules stay for the bridge that needs them.
    expect(f.stateRows()).toMatchObject({ agyAddedByOrqestria: 'false' });
    expect(f.stateRows()).not.toHaveProperty('agyGrants');
    await f.rt.images.update({ enabled: false }, 'gabor');
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'off' });
    expect(f.commands()).toEqual([ADD]);
    expect(f.allow()).toEqual([GENERATE, SAVE]);

    // Replaced while Images is switched off: the other bridge and its rules stay, and nothing is removed.
    const g = agySetup();
    await g.rt.images.syncAntigravity('gabor');
    await g.rt.images.update({ enabled: false }, 'gabor');
    g.defineInAgy({ command: '/opt/node/bin/node', args: ['/Users/someone/Other/packages/server/src/images/agyBridge.ts'] });
    expect(await g.rt.images.syncAntigravity('gabor')).toEqual({ state: 'off' });
    expect(g.commands()).toEqual([ADD]);
    expect(g.allow()).toEqual([GENERATE, SAVE]);
    expect(g.rt.images.needsAntigravitySync()).toBe(false);

    // The person put a server of their own in its place: left alone; the rules Orqestria wrote come out at the switch.
    const h = agySetup();
    await h.rt.images.syncAntigravity('gabor');
    h.defineInAgy({ command: 'npx', args: ['-y', 'my-images-mcp'] });
    expect(await h.rt.images.syncAntigravity('gabor')).toEqual({ state: 'name_taken' });
    expect(h.stateRows()).toMatchObject({ agyAddedByOrqestria: 'false' });
    await h.rt.images.update({ enabled: false }, 'gabor');
    expect(await h.rt.images.syncAntigravity('gabor')).toEqual({ state: 'off' });
    expect(h.commands()).toEqual([ADD]);
    expect(h.allow()).toEqual([]);
  });

  it('leaves its server off when the person switched it off in Antigravity, and the tool goes into no Antigravity run', async () => {
    const f = agySetup();
    await f.rt.providers.get();
    await f.rt.images.syncAntigravity('gabor');
    f.agy.servers = [agyServer(NAME, 'off')];

    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'switched_off' });
    expect(await f.agyView()).toEqual({ state: 'switched_off' });
    expect(f.commands()).toEqual([ADD]);
    expect(f.rt.images.availableFor('antigravity')).toBe(false);
    expect(f.rt.images.needsAntigravitySync()).toBe(true);

    // Switching Images off still takes back what Orqestria added.
    await f.rt.images.update({ enabled: false }, 'gabor');
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'off' });
    expect(f.commands()).toEqual([ADD, REMOVE]);
    expect(f.allow()).toEqual([]);
  });

  it('offers the tool to Antigravity runs only once it is set up there, while Images is on and Codex is signed in with ChatGPT', async () => {
    let codex: ProbeResult['auth'] = CHATGPT;
    const f = agySetup({ probe: async (adapter, cwd) => {
      const result = await fakeProbe!(adapter, cwd);
      return adapter.id === 'codex' ? { ...result, auth: codex } : result;
    } });
    await f.rt.providers.get();
    expect(f.rt.images.availableFor('antigravity')).toBe(false);
    await f.rt.images.syncAntigravity('gabor');
    expect(f.rt.images.availableFor('antigravity')).toBe(true);

    codex = { state: 'logged_in', method: 'an API key - sk-…', source: 'test' };
    await f.rt.providers.get();
    expect(f.rt.images.availableFor('antigravity')).toBe(false);
    codex = CHATGPT;
    await f.rt.providers.get();
    expect(f.rt.images.availableFor('antigravity')).toBe(true);
    await f.rt.images.update({ enabled: false }, 'gabor');
    expect(f.rt.images.availableFor('antigravity')).toBe(false);

    // Taken by the person's own server of that name: not offered either.
    const g = agySetup();
    g.agy.servers = [agyServer(NAME)];
    await g.rt.providers.get();
    await g.rt.images.syncAntigravity('gabor');
    expect(g.rt.images.availableFor('antigravity')).toBe(false);
    g.agy.servers = [];
    await g.rt.images.syncAntigravity('gabor');
    expect(g.rt.images.availableFor('antigravity')).toBe(true);
  });

  it('keeps a failure for the tile, in the language of whoever looks, and changes nothing it should not', async () => {
    const f = agySetup();

    // A settings file that is not JSON: nothing is written to it, and agy gets no server either.
    f.writeSettings('{ "permissions": ');
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'failed', error: String(m.srv_mcp_grants_malformed()) });
    expect(readFileSync(f.settingsFile, 'utf8')).toBe('{ "permissions": ');
    expect(f.runner).not.toHaveBeenCalled();

    // A list that cannot be read.
    f.writeSettings({});
    f.agy.listError = 'agy mcp list exited with 1: boom';
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'failed', error: String(m.srv_mcp_install_listing_failed({ cli: 'Antigravity' })) });
    expect(f.runner).not.toHaveBeenCalled();

    // agy refuses the add: what it said is kept inside the message, and shown in each language.
    f.agy.listError = undefined;
    f.agy.exits.push({ exitCode: 1, stderr: 'agy: settings are locked' });
    expect(await f.rt.images.syncAntigravity('system')).toEqual({ state: 'failed', error: String(m.srv_mcp_images_agy_add_failed({ reason: 'agy: settings are locked' })) });
    expect(f.stateRows().agyError).toContain('agy: settings are locked');
    for (const language of ['en', 'hu', 'de']) {
      const shown = await withRequestLocale(language, () => f.agyView());
      expect(shown).toEqual({ state: 'failed', error: withRequestLocale(language, () => String(m.srv_mcp_images_agy_add_failed({ reason: 'agy: settings are locked' }))) });
    }
    expect(f.rt.images.needsAntigravitySync()).toBe(true);
    expect(f.rt.images.availableFor('antigravity')).toBe(false);
    // The grants are written before the add (a server without them would end a run), and stay Orqestria's.
    expect(f.allow()).toEqual([GENERATE, SAVE]);
    expect(f.stateRows().agyGrants).toBe(JSON.stringify([GENERATE, SAVE]));

    // Then it works; switching off fails at the remove: the server stays Orqestria's, for the next try.
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    await f.rt.images.update({ enabled: false }, 'gabor');
    f.agy.exits.push({ exitCode: 1, stderr: 'agy: settings are locked' });
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'failed', error: String(m.srv_mcp_images_agy_remove_failed({ reason: 'agy: settings are locked' })) });
    expect(f.stateRows()).toMatchObject({ agyAddedByOrqestria: 'true' });
    expect(f.rt.images.needsAntigravitySync()).toBe(true);
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'off' });
    expect(f.agy.servers).toEqual([]);
  });

  it('counts a server agy added before it ran out of time', async () => {
    const f = agySetup();
    f.agy.exits.push({ exitCode: null, timedOut: true, applies: true });
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(f.stateRows()).toMatchObject({ agyAddedByOrqestria: 'true' });
  });

  it('says Antigravity is not installed as a state of its own, quietly, and runs nothing', async () => {
    let installed = false;
    const f = agySetup({ probe: async (adapter) => ({ provider: adapter.id, installed: adapter.id !== 'antigravity' || installed, version: 'test', auth: { state: 'logged_in', source: 'test' } }) });
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'not_installed' });
    expect(await f.agyView()).toEqual({ state: 'not_installed' });
    expect(f.lister).not.toHaveBeenCalled();
    expect(f.runner).not.toHaveBeenCalled();
    expect(existsSync(f.settingsFile)).toBe(false);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
    expect(f.rt.images.needsAntigravitySync()).toBe(true);

    installed = true;
    expect(await f.rt.images.syncAntigravity('gabor')).toEqual({ state: 'ready' });
    expect(f.commands()).toEqual([ADD]);
  });

  it('waits for the install queue, and works for the switch as it is when its turn comes', async () => {
    const f = agySetup();
    let release!: () => void;
    const held = f.rt.mcpInstall.exclusive(() => new Promise<void>((resolve) => { release = resolve; }));
    const sync = f.rt.images.syncAntigravity('gabor');
    await f.rt.images.update({ enabled: false }, 'gabor');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.lister).not.toHaveBeenCalled();
    release();
    await held;

    expect(await sync).toEqual({ state: 'off' });
    expect(f.runner).not.toHaveBeenCalled();
    expect(existsSync(f.settingsFile)).toBe(false);
  });
});

describe('Images in Antigravity at the start', () => {
  type Agy = ImagesView['antigravity'];

  /** A runtime that has what the start reads, with the sync answering `agy`. */
  function fakeRuntime(home: string, options: { backend?: string; needs?: boolean; agy?: Agy } = {}) {
    const sync = vi.fn(async (_actor: string): Promise<Agy> => options.agy ?? { state: 'ready' });
    const needs = vi.fn(() => options.needs ?? true);
    return { runtime: { backend: { name: options.backend ?? 'cli' }, config: { home }, images: { needsAntigravitySync: needs, syncAntigravity: sync } }, sync, needs };
  }

  it('runs once, as the system, for the default data folder only, with agents on the real CLIs and when something is to do', async () => {
    const f = fakeRuntime(`${defaultHome()}/`);
    await syncImagesAtStart(f.runtime);
    expect(f.sync).toHaveBeenCalledWith('system');

    // A branch or a scratch home shares the person's real agy config: its start must not write into it.
    for (const home of [join(homedir(), 'scratch-orqestria-home'), `${defaultHome()}-branch`]) {
      const other = fakeRuntime(home);
      expect(syncImagesAtStart(other.runtime)).toBeNull();
      expect(other.needs).not.toHaveBeenCalled();
    }
    const scripted = fakeRuntime(defaultHome(), { backend: 'scripted' });
    expect(syncImagesAtStart(scripted.runtime)).toBeNull();
    const done = fakeRuntime(defaultHome(), { needs: false });
    expect(syncImagesAtStart(done.runtime)).toBeNull();
    expect(done.sync).not.toHaveBeenCalled();
    // The default to compare with can be given.
    const given = fakeRuntime('/data/orqestria');
    await syncImagesAtStart(given.runtime, { defaultHome: '/data/orqestria' });
    expect(given.sync).toHaveBeenCalledTimes(1);
  });

  it('says only a failure, in the log', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    for (const agy of [{ state: 'ready' }, { state: 'off' }, { state: 'name_taken' }, { state: 'switched_off' }, { state: 'not_installed' }] as Agy[]) {
      await syncImagesAtStart(fakeRuntime(defaultHome(), { agy }).runtime);
    }
    expect(error).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    await syncImagesAtStart(fakeRuntime(defaultHome(), { agy: { state: 'failed', error: 'Antigravity did not add the Images server: boom' } }).runtime);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]![0])).toContain('Antigravity did not add the Images server: boom');
  });
});
