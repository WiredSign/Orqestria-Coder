/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { ProbeResult, ProviderId } from '@orqestria/providers';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import { ProviderHealthService } from '../src/providerHealth.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, fakeListModels, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let server: Server;
let base: string;
let token: string;
/** What each fake probe reports; tests change it. */
let probes: Record<ProviderId, Pick<ProbeResult, 'installed' | 'auth'>>;
let installs: string[];
/** What the fake Mac folder dialog was asked, and what it answers. */
let dialogs: Array<{ prompt: string; start: string }>;
let dialogAnswer: string | null;
/** The platform the runtime pretends to run on; the Windows block changes it for its tests. */
let platform: NodeJS.Platform = 'darwin';
/** The PATH the fake registry holds for each scope, and the server's own environment. */
let registry: { user: string; machine: string };
let serverEnv: NodeJS.ProcessEnv;
let powershellRuns: string[];
/** The environment each PowerShell run was given. */
let powershellEnvs: Array<NodeJS.ProcessEnv | undefined>;
let opened: string[];
/** Whether the fake Git is installed. */
let gitInstalled: boolean;

const signedIn = { installed: true, auth: { state: 'logged_in' as const, plan: 'max', source: 'test' } };
const signedOut = { installed: true, auth: { state: 'logged_out' as const, source: 'test' } };
const missing = { installed: false, auth: { state: 'unknown' as const, source: 'test' } };

beforeEach(async () => {
  dir = scratchDir();
  probes = { 'claude-code': signedIn, codex: signedIn, antigravity: signedIn };
  installs = [];
  dialogs = [];
  dialogAnswer = null;
  opened = [];
  powershellRuns = [];
  powershellEnvs = [];
  registry = { user: '', machine: '' };
  serverEnv = {};
  gitInstalled = true;
  const providers = new ProviderHealthService({
    cwd: dir,
    probeFn: async (adapter) => ({ provider: adapter.id, version: '1.0.0', ...probes[adapter.id] }),
    listModelsFn: fakeListModels!,
  });
  rt = makeRuntime(dir, {}, {
    providers,
    setup: {
      platform,
      home: dir,
      env: serverEnv,
      installRunner: async (command, onLine) => {
        installs.push(command);
        onLine('installing');
        probes.codex = signedOut;
        return { exitCode: 0, timedOut: false };
      },
      openTerminal: async (file) => { opened.push(file); },
      ...(platform === 'win32' ? {} : { which: async (bin: string) => `/usr/local/bin/${bin}` }),
      run: async (binary, args, options) => {
        if (/powershell\.exe$/i.test(binary)) {
          const command = args.at(-1) ?? '';
          powershellRuns.push(command);
          powershellEnvs.push(options?.env);
          // What the real command prints: the PATH as UTF-8 in base64.
          const path = command.includes("'Machine'") ? [registry.machine, registry.user].filter(Boolean).join(';') : registry.user;
          return { exitCode: 0, stdout: Buffer.from(path, 'utf8').toString('base64') };
        }
        return gitInstalled ? { exitCode: 0, stdout: 'git version 2.45.1\n' } : { exitCode: 1, stdout: '' };
      },
      folderDialog: async (prompt, start) => {
        dialogs.push({ prompt, start });
        return dialogAnswer;
      },
    },
  });
  token = loadOrCreateToken(rt.config.tokenPath);
  server = createHttpServer(rt, { token, allowedOrigins: ['http://localhost:5178'] });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rt.close();
  cleanup(dir);
});

const headers = { Authorization: `Bearer ${''}`, 'Content-Type': 'application/json' };
const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...headers, Authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, json: await res.json() };
};

describe('setup state', () => {
  it('lets Solo open before provider sign-in and Git checks finish', async () => {
    const probe = vi.spyOn(rt.providers, 'get');
    const { status, json } = await call('GET', '/api/setup?view=welcome');
    expect(status).toBe(200);
    expect(probe).not.toHaveBeenCalled();
    expect(json).toEqual({ completedAt: null, hasProjects: false, platform: 'darwin' });
    expect((await call('GET', '/api/setup')).json.providers).toHaveLength(3);
    expect(probe).toHaveBeenCalled();
  });

  it('prepares the first team before project creation, including Orion, once', async () => {
    expect(rt.agents.list()).toHaveLength(0);
    const first = await call('POST', '/api/setup/team');
    expect(first.status).toBe(200);
    expect(first.json).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Orion', active: true })]));
    const before = rt.events.lastId();
    const second = await call('POST', '/api/setup/team');
    expect(second.json.map((a: { id: string }) => a.id)).toEqual(first.json.map((a: { id: string }) => a.id));
    expect(rt.events.lastId()).toBe(before);
    expect((await rt.setup.state()).completedAt).toBeNull();
  });

  it('does not recreate an empty team after setup has been completed', async () => {
    rt.db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('setup.completedAt', JSON.stringify('2026-10-25T00:00:00.000Z'), '2026-10-25T00:00:00.000Z');
    const before = rt.events.lastId();
    expect(await call('POST', '/api/setup/team')).toMatchObject({ status: 200, json: [] });
    expect(rt.agents.list()).toHaveLength(0);
    expect(rt.events.lastId()).toBe(before);
  });
  it('reports state for a first run', async () => {
    const { status, json } = await call('GET', '/api/setup');
    expect(status).toBe(200);
    expect(json).toMatchObject({ completedAt: null, hasProjects: false, platform: 'darwin', canOpenTerminal: true, git: { found: true, version: '2.45.1', ok: true } });
    expect(json.dataDir).toBe('~/home');
    expect(json.projectsDir).toBe(join(dir, 'Projects'));
    expect(json.providers.map((p: any) => p.id)).toEqual(['claude-code', 'codex', 'antigravity']);
    expect(json.providers[1]).toMatchObject({ subscription: 'ChatGPT', installCommand: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh', installed: true, signedIn: true, plan: 'max', version: '1.0.0' });
  });

  it('says whether it runs inside the Mac app', async () => {
    expect((await call('GET', '/api/setup')).json.shell).toBeNull();
    // Only what the runtime was told at start counts: a variable an Orqestria inside the app passes on
    // to a test run or a launched service must not make that one think it is inside the app too.
    process.env.ORQESTRIA_SHELL = 'mac';
    try {
      expect((await call('GET', '/api/setup')).json.shell).toBeNull();
    } finally {
      delete process.env.ORQESTRIA_SHELL;
    }
    const inside = makeRuntime(scratchDir(), {}, { setup: { platform: 'darwin', shell: 'mac' } });
    try {
      expect((await inside.setup.state()).shell).toBe('mac');
    } finally {
      inside.close();
    }
  });

  it.skipIf(process.platform === 'win32')('opens a sign-in from the Windows app Linux runtime', async () => {
    const openedScripts: string[] = [];
    const winDir = scratchDir();
    const insideWindows = makeRuntime(winDir, {}, {
      setup: {
        platform: 'linux',
        shell: 'windows',
        home: winDir,
        which: async (bin) => `/usr/local/bin/${bin}`,
        openTerminal: async (file) => { openedScripts.push(file); },
        openBrowser: async () => undefined,
        folderDialog: async (_prompt, start) => start,
      },
    });
    try {
      const state = await insideWindows.setup.state();
      expect(state.shell).toBe('windows');
      expect(state.canOpenTerminal).toBe(true);
      const signIn = await insideWindows.setup.signIn('claude-code');
      expect(signIn).toEqual({ opened: true, command: 'claude auth login', host: 'claude.ai' });
      expect(openedScripts).toEqual([join(insideWindows.config.home, 'setup', 'claude-code-sign-in.sh')]);
      const chosen = await insideWindows.setup.chooseFolder('~/Projects');
      expect(chosen.opened).toBe(true);
    } finally {
      insideWindows.close();
      cleanup(winDir);
    }
  });

  it('probe refreshes the cached health', async () => {
    await call('GET', '/api/providers/health');
    probes.codex = signedOut;
    const { json } = await call('GET', '/api/setup/providers/codex');
    expect(json).toMatchObject({ id: 'codex', signedIn: false, installed: true });
    const health = await call('GET', '/api/providers/health');
    expect(health.json.find((h: any) => h.provider === 'codex').auth.state).toBe('logged_out');
  });

  it('rejects an unknown provider', async () => {
    expect((await call('POST', '/api/setup/install', { provider: 'gemini' })).status).toBe(400);
    expect((await call('GET', '/api/setup/providers/gemini')).status).toBe(400);
  });
});

describe('installs and sign-in', () => {
  it('install and poll over HTTP', async () => {
    probes.codex = missing;
    const started = await call('POST', '/api/setup/install', { provider: 'codex' });
    expect(started.status).toBe(200);
    expect(started.json).toMatchObject({ provider: 'codex' });
    await vi.waitFor(async () => expect((await call('GET', '/api/setup/install/codex')).json.state).toBe('succeeded'));
    expect(installs).toEqual(['curl -fsSL https://chatgpt.com/codex/install.sh | sh']);
    expect((await call('GET', '/api/setup/install/codex')).json.lines).toEqual(['installing']);
  });

  it('has no job before an install', async () => {
    expect((await call('GET', '/api/setup/install/antigravity')).status).toBe(404);
  });

  it('opens sign-in in Terminal', async () => {
    const { json } = await call('POST', '/api/setup/sign-in', { provider: 'codex' });
    expect(json).toEqual({ opened: true, command: 'codex login', host: 'chatgpt.com' });
  });
});

describe('first project and completion', () => {
  it('creates the first project over HTTP', async () => {
    const { status, json } = await call('POST', '/api/setup/project', { mode: 'new', name: 'Bakery Shop', location: join(dir, 'Projects'), description: 'A shop.' });
    expect(status).toBe(201);
    expect(json.project.name).toBe('Bakery Shop');
    expect(json.briefId).toBeTruthy();
    expect((await call('GET', '/api/setup')).json.hasProjects).toBe(true);
  });

  it("opens the Mac's folder dialog at the nearest folder that exists and says whether the choice is empty", async () => {
    dialogAnswer = join(dir, 'MyApp');
    mkdirSync(dialogAnswer);
    const { json } = await call('POST', '/api/setup/choose-folder', { start: '~/Projects/later' });
    expect(json).toEqual({ opened: true, path: join(dir, 'MyApp'), empty: true });
    expect(dialogs).toEqual([{ prompt: 'Choose an empty folder for the new project, or the folder to create it in.', start: dir }]);
    dialogAnswer = null;
    expect((await call('POST', '/api/setup/choose-folder', {})).json).toEqual({ opened: true, path: null, empty: false });
  });

  it('makes an empty chosen folder the project folder itself', async () => {
    const folder = join(dir, 'MyApp');
    mkdirSync(folder);
    const { status, json } = await call('POST', '/api/setup/project', { mode: 'new', name: 'My App', location: folder, inPlace: true });
    expect(status).toBe(201);
    expect(json.project.repoPath).toBe(realpathSync(folder));
  });

  it('describes a folder', async () => {
    const { json } = await call('POST', '/api/setup/folder', { path: join(dir, 'nothing-here') });
    expect(json).toMatchObject({ exists: false, isGit: false });
  });

  it('complete seeds the team as it ships, whichever CLIs are signed in', async () => {
    probes = { 'claude-code': missing, codex: signedIn, antigravity: signedOut };
    const { json } = await call('POST', '/api/setup/complete');
    expect(json.completedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(json.cortex).toBe('codex');
    expect(json.team).toHaveLength(101);
    // Nothing is moved: the chains stand behind each member and the runtime skips the CLIs that are not there.
    expect(json.team.some((member: any) => 'movedFrom' in member)).toBe(false);
    const byName = Object.fromEntries(json.team.map((member: any) => [member.name, member]));
    expect(byName.Leo).toMatchObject({ provider: 'claude-code', role: 'Backend developer, developer', avatarUrl: '/agents/leo.webp' });
    expect(json.team.every((member: any) => typeof member.avatarUrl === 'string' && member.avatarUrl.startsWith('/agents/'))).toBe(true);
    expect(byName.Vera).toMatchObject({ provider: 'codex' });
    expect(byName.Atlas).toMatchObject({ provider: 'antigravity' });
    expect(byName.Cleo).toMatchObject({ provider: 'claude-code' });
    expect(byName.Inno).toMatchObject({ role: 'Product innovation and opportunity strategist', provider: 'antigravity' });
    expect(byName.Jett).toMatchObject({ role: 'Gameplay programmer, Unity developer', provider: 'antigravity' });
    expect(byName.Lumi).toMatchObject({ role: 'Technical Artist, Unity graphics developer', provider: 'antigravity' });
    expect(byName.Soren).toMatchObject({ role: 'NPC/AI programmer, Unity developer', provider: 'antigravity' });
    const astra = { provider: 'codex', model: 'astra', effort: 'high' };
    const argon = { provider: 'antigravity', model: 'argon', effort: 'high' };
    expect(rt.agents.list().find((a) => a.name === 'Leo')).toMatchObject({ provider: 'claude-code', preferredModel: 'opus', preferredEffort: 'high', fallbackModels: [], fallbackEngines: [astra, argon] });
    expect(rt.agents.list().find((a) => a.name === 'Atlas')).toMatchObject({ provider: 'antigravity', preferredModel: 'argon', preferredEffort: 'high', fallbackEngines: [{ provider: 'claude-code', model: 'opus', effort: 'high' }, astra] });
    expect(rt.agents.list().every((a) => a.fallbackEngines.length === 2)).toBe(true);
    // A team born with these engines is not for the one-time upgrade of earlier ones to touch.
    expect(rt.settings.get('team.enginesUpgraded')).toBe(true);
    expect((await call('GET', '/api/setup')).json.completedAt).toBe(json.completedAt);
  });

  it('complete changes nothing on an existing team', async () => {
    await call('POST', '/api/agents/seed');
    expect(rt.settings.get('team.enginesUpgraded')).toBe(true);
    const nova = rt.agents.list().find((a) => a.name === 'Nova')!;
    rt.agents.update(nova.id, { provider: 'codex', preferredModel: 'gpt-5.6-luna' }, 't');
    probes = { 'claude-code': signedIn, codex: missing, antigravity: missing };
    const before = rt.agents.list();
    const first = await call('POST', '/api/setup/complete');
    const second = await call('POST', '/api/setup/complete');
    expect(rt.agents.list()).toEqual(before);
    expect(second.json.team).toHaveLength(101);
    expect(second.json.completedAt).toBe(first.json.completedAt);
  });
});

describe('on Windows', () => {
  beforeAll(() => { platform = 'win32'; });
  afterAll(() => { platform = 'darwin'; });

  /** A folder on the fake server's PATH that holds the given programs (PATHEXT is .EXE only). */
  const withPrograms = (...names: string[]) => {
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    for (const name of names) writeFileSync(join(bin, `${name}.EXE`), '');
    serverEnv.PATH = bin;
    serverEnv.PATHEXT = '.EXE';
    return bin;
  };

  it('reports a Windows machine that can open a window, with the PowerShell installers', async () => {
    withPrograms('git');
    const { json } = await call('GET', '/api/setup');
    expect(json).toMatchObject({ platform: 'win32', canOpenTerminal: true, git: { found: true, version: '2.45.1', ok: true } });
    // The data folder is written with the platform's separator.
    expect(json.dataDir).toBe('~\\home');
    expect(json.providers.map((p: any) => p.installCommand)).toEqual([
      'irm https://claude.ai/install.ps1 | iex',
      'irm https://chatgpt.com/codex/install.ps1 | iex',
      'irm https://antigravity.google/cli/install.ps1 | iex',
    ]);
    expect(json.providers[0]).toMatchObject({ signInCommand: 'claude auth login', signInHost: 'claude.ai' });
  });

  it('finds git.exe through PATHEXT', async () => {
    withPrograms('git');
    expect((await call('GET', '/api/setup')).json.git).toEqual({ found: true, version: '2.45.1', ok: true });
    serverEnv.PATH = join(dir, 'empty');
    expect((await call('GET', '/api/setup')).json.git).toEqual({ found: false, version: null, ok: false });
  });

  it('installs with the PowerShell script and then merges the user PATH, so the new CLI is found', async () => {
    withPrograms('git');
    probes.codex = missing;
    const bin = join(dir, 'codex-bin');
    registry.user = bin;
    expect((await call('POST', '/api/setup/install', { provider: 'codex' })).status).toBe(200);
    await vi.waitFor(async () => expect((await call('GET', '/api/setup/install/codex')).json.state).toBe('succeeded'));
    expect(installs).toEqual(['irm https://chatgpt.com/codex/install.ps1 | iex']);
    expect(serverEnv.PATH?.split(';')).toContain(bin);
    expect(powershellRuns).toHaveLength(1);
  });

  it('reads the PATH in Windows PowerShell without the module path a PowerShell 7 window passed on', async () => {
    const bin = withPrograms('git');
    serverEnv.PSModulePath = 'C:\\Program Files\\PowerShell\\7\\Modules';
    serverEnv.psmodulepath = 'C:\\Users\\me\\Documents\\PowerShell\\Modules';
    probes.codex = missing;
    registry.user = join(dir, 'codex-bin');
    await call('POST', '/api/setup/install', { provider: 'codex' });
    await vi.waitFor(async () => expect((await call('GET', '/api/setup/install/codex')).json.state).toBe('succeeded'));
    expect(powershellEnvs).toHaveLength(1);
    expect(Object.keys(powershellEnvs[0]!).filter((key) => key.toUpperCase() === 'PSMODULEPATH')).toEqual([]);
    expect(powershellEnvs[0]).toMatchObject({ PATH: bin, PATHEXT: '.EXE' });
    expect(serverEnv.PSModulePath).toBe('C:\\Program Files\\PowerShell\\7\\Modules');
  });

  it('opens sign-in in a new window through a .cmd file in the data folder', async () => {
    const bin = withPrograms('git', 'codex');
    const { json } = await call('POST', '/api/setup/sign-in', { provider: 'codex' });
    expect(json).toEqual({ opened: true, command: 'codex login', host: 'chatgpt.com' });
    const file = join(rt.config.home, 'setup', 'codex-sign-in.cmd');
    expect(opened).toEqual([file]);
    expect(readFileSync(file, 'utf8')).toBe(`@echo off\r\ncall "${join(bin, 'codex.EXE')}" login\r\npause\r\n`);
  });

  it('offers winget for Git on Windows', async () => {
    withPrograms();
    gitInstalled = false;
    expect((await call('GET', '/api/setup')).json.git.found).toBe(false);
    const { status, json } = await call('POST', '/api/setup/git');
    expect(status).toBe(200);
    expect(json).toEqual({ started: true });
    const file = join(rt.config.home, 'setup', 'install-git.cmd');
    expect(opened).toEqual([file]);
    expect(readFileSync(file, 'utf8')).toContain('winget install --id Git.Git -e --source winget');
  });

  it('sees a Git that winget installed after the server started, by reading the machine PATH', async () => {
    const bin = withPrograms();
    gitInstalled = false;
    expect((await call('GET', '/api/setup')).json.git.found).toBe(false);
    // The installer put Git on the machine PATH and nothing else; the server was started before.
    const gitDir = join(dir, 'Program Files', 'Git', 'cmd');
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, 'git.EXE'), '');
    registry.machine = gitDir;
    gitInstalled = true;
    const { json } = await call('GET', '/api/setup');
    expect(json.git).toEqual({ found: true, version: '2.45.1', ok: true });
    expect(serverEnv.PATH).toBe(`${bin};${gitDir}`);
  });

  it('does not start PowerShell once Git is there', async () => {
    withPrograms('git');
    await call('GET', '/api/setup');
    expect(powershellRuns).toEqual([]);
  });
});
