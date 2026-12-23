/**
 * Logging in for Roadmap checks (Roadmap design §7.5, C27): a test user is made only in a database copy
 * the launch made, with values for this run only, masked everywhere; the recipe is written once by a
 * read-only agent and corrected once when it fails.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { probeAgentIsolation, runProcess } from '@orqestria/providers';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { gitText } from '../src/git.ts';
import type { PreviewStart } from '../src/launch/service.ts';
import type { CheckOutcome } from '../src/roadmap/checks.ts';
import { confinedRun } from '../src/roadmap/confinedRun.ts';
import { CheckLogin, parseRecipe } from '../src/roadmap/login.ts';
import { runCheckList } from '../src/tryout.ts';
import type { BrowserStep, CheckDef } from '../src/roadmap/types.ts';
import type { Runtime } from '../src/runtime.ts';
import type { CheckRunners } from '../src/tryout.ts';
import { cleanup, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';
import { completedRoadmapIntegration, savePendingChecks } from './roadmapFixtures.ts';

let dir: string;
let rt: Runtime;

afterEach(async () => {
  await rt?.roadmapVerifier.idle();
  rt?.close();
  if (dir) cleanup(dir);
});

const RECIPE = {
  createCommand: ['php', 'artisan', 'tinker', "--execute=App\\Models\\User::factory()->create(['email' => '{{email}}', 'password' => bcrypt('{{password}}')]);"],
  loginSteps: [{ goto: '/login' }, { fill: 'Email', value: '{{email}}' }, { fill: 'Password', value: '{{password}}' }, { click: 'Log in' }, { expectUrl: '/dashboard' }],
};
const answer = (recipe: unknown) => `\`\`\`json\n${JSON.stringify(recipe)}\n\`\`\``;
const ok = { exitCode: 0, signal: null, timedOut: false, cancelled: false, pgid: 1, durationMs: 1, stdout: 'created', stderr: '', truncated: false };

async function setup(script: ScriptFn, runs: Array<(args: string[]) => typeof ok>) {
  dir = scratchDir();
  const backend = new ScriptedBackend({ script });
  rt = makeRuntime(dir, {}, { backend });
  const project = await rt.projects.register({ repoPath: await makeRepo(dir), name: 'App' }, 't');
  const commands: string[][] = [];
  const run = vi.fn(async (bin: string, args: string[]) => {
    commands.push([bin, ...args]);
    return (runs.shift() ?? (() => ok))(args);
  }) as unknown as typeof runProcess;
  const login = new CheckLogin({ evidence: rt.roadmapEvidence, agent: { backend, providers: rt.providers, cwd: dir, home: dir }, run });
  return { project, login, commands };
}

/** A kiosk whose staff screen asks only for a PIN, kept as a hash in its settings. */
const PIN_RECIPE = {
  createCommand: [process.execPath, '-e', "const h = require('node:crypto').createHash('sha256').update(process.argv[1]).digest('hex'); console.log('starting'); console.log('KIOSK_PIN_HASH=' + h);", '{{password}}'],
  loginSteps: [{ goto: '/staff' }, { fill: 'PIN', value: '{{password}}' }, { click: 'Enter' }, { expectText: 'Today' }],
  beforeStart: true as const,
};
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

describe('the recipe', () => {
  it('needs the password placeholder in the command and a login that fills and clicks', () => {
    expect(parseRecipe(answer(RECIPE))).toEqual(RECIPE);
    expect(parseRecipe(answer({ ...RECIPE, createCommand: ['php', 'artisan', 'make:user', '{{email}}'] }))).toBeNull();
    expect(parseRecipe(answer({ ...RECIPE, loginSteps: [{ goto: '/login' }] }))).toBeNull();
    expect(parseRecipe(answer({ ...RECIPE, createCommand: 'php artisan user:create {{email}} {{password}}' }))).toEqual({ ...RECIPE, createCommand: ['php', 'artisan', 'user:create', '{{email}}', '{{password}}'] });
  });

  it('takes a sign-in with a password only, and one kept in the settings before the start', () => {
    const { beforeStart: _, ...pin } = PIN_RECIPE;
    expect(parseRecipe(answer(pin))).toEqual(pin);
    expect(parseRecipe(answer(PIN_RECIPE))).toEqual(PIN_RECIPE);
  });
});

describe('a sign-in kept in the settings', () => {
  it('prints the settings for this run before the start, and masks them with the password', async () => {
    const { project } = await setup(() => ({ answer: '' }), []);
    rt.roadmapEvidence.saveLoginRecipe(project.id, PIN_RECIPE, 'test');
    expect(rt.roadmapEvidence.loginRecipe(project.id)).toEqual(expect.objectContaining({ beforeStart: true }));
    const login = new CheckLogin({ evidence: rt.roadmapEvidence, agent: { backend: new ScriptedBackend({ script: () => ({ answer: '' }) }), providers: rt.providers, cwd: dir, home: dir }, run: runProcess });
    const early = await login.beforeStart(rt.projects.get(project.id), { cwd: dir, signal: new AbortController().signal, allowAuthoring: false });
    if (!early || !('before' in early.login)) throw new Error('no sign-in');
    const { password } = early.login.values;
    expect(early.login.values.email).toBeUndefined();
    expect(early.env).toEqual({ KIOSK_PIN_HASH: sha256(password) });
    expect(early.login.before).toEqual([{ goto: '/staff' }, { fill: 'PIN', value: password }, { click: 'Enter' }, { expectText: 'Today' }]);
    expect(early.login.mask).toEqual(expect.arrayContaining([password, sha256(password)]));
  });

  it('refuses a setting that changes how programs start, and says why', async () => {
    const { project, login, commands } = await setup(() => ({ answer: '' }), [() => ({ ...ok, stdout: 'NODE_OPTIONS=--require ./x.js' })]);
    rt.roadmapEvidence.saveLoginRecipe(project.id, PIN_RECIPE, 'test');
    const early = await login.beforeStart(rt.projects.get(project.id), { cwd: dir, signal: new AbortController().signal, allowAuthoring: false });
    expect(commands).toHaveLength(1);
    expect(early).toEqual({ env: {}, login: { reason: expect.stringContaining('NODE_OPTIONS') } });
  });

  it('leaves a database user to the start, and asks for a restart when the settings hold the sign-in', async () => {
    const { project, login, commands } = await setup(() => ({ answer: '' }), []);
    const p = rt.projects.get(project.id);
    rt.roadmapEvidence.saveLoginRecipe(project.id, RECIPE, 'test');
    expect(await login.beforeStart(p, { cwd: dir, signal: new AbortController().signal })).toBeNull();
    rt.roadmapEvidence.saveLoginRecipe(project.id, PIN_RECIPE, 'test');
    expect(await login.prepare(p, { cwd: dir, dbCopy: true, env: {}, signal: new AbortController().signal })).toEqual({ reason: expect.any(String), restart: true });
    expect(commands).toEqual([]);
  });
});

describe('an app that keeps its data in its own folder', () => {
  const user = (target: string) => ({
    ...RECIPE,
    createCommand: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(target)}, process.argv[1] + ' ' + process.env.APP_DATA)`, '{{email}}', '{{password}}'],
  });
  async function folder(recipe: unknown) {
    const seen: string[] = [];
    const { project } = await setup(() => ({ answer: '' }), []);
    const copy = join(dir, 'worktrees', 'copy');
    mkdirSync(copy, { recursive: true });
    const backend = new ScriptedBackend({ script: (req) => { seen.push(req.cwd); return { answer: answer(recipe) }; } });
    const login = new CheckLogin({ evidence: rt.roadmapEvidence, agent: { backend, providers: rt.providers, cwd: dir, home: dir }, run: runProcess, confined: confinedRun(dir) });
    const prepare = (throwaway: boolean) => login.prepare(rt.projects.get(project.id), { cwd: copy, dbCopy: false, throwaway, env: { ...process.env, APP_DATA: 'tickets' }, signal: new AbortController().signal });
    return { copy, prepare, seen };
  }

  it('makes the test user in a throwaway copy, from the code of that copy', async (context) => {
    if (!(await probeAgentIsolation()).supported) return context.skip();
    const { copy, prepare, seen } = await folder(user('users.txt'));
    const result = await prepare(true);
    if ('reason' in result) throw new Error(result.reason);
    expect(readFileSync(join(copy, 'users.txt'), 'utf8')).toBe(`${result.values.email} tickets`);
    // The sign-in page may exist only on the branch under review, not on the project's default branch.
    expect(seen).toEqual([copy]);
  });

  it('keeps the command from writing outside that copy', async (context) => {
    if (!(await probeAgentIsolation()).supported) return context.skip();
    const outside = join(scratchDir(), 'users.txt');
    try {
      const { prepare } = await folder(user(outside));
      expect(await prepare(true)).toEqual({ reason: expect.stringContaining('test user') });
      expect(existsSync(outside)).toBe(false);
    } finally { cleanup(dirname(outside)); }
  });

  it('makes none in a folder that is kept', async () => {
    const { prepare, seen } = await folder(user('users.txt'));
    expect(await prepare(false)).toEqual({ reason: expect.stringContaining('database copy') });
    expect(seen).toEqual([]);
  });
});

describe('logging in', () => {
  it('says that the search for a recipe failed, not that the code has no way', async () => {
    const { project, login } = await setup(() => ({ ok: false }), []);
    const failed = await login.prepare(rt.projects.get(project.id), { cwd: dir, dbCopy: true, env: {}, signal: new AbortController().signal });
    expect(failed).toEqual({ reason: expect.stringContaining('did not finish') });
  });

  it('creates the test user with the copy environment even when .env.local names the real database', async () => {
    const { project } = await setup(() => ({ answer: '' }), []);
    const created = join(dir, 'created-in.txt');
    writeFileSync(join(dir, '.env.local'), 'DB_DATABASE=real-development-db');
    const recipe = {
      ...RECIPE,
      createCommand: [process.execPath, '-e', `const fs = require('node:fs'); const configured = fs.readFileSync('.env.local', 'utf8').split('=')[1]; fs.writeFileSync(${JSON.stringify(created)}, process.env.DB_DATABASE || configured);`, '{{email}}', '{{password}}'],
    };
    rt.roadmapEvidence.saveLoginRecipe(project.id, recipe, 'test');
    const login = new CheckLogin({ evidence: rt.roadmapEvidence, agent: { backend: new ScriptedBackend({ script: () => ({ answer: '' }) }), providers: rt.providers, cwd: dir, home: dir }, run: runProcess });
    const result = await login.prepare(rt.projects.get(project.id), { cwd: dir, dbCopy: true, env: { DB_DATABASE: 'isolated-copy-db' }, signal: new AbortController().signal });
    expect(result).toHaveProperty('before');
    expect(readFileSync(created, 'utf8')).toBe('isolated-copy-db');
  });

  it('makes no test user without a database copy, and asks no agent', async () => {
    const script = vi.fn(() => ({ answer: answer(RECIPE) }));
    const { project, login, commands } = await setup(script, []);
    const result = await login.prepare(rt.projects.get(project.id), { cwd: dir, dbCopy: false, env: {}, signal: new AbortController().signal });
    expect(result).toEqual({ reason: expect.stringContaining('database copy') });
    expect(script).not.toHaveBeenCalled();
    expect(commands).toEqual([]);
  });

  it('writes the recipe once, makes a fresh user for each run and logs in with it', async () => {
    const script = vi.fn(() => ({ answer: answer(RECIPE) }));
    const { project, login, commands } = await setup(script, []);
    const p = rt.projects.get(project.id);
    const first = await login.prepare(p, { cwd: dir, dbCopy: true, env: {}, signal: new AbortController().signal });
    const second = await login.prepare(p, { cwd: dir, dbCopy: true, env: {}, signal: new AbortController().signal });
    expect(script).toHaveBeenCalledTimes(1);
    expect(rt.roadmapEvidence.loginRecipe(project.id)).toEqual(expect.objectContaining({ createCommand: RECIPE.createCommand }));
    if ('reason' in first || 'reason' in second) throw new Error('no login');
    const [email, password] = first.mask;
    expect(second.mask[0]).not.toBe(email);
    expect(commands[0]!.join(' ')).toContain(`'email' => '${email}'`);
    expect(commands[0]!.join(' ')).toContain(`bcrypt('${password}')`);
    expect(first.before).toEqual([{ goto: '/login' }, { fill: 'Email', value: email }, { fill: 'Password', value: password }, { click: 'Log in' }, { expectUrl: '/dashboard' }]);
  });

  it('gives a failing recipe to the agent once, masked, then says why', async () => {
    const prompts: string[] = [];
    let password = '';
    const { project, login } = await setup((req) => {
      prompts.push(req.prompt);
      return { answer: answer(RECIPE) };
    }, [
      (args) => {
        password = /bcrypt\('([^']+)'\)/.exec(args.join(' '))![1]!;
        return { ...ok, exitCode: 1, stdout: `Error: no users table (password ${password})` };
      },
      () => ({ ...ok, exitCode: 1, stdout: 'Error: still no users table' }),
    ]);
    const result = await login.prepare(rt.projects.get(project.id), { cwd: dir, dbCopy: true, env: {}, signal: new AbortController().signal });
    expect(result).toEqual({ reason: expect.stringContaining('test user') });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('no users table');
    expect(prompts[1]).not.toContain(password);
    expect(rt.roadmapEvidence.loginRecipe(project.id)!.lastError).toContain('still no users table');
  });
});

/** A salon app whose managers and staff see different pages: one test user per role. */
const ROLES_RECIPE = {
  createCommand: ['php', 'artisan', 'user:create', '{{email}}', '{{password}}', '--role={{role}}'],
  loginSteps: RECIPE.loginSteps,
  roles: ['manager', 'staff'],
};
const signal = () => new AbortController().signal;

describe('several kinds of signed-in user', () => {
  it('keeps the roles only with a command that names the role', () => {
    expect(parseRecipe(answer(ROLES_RECIPE))).toEqual(ROLES_RECIPE);
    expect(parseRecipe(answer({ ...RECIPE, roles: ['manager'] }))).toEqual(RECIPE);
    expect(parseRecipe(answer({ ...ROLES_RECIPE, roles: ['manager', 'Manager', ' ', 7] }))).toEqual({ ...ROLES_RECIPE, roles: ['manager'] });
  });

  it('makes one user per role for each run and logs each in with its own values', async () => {
    const { project, login, commands } = await setup(() => ({ answer: answer(ROLES_RECIPE) }), []);
    const result = await login.prepare(rt.projects.get(project.id), { cwd: dir, dbCopy: true, env: {}, signal: signal() });
    if ('reason' in result) throw new Error(result.reason);
    expect(commands.map((c) => c.at(-1))).toEqual(['--role=manager', '--role=staff']);
    const [manager, staff] = commands.map((c) => ({ email: c[3]!, password: c[4]! }));
    expect(staff!.email).not.toBe(manager!.email);
    expect(result.roles!.staff).toContainEqual({ fill: 'Email', value: staff!.email });
    expect(result.before).toEqual(result.roles!.manager);
    expect(result.mask).toEqual(expect.arrayContaining([manager!.email, manager!.password, staff!.email, staff!.password]));
    expect(rt.roadmapEvidence.loginRecipe(project.id)!.roles).toEqual(['manager', 'staff']);
  });

  it('has the recipe written again once when a check needs a role it does not make', async () => {
    const prompts: string[] = [];
    const answers = [answer(RECIPE), answer(ROLES_RECIPE)];
    const { project, login } = await setup((req) => {
      prompts.push(req.prompt);
      return { answer: answers.shift() ?? answer(ROLES_RECIPE) };
    }, []);
    const p = rt.projects.get(project.id);
    await login.prepare(p, { cwd: dir, dbCopy: true, env: {}, signal: signal() });
    const result = await login.prepare(p, { cwd: dir, dbCopy: true, env: {}, signal: signal(), roles: ['Staff'] });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('Staff');
    if ('reason' in result) throw new Error(result.reason);
    expect(Object.keys(result.roles!)).toEqual(['manager', 'staff']);
    await login.prepare(p, { cwd: dir, dbCopy: true, env: {}, signal: signal(), roles: ['owner'] });
    await login.prepare(p, { cwd: dir, dbCopy: true, env: {}, signal: signal(), roles: ['owner'] });
    expect(prompts).toHaveLength(3);
  });

  it('logs a check in as the role it names, and says which roles there are for an unknown one', async () => {
    const seen: Array<BrowserStep[] | undefined> = [];
    const runner = async (_def: CheckDef, options: { before?: BrowserStep[] }): Promise<CheckOutcome> => {
      seen.push(options.before);
      return { result: 'passed', log: [], failedStep: null, reason: null, pictures: [] };
    };
    const runners = { browser: runner, api: runner, test: runner, command: runner } as unknown as CheckRunners;
    const login = { before: [{ goto: '/m' }], mask: [], roles: { manager: [{ goto: '/m' }], staff: [{ goto: '/s' }] } };
    const [, , unknown] = await runCheckList([
      { criterionId: 'a', login: 'Staff', kind: 'browser', steps: [] },
      { criterionId: 'b', login: true, kind: 'browser', steps: [] },
      { criterionId: 'c', login: 'owner', kind: 'browser', steps: [] },
    ], runners, { baseUrl: 'http://app', cwd: '/', signal: signal(), notStarted: '', login });
    expect(seen).toEqual([[{ goto: '/s' }], [{ goto: '/m' }]]);
    expect(unknown!.outcome.result).toBe('not_run');
    expect(unknown!.outcome.reason).toContain('owner');
    expect(unknown!.outcome.reason).toContain('manager, staff');
  });
});

describe('a check behind the login', () => {
  it.each(['browser', 'api'] as const)('the password is masked in %s logs, evidence and events', async (kind) => {
    dir = scratchDir();
    let seen: { before?: BrowserStep[]; mask?: string[] } = {};
    const browser = async (_def: CheckDef, options: { before?: BrowserStep[]; mask?: string[] }): Promise<CheckOutcome> => {
      seen = options;
      // A careless runner that writes the password into its log.
      return { result: 'passed', log: [`logged in with ${options.mask![1]}`], failedStep: null, reason: null, pictures: [] };
    };
    const launch = {
      startForCheck: async (): Promise<PreviewStart> => ({ state: 'running', environmentId: 'e', url: 'http://app', dbCopy: true, env: {} }),
      release: async () => undefined,
    };
    rt = makeRuntime(dir, {}, {
      backend: new ScriptedBackend({ script: () => ({ answer: answer(RECIPE) }) }),
      roadmapChecks: { launch: () => launch, runners: { browser, api: browser, test: browser } as unknown as CheckRunners, prepareTests: async () => undefined, loginRun: (async () => ok) as unknown as typeof runProcess },
    });
    const repo = await makeRepo(dir);
    const project = await rt.projects.register({ repoPath: repo, name: 'App' }, 't');
    const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Profil', committed: true }, 't');
    const criterion = rt.roadmap.addCriterion(project.id, part.id, 'A név menthető', 't');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Profile' }, 't');
    const head = await gitText(repo, ['rev-parse', 'HEAD']);
    savePendingChecks(rt, project.id, item.id, [kind === 'browser' ? { criterionId: criterion.id, login: true, kind, steps: [{ goto: '/profile' }, { click: 'Mentés' }, { expectText: 'Mentve' }] } : { criterionId: criterion.id, login: true, kind, requests: [{ method: 'GET', path: '/api/profile', expectStatus: 200 }] }], head);
    rt.roadmapVerifier.afterMerge(completedRoadmapIntegration(rt, project.id, item.id, head));
    await rt.roadmapVerifier.idle();

    expect(rt.roadmapEvidence.verifications(project.id)[0]?.result).toBe('passed');
    const password = seen.mask![1]!;
    expect(seen.before![0]).toEqual({ goto: '/login' });
    const [v] = rt.roadmapEvidence.verifications(project.id);
    expect(v!.result).toBe('passed');
    expect(JSON.stringify(v)).not.toContain(password);
    const events = rt.db.prepare('SELECT payload FROM events').all() as Array<{ payload: string }>;
    expect(events.some((e) => e.payload.includes(password))).toBe(false);
  });

  it('starts the app with a sign-in kept in its settings, made before the start', async () => {
    dir = scratchDir();
    let seen: { before?: BrowserStep[] } = {};
    const browser = async (_def: CheckDef, options: { before?: BrowserStep[] }): Promise<CheckOutcome> => {
      seen = options;
      return { result: 'passed', log: [], failedStep: null, reason: null, pictures: [] };
    };
    const starts: unknown[] = [];
    const launch = {
      startForCheck: async (_p: string, _k: string, _c: string, _s: AbortSignal, signIn?: Record<string, string>): Promise<PreviewStart> => {
        starts.push(signIn);
        return { state: 'running', environmentId: 'e', url: 'http://app', dbCopy: false, env: {} };
      },
      release: async () => undefined,
    };
    rt = makeRuntime(dir, {}, {
      backend: new ScriptedBackend({ script: () => ({ answer: answer(PIN_RECIPE) }) }),
      roadmapChecks: { launch: () => launch, runners: { browser, api: browser, test: browser } as unknown as CheckRunners, prepareTests: async () => undefined, loginRun: runProcess },
    });
    const repo = await makeRepo(dir);
    const project = await rt.projects.register({ repoPath: repo, name: 'Kiosk' }, 't');
    const part = rt.roadmap.createItem({ projectId: project.id, parentId: null, title: 'Staff', committed: true }, 't');
    const criterion = rt.roadmap.addCriterion(project.id, part.id, 'Staff see today', 't');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Staff screen' }, 't');
    const head = await gitText(repo, ['rev-parse', 'HEAD']);
    savePendingChecks(rt, project.id, item.id, [{ criterionId: criterion.id, login: true, kind: 'browser', steps: [{ goto: '/staff/today' }, { expectText: 'Today' }] }], head);
    rt.roadmapVerifier.afterMerge(completedRoadmapIntegration(rt, project.id, item.id, head));
    await rt.roadmapVerifier.idle();

    expect(rt.roadmapEvidence.verifications(project.id)[0]?.result).toBe('passed');
    const pin = (seen.before![1] as { value: string }).value;
    expect(starts).toEqual([{ KIOSK_PIN_HASH: sha256(pin) }]);
  });
});
