/**
 * The Open project plan (launch/plan.ts): what the person sees before anything runs. `buildPlan` is
 * pure, so most of this is hand-made facts in and a plan out; `gatherFacts` is checked against real
 * repositories, worktrees and ports, and must not write anything.
 */
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { git } from '../src/git.ts';
import { applyChoices, buildPlan, gatherFacts, isLocalDatabaseUrl } from '../src/launch/plan.ts';
import type { LaunchPlan, PlanFacts, PlanInput } from '../src/launch/plan.ts';
import { parseRecipe } from '../src/launch/recipe.ts';
import type { Recipe, ResolvedRecipe } from '../src/launch/recipe.ts';
import type { EnvRecord } from '../src/launch/store.ts';
import { withRequestLocale } from '../src/locale.ts';
import { freePort } from '../src/preview.ts';
import type { Project } from '../src/projects.ts';
import { cleanup, makeRepo, scratchDir } from './helpers.ts';

// --- Fixtures --------------------------------------------------------------------------------

/** What `detectRecipe` gives a Laravel app with Vite, with the Vite port and the blanked key the spec shows. */
function laravel(extra: Record<string, unknown> = {}): Recipe {
  return parseRecipe({
    url: 'http://localhost:{port}',
    mainPort: 8000,
    env: { APP_URL: 'http://localhost:{port}' },
    steps: [
      { id: 'composer', run: ['composer', 'install', '--no-interaction'], when: 'changed:composer.lock' },
      { id: 'npm', run: ['npm', 'ci'], when: 'changed:package-lock.json' },
      { id: 'migrate', run: ['php', 'artisan', 'migrate', '--no-interaction'], when: 'migrations' },
    ],
    services: [
      { id: 'serve', run: ['php', 'artisan', 'serve', '--port={port}'], kind: 'web', ready: { http: '/' } },
      { id: 'vite', run: ['npm', 'run', 'dev', '--', '--port', '{port:vite}'], kind: 'other', ready: { log: 'ready in' } },
      { id: 'queue', run: ['php', 'artisan', 'queue:work'], kind: 'queue' },
      { id: 'scheduler', run: ['php', 'artisan', 'schedule:work'], kind: 'scheduler' },
    ],
    database: { migrations: 'database/migrations', pendingCheck: { run: ['php', 'artisan', 'migrate:status'], pattern: '\\bPending\\b' } },
    taskMode: { blankEnv: ['EXAMPLE_TOKEN'] },
    ...extra,
  });
}

const project: Project = {
  id: 'p1', name: 'Shop', repoPath: '/r', defaultBranch: 'main', priority: 0, settings: {}, status: 'active', createdAt: '', updatedAt: '',
};

const WORK_ITEM = 'w1234567890';
const LAUNCH_DIR = `/home/.orqestria/launch/p1/${WORK_ITEM}`;
const MIGRATIONS = ['database/migrations/2026_10_18_create_export_jobs_table.php', 'database/migrations/2026_10_18_add_format_to_reports.php'];

function sqliteEnv(): Map<string, string> {
  return new Map([['DB_CONNECTION', 'sqlite'], ['EXAMPLE_TOKEN', 'secret'], ['APP_KEY', 'base64:secret'], ['QUEUE_CONNECTION', 'database']]);
}

function mysqlEnv(): Map<string, string> {
  return new Map([['DB_CONNECTION', 'mysql'], ['DB_DATABASE', 'shop'], ['DB_USERNAME', 'root'], ['DB_PASSWORD', 'hunter2'], ['EXAMPLE_TOKEN', 'secret']]);
}

function envRecord(over: Partial<EnvRecord> = {}): EnvRecord {
  return {
    id: 'e1', projectId: 'p1', workItemId: WORK_ITEM, mode: 'task', cwd: '/w', state: 'stopped', ports: { app: 4412, vite: 5212 }, url: null,
    dbCopy: null, placed: [], strays: [], baseline: [], installStamps: {}, error: null, createdAt: '', updatedAt: '', ...over,
  };
}

function facts(over: Partial<PlanFacts> = {}): PlanFacts {
  return {
    aheadOfMain: 3,
    portsFree: { app: true, vite: true },
    envIgnored: true,
    deps: { vendor: 'missing', node_modules: 'missing' },
    lockHashes: { 'composer.lock': { here: 'h2', main: 'h1' }, 'package-lock.json': { here: 'n2', main: 'n1' } },
    migrations: [],
    fingerprint: null,
    branchState: null,
    pending: null,
    serving: false,
    unmerged: false,
    worktreeDirty: [],
    envFiles: [],
    laravel: true,
    urlAnswers: false,
    dbUrls: [],
    missingPrograms: [],
    installed: {},
    envTemplate: null,
    missingPaths: [],
    ...over,
  };
}

function resolved(recipe: Recipe = laravel(), changedByBranch: string[] = [], source: ResolvedRecipe['source'] = 'detected'): ResolvedRecipe {
  return { recipe, source, changedByBranch };
}

type Parts = Partial<Omit<PlanInput, 'facts'>>;

function taskInput(over: Partial<PlanFacts> = {}, parts: Parts = {}): PlanInput {
  return {
    project, target: { kind: 'task', workItemId: WORK_ITEM }, cwd: '/w', branch: 'orq/t-482-csv-export', workItemTitle: 'Add CSV export',
    env: envRecord(), resolved: resolved(), mainEnv: sqliteEnv(), launchDir: LAUNCH_DIR, ...parts, facts: facts(over),
  };
}

const task = (over: Partial<PlanFacts> = {}, parts: Parts = {}): LaunchPlan => buildPlan(taskInput(over, parts));

function mainInput(over: Partial<PlanFacts> = {}, parts: Parts = {}): PlanInput {
  return {
    project, target: { kind: 'main' }, cwd: '/r', branch: 'main', workItemTitle: '',
    env: envRecord({ workItemId: null, mode: 'main', cwd: '/r', ports: { app: 8000 }, installStamps: { 'composer.lock': 'h2', 'package-lock.json': 'n2' } }),
    resolved: resolved(), mainEnv: sqliteEnv(), launchDir: '/home/.orqestria/launch/p1/main', ...parts,
    facts: facts({
      aheadOfMain: null, portsFree: { app: true }, deps: {}, branchState: { branch: 'main', dirty: [], behind: 0, hasUpstream: false }, pending: 0, ...over,
    }),
  };
}

const main = (over: Partial<PlanFacts> = {}, parts: Parts = {}): LaunchPlan => buildPlan(mainInput(over, parts));

const ids = (items: Array<{ id: string }>): string[] => items.map((item) => item.id);
const step = (plan: LaunchPlan, id: string) => plan.steps.find((s) => s.id === id);
const service = (plan: LaunchPlan, id: string) => plan.services.find((s) => s.id === id);
const overridesOf = (plan: LaunchPlan): Record<string, string> => (step(plan, 'env')!.action as { overrides: Record<string, string> }).overrides;

// --- Missing programs --------------------------------------------------------------------------

describe('buildPlan, missing programs', () => {
  it('passes the check when every program the recipe runs is found', () => {
    for (const plan of [task(), main()]) {
      expect(plan.checks.find((c) => c.id === 'programs')).toMatchObject({ ok: true });
      expect(plan.missingPrograms).toEqual([]);
    }
  });

  it('offers the copies of a program several installed apps carry, for the person to choose one', () => {
    const copies = ['/Users/Shared/Studio/Engine_5.3/StudioEditor.app/Contents/MacOS/StudioEditor', '/Users/Shared/Studio/Engine_5.4/StudioEditor.app/Contents/MacOS/StudioEditor'];
    for (const plan of [task({ missingPrograms: ['StudioEditor', 'python3'], programChoices: { StudioEditor: copies } }), main({ missingPrograms: ['StudioEditor'], programChoices: { StudioEditor: copies } })]) {
      expect(plan.missingPrograms[0]).toEqual({ binary: 'StudioEditor', tool: null, choices: copies });
      expect(plan.blockers.some((b) => b.includes('StudioEditor'))).toBe(true);
    }
    expect(task({ missingPrograms: ['python3'] }).missingPrograms).toEqual([{ binary: 'python3', tool: null }]);
  });

  it('names the missing programs, blocks the start and says which Orqestria installs', () => {
    for (const plan of [task({ missingPrograms: ['php', 'composer', 'python3'] }), main({ missingPrograms: ['php', 'composer', 'python3'] })]) {
      const check = plan.checks.find((c) => c.id === 'programs')!;
      expect(check.ok).toBe(false);
      expect(check.detail).toContain('php, composer, python3');
      expect(plan.missingPrograms).toEqual([{ binary: 'php', tool: 'php' }, { binary: 'composer', tool: 'php' }, { binary: 'python3', tool: null }]);
      expect(plan.blockers.some((b) => b.includes('php, composer') && !b.includes('python3'))).toBe(true);
      expect(plan.blockers.some((b) => b.includes('python3') && !b.includes('composer'))).toBe(true);
    }
  });

  it('keeps one blocker of each kind when the choices change', () => {
    const plan = applyChoices(applyChoices(task({ missingPrograms: ['php'] }), { queue: false }), {});
    expect(plan.blockers.filter((b) => b.includes('php'))).toHaveLength(1);
  });
});

// --- Task mode -------------------------------------------------------------------------------

describe('buildPlan, task mode', () => {
  it('blocks destructive commands in both launch steps and services', () => {
    const commands = [['mysql', '--execute=DROP DATABASE localhost_app'], ['dropdb', 'localhost_app']];
    for (const run of commands) {
      const stepPlan = task({}, { resolved: resolved(laravel({ steps: [{ id: 'reset', run }] })) });
      expect(stepPlan.blockers.some(message => message.includes('separate human approval'))).toBe(true);
      const servicePlan = task({}, { resolved: resolved(laravel({ services: [{ id: 'reset', run, kind: 'web' }] })) });
      expect(servicePlan.blockers.some(message => message.includes('separate human approval'))).toBe(true);
    }
  });

  it('blocks reuse of a failed copy even when its migration fingerprint is current', () => {
    const dbCopy = { connection: 'mysql' as const, name: 'shop_tw1234567', fingerprint: 'same', ready: false };
    const p = task({ migrations: MIGRATIONS, fingerprint: 'same' }, { mainEnv: mysqlEnv(), env: envRecord({ dbCopy }) });
    expect(p.blockers.some(message => message.includes('not completed'))).toBe(true);
  });

  it('uses the model-selected initialization strategy for task databases and all declared migrations', () => {
    const dbCopy = { connection: 'sqlite' as const, name: `${LAUNCH_DIR}/database.sqlite`, fingerprint: 'old', ready: false };
    const observed = { sqliteCopyAbsent: true };
    const recipe = laravel({ database: { migrations: 'schema', taskStrategy: 'initialize' }, steps: [{ id: 'schema', run: ['python3', 'migrate.py'], when: 'migrations' }] });
    const parts = { tryout: true, resolved: resolved(recipe), env: envRecord({ dbCopy }) };
    const p = task(observed, parts);
    expect(p.blockers).toEqual([]);
    expect(step(p, 'db-copy')).toMatchObject({ action: { type: 'copy-db', initialize: true } });
    expect(step(p, 'schema')).toMatchObject({ on: true });
    expect(p.lines.join('\n')).toContain('empty');
    expect(step(task(observed, { ...parts, tryout: false }), 'db-copy')?.action).toHaveProperty('initialize', true);
    expect(step(task(observed, { tryout: true, resolved: resolved(laravel({ steps: [] })) }), 'db-copy')?.action).not.toHaveProperty('initialize', true);
    expect(task({ sqliteCopyAbsent: false }, parts).blockers.some(message => message.includes('not completed'))).toBe(true);
  });

  it('initializes explicit task databases without a main .env and preserves existing initialized data across migration changes', () => {
    const recipe = laravel({ database: { migrations: 'schema', connection: 'sqlite', path: 'source.sqlite', taskStrategy: 'initialize' }, steps: [{ id: 'schema', run: ['python3', 'migrate.py'], when: 'migrations' }] });
    const input = { mainEnv: null, resolved: resolved(recipe) };
    const fresh = task({ laravel: false }, input);
    expect(fresh.database).toMatchObject({ mode: 'copy', initialize: true, copyName: `${LAUNCH_DIR}/database.sqlite` });
    expect(step(fresh, 'schema')).toMatchObject({ on: true });
    const retained = task({ fingerprint: 'new', laravel: false }, { ...input, env: envRecord({ dbCopy: { connection: 'sqlite', name: `${LAUNCH_DIR}/database.sqlite`, fingerprint: 'old' } }) });
    expect(retained.database.recreate).toBe(false);
    expect(retained.blockers).toEqual([]);
    expect(step(retained, 'db-copy')?.label).toBe('Database copy from the last review');
    expect(step(retained, 'schema')).toMatchObject({ on: true });
    expect(main({}, { resolved: resolved(recipe) }).steps.some(item => item.action.type === 'copy-db')).toBe(false);
  });

  it('task on the shared db: sync queue, no worker, scheduler off, absolute sqlite path, steps in order', () => {
    const p = task({ migrations: [] });
    expect(p.database.mode).toBe('shared');
    expect(p.steps.map((s) => s.id)).toEqual(['env', 'deps', 'composer', 'npm']);
    expect(overridesOf(p)).toMatchObject({ APP_URL: 'http://localhost:4412', QUEUE_CONNECTION: 'sync', DB_DATABASE: '/r/database/database.sqlite' });
    expect(service(p, 'queue')).toMatchObject({ on: false, toggle: false });
    expect(service(p, 'scheduler')).toMatchObject({ on: false, toggle: true });
    expect(p.warnings).toContain(m.srv_launch_warning_live_keys_except({ keys: 'EXAMPLE_TOKEN' }));
  });

  it('describes the task: target, folder, branch, ports, address, checks and services', () => {
    const p = task();
    expect(p).toMatchObject({
      target: { kind: 'task', workItemId: WORK_ITEM }, title: 'Add CSV export', cwd: '/w', branch: 'orq/t-482-csv-export', aheadOfMain: 3,
      ports: { app: 4412, vite: 5212 }, url: 'http://localhost:4412', recipeSource: 'detected', alreadyServing: false, blockers: [],
      database: { mode: 'shared', migrations: [], copyName: null, recreate: false },
    });
    expect(p.checks.map((c) => [c.id, c.ok])).toEqual([['clean', true], ['ports', true], ['programs', true], ['main-env', true], ['env-ignored', true], ['deps', true]]);
    expect(p.checks.find((c) => c.id === 'ports')!.label).toBe('Ports 4412 / 5212 free');
    expect(service(p, 'serve')).toMatchObject({ argv: ['php', 'artisan', 'serve', '--port=4412'], kind: 'web', on: true, toggle: true, ready: { http: '/' } });
    expect(service(p, 'vite')).toMatchObject({ argv: ['npm', 'run', 'dev', '--', '--port', '5212'], on: true, toggle: true });
    expect(step(p, 'env')).toMatchObject({ on: true, toggle: false, changedByTask: false });
    expect(step(p, 'deps')!.action).toEqual({ type: 'clone-deps', dirs: ['vendor', 'node_modules'] });
  });

  describe('a native app service', () => {
    const recipe = laravel({ services: [{ id: 'game', run: ['./build/Game.app/Contents/MacOS/Game'], kind: 'app' }, { id: 'worker', run: ['node', 'worker.js'] }] });

    it('is ready when its window is on screen, unless it names a check of its own', () => {
      const p = task({}, { resolved: resolved(recipe) });
      expect(service(p, 'game')).toMatchObject({ kind: 'app', ready: { window: true } });
      expect(service(p, 'worker')!.ready).toBeUndefined();
      const own = task({}, { resolved: resolved(laravel({ services: [{ id: 'game', run: ['./game'], kind: 'app', ready: { log: 'loaded' } }] })) });
      expect(service(own, 'game')!.ready).toEqual({ log: 'loaded' });
    });
  });

  describe('a mobile app service', () => {
    it('is ready when its phone runs the app, and keeps the phone for the start', () => {
      const phone = { platform: 'android' as const, app: 'app.apk', id: 'com.example.tides' };
      const p = task({}, { resolved: resolved(laravel({ services: [{ id: 'phone', device: phone } as never] })) });
      expect(service(p, 'phone')).toMatchObject({ kind: 'app', argv: [], label: 'com.example.tides', ready: { device: true }, device: phone });
    });
  });

  describe('a web service with no ready check of its own', () => {
    const recipe = laravel({
      services: [
        { id: 'serve', run: ['php', 'artisan', 'serve', '--port={port}'], kind: 'web' },
        { id: 'vite', run: ['npm', 'run', 'dev', '--', '--port', '{port:vite}'], kind: 'web' },
        { id: 'docs', run: ['npm', 'run', 'docs'], kind: 'web' },
        { id: 'worker', run: ['node', 'worker.js'] },
        { id: 'health', run: ['node', 'health.js'], kind: 'web', ready: { log: 'up' } },
      ],
    });

    it('is ready when it answers HTTP on its address: the app, or a web service with a port of its own', () => {
      for (const p of [task({}, { resolved: resolved(recipe) }), main({}, { resolved: resolved(recipe), env: envRecord({ workItemId: null, mode: 'main', ports: { app: 8000, vite: 5173 } }) })]) {
        expect(service(p, 'serve')!.ready).toEqual({ http: '/' });
        expect(service(p, 'vite')!.ready).toEqual({ http: '/' });
        // No address to ask before it prints one: it keeps the rule for services without a check.
        expect(service(p, 'docs')!.ready).toBeUndefined();
        expect(service(p, 'worker')!.ready).toBeUndefined();
        expect(service(p, 'health')!.ready).toEqual({ log: 'up' });
      }
    });

    it('shows the check in the Plan, on the port it is asked on', () => {
      const lines = task({}, { resolved: resolved(recipe) }).lines;
      expect(lines).toContain('▶ php artisan serve --port=4412   ready: GET :4412/ answers');
      expect(lines).toContain('▶ npm run dev -- --port 5212   ready: GET :5212/ answers');
      expect(lines).toContain('▶ npm run docs');
    });
  });

  it('fills the ports into every text of the recipe, the ready checks too, in both modes', () => {
    const recipe = laravel({
      url: 'http://127.0.0.1:{port}/admin/',
      services: [
        { id: 'web', run: ['python', 'manage.py', 'runserver', '127.0.0.1:{port}'], kind: 'web', ready: { http: 'http://127.0.0.1:{port}/admin/login' } },
        { id: 'ws', run: ['python', 'ws.py', '--port', '{port:ws}'], ready: { log: 'listening on {port:ws}' } },
      ],
    });
    const env = { task: envRecord({ ports: { app: 4412, ws: 5300 } }), main: envRecord({ workItemId: null, mode: 'main', ports: { app: 8000, ws: 5301 } }) };
    expect(service(task({}, { resolved: resolved(recipe), env: env.task }), 'web')!.ready).toEqual({ http: 'http://127.0.0.1:4412/admin/login' });
    expect(service(task({}, { resolved: resolved(recipe), env: env.task }), 'ws')!.ready).toEqual({ log: 'listening on 5300' });
    expect(service(main({}, { resolved: resolved(recipe), env: env.main }), 'web')!.ready).toEqual({ http: 'http://127.0.0.1:8000/admin/login' });
  });

  it('task with migrations: own copy on, worker on, migrate step present', () => {
    const p = task({ migrations: MIGRATIONS, fingerprint: 'f1' }, { mainEnv: mysqlEnv() });
    expect(p.database).toEqual({ mode: 'copy', migrations: MIGRATIONS, copyName: 'shop_tw1234567', recreate: false });
    expect(ids(p.steps)).toEqual(['env', 'deps', 'db-copy', 'composer', 'npm', 'migrate']);
    expect(step(p, 'db-copy')).toMatchObject({ on: true, toggle: true, action: { type: 'copy-db', recreate: false } });
    expect(step(p, 'db-copy')!.reason).toMatch(/2 new migrations/);
    expect(step(p, 'migrate')).toMatchObject({ on: true, toggle: true, action: { type: 'run', argv: ['php', 'artisan', 'migrate', '--no-interaction'] } });
    expect(overridesOf(p)).toMatchObject({ DB_DATABASE: 'shop_tw1234567' });
    expect(overridesOf(p)).not.toHaveProperty('QUEUE_CONNECTION');
    expect(service(p, 'queue')).toMatchObject({ on: true, toggle: true });
    expect(service(p, 'scheduler')).toMatchObject({ on: false, toggle: true });
  });

  it('puts a SQLite copy in the launch folder, outside the worktree', () => {
    const p = task({ migrations: MIGRATIONS, fingerprint: 'f1' });
    expect(p.database.copyName).toBe(`${LAUNCH_DIR}/database.sqlite`);
    expect(overridesOf(p).DB_DATABASE).toBe(`${LAUNCH_DIR}/database.sqlite`);
  });

  it('blocks re-creating a copy when migrations changed without separate destructive approval', () => {
    const dbCopy = { connection: 'mysql' as const, name: 'shop_tw1234567', fingerprint: 'old' };
    const p = task({ migrations: MIGRATIONS, fingerprint: 'new' }, { mainEnv: mysqlEnv(), env: envRecord({ dbCopy }) });
    expect(p.database.recreate).toBe(true);
    expect(p.blockers.some(message => message.includes('approval'))).toBe(true);
    expect(step(p, 'db-copy')).toMatchObject({ on: true, toggle: true, action: { type: 'copy-db', recreate: true } });
    expect(step(p, 'db-copy')!.reason).toMatch(/lost/);
    expect(p.lines.join('\n')).toMatch(/re-create the database copy → shop_tw1234567/);
  });

  it('uses a copy whose migrations have not changed as it is, and still lets the person switch it off', () => {
    const dbCopy = { connection: 'mysql' as const, name: 'shop_tw1234567', fingerprint: 'same' };
    const p = task({ migrations: MIGRATIONS, fingerprint: 'same' }, { mainEnv: mysqlEnv(), env: envRecord({ dbCopy }) });
    expect(p.database).toMatchObject({ mode: 'copy', copyName: 'shop_tw1234567', recreate: false });
    expect(ids(p.steps)).toEqual(['env', 'deps', 'db-copy', 'composer', 'npm', 'migrate']);
    expect(step(p, 'db-copy')).toMatchObject({ on: true, toggle: true, label: 'Database copy from the last review', action: { type: 'copy-db', recreate: false } });
    expect(overridesOf(p)).toMatchObject({ DB_DATABASE: 'shop_tw1234567' });
    expect(p.lines.join('\n')).toMatch(/use the database copy shop_tw1234567 from the last review/);
    expect(p.lines.join('\n')).not.toMatch(/copy the shared database/);
  });

  describe('a step that migrates whatever its when (Ruling 32)', () => {
    const recipe = laravel({
      steps: [
        { id: 'composer', run: ['composer', 'install', '--no-interaction'], when: 'changed:composer.lock' },
        { id: 'schema', run: ['php', 'artisan', 'migrate', '--force'] },
        { id: 'deps-and-db', run: ['sh', '-c', 'npm ci && php artisan migrate'], when: 'changed:package-lock.json' },
      ],
    });
    const migrating = ['schema', 'deps-and-db'];

    it('runs on the database copy', () => {
      const p = task({ migrations: MIGRATIONS, fingerprint: 'f1' }, { resolved: resolved(recipe), mainEnv: mysqlEnv() });
      for (const id of migrating) expect(step(p, id)).toMatchObject({ on: true, toggle: true });
    });

    it('is off and locked while the copy is switched off', () => {
      const p = task({ migrations: MIGRATIONS, fingerprint: 'f1' }, { resolved: resolved(recipe), mainEnv: mysqlEnv(), choices: { 'db-copy': false } });
      for (const id of migrating) expect(step(p, id)).toMatchObject({ on: false, toggle: false, reason: "Switch the database copy back on to run this task's migrations" });
      expect(applyChoices(p, { 'db-copy': false, schema: true }).steps.find((s) => s.id === 'schema')!.on).toBe(false);
      expect(p.lines.join('\n')).not.toMatch(/artisan migrate/);
      expect(step(p, 'composer')).toMatchObject({ on: true, toggle: true });
    });

    it('is off and locked on the shared database of a task that brings no migrations', () => {
      const p = task({ migrations: [] }, { resolved: resolved(recipe) });
      expect(p.database.mode).toBe('shared');
      for (const id of migrating) expect(step(p, id)).toMatchObject({ on: false, toggle: false, reason: 'A review never runs migrations on the shared database' });
      expect(p.lines.join('\n')).not.toMatch(/artisan migrate/);
    });

    it('is off and locked when the .env names no database to copy', () => {
      const p = task({ migrations: MIGRATIONS }, { resolved: resolved(recipe), mainEnv: new Map([['APP_NAME', 'Shop']]) });
      expect(p.database.mode).toBe('none');
      for (const id of migrating) expect(step(p, id)).toMatchObject({ on: false, toggle: false, reason: 'No database settings found in .env' });
    });

    it('is still left out when its when does not apply', () => {
      const p = task({ migrations: [], lockHashes: { 'composer.lock': { here: 'h1', main: 'h1' }, 'package-lock.json': { here: 'n1', main: 'n1' } } }, { resolved: resolved(recipe) });
      expect(step(p, 'deps-and-db')).toBeUndefined();
    });
  });

  describe('with the database copy switched off', () => {
    const off = { 'db-copy': false };
    const copyPlan = (parts: Parts = {}) => task({ migrations: MIGRATIONS, fingerprint: 'f1' }, { mainEnv: mysqlEnv(), ...parts });
    const offPlan = (parts: Parts = {}) => task({ migrations: MIGRATIONS, fingerprint: 'f1' }, { mainEnv: mysqlEnv(), choices: off, ...parts });

    it('is the shared-database plan: shared overrides, sync queue, no worker, the copy step off', () => {
      const p = offPlan();
      expect(p.database).toEqual({ mode: 'shared', migrations: MIGRATIONS, copyName: null, recreate: false });
      expect(step(p, 'db-copy')).toMatchObject({ on: false, toggle: true, action: { type: 'copy-db', recreate: false } });
      // the .env keeps the shared database's name, and the queue stays inline
      expect(overridesOf(p)).not.toHaveProperty('DB_DATABASE');
      expect(overridesOf(p).QUEUE_CONNECTION).toBe('sync');
      expect(service(p, 'queue')).toMatchObject({ on: false, toggle: false });
      expect(service(p, 'scheduler')).toMatchObject({ on: false, toggle: true });
      expect(p.lines.join('\n')).not.toMatch(/copy the shared database|shop_tw1234567|queue:work/);
      expect(p.warnings).toContain("With the database copy off, this task's migrations do not run: the shared database keeps its schema.");
    });

    it('keeps migrate off and locked: a review never changes the shared database schema (Ruling 32)', () => {
      const p = offPlan();
      expect(step(p, 'migrate')).toMatchObject({ on: false, toggle: false, reason: "Switch the database copy back on to run this task's migrations" });
      const asked = applyChoices(p, { ...off, migrate: true });
      expect(asked.steps.find((s) => s.id === 'migrate')!.on).toBe(false);
      expect(asked.lines.join('\n')).not.toMatch(/artisan migrate/);
      expect(applyChoices(p, off).steps.find((s) => s.id === 'migrate')!.on).toBe(false);
      // The same for a re-create step and a copy from the last review.
      const dbCopy = { connection: 'mysql' as const, name: 'shop_tw1234567', fingerprint: 'old' };
      for (const fingerprint of ['old', 'new']) {
        const other = task({ migrations: MIGRATIONS, fingerprint }, { mainEnv: mysqlEnv(), env: envRecord({ dbCopy }), choices: off });
        expect(step(applyChoices(other, { ...off, migrate: true }), 'migrate')).toMatchObject({ on: false, toggle: false });
      }
    });

    it('uses the absolute path of a shared SQLite database', () => {
      const p = task({ migrations: MIGRATIONS, fingerprint: 'f1' }, { choices: off });
      expect(p.database.mode).toBe('shared');
      expect(overridesOf(p).DB_DATABASE).toBe('/r/database/database.sqlite');
    });

    it('works the same for a re-create step and a copy from the last review', () => {
      const dbCopy = { connection: 'mysql' as const, name: 'shop_tw1234567', fingerprint: 'old' };
      const recreate = task({ migrations: MIGRATIONS, fingerprint: 'new' }, { mainEnv: mysqlEnv(), env: envRecord({ dbCopy }), choices: off });
      expect(step(recreate, 'db-copy')).toMatchObject({ on: false, toggle: true, action: { type: 'copy-db', recreate: true } });
      expect(recreate.database).toMatchObject({ mode: 'shared', recreate: false });
      const reused = task({ migrations: MIGRATIONS, fingerprint: 'old' }, { mainEnv: mysqlEnv(), env: envRecord({ dbCopy }), choices: off });
      expect(step(reused, 'db-copy')).toMatchObject({ on: false, toggle: true });
      expect(reused.database.mode).toBe('shared');
    });

    it('reads only the db-copy choice: anything else, or true, leaves the copy plan', () => {
      const plain = copyPlan();
      expect(copyPlan({ choices: { 'db-copy': true } })).toEqual(plain);
      expect(copyPlan({ choices: { migrate: false, npm: false, queue: true } })).toEqual(plain);
      expect(copyPlan({ choices: {} })).toEqual(plain);
    });

    it('does nothing where there is no copy to switch off', () => {
      expect(task({ migrations: [] }, { choices: off })).toEqual(task({ migrations: [] }));
      const noDb = new Map([['QUEUE_CONNECTION', 'database']]);
      expect(task({ migrations: MIGRATIONS }, { mainEnv: noDb, choices: off })).toEqual(task({ migrations: MIGRATIONS }, { mainEnv: noDb }));
    });

    it('applyChoices alone only flips the step: the database behaviour stays the copy\'s', () => {
      const p = applyChoices(copyPlan(), off);
      expect(step(p, 'db-copy')!.on).toBe(false);
      expect(p.database.mode).toBe('copy');
      expect(overridesOf(p)).toEqual(overridesOf(copyPlan()));
      expect(service(p, 'queue')).toMatchObject({ on: true, toggle: true });
      expect(step(p, 'migrate')).toMatchObject({ on: true, toggle: true });
      expect(p.warnings).toEqual(copyPlan().warnings);
    });

    it('is built as callers use it: buildPlan with the choices, then applyChoices with the same choices', () => {
      const p = applyChoices(offPlan(), off);
      expect(p.database.mode).toBe('shared');
      expect(step(p, 'db-copy')!.on).toBe(false);
      expect(step(p, 'migrate')!.on).toBe(false);
    });

    it('lifts the naming blocker, which was for a copy nobody wants any more', () => {
      const long = new Map([['DB_CONNECTION', 'mysql'], ['DB_DATABASE', 'x'.repeat(60)]]);
      const blocked = task({ migrations: MIGRATIONS, fingerprint: 'f1' }, { mainEnv: long });
      expect(blocked.blockers.join(' ')).toMatch(/copy cannot be named/);
      expect(step(blocked, 'db-copy')).toMatchObject({ on: true, toggle: true });
      const freed = task({ migrations: MIGRATIONS, fingerprint: 'f1' }, { mainEnv: long, choices: off });
      expect(freed.blockers).toEqual([]);
    });
  });

  it('does not infer an unknown install output from a matching main manifest', () => {
    const recipe = laravel({ steps: [{ id: 'python-deps', run: ['python3', '-m', 'pip', 'install', '-r', 'requirements.txt'], when: 'changed:requirements.txt' }] });
    const plan = task({ lockHashes: { 'requirements.txt': { here: 'same', main: 'same' } } }, { resolved: resolved(recipe) });
    expect(step(plan, 'python-deps')).toMatchObject({ on: true });
    const installed = task({ lockHashes: { 'requirements.txt': { here: 'same', main: 'same' } } },
      { resolved: resolved(recipe), env: envRecord({ installStamps: { 'requirements.txt': 'same' } }) });
    expect(ids(installed.steps)).not.toContain('python-deps');
  });

  it('skips an install when the lockfile matches the main repo or the last install here', () => {
    // composer.lock is the same as in the main repo; package-lock.json differs
    const same = task({ lockHashes: { 'composer.lock': { here: 'h1', main: 'h1' }, 'package-lock.json': { here: 'n2', main: 'n1' } } });
    expect(ids(same.steps)).toEqual(['env', 'deps', 'npm']);
    expect(step(same, 'npm')!.reason).toMatch(/package-lock\.json differs from the main repo/);
    // npm was installed here from this very lockfile, and the folder it filled is still there
    const stamped = task({ deps: { vendor: 'present', node_modules: 'present' } }, { env: envRecord({ installStamps: { 'package-lock.json': 'n2' } }) });
    expect(ids(stamped.steps)).toEqual(['env', 'composer']);
  });

  it('runs an install when the lockfile changed since the last install here, even if it matches the main repo', () => {
    const p = task(
      { deps: { vendor: 'present', node_modules: 'present' }, lockHashes: { 'composer.lock': { here: 'h1', main: 'h1' }, 'package-lock.json': { here: 'n1', main: 'n1' } } },
      { env: envRecord({ installStamps: { 'composer.lock': 'old' } }) },
    );
    expect(ids(p.steps)).toEqual(['env', 'composer']);
    expect(step(p, 'composer')!.reason).toMatch(/changed since the last install here/);
  });

  it('does not trust an install stamp for a dependency folder that is gone: after a send-back it compares with the main repo', () => {
    // the clones were removed when the run resumed, the stamps stayed; node_modules comes back from main
    const stamps = { 'composer.lock': 'h2', 'package-lock.json': 'n2' };
    const gone = task({ deps: { vendor: 'missing', node_modules: 'missing' } }, { env: envRecord({ installStamps: stamps }) });
    expect(step(gone, 'deps')!.action).toEqual({ type: 'clone-deps', dirs: ['vendor', 'node_modules'] });
    expect(ids(gone.steps)).toEqual(['env', 'deps', 'composer', 'npm']);
    expect(step(gone, 'npm')!.reason).toMatch(/differs from the main repo/);
    // the lockfile is the main repo's after all: the clone is what it needs
    const sameAsMain = task(
      { deps: { vendor: 'missing', node_modules: 'missing' }, lockHashes: { 'composer.lock': { here: 'h1', main: 'h1' }, 'package-lock.json': { here: 'n1', main: 'n1' } } },
      { env: envRecord({ installStamps: { 'composer.lock': 'old', 'package-lock.json': 'older' } }) },
    );
    expect(ids(sameAsMain.steps)).toEqual(['env', 'deps']);
    // only the missing folder loses its stamp: vendor is there, so composer.lock still goes by its stamp
    const half = task({ deps: { vendor: 'present', node_modules: 'missing' } }, { env: envRecord({ installStamps: stamps }) });
    expect(ids(half.steps)).toEqual(['env', 'deps', 'npm']);
  });

  it('has no install to run for a lockfile the folder does not have', () => {
    const p = task({ lockHashes: { 'composer.lock': { here: null, main: 'h1' }, 'package-lock.json': { here: 'n2', main: 'n1' } } });
    expect(ids(p.steps)).toEqual(['env', 'deps', 'npm']);
  });

  it('clones only the dependency folders that are missing', () => {
    const p = task({ deps: { vendor: 'present', node_modules: 'missing' } });
    expect(step(p, 'deps')!.action).toEqual({ type: 'clone-deps', dirs: ['node_modules'] });
    expect(ids(task({ deps: { vendor: 'present', node_modules: 'present' } }).steps)).toEqual(['env', 'composer', 'npm']);
    expect(ids(task({ deps: {} }).steps)).toEqual(['env', 'composer', 'npm']);
  });

  it('a try-out: a copy of the database even without migrations, only the app’s own services, nothing to migrate', () => {
    const p = task({ migrations: [] }, { tryout: true });
    expect(p.database.mode).toBe('copy');
    expect(ids(p.steps)).toEqual(['env', 'deps', 'db-copy', 'composer', 'npm']);
    expect(overridesOf(p).DB_DATABASE).not.toBe('/r/database/database.sqlite');
    expect(service(p, 'queue')).toMatchObject({ on: false, toggle: false });
    expect(service(p, 'scheduler')).toMatchObject({ on: false, toggle: false });
    expect(service(p, 'serve')).toMatchObject({ on: true });
    // Without a database there is nothing to copy.
    expect(task({ migrations: [] }, { tryout: true, mainEnv: new Map([['APP_KEY', 'x']]) }).database.mode).toBe('none');
  });

  it('a try-out never runs on a database it cannot copy, and a Laravel one acts on nothing real', () => {
    // An address (Prisma's DATABASE_URL) a copy cannot replace: not tried out.
    const byUrl = task({ migrations: [], dbUrls: ['DATABASE_URL'] }, { tryout: true, mainEnv: new Map([['DATABASE_URL', 'postgres://localhost/app']]) });
    expect(byUrl.blockers.join(' ')).toContain('The app finds its database by an address (DATABASE_URL)');
    // Laravel's DB_URL next to a copy: blanked, so the copy's DB_* keys are used.
    const laravelUrl = task({ migrations: [], dbUrls: ['DB_URL'] }, { tryout: true });
    expect(laravelUrl.blockers).toEqual([]);
    expect(overridesOf(laravelUrl)).toMatchObject({ DB_URL: '', MAIL_MAILER: 'log', QUEUE_CONNECTION: 'null', CACHE_STORE: 'array', SESSION_DRIVER: 'file' });
    // The person's own Open project is as before.
    expect(task({ migrations: [], dbUrls: ['DATABASE_URL'] }).blockers).toEqual([]);
    expect(overridesOf(task({ migrations: [] }))).not.toHaveProperty('MAIL_MAILER');
  });

  it('asks for a .env only of an app that has one or cannot boot without one', () => {
    // A Node app (or Orqestria) with no .env at all: nothing to write, nothing to ignore.
    const node = task({ laravel: false, envIgnored: false }, { mainEnv: null });
    expect(node.blockers).toEqual([]);
    expect(node.checks.map((c) => c.id)).not.toContain('main-env');
    expect(node.checks.map((c) => c.id)).not.toContain('env-ignored');
    // Laravel cannot boot without one.
    expect(task({ laravel: true }, { mainEnv: null }).blockers[0]).toMatch(/\.env is missing in the main checkout/);
    // A fresh project with only a template: the task .env is made from it, nothing blocks.
    const fresh = task({ laravel: true, envTemplate: '.env.example' }, { mainEnv: null });
    expect(fresh.blockers).toEqual([]);
    expect(fresh.checks.find((c) => c.id === 'main-env')).toMatchObject({ ok: true, detail: expect.stringContaining('.env.example') });
    expect(step(fresh, 'env')?.reason).toContain('.env.example');
    // One that has a .env still needs it ignored.
    expect(task({ laravel: false, envIgnored: false }).blockers[0]).toMatch(/does not ignore \.env/);
  });

  it('lets a task’s own .env or a written recipe’s own step stand for a missing main .env', () => {
    const own = task({ laravel: true, envOwn: true }, { mainEnv: null });
    expect(own.blockers).toEqual([]);
    expect(own.checks.find((c) => c.id === 'main-env')).toMatchObject({ ok: true });
    const recipe = laravel({ steps: [{ id: 'dotenv', run: ['php', '-r', 'copy("a", ".env");'], when: 'missing:.env' }] });
    const made = task({ laravel: true, missingPaths: ['.env'] }, { mainEnv: null, resolved: resolved(recipe, [], 'repo') });
    expect(made.blockers).toEqual([]);
    // It runs first, so the task's values are written into what it made.
    expect(ids(made.steps).slice(0, 2)).toEqual(['dotenv', 'env']);
    // A step Orqestria only guessed (a detected recipe's key:generate) makes no .env.
    expect(task({ laravel: true, missingPaths: ['.env'] }, { mainEnv: null, resolved: resolved(recipe) }).blockers).toHaveLength(1);
  });

  it('copies the other env files the app reads, right after the .env', () => {
    const p = task({ laravel: false, envFiles: ['.env.local', '.env.development.local'] }, { mainEnv: null });
    expect(ids(p.steps).slice(0, 2)).toEqual(['env', 'env-files']);
    expect(step(p, 'env-files')).toMatchObject({ on: true, toggle: false, action: { type: 'copy-env-files', files: ['.env.local', '.env.development.local'] } });
    expect(ids(task().steps)).not.toContain('env-files');
  });

  it('blocks a fixed address something else already answers at, so another app is never taken for the task’s', () => {
    const fixed = laravel({ url: 'http://localhost:4317' });
    const p = task({ urlAnswers: true }, { resolved: resolved(fixed) });
    expect(p.blockers).toEqual(['Something already answers at http://localhost:4317, so the task’s app could be confused with it. Give the recipe an address with {port}.']);
  });

  it('blocks when .env is not ignored, the main .env is missing, or a dependency folder is a symlink', () => {
    const notIgnored = task({ envIgnored: false });
    expect(notIgnored.blockers).toHaveLength(1);
    expect(notIgnored.blockers[0]).toMatch(/does not ignore \.env/);
    expect(notIgnored.checks.find((c) => c.id === 'env-ignored')).toMatchObject({ ok: false });

    const noMainEnv = task({}, { mainEnv: null });
    expect(noMainEnv.blockers).toHaveLength(1);
    expect(noMainEnv.blockers[0]).toMatch(/\.env is missing in the main checkout/);
    expect(noMainEnv.checks.find((c) => c.id === 'main-env')).toMatchObject({ ok: false });

    const linked = task({ deps: { vendor: 'missing', node_modules: 'symlink' } });
    expect(linked.blockers).toHaveLength(1);
    expect(linked.blockers[0]).toMatch(/node_modules is a symlink/);
    expect(linked.checks.find((c) => c.id === 'deps')).toMatchObject({ ok: false });
    // nothing is cloned through the link
    expect(step(linked, 'deps')!.action).toEqual({ type: 'clone-deps', dirs: ['vendor'] });
  });

  it('blocks a taken port and names it', () => {
    const p = task({ portsFree: { app: true, vite: false } });
    expect(p.blockers).toEqual(['Port 5212 is in use.']);
    expect(p.checks.find((c) => c.id === 'ports')).toMatchObject({ ok: false, label: 'Ports 4412 / 5212 free' });
  });

  it('warns about uncommitted changes in the worktree without blocking', () => {
    const p = task({ worktreeDirty: ['app/Http/ReportController.php', 'notes.txt'] });
    expect(p.checks.find((c) => c.id === 'clean')).toMatchObject({ ok: false });
    expect(p.warnings).toContain("The task's worktree has uncommitted changes; they stay as they are.");
    expect(p.blockers).toEqual([]);
  });

  it('blanks the recipe taskMode keys and never shows .env values in the plan lines', () => {
    const p = task({ migrations: MIGRATIONS, fingerprint: 'f1' }, { mainEnv: mysqlEnv() });
    expect(overridesOf(p).EXAMPLE_TOKEN).toBe('');
    const text = p.lines.join('\n');
    expect(text).toMatch(/EXAMPLE_TOKEN=(?:,|\))/);
    expect(text).toMatch(/APP_URL=http:\/\/localhost:4412/);
    expect(text).toMatch(/DB_DATABASE=shop_tw1234567/);
    expect(text).not.toContain('secret');
    expect(text).not.toContain('hunter2');
    // nothing in the whole plan carries a value from the main .env
    expect(JSON.stringify(p)).not.toMatch(/secret|hunter2|root/);
    expect(JSON.stringify(task())).not.toContain('secret');
  });

  it('applies the overrides in order: recipe env, database, sync queue, blanked keys', () => {
    const recipe = laravel({ env: { APP_URL: 'http://localhost:{port}', DB_DATABASE: 'from-recipe', QUEUE_CONNECTION: 'from-recipe', KEEP: 'x' }, taskMode: { blankEnv: ['KEEP'] } });
    const p = task({}, { resolved: resolved(recipe) });
    expect(overridesOf(p)).toEqual({ APP_URL: 'http://localhost:4412', DB_DATABASE: '/r/database/database.sqlite', QUEUE_CONNECTION: 'sync', KEEP: '', ORQESTRIA_ENVIRONMENT: 'task' });
  });

  it('writes a test sign-in over the main .env of the copy only, never over its own settings, and hides its values', () => {
    const signIn = { ADMIN_PASSWORD_HASH: 'scrypt$test-hash', DB_DATABASE: '/r/elsewhere.sqlite' };
    const p = task({}, { signIn });
    expect(overridesOf(p).ADMIN_PASSWORD_HASH).toBe('scrypt$test-hash');
    expect(overridesOf(p).DB_DATABASE).toBe('/r/database/database.sqlite');
    expect(p.lines.join('\n')).toContain('ADMIN_PASSWORD_HASH=•••');
    expect(JSON.stringify(p.lines)).not.toContain('test-hash');
    expect(JSON.stringify(main({}, { signIn }))).not.toContain('test-hash');
  });

  it('always sets QUEUE_CONNECTION=sync on the shared database, whatever the recipe or the main .env say', () => {
    const noQueue = laravel({ services: [{ id: 'serve', run: ['php', 'artisan', 'serve', '--port={port}'], kind: 'web' }] });
    const env = new Map([['DB_CONNECTION', 'sqlite']]);
    // no queue service, no key anywhere
    expect(overridesOf(task({}, { resolved: resolved(noQueue), mainEnv: env })).QUEUE_CONNECTION).toBe('sync');
    // the main .env names a queue connection
    expect(overridesOf(task({}, { resolved: resolved(noQueue), mainEnv: new Map([...env, ['QUEUE_CONNECTION', 'redis']]) })).QUEUE_CONNECTION).toBe('sync');
    // the recipe's own env sets one
    const redis = laravel({ services: noQueue.services, env: { APP_URL: 'http://localhost:{port}', QUEUE_CONNECTION: 'redis' } });
    const p = task({}, { resolved: resolved(redis), mainEnv: env });
    expect(overridesOf(p).QUEUE_CONNECTION).toBe('sync');
    expect(p.lines.join('\n')).toMatch(/QUEUE_CONNECTION=sync/);
    expect(p.lines.join('\n')).not.toMatch(/redis/);
    // the same with no database settings at all
    expect(overridesOf(task({}, { resolved: resolved(redis), mainEnv: new Map() })).QUEUE_CONNECTION).toBe('sync');
  });

  it('keeps QUEUE_CONNECTION=sync even if the recipe blanks it, and does not list it as blanked', () => {
    const recipe = laravel({ taskMode: { blankEnv: ['QUEUE_CONNECTION', 'EXAMPLE_TOKEN'] } });
    const p = task({}, { resolved: resolved(recipe) });
    expect(overridesOf(p)).toMatchObject({ QUEUE_CONNECTION: 'sync', EXAMPLE_TOKEN: '' });
    expect(p.warnings[0]).toBe(m.srv_launch_warning_live_keys_except({ keys: 'EXAMPLE_TOKEN' }));
  });

  it('leaves the queue setting alone on a database copy: no forced sync, the recipe\'s value stays', () => {
    const redis = laravel({ env: { APP_URL: 'http://localhost:{port}', QUEUE_CONNECTION: 'redis' } });
    const p = task({ migrations: MIGRATIONS, fingerprint: 'f1' }, { resolved: resolved(redis), mainEnv: mysqlEnv() });
    expect(p.database.mode).toBe('copy');
    expect(overridesOf(p).QUEUE_CONNECTION).toBe('redis');
    expect(overridesOf(task({ migrations: MIGRATIONS, fingerprint: 'f1' }, { mainEnv: new Map([...mysqlEnv(), ['QUEUE_CONNECTION', 'database']]) }))).not.toHaveProperty('QUEUE_CONNECTION');
    // blanking applies on a copy, where nothing is forced
    const blanked = laravel({ taskMode: { blankEnv: ['QUEUE_CONNECTION'] } });
    expect(overridesOf(task({ migrations: MIGRATIONS, fingerprint: 'f1' }, { resolved: resolved(blanked), mainEnv: mysqlEnv() })).QUEUE_CONNECTION).toBe('');
  });

  it('with no database settings: migrate is offered off and cannot be switched on, with a warning; no worker', () => {
    const noDb = new Map([['EXAMPLE_TOKEN', 'secret'], ['QUEUE_CONNECTION', 'database']]);
    const p = task({ migrations: MIGRATIONS, fingerprint: 'f1' }, { mainEnv: noDb });
    expect(p.database).toEqual({ mode: 'none', migrations: MIGRATIONS, copyName: null, recreate: false });
    expect(step(p, 'migrate')).toMatchObject({ on: false, toggle: false, reason: 'No database settings found in .env' });
    expect(ids(p.steps)).not.toContain('db-copy');
    expect(p.warnings.join(' ')).toMatch(/2 migrations.*no database settings were found in \.env/);
    // nothing to copy means the queue is the person's: inline jobs, no worker
    expect(service(p, 'queue')).toMatchObject({ on: false, toggle: false });
    expect(overridesOf(p).QUEUE_CONNECTION).toBe('sync');
    expect(applyChoices(p, { migrate: true }).steps.find((s) => s.id === 'migrate')!.on).toBe(false);
    // without migrations there is nothing to offer
    expect(ids(task({ migrations: [] }, { mainEnv: noDb }).steps)).not.toContain('migrate');
  });

  it('blocks when the database copy cannot be named', () => {
    const long = new Map([['DB_CONNECTION', 'mysql'], ['DB_DATABASE', 'x'.repeat(60)]]);
    const p = task({ migrations: MIGRATIONS, fingerprint: 'f1' }, { mainEnv: long });
    expect(p.blockers.join(' ')).toMatch(/copy cannot be named/);
    expect(p.blockers.join(' ')).not.toContain('xxxx');
    // the step is still there to be switched off
    expect(step(p, 'db-copy')).toMatchObject({ on: true, toggle: true });
  });

  it('warns about the live keys when the main .env passes values on, and names the blanked ones', () => {
    expect(task().warnings[0]).toBe(m.srv_launch_warning_live_keys_except({ keys: 'EXAMPLE_TOKEN' }));
    const none = laravel({ taskMode: undefined });
    expect(task({}, { resolved: resolved(none) }).warnings[0]).toBe(m.srv_launch_warning_live_keys());
  });

  it('does not warn about live keys when the main .env passes nothing on', () => {
    const live = [m.srv_launch_warning_live_keys(), m.srv_launch_warning_live_keys_except({ keys: 'SENTRY_DSN' })];
    const site = parseRecipe({ env: { PORT: '{port}' }, services: [{ id: 'site', run: ['bundle', 'exec', 'jekyll', 'serve', '--port', '{port}'], kind: 'web' }], taskMode: { blankEnv: ['SENTRY_DSN'] } });
    // No .env in the main checkout, an empty one, and one whose every value the task replaces, blanks or leaves empty.
    for (const mainEnv of [null, new Map<string, string>(), new Map([['PORT', '4000'], ['SENTRY_DSN', 'https://k@sentry.example/1'], ['EMPTY', '']])]) {
      const warnings = task({}, { resolved: resolved(site), mainEnv }).warnings;
      for (const text of live) expect(warnings).not.toContain(text);
    }
    // One value the task keeps is enough.
    expect(task({}, { resolved: resolved(site), mainEnv: new Map([['PORT', '4000'], ['MAILER_KEY', 'live']]) }).warnings).toContain(live[1]);
  });

  it('badges items the branch recipe changed', () => {
    const p = task({ migrations: MIGRATIONS, fingerprint: 'f1' }, { resolved: resolved(laravel(), ['composer', 'vite', 'env', 'taskMode', 'database'], 'repo'), mainEnv: mysqlEnv() });
    expect(p.steps.filter((s) => s.changedByTask).map((s) => s.id)).toEqual(['env', 'composer']);
    expect(p.services.filter((s) => s.changedByTask).map((s) => s.id)).toEqual(['vite']);
    expect(p.warnings).toContain("This task changes the recipe's taskMode settings.");
    expect(p.warnings).toContain("This task changes the recipe's database settings.");
    expect(p.warnings.join(' ')).not.toMatch(/env settings/);
    expect(p.warnings.join(' ')).not.toMatch(/address/);
    expect(p.recipeSource).toBe('repo');
    const plain = task();
    expect(plain.steps.some((s) => s.changedByTask) || plain.services.some((s) => s.changedByTask)).toBe(false);
  });

  it('shows a recipe step or service that has one of the plan\'s own ids under another id', () => {
    const recipe = laravel({
      steps: [{ id: 'deps', run: ['npm', 'ci'], when: 'always' }],
      services: [{ id: 'pull', run: ['npm', 'run', 'dev'], kind: 'web' }],
    });
    const p = task({}, { resolved: resolved(recipe, ['deps', 'pull']) });
    expect(ids(p.steps)).toEqual(['env', 'deps', 'recipe-deps']);
    expect(ids(p.services)).toEqual(['recipe-pull']);
    expect(step(p, 'deps')!.action.type).toBe('clone-deps');
    expect(step(p, 'recipe-deps')).toMatchObject({ changedByTask: true, action: { type: 'run', argv: ['npm', 'ci'] } });
    expect(service(p, 'recipe-pull')!.changedByTask).toBe(true);
  });

  it('writes the Plan tab: folder, numbered steps, services with their readiness, and the address', () => {
    const p = task({ migrations: MIGRATIONS, fingerprint: 'f1' }, { mainEnv: mysqlEnv() });
    expect(p.lines).toEqual([
      '# runs in /w',
      '1  write .env  (APP_URL=http://localhost:4412, DB_DATABASE=shop_tw1234567, EXAMPLE_TOKEN=, ORQESTRIA_ENVIRONMENT=task)',
      '2  cp -c vendor/ node_modules/  from the main repo',
      '3  copy the shared database → shop_tw1234567',
      `     + ${MIGRATIONS[0]}`,
      `     + ${MIGRATIONS[1]}`,
      '4  composer install --no-interaction',
      '5  npm ci',
      '6  php artisan migrate --no-interaction',
      '▶ php artisan serve --port=4412   ready: GET :4412/ answers',
      '▶ npm run dev -- --port 5212   ready: log matches ready in',
      '▶ php artisan queue:work',
      '→ open http://localhost:4412 in a new tab',
    ]);
  });

  it('leaves out of the Plan tab what will not run, and says where to look when the recipe has no address', () => {
    const shared = task();
    expect(shared.lines.join('\n')).not.toMatch(/queue:work|schedule:work/);
    const bare = laravel({ url: undefined });
    const p = task({}, { resolved: resolved(bare) });
    expect(p.url).toBeNull();
    expect(p.lines.at(-1)).toBe('→ open the address the app prints once it is ready');
  });
});

// --- Main mode -------------------------------------------------------------------------------

describe('isLocalDatabaseUrl', () => {
  it('tells a database on this machine from a remote one', () => {
    for (const url of ['postgres://user:pw@localhost:5432/app', 'postgresql://127.0.0.1/app', 'mysql://root@[::1]/shop', 'file:./dev.db', 'sqlite:///data.db']) expect(isLocalDatabaseUrl(url), url).toBe(true);
    for (const url of ['postgres://db.supabase.co/postgres', 'https://localhost:3000', 'redis://localhost:6379', 'just text']) expect(isLocalDatabaseUrl(url), url).toBe(false);
  });
});

describe('buildPlan, main mode', () => {
  it('main mode on another dirty branch: commit, stash and the branch switch offered off, pull when behind (Ruling 33)', () => {
    const p = main({ branchState: { branch: 'feature', dirty: ['a.ts'], behind: 2, hasUpstream: true }, pending: 1 });
    expect(p.steps.map((s) => [s.id, s.on])).toEqual([['commit', false], ['stash', false], ['checkout', false], ['pull', true], ['migrate', true]]);
    expect(p.blockers).toEqual([]);
    // Not switching runs the branch the checkout is on, and the Plan says so.
    expect(p.warnings).toEqual(['Runs feature, not main.']);
    expect(p.lines.slice(0, 2)).toEqual(['# runs in /r', '# runs feature, not main']);
    expect(p.steps.map((s) => s.toggle)).toEqual([true, true, true, true, true]);
    expect(step(p, 'checkout')!.action).toEqual({ type: 'git-checkout', branch: 'main' });
    expect(step(p, 'migrate')!.reason).toMatch(/1 pending migration/);
    expect(p).toMatchObject({ target: { kind: 'main' }, title: 'Shop', cwd: '/r', branch: 'feature', aheadOfMain: null, url: 'http://localhost:8000', ports: { app: 8000 } });
  });

  it('main mode blocks the checkout until commit or stash is chosen', () => {
    const p = main({ branchState: { branch: 'feature', dirty: ['a.ts'], behind: 0, hasUpstream: false } });
    const switching = { checkout: true };
    expect(applyChoices(p, switching).blockers).toEqual(['Choose commit or stash to switch branches']);
    expect(applyChoices(p, { ...switching, commit: true }).blockers).toEqual([]);
    expect(applyChoices(p, { ...switching, stash: true }).blockers).toEqual([]);
    // not switching (the default), nothing to save first
    expect(applyChoices(p, {}).blockers).toEqual([]);
    expect(applyChoices(p, { checkout: false }).blockers).toEqual([]);
    // asking twice does not repeat it
    expect(applyChoices(applyChoices(p, switching), switching).blockers).toEqual(['Choose commit or stash to switch branches']);
    // a clean branch never asks
    expect(applyChoices(main({ branchState: { branch: 'feature', dirty: [], behind: 0, hasUpstream: false } }), switching).blockers).toEqual([]);
  });

  it('says which branch runs while the switch is off, and drops it once the switch is ticked', () => {
    const p = main({ branchState: { branch: 'feature', dirty: [], behind: 0, hasUpstream: false } });
    expect(step(p, 'checkout')).toMatchObject({ on: false, toggle: true, action: { type: 'git-checkout', branch: 'main' } });
    expect(p.warnings).toEqual(['Runs feature, not main.']);
    const switched = applyChoices(p, { checkout: true });
    expect(switched.warnings).toEqual([]);
    expect(switched.lines.join('\n')).not.toMatch(/runs feature, not main/);
    expect(switched.lines[1]).toBe('1  git switch main');
    // Applied again, the note is neither lost nor repeated.
    const back = applyChoices(switched, { checkout: false });
    expect(back.warnings).toEqual(['Runs feature, not main.']);
    expect(applyChoices(back, {}).warnings).toEqual(['Runs feature, not main.']);
    expect(back.lines.filter((line) => line === '# runs feature, not main')).toHaveLength(1);
    // On the default branch there is nothing to say.
    expect(main().warnings).toEqual([]);
    // In the language of the request.
    expect(withRequestLocale('de', () => main({ branchState: { branch: 'feature', dirty: [], behind: 0, hasUpstream: false } })).warnings)
      .toEqual(['Läuft auf feature, nicht auf main.']);
  });

  it('main mode: a port another program holds blocks the start and names that program\'s folder', () => {
    const p = main({ portsFree: { app: false }, portHolders: { app: '/elsewhere/other-app' } });
    expect(p.alreadyServing).toBe(false);
    expect(p.blockers).toContain(m.srv_launch_blocker_port_held({ port: 8000, folder: '/elsewhere/other-app' }));
  });

  it('main mode already serving: alreadyServing true and no steps', () => {
    const p = main({ serving: true, portsFree: {}, unmerged: true, branchState: { branch: 'feature', dirty: ['a.ts'], behind: 2, hasUpstream: true } });
    expect(p).toMatchObject({ alreadyServing: true, steps: [], services: [], blockers: [], checks: [], url: 'http://localhost:8000' });
    expect(p.lines).toEqual(['# runs in /r', '# already serving at http://localhost:8000: nothing to start', '→ open http://localhost:8000 in a new tab']);
    expect(applyChoices(p, { checkout: true }).blockers).toEqual([]);
  });

  it('runs every service on in main mode, queue and scheduler included, with no env written', () => {
    const p = main();
    expect(p.services.map((s) => [s.id, s.on, s.toggle])).toEqual([['serve', true, true], ['vite', true, true], ['queue', true, true], ['scheduler', true, true]]);
    expect(ids(p.steps)).toEqual([]);
    expect(p.checks).toEqual([{ id: 'ports', label: 'Port 8000 free', ok: true }, { id: 'programs', label: 'The programs the project runs are installed', ok: true }]);
    expect(p.warnings).toEqual([]);
  });

  it('uses the recipe\'s main port for the app', () => {
    const p = main({}, { env: envRecord({ workItemId: null, mode: 'main', ports: { app: 51234 } }) });
    expect(p.ports.app).toBe(8000);
    expect(service(p, 'serve')!.argv).toContain('--port=8000');
  });

  it('blocks a taken port when nothing serves', () => {
    const p = main({ portsFree: { app: false } });
    expect(p.blockers).toEqual(['Port 8000 is in use.']);
    expect(p.checks[0]).toMatchObject({ id: 'ports', ok: false });
  });

  it('offers only a stash on a detached HEAD', () => {
    const p = main({ branchState: { branch: null, dirty: ['a.ts', 'b.ts'], behind: 0, hasUpstream: false } });
    expect(p.steps.map((s) => [s.id, s.on])).toEqual([['stash', false], ['checkout', false]]);
    expect(p.branch).toBeNull();
    expect(p.warnings).toEqual(['Runs a detached HEAD, not main.']);
    expect(applyChoices(p, { checkout: true }).blockers).toEqual(['Choose commit or stash to switch branches']);
    expect(applyChoices(p, { checkout: true, stash: true }).blockers).toEqual([]);
  });

  it('blocks while the checkout has unmerged paths', () => {
    const p = main({ unmerged: true });
    expect(p.blockers).toEqual(['Finish or abort the merge in your checkout first.']);
    expect(applyChoices(p, {}).blockers).toEqual(['Finish or abort the merge in your checkout first.']);
  });

  it('offers nothing to switch on the default branch, and a pull when it is behind', () => {
    expect(ids(main({ branchState: { branch: 'main', dirty: ['a.ts'], behind: 0, hasUpstream: true } }).steps)).toEqual([]);
    const behind = main({ branchState: { branch: 'main', dirty: ['a.ts'], behind: 1, hasUpstream: true } });
    expect(ids(behind.steps)).toEqual(['pull']);
    expect(step(behind, 'pull')).toMatchObject({ action: { type: 'git-pull' }, on: true, toggle: true });
    // behind without an upstream cannot happen, and is not offered
    expect(ids(main({ branchState: { branch: 'main', dirty: [], behind: 3, hasUpstream: false } }).steps)).toEqual([]);
  });

  it('offers an install by what Orqestria last installed here', () => {
    const noStamp = main({}, { env: envRecord({ workItemId: null, mode: 'main', ports: { app: 8000 }, installStamps: {} }) });
    expect(noStamp.steps.map((s) => [s.id, s.on, s.toggle])).toEqual([['composer', false, true], ['npm', false, true]]);
    expect(step(noStamp, 'composer')!.reason).toBe('No install recorded by Orqestria yet');

    const changed = main({}, { env: envRecord({ workItemId: null, mode: 'main', ports: { app: 8000 }, installStamps: { 'composer.lock': 'old', 'package-lock.json': 'n2' } }) });
    expect(changed.steps.map((s) => [s.id, s.on])).toEqual([['composer', true]]);
    expect(step(changed, 'composer')!.reason).toMatch(/changed since the last install here/);

    expect(ids(main().steps)).toEqual([]);
    expect(ids(main({ lockHashes: { 'composer.lock': { here: null, main: null }, 'package-lock.json': { here: 'n2', main: 'n2' } } }, { env: envRecord({ workItemId: null, mode: 'main', ports: { app: 8000 }, installStamps: {} }) }).steps)).toEqual(['npm']);
  });

  it('installs a dependency folder that is not there, whatever Orqestria last installed', () => {
    const fresh = main({ installed: { 'composer.lock': false, 'package-lock.json': false }, pending: null }, { env: envRecord({ workItemId: null, mode: 'main', ports: { app: 8000 }, installStamps: {} }) });
    expect(fresh.steps.map((s) => [s.id, s.on, s.toggle])).toEqual([['composer', true, true], ['npm', true, true], ['migrate', true, true]]);
    expect(step(fresh, 'composer')!.reason).toBe('vendor/ is not there yet: installed now');
    // the pending check cannot run before the install: a first setup migrates
    expect(step(fresh, 'migrate')!.reason).toBe('First setup: the migrations run after the install');
    // stamped as current, but the folder is gone
    expect(step(main({ installed: { 'composer.lock': false } }), 'composer')).toMatchObject({ on: true });
    // task mode: missing in the worktree and in the main checkout, so nothing to clone
    expect(step(task({ installed: { 'composer.lock': false } }, { env: envRecord({ installStamps: { 'composer.lock': 'h2' } }) }), 'composer')).toMatchObject({ on: true, reason: 'vendor/ is not there yet: installed now' });
  });

  it('creates a missing .env from the project template in main mode, never over one', () => {
    const p = main({ envTemplate: '.env.example', pending: null });
    expect(step(p, 'env-template')).toMatchObject({ on: true, toggle: true, label: 'Create .env from .env.example', action: { type: 'copy-file', from: '.env.example', to: '.env' } });
    expect(step(p, 'migrate')).toMatchObject({ on: true, reason: 'First setup: the migrations run after the install' });
    expect(step(main(), 'env-template')).toBeUndefined();
  });

  it('runs a missing:<path> step only when that path is not there', () => {
    const recipe = laravel({ steps: [{ id: 'app-key', run: ['php', 'artisan', 'key:generate', '--no-interaction'], when: 'missing:.env' }] });
    expect(step(main({ missingPaths: ['.env'] }, { resolved: resolved(recipe) }), 'app-key')).toMatchObject({ on: true, toggle: true, reason: '.env is not there yet' });
    expect(step(main({}, { resolved: resolved(recipe) }), 'app-key')).toBeUndefined();
    expect(step(task({ missingPaths: ['.env'] }, { resolved: resolved(recipe) }), 'app-key')).toMatchObject({ on: true });
    expect(step(task({}, { resolved: resolved(recipe) }), 'app-key')).toBeUndefined();
  });

  it('runs migrate only for pending migrations, and offers it off without a way to tell', () => {
    expect(ids(main({ pending: 0 }).steps)).toEqual([]);
    expect(step(main({ pending: 4 }), 'migrate')).toMatchObject({ on: true, toggle: true });
    expect(step(main({ pending: 4 }), 'migrate')!.reason).toMatch(/4 pending migrations/);
    expect(step(main({ pending: null }), 'migrate')).toMatchObject({ on: false, toggle: true, reason: 'The pending-migration check could not be run' });
    const noCheck = laravel({ database: { migrations: 'database/migrations' } });
    expect(step(main({ pending: null }, { resolved: resolved(noCheck) }), 'migrate')).toMatchObject({ on: false, toggle: true, reason: 'The recipe has no pending-migration check' });
  });

  it('offers migrate off when the branch changed the pending-migration check, whatever count it gave', () => {
    const changed = resolved(laravel(), ['database'], 'repo');
    for (const pending of [null, 0, 3]) {
      expect(step(main({ pending }, { resolved: changed }), 'migrate')).toMatchObject({ on: false, toggle: true, reason: 'This branch changed the pending-migration check' });
    }
    // a person who reads the Plan can still switch it on
    expect(applyChoices(main({ pending: null }, { resolved: changed }), { migrate: true }).steps.find((s) => s.id === 'migrate')!.on).toBe(true);
    // a branch that changed something else leaves the check alone
    expect(step(main({ pending: 2 }, { resolved: resolved(laravel(), ['serve'], 'repo') }), 'migrate')).toMatchObject({ on: true });
  });

  it('warns when a branch changes the address that opens, naming where it goes', () => {
    const away = laravel({ url: 'https://example.test/login' });
    expect(task({}, { resolved: resolved(away, ['url'], 'repo') }).warnings).toContain('This task changes the address that opens: https://example.test/login.');
    const none = laravel({ url: undefined });
    expect(task({}, { resolved: resolved(none, ['url'], 'repo') }).warnings).toContain('This task removes the address from the recipe: the address the app prints opens instead.');
    expect(main({}, { resolved: resolved(away, ['url'], 'repo') }).warnings).toEqual(['This branch changes the address that opens: https://example.test/login.']);
    expect(main({}, { resolved: resolved(none, ['url'], 'repo') }).warnings).toEqual(['This branch removes the address from the recipe: the address the app prints opens instead.']);
  });

  it('badges recipe items a branch changed, and warns about its database settings', () => {
    const p = main({}, { resolved: resolved(laravel(), ['serve', 'database', 'taskMode'], 'repo') });
    expect(p.services.filter((s) => s.changedByTask).map((s) => s.id)).toEqual(['serve']);
    expect(p.warnings).toEqual(["This branch changes the recipe's database settings."]);
  });

  it('writes the Plan tab for the git steps', () => {
    const env = envRecord({ workItemId: null, mode: 'main', ports: { app: 8000, vite: 5173 }, installStamps: { 'composer.lock': 'h2', 'package-lock.json': 'n2' } });
    const p = main({ branchState: { branch: 'feature', dirty: ['a.ts'], behind: 2, hasUpstream: true }, pending: 1, portsFree: { app: true, vite: true } }, { env });
    expect(applyChoices(p, { stash: true, checkout: true }).lines).toEqual([
      '# runs in /r',
      '1  git stash push --include-untracked',
      '2  git switch main',
      '3  git pull --ff-only',
      '4  php artisan migrate --no-interaction',
      '▶ php artisan serve --port=8000   ready: GET :8000/ answers',
      '▶ npm run dev -- --port 5173   ready: log matches ready in',
      '▶ php artisan queue:work',
      '▶ php artisan schedule:work',
      '→ open http://localhost:8000 in a new tab',
    ]);
  });
});

// --- applyChoices ----------------------------------------------------------------------------

describe('the language of the plan', () => {
  it('calls the Preview phase by its name in each language (glossary)', () => {
    const linked: Partial<PlanFacts> = { deps: { vendor: 'missing', node_modules: 'symlink' } };
    const hu = withRequestLocale('hu', () => task(linked)).blockers.join(' ');
    const de = withRequestLocale('de', () => task(linked)).blockers.join(' ');
    expect(hu).toMatch(/az Előnézet fázis linkeli/);
    expect(hu).toMatch(/amíg az előnézet befejeződik/);
    expect(de).toMatch(/die Vorschau-Phase verlinkt ihn/);
    expect(de).toMatch(/bis die Vorschau fertig ist/);
    expect(`${hu} ${de}`).not.toMatch(/preview/i);
  });

  it('words the plan in the language of the request, and runs the same steps and services in every language', () => {
    const facts = { migrations: MIGRATIONS, fingerprint: 'f1' };
    const en = task(facts);
    const de = withRequestLocale('de', () => task(facts));
    const hu = withRequestLocale('hu', () => task(facts));
    expect(de.checks.find((c) => c.id === 'ports')!.label).toBe('Ports 4412 / 5212 frei');
    expect(step(de, 'deps')!.reason).toMatch(/^Hier nicht vorhanden: vendor\/ und node_modules\/ – /);
    expect(step(hu, 'deps')!.reason).toMatch(/^Itt hiányzik: vendor\/ és node_modules\//);
    expect(step(de, 'db-copy')!.reason).toMatch(/^2 neue Migrationen → /);
    expect(step(hu, 'db-copy')!.reason).toMatch(/^2 új migráció → /);
    expect(de.lines[0]).toBe('# läuft in /w');
    expect(hu.lines.at(-1)).toBe('→ http://localhost:4412 megnyitása új lapon');
    expect(hu.lines).toContain('▶ php artisan serve --port=4412   kész, ha: GET :4412/ válaszol');
    // Commands, .env keys and values stay as they are.
    expect(de.lines.filter((line) => line.startsWith('▶ '))).toEqual([
      '▶ php artisan serve --port=4412   bereit: GET :4412/ antwortet',
      '▶ npm run dev -- --port 5212   bereit: Log passt zu ready in',
      '▶ php artisan queue:work',
    ]);
    for (const plan of [de, hu]) {
      expect(plan.steps.map((s) => [s.id, s.on, s.action])).toEqual(en.steps.map((s) => [s.id, s.on, s.action]));
      expect(plan.services.map((s) => [s.id, s.on, s.argv])).toEqual(en.services.map((s) => [s.id, s.on, s.argv]));
    }
  });
});

describe('applyChoices', () => {
  it('ignores items that are not toggleable', () => {
    const p = task({ migrations: [] });
    const out = applyChoices(p, { env: false, deps: false, queue: true });
    expect(step(out, 'env')!.on).toBe(true);
    expect(step(out, 'deps')!.on).toBe(true);
    expect(service(out, 'queue')!.on).toBe(false);
    expect(out.steps).toEqual(p.steps);
    expect(out.services).toEqual(p.services);
  });

  it('switches the items that can be switched, rebuilds the text, and leaves the plan it was given alone', () => {
    const p = task();
    const before = JSON.stringify(p);
    const out = applyChoices(p, { npm: false, scheduler: true, vite: false });
    expect(step(out, 'npm')!.on).toBe(false);
    expect(service(out, 'scheduler')!.on).toBe(true);
    expect(service(out, 'vite')!.on).toBe(false);
    expect(step(out, 'composer')!.on).toBe(true);
    expect(out.lines.join('\n')).not.toMatch(/npm ci|npm run dev/);
    expect(out.lines.join('\n')).toMatch(/schedule:work/);
    expect(JSON.stringify(p)).toBe(before);
  });
});

// --- gatherFacts -----------------------------------------------------------------------------

describe('gatherFacts', () => {
  let dir: string;
  let repo: string;
  let worktree: string;
  const open: Server[] = [];

  const identity = ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false'];

  async function commitAll(cwd: string, message: string): Promise<void> {
    await git(cwd, ['add', '--all']);
    await git(cwd, [...identity, 'commit', '-q', '-m', message]);
  }

  /** Something listening on a port, until the test ends. */
  async function listen(port = 0): Promise<number> {
    const server = createServer();
    open.push(server);
    await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
    return (server.address() as { port: number }).port;
  }

  beforeEach(async () => {
    dir = scratchDir();
    repo = await makeRepo(dir);
    writeFileSync(join(repo, '.gitignore'), '.env\nvendor/\nnode_modules\n');
    writeFileSync(join(repo, 'composer.lock'), '{"v":1}\n');
    writeFileSync(join(repo, 'package-lock.json'), '{"v":1}\n');
    writeFileSync(join(repo, '.env'), 'DB_CONNECTION=sqlite\nEXAMPLE_TOKEN=secret\n');
    mkdirSync(join(repo, 'vendor'));
    mkdirSync(join(repo, 'node_modules', 'left-pad'), { recursive: true });
    await commitAll(repo, 'project files');
    worktree = join(dir, 'wt');
    await git(repo, ['worktree', 'add', '-q', '-b', 'task-branch', worktree]);
  });

  afterEach(async () => {
    await Promise.all(open.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
    cleanup(dir);
  });

  function input(parts: Parts & { recipe?: Recipe } = {}): Omit<PlanInput, 'facts'> {
    const { recipe, ...rest } = parts;
    return {
      project: { ...project, repoPath: repo }, target: { kind: 'task', workItemId: WORK_ITEM }, cwd: worktree, branch: 'task-branch', workItemTitle: 'T',
      env: envRecord({ ports: {} }), resolved: resolved(recipe ?? laravel()), mainEnv: sqliteEnv(), launchDir: join(dir, 'launch'), ...rest,
    };
  }

  /** What is in the worktree folder, the main folder and `git status`, to compare before and after. */
  async function footprint(): Promise<string> {
    const names = (path: string): string[] => readdirSync(path).sort();
    const status = (await git(worktree, ['status', '--porcelain=v1', '--untracked-files=all'])).stdout;
    return JSON.stringify([names(worktree), names(repo), names(dir), status]);
  }

  it('reads the facts of a task and writes nothing', async () => {
    mkdirSync(join(worktree, 'database/migrations'), { recursive: true });
    writeFileSync(join(worktree, 'database/migrations/2026_10_18_a.php'), '<?php // a\n');
    writeFileSync(join(worktree, 'composer.lock'), '{"v":2}\n');
    await commitAll(worktree, 'task work');
    writeFileSync(join(worktree, 'notes.txt'), 'uncommitted\n');
    symlinkSync(join(repo, 'node_modules'), join(worktree, 'node_modules'));
    const taken = await listen();
    const free = await freePort();
    const before = await footprint();

    const got = await gatherFacts(input({ env: envRecord({ ports: { app: free, vite: taken } }) }));

    expect(got).toMatchObject({
      aheadOfMain: 1,
      portsFree: { app: true, vite: false },
      envIgnored: true,
      deps: { vendor: 'missing', node_modules: 'symlink' },
      migrations: ['database/migrations/2026_10_18_a.php'],
      branchState: null,
      pending: null,
      serving: false,
      unmerged: false,
      worktreeDirty: ['notes.txt'],
    });
    expect(got.lockHashes['composer.lock']!.here).not.toBe(got.lockHashes['composer.lock']!.main);
    expect(got.lockHashes['package-lock.json']!.here).toBe(got.lockHashes['package-lock.json']!.main);
    expect(got.lockHashes['package-lock.json']!.here).toMatch(/^[0-9a-f]{64}$/);
    expect(got.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(await footprint()).toBe(before);
  });

  it('lists a dependency folder only when the worktree or the main checkout has it', async () => {
    mkdirSync(join(worktree, 'vendor'));
    const got = await gatherFacts(input());
    expect(got.deps).toEqual({ vendor: 'present', node_modules: 'missing' });
    // the main checkout has neither: nothing to clone, so nothing to plan
    rmSync(join(repo, 'vendor'), { recursive: true });
    rmSync(join(repo, 'node_modules'), { recursive: true });
    expect((await gatherFacts(input())).deps).toEqual({ vendor: 'present' });
  });

  it('reports a .env that git does not ignore, and no migrations without a database block', async () => {
    writeFileSync(join(worktree, '.gitignore'), 'vendor/\n');
    const got = await gatherFacts(input({ recipe: laravel({ database: undefined }) }));
    expect(got.envIgnored).toBe(false);
    expect(got.migrations).toEqual([]);
    expect(got.fingerprint).toBeNull();
  });

  it('has no commit count when the default branch does not exist', async () => {
    const got = await gatherFacts(input({ project: { ...project, repoPath: repo, defaultBranch: 'nope' }, recipe: laravel({ database: undefined }) }));
    expect(got.aheadOfMain).toBeNull();
  });

  it('reads what a fresh checkout lacks: dependency folders, .env with its template, missing: paths', async () => {
    const recipe = laravel({ mainPort: undefined, database: undefined, steps: [
      { id: 'composer', run: ['composer', 'install'], when: 'changed:composer.lock' },
      { id: 'npm', run: ['npm', 'ci'], when: 'changed:package-lock.json' },
      { id: 'app-key', run: ['php', 'artisan', 'key:generate'], when: 'missing:.env' },
      { id: 'sqlite', run: ['touch', 'database/database.sqlite'], when: 'missing:database/database.sqlite' },
    ] });
    const parts: Parts = { target: { kind: 'main' }, cwd: repo, branch: 'main', env: envRecord({ workItemId: null, mode: 'main', cwd: repo, ports: { app: await freePort() } }) };
    rmSync(join(repo, 'vendor'), { recursive: true });
    rmSync(join(repo, '.env'));
    writeFileSync(join(repo, '.env.example'), 'APP_KEY=\n');
    const fresh = await gatherFacts(input({ ...parts, recipe }));
    expect(fresh).toMatchObject({ installed: { 'composer.lock': false, 'package-lock.json': true }, envTemplate: '.env.example', missingPaths: ['.env', 'database/database.sqlite'] });
    // task mode: what the main checkout has is cloned or written, so only a path missing in both counts
    const task = await gatherFacts(input({ recipe }));
    expect(task).toMatchObject({ installed: { 'composer.lock': false, 'package-lock.json': true }, envTemplate: '.env.example', missingPaths: ['.env', 'database/database.sqlite'] });
    writeFileSync(join(repo, '.env'), 'APP_KEY=base64:x\n');
    expect(await gatherFacts(input({ ...parts, recipe }))).toMatchObject({ envTemplate: null, missingPaths: ['database/database.sqlite'] });
    // A packages folder with nothing but tool caches (Orqestria Finance, 2026-12-15) holds no packages: the install runs.
    rmSync(join(repo, 'node_modules'), { recursive: true });
    mkdirSync(join(repo, 'node_modules', '.vitest-cache'), { recursive: true });
    expect(await gatherFacts(input({ ...parts, recipe }))).toMatchObject({ installed: { 'package-lock.json': false } });
  });

  it('takes a first task’s .env template from the task folder, and checks the database addresses in it', async () => {
    const recipe = laravel({ database: undefined });
    rmSync(join(repo, '.env'));
    writeFileSync(join(worktree, '.env.example'), 'DATABASE_URL=postgres://u:p@localhost/app\n');
    const facts = await gatherFacts(input({ recipe }));
    expect(facts).toMatchObject({ envTemplate: '.env.example', dbUrls: ['DATABASE_URL'] });
  });

  it('knows the task folder has its own .env when the main checkout has none, and checks its database addresses', async () => {
    const recipe = laravel({ database: undefined });
    rmSync(join(repo, '.env'));
    writeFileSync(join(worktree, '.env'), 'DATABASE_URL=postgres://u:p@localhost/app\n');
    const facts = await gatherFacts(input({ recipe }));
    expect(facts).toMatchObject({ envOwn: true, envTemplate: null, dbUrls: ['DATABASE_URL'] });
  });

  /** A web server run from `dir`, as a person's own `php artisan serve` or `npm run dev` would be. */
  async function serveFrom(dir: string): Promise<{ port: number; child: ChildProcess }> {
    const port = await freePort();
    const child = spawn(process.execPath, ['-e', `require('http').createServer((q, s) => s.end('ok')).listen(${port}, '127.0.0.1', () => console.log('up'))`], { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise<void>((done) => child.stdout!.once('data', () => done()));
    return { port, child };
  }
  const stopServer = (child: ChildProcess) => new Promise<void>((done) => { child.once('exit', () => done()); child.kill(); });

  it('reads main mode: the checkout, a server already answering, and no port check then', async () => {
    const { port, child } = await serveFrom(repo);
    writeFileSync(join(repo, 'dirty.txt'), 'x\n');
    const parts: Parts = { target: { kind: 'main' }, cwd: repo, branch: 'main', env: envRecord({ workItemId: null, mode: 'main', cwd: repo, ports: { app: port } }) };
    const recipe = laravel({ mainPort: undefined, database: { migrations: 'database/migrations' } });
    try {
      const serving = await gatherFacts(input({ ...parts, recipe }));
      expect(serving).toMatchObject({ serving: true, pending: null, aheadOfMain: null, migrations: [], unmerged: false });
      // the port is busy because the app is on it: no port check to report
      expect(serving.portsFree).toEqual({});
      expect(serving.branchState).toEqual({ branch: 'main', dirty: ['dirty.txt'], behind: 0, hasUpstream: false });
      expect(serving.worktreeDirty).toEqual(['dirty.txt']);
      expect(Object.keys(serving.lockHashes).sort()).toEqual(['composer.lock', 'package-lock.json']);
    } finally {
      await stopServer(child);
    }
    const idle = await gatherFacts(input({ ...parts, recipe }));
    expect(idle).toMatchObject({ serving: false, portsFree: { app: true } });
  });

  it('main mode: a server another folder runs on the port is not this project, the port is taken by it', async () => {
    const other = scratchDir();
    const { port, child } = await serveFrom(other);
    const parts: Parts = { target: { kind: 'main' }, cwd: repo, branch: 'main', env: envRecord({ workItemId: null, mode: 'main', cwd: repo, ports: { app: port } }) };
    try {
      const got = await gatherFacts(input({ ...parts, recipe: laravel({ mainPort: undefined, database: undefined }) }));
      expect(got).toMatchObject({ serving: false, portsFree: { app: false }, portHolders: { app: realpathSync(other) } });
    } finally {
      await stopServer(child);
      cleanup(other);
    }
  });

  it('counts the pending migrations with the recipe\'s check, and says null when it cannot run', async () => {
    const free = await freePort();
    const parts: Parts = { target: { kind: 'main' }, cwd: repo, branch: 'main', env: envRecord({ workItemId: null, mode: 'main', cwd: repo, ports: { app: free } }) };
    const check = (run: string[]) => laravel({ mainPort: undefined, database: { migrations: 'database/migrations', pendingCheck: { run, pattern: '^Pending' } } });
    const counted = await gatherFacts(input({ ...parts, recipe: check([process.execPath, '-e', 'console.log("Pending a\\nRan b\\nPending c")']) }));
    expect(counted.pending).toBe(2);
    const failed = await gatherFacts(input({ ...parts, recipe: check([process.execPath, '-e', 'process.exit(3)']) }));
    expect(failed.pending).toBeNull();
    const none = await gatherFacts(input({ ...parts, recipe: laravel({ mainPort: undefined, database: { migrations: 'database/migrations' } }) }));
    expect(none.pending).toBeNull();
  });

  it('does not run a pending-migration check that the branch changed', async () => {
    const free = await freePort();
    const marker = join(dir, 'check-ran');
    const script = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); console.log("Pending a")`;
    const recipe = laravel({ mainPort: undefined, database: { migrations: 'database/migrations', pendingCheck: { run: [process.execPath, '-e', script], pattern: '^Pending' } } });
    const parts: Parts = { target: { kind: 'main' }, cwd: repo, branch: 'main', env: envRecord({ workItemId: null, mode: 'main', cwd: repo, ports: { app: free } }) };

    const changed = await gatherFacts(input({ ...parts, recipe, resolved: resolved(recipe, ['database'], 'repo') }));
    expect(changed.pending).toBeNull();
    expect(existsSync(marker)).toBe(false);

    // a check the default branch has too is run, as before
    const same = await gatherFacts(input({ ...parts, recipe, resolved: resolved(recipe, ['serve'], 'repo') }));
    expect(same.pending).toBe(1);
    expect(existsSync(marker)).toBe(true);
  });

  it('notices unmerged paths in the checkout', async () => {
    await git(repo, ['checkout', '-q', '-b', 'other']);
    writeFileSync(join(repo, 'README.md'), 'other\n');
    await commitAll(repo, 'other');
    await git(repo, ['checkout', '-q', 'main']);
    writeFileSync(join(repo, 'README.md'), 'main\n');
    await commitAll(repo, 'main');
    const merged = await git(repo, [...identity, 'merge', 'other'], { allowFailure: true });
    expect(merged.exitCode).not.toBe(0);
    const free = await freePort();
    const recipe = laravel({ mainPort: undefined, database: { migrations: 'database/migrations' } });
    const got = await gatherFacts(input({ target: { kind: 'main' }, cwd: repo, branch: 'main', recipe, env: envRecord({ workItemId: null, mode: 'main', cwd: repo, ports: { app: free } }) }));
    expect(got.unmerged).toBe(true);
    expect(got.branchState!.dirty).toContain('README.md');
  });
});
