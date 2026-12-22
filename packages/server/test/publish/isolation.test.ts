/* eslint-disable @typescript-eslint/no-explicit-any -- views are asserted field by field */
/**
 * Keeping Publish's credentials away from agents (design D28):
 *
 * - every agent run is started with the read denial for `<home>/secrets`, `<home>/publish` and `<home>/backups`,
 *   and for the API token and the database files, where the CLI supports one (Claude Code: Read deny rules, and the sandbox's
 *   denyRead when the run has Bash, or Orqestria's protection where Claude's own sandbox cannot start);
 * - once Publish connects to Vercel, a Vercel MCP server (host mcp.vercel.com) that allows all of its
 *   tools is limited to its read-only tools for every agent run (D2), and the wizard says so.
 *
 * Nothing here runs a real agent CLI: the backend runs a fake `claude` that records its argv, the
 * Vercel CLI is the fake one, and the runtime's home is a scratch folder.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adapters, probeAgentIsolation, type listMcp, type McpServerInfo } from '@orqestria/providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DATABASE_FILES, resolveConfig } from '../../src/config.ts';
import { loadOrCreateToken } from '../../src/auth.ts';
import { CliExecutionBackend, denyReadDirsOf, denyReadFilesOf, ScriptedBackend, type ExecutionRequest, type ExecutionResult } from '../../src/execution/backend.ts';
import { git } from '../../src/git.ts';
import type { StepOutcome } from '../../src/publish/adapters/contract.ts';
import { PublishTools } from '../../src/publish/tools.ts';
import type { Runtime } from '../../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../helpers.ts';
import { FakeAdapter } from './fakeAdapter.ts';
import { FAKE_CLI, FakeCliKit, type FakeRule, fixture, liveFakeLogins, until } from './fakeCli.ts';

// These providers are fixture scripts: no real login lookup or inherited provider credential is needed.
vi.mock('@orqestria/providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@orqestria/providers')>();
  return { ...actual, prepareProviderAuthentication: async (options: Parameters<typeof actual.prepareProviderAuthentication>[0]) => ({
    ok: true as const,
    env: Object.fromEntries(Object.keys(actual.selectedProviderEnvironment(options.provider, process.env)).map((key) => [key, ''])),
    secrets: [],
  }) };
});

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/publish/projects');
const savedPath = process.env.PATH;
const savedBackend = process.env.ORQESTRIA_BACKEND;
const dirs: string[] = [];
const runtimes: Runtime[] = [];

afterEach(async () => {
  process.env.PATH = savedPath;
  if (savedBackend === undefined) delete process.env.ORQESTRIA_BACKEND;
  else process.env.ORQESTRIA_BACKEND = savedBackend;
  for (const rt of runtimes.splice(0)) {
    rt.close();
    // The sign-ins' CLIs are gone before the test's folders are (Ruling 117).
    await rt.publish.logins.close();
    await rt.publish.idle();
  }
  expect(liveFakeLogins(dirs)).toEqual([]);
  for (const d of dirs.splice(0)) cleanup(d);
});

const scratch = (): string => {
  const d = scratchDir();
  dirs.push(d);
  return d;
};

// ---------------------------------------------------------------------------------------------------
// The read denial of agent runs

/** A fake `claude` that records its arguments, one per line, then answers. */
function fakeClaude(root: string): string {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const script = join(bin, 'claude');
  // Read-only runs return their observed argv over the native result stream; they cannot write a fixture file.
  writeFileSync(script, `#!${process.execPath}\nconsole.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:JSON.stringify(process.argv.slice(2)),session_id:'s1'}));`);
  chmodSync(script, 0o755);
  return bin;
}

const request = (cwd: string, mode: ExecutionRequest['mode'], mcp?: ExecutionRequest['mcp']): ExecutionRequest => ({
  agent: { provider: 'claude-code', name: 'Ada' } as ExecutionRequest['agent'],
  model: null,
  mode,
  cwd,
  prompt: 'hi',
  role: 'lead',
  phase: 'chat',
  signal: new AbortController().signal,
  ...(mcp ? { mcp } : {}),
});

/** The `--settings` JSON of the run the fake CLI saw. */
function settingsSeen(result: ExecutionResult): any {
  expect(result.ok, result.log).toBe(true);
  const args = JSON.parse(result.answer!) as string[];
  expect(args.filter((arg) => arg === '--settings')).toHaveLength(1);
  return JSON.parse(args[args.indexOf('--settings') + 1]!);
}

/**
 * The paths a run that writes keeps Bash off: Claude's own sandbox names them (denyRead). Inside Orqestria's
 * protection that sandbox cannot start, and the protection keeps Bash off the same list (providers'
 * isolation.test.ts); here they are read from the Read rules every run has, which name it in the same order.
 */
async function bashUnread(settings: any): Promise<string[]> {
  if (!(await probeAgentIsolation()).supported) return settings.sandbox.filesystem.denyRead;
  expect(settings.sandbox).toBeUndefined();
  return (settings.permissions.deny as string[]).filter((rule) => rule.startsWith('Read(/') && !rule.endsWith('/**)')).map((rule) => rule.slice('Read(/'.length, -1));
}

/** The Read rules that deny a folder (an absolute path is written with a second slash). */
const readRules = (folder: string): string[] => [`Read(/${folder})`, `Read(/${folder}/**)`];
/** The Read rule that denies one file: the path alone. */
const fileRule = (file: string): string => `Read(/${file})`;
/** What the backend denies of a data folder that has no config of its own: the token, and each database file with its -wal and -shm. */
const dataFiles = (home: string): string[] => [join(home, 'token'), ...DATABASE_FILES.flatMap((name) => [join(home, name), `${join(home, name)}-wal`, `${join(home, name)}-shm`])];
/** A data folder with everything the denial names: only what exists is denied (Ruling 100). */
function populate(home: string): void {
  for (const name of ['secrets', 'publish', 'backups']) mkdirSync(join(home, name), { recursive: true });
  for (const file of dataFiles(home)) writeFileSync(file, '');
}

describe('the read denial of agent runs', () => {
  function prepare(): { root: string; home: string } {
    const root = scratch();
    process.env.PATH = `${fakeClaude(root)}:${savedPath}`;
    return { root, home: join(root, 'home') };
  }

  it('every backend run passes the Orqestria secrets, publish and backups folders', async () => {
    const { root, home } = prepare();
    populate(home);
    const backend = new CliExecutionBackend({ mcpDir: join(root, 'run-mcp'), home });
    const secrets = join(home, 'secrets');
    const publish = join(home, 'publish');
    // The backups are full copies of the database (ruling 83).
    const backups = join(home, 'backups');
    const rules = [...readRules(secrets), ...readRules(publish), ...readRules(backups), ...dataFiles(home).map(fileRule)];

    // A read-only run: Read, Glob and Grep only, so permission rules; a run that writes also keeps Bash off them (bashUnread).
    const reading = await backend.run(request(root, 'read_only'));
    expect(settingsSeen(reading)).toEqual({ permissions: { deny: rules } });

    const writing = await backend.run(request(root, 'workspace_write'));
    const written = settingsSeen(writing);
    expect(written.permissions.deny).toEqual(expect.arrayContaining(rules));
    expect(await bashUnread(written)).toEqual([secrets, publish, backups, ...dataFiles(home)]);

    // A run with an assigned server (the isolation set) gets them in the same single --settings.
    const withServer = await backend.run(request(root, 'read_only', { claude: { definitions: { a: { command: 'node' } }, model: null }, allow: ['a'] }));
    expect(withServer.ok).toBe(true);
    expect(settingsSeen(withServer)).toEqual({ autoMemoryEnabled: false, permissions: { deny: rules } });
  });

  // The token would let a run call Orqestria's own API (approve a plan, say); the database holds the same state (ruling 80).
  it('every backend run also passes the API token and the database files, from the config when it names them', async () => {
    const { root, home } = prepare();
    // A config that keeps its token and database elsewhere than the defaults.
    const tokenPath = join(root, 'elsewhere', 'api-token');
    const dbPath = join(root, 'elsewhere', 'state.db');
    populate(home);
    mkdirSync(join(root, 'elsewhere'));
    for (const file of [tokenPath, dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) writeFileSync(file, '');
    const backend = new CliExecutionBackend({ mcpDir: join(root, 'run-mcp'), home, tokenPath, dbPath });
    const files = [tokenPath, join(home, 'token'), dbPath, `${dbPath}-wal`, `${dbPath}-shm`, ...DATABASE_FILES.flatMap((name) => [join(home, name), `${join(home, name)}-wal`, `${join(home, name)}-shm`])];

    for (const mode of ['read_only', 'workspace_write'] as const) {
      const settings = settingsSeen(await backend.run(request(root, mode)));
      // A file rule is the path alone: no `/**`, which would match inside a folder only.
      for (const file of files) expect(settings.permissions.deny, `${mode} ${file}`).toContain(fileRule(file));
      expect(settings.permissions.deny.filter((rule: string) => /token|\.db/.test(rule) && rule.endsWith('/**'))).toEqual([]);
      if (mode === 'workspace_write') for (const file of files) expect(await bashUnread(settings), file).toContain(file);
    }
    // The token and database files, for each: the legacy name and the -wal and -shm files of a database in WAL mode are named too.
    expect(files).toEqual(expect.arrayContaining([join(home, 'codersai.db-wal'), join(home, 'orqestria.db-shm')]));
  });

  it('denies a symlinked data folder under its real path as well, and leaves out a folder that does not exist yet (Ruling 100)', async () => {
    const { root } = prepare();
    const real = join(root, 'real-home');
    mkdirSync(join(real, 'secrets'), { recursive: true });
    for (const file of ['token', 'orqestria.db', 'orqestria.db-wal', 'codersai.db-shm']) writeFileSync(join(real, file), '');
    const link = join(root, 'link-home');
    symlinkSync(real, link);
    const backend = new CliExecutionBackend({ mcpDir: join(root, 'run-mcp'), home: link });

    const writing = await backend.run(request(root, 'workspace_write'));

    // The sandbox sees real paths: the symlink's own path alone would not match. `publish` and `backups` do not exist yet: not named.
    const denied = await bashUnread(settingsSeen(writing));
    expect(denied.filter((path) => !/(token|\.db)/.test(path)).sort()).toEqual([join(link, 'secrets'), join(real, 'secrets')].sort());
    // The token and database files the same way: under the link and under the real folder.
    for (const file of ['token', 'orqestria.db', 'orqestria.db-wal', 'codersai.db-shm']) {
      expect(denied).toEqual(expect.arrayContaining([join(link, file), join(real, file)]));
    }
  });

  it('the runtime hands its real CLI backend its own data folder', async () => {
    const { root } = prepare();
    delete process.env.ORQESTRIA_BACKEND;
    const rt = makeRuntime(root, {}, { backend: undefined });
    runtimes.push(rt);
    // The token the server makes when it starts (main.ts): what exists is denied (Ruling 100).
    loadOrCreateToken(rt.config.tokenPath);

    const writing = await rt.backend.run(request(root, 'read_only'));

    const deny: string[] = settingsSeen(writing).permissions.deny;
    // The three folders the runtime makes when it starts (Ruling 105), all of them denied.
    const folders = ['secrets', 'publish', 'backups'].filter((name) => existsSync(join(rt.config.home, name)));
    expect(folders).toEqual(['secrets', 'publish', 'backups']);
    expect(deny).toEqual(expect.arrayContaining(folders.flatMap((name) => readRules(join(rt.config.home, name)))));
    // Its token and the database it has open, with the files SQLite keeps beside it while they are there.
    const { tokenPath, dbPath } = rt.config;
    expect([tokenPath, dbPath].every((file) => existsSync(file))).toBe(true);
    for (const file of [tokenPath, dbPath, `${dbPath}-wal`, `${dbPath}-shm`].filter((path) => existsSync(path))) expect(deny, file).toContain(fileRule(file));
  });

  // A deny wins over every allow: a folder an agent has to work in must not lie inside one the denial names.
  it('no denied path is, or contains, a worktree root or the agent passes\' folder', async () => {
    const root = scratch();
    const rt = makeRuntime(root);
    runtimes.push(rt);
    // The runtime's own configuration, and the defaults for a data folder nobody configured (worktrees under it).
    populate(join(root, 'default-home'));
    const configs = [rt.config, resolveConfig({}, { home: join(root, 'default-home') })];
    for (const config of configs) {
      const denied = [...(await denyReadDirsOf(config.home)), ...(await denyReadFilesOf(config.home, config))];
      expect(denied.length).toBeGreaterThan(0);
      for (const folder of [config.worktreeRoot, resolve(config.home, 'agent-work')]) {
        for (const path of denied) {
          expect(folder === path || folder.startsWith(`${path}${sep}`), `${folder} is inside ${path}`).toBe(false);
        }
      }
    }
    // The worktree root is below the data folder by default, so the check above is not vacuous.
    expect(configs[1]!.worktreeRoot.startsWith(`${configs[1]!.home}${sep}`)).toBe(true);
  });

  // A value saved, a sign-in made or a backup taken during a long agent run would otherwise be readable by it (Ruling 105).
  it('a fresh data folder has the secrets, publish and backups folders from the start, owner-only, and every run names them (Ruling 105)', async () => {
    const root = scratch();
    process.env.PATH = `${fakeClaude(root)}:${savedPath}`;
    const rt = makeRuntime(root, {}, { backend: undefined });
    runtimes.push(rt);
    const names = ['secrets', 'publish', 'backups'];

    for (const name of names) {
      const folder = join(rt.config.home, name);
      expect(statSync(folder).isDirectory(), name).toBe(true);
      expect(statSync(folder).mode & 0o777, name).toBe(0o700);
    }
    expect(await denyReadDirsOf(rt.config.home)).toEqual(expect.arrayContaining(names.map((name) => join(rt.config.home, name))));
    // The first run after the start already names them, before anything was saved, signed in or backed up.
    delete process.env.ORQESTRIA_BACKEND;
    const writing = await rt.backend.run(request(root, 'workspace_write'));
    expect(await bashUnread(settingsSeen(writing))).toEqual(expect.arrayContaining(names.map((name) => join(rt.config.home, name))));
  });

  it('a data folder that has the folders keeps them and what is in them', () => {
    const root = scratch();
    const home = join(root, 'home');
    mkdirSync(join(home, 'secrets'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, 'secrets', 'kept'), 'a value');
    const rt = makeRuntime(root);
    runtimes.push(rt);

    expect(readFileSync(join(home, 'secrets', 'kept'), 'utf8')).toBe('a value');
  });

  // The backups are full copies of the database, with the same state as the file itself (ruling 83).
  it('denies the folder the maintenance service backs the database up into', async () => {
    const rt = makeRuntime(scratch());
    runtimes.push(rt);
    rt.maintenance.backup('test');

    expect(await denyReadDirsOf(rt.config.home)).toContain(rt.maintenance.backupDir);
    // Not any folder an agent works in.
    for (const folder of [rt.config.worktreeRoot, resolve(rt.config.home, 'agent-work')]) {
      expect(folder === rt.maintenance.backupDir || folder.startsWith(`${rt.maintenance.backupDir}${sep}`)).toBe(false);
    }
  });

  // A path the sandbox is asked to deny that does not exist may make it refuse every Bash call, on macOS or on Linux/WSL (Ruling 100).
  it('passes only the paths that exist when the run starts: a missing -wal or -shm file and a missing backups folder are left out', async () => {
    const { root, home } = prepare();
    mkdirSync(join(home, 'secrets'), { recursive: true });
    mkdirSync(join(home, 'publish'));
    writeFileSync(join(home, 'token'), 'token\n');
    writeFileSync(join(home, 'orqestria.db'), '');
    writeFileSync(join(home, 'orqestria.db-wal'), '');
    const backend = new CliExecutionBackend({ mcpDir: join(root, 'run-mcp'), home });

    const writing = await backend.run(request(root, 'workspace_write'));

    const denied = await bashUnread(settingsSeen(writing));
    expect(denied).toEqual([join(home, 'secrets'), join(home, 'publish'), join(home, 'token'), join(home, 'orqestria.db'), join(home, 'orqestria.db-wal')]);
    expect(await denyReadDirsOf(home)).toEqual([join(home, 'secrets'), join(home, 'publish')]);

    // The backups folder once it exists, and the shared-memory file: the next run names them.
    mkdirSync(join(home, 'backups'));
    writeFileSync(join(home, 'orqestria.db-shm'), '');
    const next = await backend.run(request(root, 'workspace_write'));
    expect(await bashUnread(settingsSeen(next))).toEqual(expect.arrayContaining([join(home, 'backups'), join(home, 'orqestria.db-shm')]));
  });

  it('Codex and Antigravity runs are started as before: no CLI of theirs can deny a read', () => {
    // The option is the backend's for every provider; an adapter without a read denial ignores it.
    for (const id of ['codex', 'antigravity'] as const) {
      for (const mode of ['read_only', 'workspace_write'] as const) {
        expect(adapters[id].taskArgs('x', { cwd: '/w', mode, denyReadDirs: ['/h/secrets', '/h/publish'], denyReadFiles: ['/h/token'] })).toEqual(adapters[id].taskArgs('x', { cwd: '/w', mode }));
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------------
// The Vercel MCP server's tools

const VERSION_OK: FakeRule = { argv: ['--version'], stdout: fixture('version-ok.stdout.txt') };
const SIGNED_OUT: FakeRule = { argv: ['whoami'], stdout: fixture('whoami-json-loggedout.stdout.txt'), exitCode: 1 };
const LOGOUT: FakeRule = { argv: ['logout'], stderr: fixture('logout-ok.stderr.txt') };
const LOGIN_WAITING: FakeRule = { argv: ['login'], stderr: fixture('login-device-flow-pending.stderr.txt'), hang: true };
const LOGGED_OUT = { stdout: fixture('whoami-json-loggedout.stdout.txt'), exitCode: 1 };
const LOGGED_IN = { stdout: fixture('whoami-json-ok.stdout.txt') };
const ok: StepOutcome = { state: 'succeeded' };
const released: StepOutcome = { state: 'succeeded', release: { providerReleaseId: 'dpl_1', url: 'https://shop.vercel.app' } };
/** The answers a person gives on the way through, by question. */
const ANSWERS: Record<string, unknown> = {
  'project.summary': true, 'hosting.has': 'no', 'hosting.recommend': 'vercel', 'connect.login': 'use_this',
  'connect.project': 'Shop', 'domain.choice': 'test_address', 'review.values': true,
};

const server = (name: string, host: string | null): McpServerInfo => ({
  name, kind: 'own', transport: host ? 'http' : 'stdio', host, status: 'connected',
});
const LISTING = [
  { name: 'list_projects', description: 'Lists projects', readOnly: true },
  { name: 'get_deployment', description: 'Reads a deployment', readOnly: true },
  { name: 'deploy_to_vercel', description: 'Deploys', readOnly: false },
  { name: 'delete_project', description: 'Deletes a project', readOnly: false },
];

describe('connecting to Vercel', { timeout: 30_000 }, () => {
  let dir: string;
  let rt: Runtime;
  let backend: ScriptedBackend;
  let kit: FakeCliKit;
  let fake: FakeAdapter;
  let projectId: string;
  /** The servers a CLI lists in a project's folder. */
  let listed: (provider: string, repoPath: string) => McpServerInfo[];

  const lister: typeof listMcp = async (adapter, cwd) => ({ provider: adapter.id, servers: listed(adapter.id, cwd), skipped: 0, checkedAt: new Date().toISOString() });

  beforeEach(async () => {
    dir = scratch();
    listed = (provider) => (provider === 'claude-code' ? [server('vercel', 'mcp.vercel.com'), server('sentry', 'mcp.sentry.dev'), server('local-tools', null)] : []);
    kit = new FakeCliKit(dir, [VERSION_OK, SIGNED_OUT, LOGOUT, LOGIN_WAITING]);
    fake = new FakeAdapter('vercel');
    fake.script = { 'fake.preflight': [ok], 'fake.build': [ok], 'fake.release': [released], 'fake.verify': [ok] };
    const tools = new PublishTools({ toolsDir: join(dir, 'publish-tools'), cliDir: join(dir, 'publish-cli'), binaries: { vercel: FAKE_CLI }, env: kit.env() });
    // The analysis's agent pass answers with nothing to add; no other run happens here.
    backend = new ScriptedBackend({ script: () => ({ answer: 'Nothing to add.' }) });
    rt = makeRuntime(dir, {}, { backend, publishTools: tools, publishAdapters: { vercel: fake }, mcpList: lister });
    runtimes.push(rt);
    const repo = await makeRepo(dir);
    cpSync(join(FIXTURES, 'static-vite'), repo, { recursive: true });
    await git(repo, ['add', '-A']);
    await git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'the site']);
    projectId = (await rt.projects.register({ repoPath: repo }, 't')).id;
  });

  /** The draft once its analysis is done. */
  async function settled(): Promise<any> {
    let view: any;
    await until(async () => {
      view = await rt.publish.draft(projectId, 'live', 'app', 'test');
      return view.question.id !== 'project.analyzing';
    }, 'the analysis', 20_000);
    return view;
  }

  async function reply(questionId: string, value: unknown): Promise<any> {
    const view = await settled();
    expect(view.question.id).toBe(questionId);
    return rt.publish.answer(projectId, 'live', 'app', questionId, value, view.version, 'test');
  }

  /** On the sign-in question: the CLI is there and the folder is signed in, so the person only has to confirm the account. */
  async function atSignIn(): Promise<any> {
    await reply('project.summary', true);
    await reply('hosting.has', 'no');
    await reply('hosting.recommend', 'vercel');
    const view = await settled();
    expect(view.question).toMatchObject({ id: 'connect.login', options: [{ value: 'use_this' }, { value: 'use_another' }] });
    return view;
  }

  /** Goes through the wizard with the usual answers until `stop` is on screen. */
  async function walkTo(stop: string): Promise<any> {
    for (let step = 0; step < 20; step += 1) {
      const view = await settled();
      if (view.question.id === stop) return view;
      const value = ANSWERS[view.question.id];
      if (value === undefined) throw new Error(`no answer for ${view.question.id} on the way to ${stop}`);
      // The values screen: a required value of the person's blocks the plan until it is given.
      if (view.question.id === 'review.values') {
        const missing = view.question.fields.filter((field: { set: boolean }) => !field.set);
        for (const field of missing) await rt.publish.setSecret(projectId, 'live', 'app', field.name, 'a-value-for-the-test', 'test');
        // With every value given the screen is gone: look again.
        if (missing.length > 0) continue;
      }
      await reply(view.question.id, value);
    }
    throw new Error(`never reached ${stop}`);
  }

  /** Lists the project's servers, as the Integrations page does, and keeps a tool listing for them. */
  async function knownServers(listing: typeof LISTING | null = LISTING): Promise<void> {
    await rt.mcp.refresh(projectId, 'claude-code', 'test');
    if (listing) for (const name of ['vercel', 'sentry']) rt.mcpTools.saveListing('claude-code', name, null, listing);
  }

  const policy = (name = 'vercel', scope: string | null = null) => rt.mcpTools.get('claude-code', name, scope);
  // A shared server's policy belongs to no project: its event has none either.
  const policyEvents = () => rt.events.readAfter({ limit: 5000 }).filter((event) => event.type === 'mcp.tool_policy_saved');

  // The analysis's agent pass reads the export it starts in. Under `<home>/publish` the denial would refuse every read.
  it("Publish's own agent passes start outside the folders agents may not read", async () => {
    await settled();

    expect(backend.calls.length).toBeGreaterThan(0);
    const denied = await denyReadDirsOf(rt.config.home);
    for (const call of backend.calls) {
      expect(call.mode).toBe('read_only');
      for (const dir of denied) expect(call.cwd === dir || call.cwd.startsWith(`${dir}${sep}`), `${call.cwd} is inside ${dir}`).toBe(false);
    }
    // Their folder is private like the rest of the data folder.
    expect(statSync(join(rt.config.home, 'agent-work')).mode & 0o777).toBe(0o700);
  });

  it('connecting Vercel sets a Vercel MCP server to read_only and reports it', async () => {
    await knownServers();
    expect(policy()?.mode).toBe('all');
    await atSignIn();
    // Until the account is confirmed, nothing changes.
    expect(policy()?.mode).toBe('all');

    const view = await reply('connect.login', 'use_this');

    expect(view.notices).toEqual([{ code: 'mcp_set_read_only', params: { servers: 'vercel' } }]);
    expect(policy()).toMatchObject({ mode: 'read_only', allowed: [] });
    // A run may call the read-only tools only; the deploy and delete tools are out.
    expect(rt.mcpTools.allowedTools(policy()!)).toEqual(['list_projects', 'get_deployment']);
    // The person's other servers are not touched, and the change is recorded as Publish's own.
    expect(policy('sentry')?.mode).toBe('all');
    expect(policyEvents().map((event) => ({ actor: event.actor, payload: event.payload }))).toEqual([
      { actor: 'publish', payload: { provider: 'claude-code', name: 'vercel', mode: 'read_only', allowed: 2, tools: 4 } },
    ]);
    // Looking at the draft again says nothing more and changes nothing.
    const again = await settled();
    expect(again.notices).toEqual([]);
    expect(policyEvents()).toHaveLength(1);
  });

  // The usual first connection: nobody is signed in, the person signs in in the page, and that needs no answer (wizard.ts).
  it('a sign-in made in the page limits the Vercel MCP server when it is done, without any answer', async () => {
    await knownServers();
    await reply('project.summary', true);
    await reply('hosting.has', 'no');
    await reply('hosting.recommend', 'vercel');
    // The first look at whoami finds nobody; the poll after the person's approval finds the account.
    kit.setRules([VERSION_OK, LOGOUT, LOGIN_WAITING, { argv: ['whoami'], responses: [LOGGED_OUT, LOGGED_IN] }]);
    const session = rt.publish.startLogin('vercel');
    await until(() => rt.publish.login(session.id).state === 'waiting', 'the sign-in to wait for the person');

    // While it waits, nothing is limited.
    const waiting = await rt.publish.draft(projectId, 'live', 'app', 'test');
    expect(waiting.question).toMatchObject({ id: 'connect.login', params: { state: 'waiting' } });
    expect(waiting.notices).toEqual([]);
    expect(policy()?.mode).toBe('all');

    await until(() => rt.publish.login(session.id).state === 'done', 'the sign-in to be done', 20_000);
    const next = await rt.publish.draft(projectId, 'live', 'app', 'test');

    // The sign-in question is done by the page sign-in alone: the wizard went on, and the servers were limited.
    expect(rt.publish.login(session.id).link).not.toBeNull();
    expect(next.question.id).toBe('connect.project');
    expect(next.notices).toEqual([{ code: 'mcp_set_read_only', params: { servers: 'vercel' } }]);
    expect(policy()).toMatchObject({ mode: 'read_only' });
    expect(rt.mcpTools.allowedTools(policy()!)).toEqual(['list_projects', 'get_deployment']);
    expect(policy('sentry')?.mode).toBe('all');
    // Said once, done once.
    expect((await rt.publish.draft(projectId, 'live', 'app', 'test')).notices).toEqual([]);
    expect(policyEvents()).toHaveLength(1);
  });

  it('what a request limited is told by the next view, also when that request was an answer', async () => {
    await knownServers();
    await reply('project.summary', true);
    await reply('hosting.has', 'no');
    await reply('hosting.recommend', 'vercel');
    kit.setRules([VERSION_OK, LOGOUT, LOGIN_WAITING, { argv: ['whoami'], responses: [LOGGED_OUT, LOGGED_IN] }]);
    const session = rt.publish.startLogin('vercel');
    await until(() => rt.publish.login(session.id).state === 'done', 'the sign-in to be done', 20_000);

    // The first request after the sign-in is an answer to the next question, not a look at the draft.
    const view = await rt.publish.draft(projectId, 'live', 'app', 'test');
    expect(view.notices).toEqual([{ code: 'mcp_set_read_only', params: { servers: 'vercel' } }]);
    const named = await reply('connect.project', 'Shop');
    expect(named.notices).toEqual([]);
    expect(policy()?.mode).toBe('read_only');
  });

  it('a new sign-in is limited again when it is done, for a server that allows all its tools by then', async () => {
    await knownServers();
    await atSignIn();
    expect((await reply('connect.login', 'use_this')).notices).toEqual([{ code: 'mcp_set_read_only', params: { servers: 'vercel' } }]);
    // The person changes the policy back, then signs in with another account in the page.
    rt.mcpTools.save('claude-code', 'vercel', null, { mode: 'all' }, 'person');
    kit.setRules([VERSION_OK, LOGOUT, LOGIN_WAITING, { argv: ['whoami'], responses: [LOGGED_OUT, LOGGED_OUT, LOGGED_IN] }]);
    const next = await settled();
    expect(next.question.id).toBe('connect.project');
    const signIn = await rt.publish.back(projectId, 'live', 'app', next.version, 'test');
    expect(signIn.question.id).toBe('connect.login');
    const fresh = await rt.publish.answer(projectId, 'live', 'app', 'connect.login', 'use_another', signIn.version, 'test');
    expect(fresh.question).toMatchObject({ id: 'connect.login', params: { state: expect.stringMatching(/starting|waiting/) } });
    expect(policy()?.mode).toBe('all');
    await until(() => rt.publish.login(fresh.loginId!).state === 'done', 'the new sign-in to be done', 20_000);

    const done = await rt.publish.draft(projectId, 'live', 'app', 'test');

    expect(done.notices).toEqual([{ code: 'mcp_set_read_only', params: { servers: 'vercel' } }]);
    expect(policy()?.mode).toBe('read_only');
  });

  // A server can be added after the connection (Integrations, a new project's list): the run must not wait for the next sign-in.
  it('approving the plan limits a Vercel MCP server added after the connection, before the run starts', async () => {
    listed = (provider) => (provider === 'claude-code' ? [server('sentry', 'mcp.sentry.dev')] : []);
    await knownServers(null);
    await atSignIn();
    expect((await reply('connect.login', 'use_this')).notices).toEqual([]);
    const plan = await walkTo('review.plan');
    expect(policy()).toBeNull();

    // The server arrives, its tools are loaded, and then the person approves.
    listed = (provider) => (provider === 'claude-code' ? [server('sentry', 'mcp.sentry.dev'), server('vercel', 'mcp.vercel.com')] : []);
    await rt.mcp.refresh(projectId, 'claude-code', 'test');
    rt.mcpTools.saveListing('claude-code', 'vercel', null, LISTING);
    let atFirstStep: string | undefined;
    fake.script['fake.preflight'] = [() => {
      atFirstStep = policy()?.mode;
      return ok;
    }];
    const view = await rt.publish.answer(projectId, 'live', 'app', 'review.plan', { approve: true, planHash: plan.question.params.planHash }, plan.version, 'test');

    expect(view.runId).toEqual(expect.any(String));
    expect(view.notices).toEqual([{ code: 'mcp_set_read_only', params: { servers: 'vercel' } }]);
    expect(policy()?.mode).toBe('read_only');
    // Before the run: the policy event comes before the run's first state.
    const events = rt.events.readAfter({ limit: 5000 });
    const limited = events.find((event) => event.type === 'mcp.tool_policy_saved' && event.payload.name === 'vercel');
    const started = events.find((event) => event.type === 'publish.run_state_changed' && event.payload.runId === view.runId);
    expect(limited!.id).toBeLessThan(started!.id);
    await until(() => rt.publish.run(view.runId!).state === 'succeeded', 'the run to finish', 20_000);
    expect(atFirstStep).toBe('read_only');
  });

  it('a run started through the API limits a Vercel MCP server added since, before it starts', async () => {
    listed = () => [];
    await knownServers(null);
    await atSignIn();
    await reply('connect.login', 'use_this');
    const plan = await walkTo('review.plan');
    const { planId, planHash } = plan.question.params;
    listed = (provider) => (provider === 'claude-code' ? [server('vercel', 'mcp.vercel.com')] : []);
    await rt.mcp.refresh(projectId, 'claude-code', 'test');
    rt.mcpTools.saveListing('claude-code', 'vercel', null, LISTING);
    expect(policy()?.mode).toBe('all');
    let atFirstStep: string | undefined;
    fake.script['fake.preflight'] = [() => {
      atFirstStep = policy()?.mode;
      return ok;
    }];

    rt.publish.approve(planId, planHash, 'test');
    const run = rt.publish.startRun(planId, planHash, 'test');

    expect(policy()?.mode).toBe('read_only');
    const events = rt.events.readAfter({ limit: 5000 });
    const limited = events.find((event) => event.type === 'mcp.tool_policy_saved');
    const started = events.find((event) => event.type === 'publish.run_state_changed' && event.payload.runId === run.id);
    expect(limited!.id).toBeLessThan(started!.id);
    await until(() => rt.publish.run(run.id).state === 'succeeded', 'the run to finish', 20_000);
    expect(atFirstStep).toBe('read_only');
  });

  it('a server already on choose is left alone', async () => {
    await knownServers();
    rt.mcpTools.save('claude-code', 'vercel', null, { mode: 'choose', allowed: ['deploy_to_vercel'] }, 'person');
    const before = policyEvents().length;
    await atSignIn();

    const view = await reply('connect.login', 'use_this');

    expect(view.notices).toEqual([]);
    expect(policy()).toMatchObject({ mode: 'choose', allowed: ['deploy_to_vercel'] });
    expect(policyEvents()).toHaveLength(before);
  });

  it('a server already on read_only is left alone', async () => {
    await knownServers();
    rt.mcpTools.save('claude-code', 'vercel', null, { mode: 'read_only' }, 'person');
    const before = policyEvents().length;
    await atSignIn();

    const view = await reply('connect.login', 'use_this');

    expect(view.notices).toEqual([]);
    expect(policy()?.mode).toBe('read_only');
    expect(policyEvents()).toHaveLength(before);
  });

  it('a Vercel server whose tools were never loaded cannot be limited, and the wizard says so', async () => {
    await knownServers(null);
    await atSignIn();

    const view = await reply('connect.login', 'use_this');

    // The policy needs a listing to know which tools only read; without one nothing is written, and the person is told.
    expect(view.notices).toEqual([{ code: 'mcp_not_restricted', params: { servers: 'vercel' } }]);
    expect(policy()).toBeNull();
    expect(policyEvents()).toHaveLength(0);
  });

  it('a server with no read-only tool cannot be limited either', async () => {
    await knownServers(LISTING.filter((tool) => !tool.readOnly));
    await atSignIn();

    const view = await reply('connect.login', 'use_this');

    expect(view.notices).toEqual([{ code: 'mcp_not_restricted', params: { servers: 'vercel' } }]);
    expect(policy()?.mode).toBe('all');
  });

  it('a project that has no Vercel MCP server is told nothing', async () => {
    listed = () => [server('sentry', 'mcp.sentry.dev'), server('vercel-docs', 'docs.vercel.com')];
    await knownServers();
    await atSignIn();

    const view = await reply('connect.login', 'use_this');

    expect(view.notices).toEqual([]);
    expect(policy('sentry')?.mode).toBe('all');
    expect(policy('vercel-docs')).toBeNull();
  });

  it('limits the Vercel server of every CLI and every project, under the project a local-scope server belongs to', async () => {
    // A second project and a second CLI. Claude Code has one user-scope server and one local to each project; Codex has one of its own.
    const other = await makeRepo(dir, 'other');
    const otherId = (await rt.projects.register({ repoPath: other }, 't')).id;
    const here = rt.projects.get(projectId).repoPath;
    const there = rt.projects.get(otherId).repoPath;
    const vercel = (url: string) => ({ type: 'http', url });
    mkdirSync(join(dir, 'mcp-home'), { recursive: true });
    writeFileSync(join(dir, 'mcp-home', '.claude.json'), JSON.stringify({
      mcpServers: { vercel: vercel('https://mcp.vercel.com/mcp') },
      projects: {
        [here]: { mcpServers: { 'vercel-here': vercel('https://mcp.vercel.com/team/app') } },
        [there]: { mcpServers: { 'vercel-there': vercel('https://mcp.vercel.com/team/other') } },
      },
    }));
    listed = (provider, repoPath) => {
      if (provider === 'codex') return [server('vercel-codex', 'mcp.vercel.com')];
      return [server('vercel', 'mcp.vercel.com'), server(repoPath === here ? 'vercel-here' : 'vercel-there', 'MCP.Vercel.com')];
    };
    for (const id of [projectId, otherId]) await rt.mcp.refresh(id, 'claude-code', 'test');
    await rt.mcp.refresh(projectId, 'codex', 'test');
    rt.mcpTools.saveListing('claude-code', 'vercel', null, LISTING);
    rt.mcpTools.saveListing('claude-code', 'vercel-here', projectId, LISTING);
    rt.mcpTools.saveListing('claude-code', 'vercel-there', otherId, LISTING);
    rt.mcpTools.saveListing('codex', 'vercel-codex', null, LISTING);
    await atSignIn();

    const view = await reply('connect.login', 'use_this');

    expect(view.notices).toEqual([{ code: 'mcp_set_read_only', params: { servers: 'vercel, vercel-codex, vercel-here, vercel-there' } }]);
    expect(policy('vercel')?.mode).toBe('read_only');
    expect(policy('vercel-here', projectId)?.mode).toBe('read_only');
    expect(policy('vercel-there', otherId)?.mode).toBe('read_only');
    expect(rt.mcpTools.get('codex', 'vercel-codex', null)?.mode).toBe('read_only');
  });
});
