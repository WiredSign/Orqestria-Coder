/**
 * The plan for "Open project" (spec "Task mode", "Main mode", "The modal: two panels"): what the
 * person sees before anything runs. It lists the automatic checks, the steps (some with a toggle),
 * the services, the warnings and the blockers, for a finished task's worktree (task mode) and for
 * the person's own checkout (main mode), plus the text of the Plan tab.
 *
 * - `gatherFacts` collects what the plan needs from the machine and writes nothing: git, files, the
 *   free-port probe, a request to the app's port. `buildPlan` is pure: the same input gives the same
 *   plan. `applyChoices` switches the items that may be switched and rebuilds the text and blockers.
 * - No value read from the main `.env` is put into the plan, except what the plan has to say about the
 *   database: the name (or SQLite path) it points the task at. The password and every other key stay
 *   out. Keys the recipe blanks are listed as `KEY=` with nothing after.
 * - The ids `env`, `deps`, `db-copy`, `commit`, `stash`, `checkout` and `pull` are the plan's own. A
 *   recipe step or service that has one of them is shown as `recipe-<id>`, so no two items share an id.
 *   The `changedByTask` badge still goes by the recipe's id.
 * - Safety defaults: the task's `.env` and dependency clones cannot be switched off. A task that brings
 *   migrations gets its own database copy, and its migrations never run on the shared database: the
 *   person can switch the copy off (`PlanInput.choices['db-copy']`), and the plan is then the
 *   shared-database plan with the migrate step off and locked (Ruling 32). The migrate step cannot be
 *   switched on either when there is no database to copy. Without a copy the queue is always
 *   `QUEUE_CONNECTION=sync` and no worker starts.
 * - Main mode never switches the person's branch unless they tick it: the switch to the default
 *   branch is offered off, and while it is off the Plan says which branch runs (Ruling 33).
 * - A recipe's pending-migration check that the branch wrote or changed is never run to build the plan.
 * - Every text a person reads (labels, reasons, warnings, blockers, the words of the Plan tab) comes
 *   from the `srv-launch` catalog, in the language of the request that builds the plan. Commands,
 *   paths, `.env` keys and values stay as they are.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, relative, isAbsolute } from 'node:path';
import { getLocale, m } from '@orqestria/i18n';
import { destructiveDatabaseCommand } from '../testCommand.ts';
import { git } from '../git.ts';
import { answers } from '../preview.ts';
import type { Project } from '../projects.ts';
import { holdsPackages } from './workspace.ts';
import { copyEnvOverrides, copyKey, copyName, migrationFingerprint, migrationsAdded, readDbConfig, sharedEnvOverrides, sqliteCopyAbsent } from './database.ts';
import type { DbConfig } from './database.ts';
import { branchState, pendingMigrations } from './gitSteps.ts';
import type { ProviderProbeRunner } from '../execution/providerProbe.ts';
import { programAccess, projectEnvironment } from './programs.ts';
import type { BranchState } from './gitSteps.ts';
import { expandRecipe, migratesSchema } from './recipe.ts';
import { describeMissing, missingPrograms, programsOf, type MissingProgram } from './tools.ts';
import type { InstalledPrograms } from './installedPrograms.ts';
import { entryOf } from '../environment/catalog.ts';
import { toolNeeds, type Resolution } from '../environment/resolver.ts';
import type { ReadyCheck, Recipe, RecipeDevice, RecipeService, RecipeSource, RecipeStep, ResolvedRecipe } from './recipe.ts';
import type { EnvRecord } from './store.ts';
import { LaunchError, dependencyState, envTemplateOf, fileHash, isIgnored, resolveDotenv, snapshot, taskEnvSource } from './workspace.ts';

export type LaunchTargetRef = { kind: 'task'; workItemId: string } | { kind: 'main' };

export interface PlanCheck { id: string; label: string; ok: boolean; detail?: string }

export type StepAction =
  /** `hidden`: keys whose values the Plan tab does not show (a test sign-in's). */
  | { type: 'write-env'; overrides: Record<string, string>; hidden?: string[] }
  | { type: 'copy-env-files'; files: string[] }
  /** Copies a file of the folder to a path that is not there (the `.env` from its template); never over one. */
  | { type: 'copy-file'; from: string; to: string }
  | { type: 'clone-deps'; dirs: string[] }
  | { type: 'copy-db'; recreate: boolean; initialize?: boolean }
  | { type: 'git-commit' }
  | { type: 'git-stash' }
  | { type: 'git-checkout'; branch: string }
  | { type: 'git-pull' }
  | { type: 'run'; argv: string[] };

export interface PlanStep { id: string; label: string; reason: string; on: boolean; toggle: boolean; changedByTask: boolean; action: StepAction }

export interface PlanService {
  id: string;
  label: string;
  argv: string[];
  kind: 'web' | 'app' | 'queue' | 'scheduler' | 'other';
  on: boolean;
  toggle: boolean;
  reason: string | null;
  changedByTask: boolean;
  ready: ReadyCheck | undefined;
  /** A phone service: Orqestria runs a virtual phone and the app on it (launch/androidDevice.ts); `argv` is empty. */
  device?: RecipeDevice;
}

export interface LaunchPlan {
  target: LaunchTargetRef;
  title: string;
  cwd: string;
  branch: string | null;
  aheadOfMain: number | null;
  ports: Record<string, number>;
  url: string | null;
  recipeSource: RecipeSource;
  database: { mode: 'shared' | 'copy' | 'none'; migrations: string[]; copyName: string | null; recreate: boolean; initialize?: boolean };
  checks: PlanCheck[];
  steps: PlanStep[];
  services: PlanService[];
  lines: string[];
  warnings: string[];
  blockers: string[];
  alreadyServing: boolean;
  /** The programs the recipe runs that are not on PATH, and the tool Orqestria installs each with (null: the person installs it). */
  missingPrograms: MissingProgram[];
  /**
   * SHA-256 (hex) of what will run: the url, every step's id, switch and action, every service's
   * id, switch and command. Set by `LaunchService.plan()`, not by `buildPlan`, so `start` can
   * refuse a plan that changed since the person saw it.
   */
  digest?: string;
}

export interface PlanInput {
  project: Project;
  target: LaunchTargetRef;
  /**
   * Task mode for the Preview phase's try-out (tryout.ts): a database copy whenever there is a
   * database to copy, never the shared one, and only the app's own services (no queue worker, no
   * scheduler), since nobody looks at the plan before it runs.
   */
  tryout?: boolean;
  /** The folder the plan runs in: the task's worktree, or the project's own checkout. */
  cwd: string;
  branch: string | null;
  workItemTitle: string;
  env: EnvRecord;
  resolved: ResolvedRecipe;
  /** The main checkout's `.env`, parsed; null when it has none. Only its keys and the database it names are used. */
  mainEnv: Map<string, string> | null;
  /** The task's launch folder, `<home>/launch/<projectId>/<workItemId>`: where a SQLite copy lives. */
  launchDir: string;
  /** Where a SQLite copy lives instead, when it is to go with the folder of one check (service.ts `prepare`). */
  dbDir?: string;
  /** How the recipe's `environment` needs resolve now (environment/resolver.ts); absent without needs. */
  environment?: Resolution;
  /**
   * The person's choices so far. `buildPlan` reads only `db-copy` from them: with the copy off, the
   * plan is the shared-database plan. The rest of the choices go through `applyChoices`.
   */
  choices?: Record<string, boolean>;
  /**
   * Task mode: the settings of a test sign-in for this start (roadmap/login.ts `beforeStart`), written last into the
   * folder's `.env` and the services' environment, never over a value the launch sets itself, and shown without values.
   */
  signIn?: Record<string, string>;
  facts: PlanFacts;
}

export interface PlanFacts {
  /** Task mode: commits the branch has on top of the default branch. */
  aheadOfMain: number | null;
  /** By port name; a name with no entry counts as free. Main mode leaves it empty when something already serves. */
  portsFree: Record<string, boolean>;
  /** Whether git ignores `.env` in the folder the plan runs in. */
  envIgnored: boolean;
  /** `vendor` and `node_modules` in the task's worktree. A folder is listed only if the worktree or the main checkout has it. */
  deps: Record<string, 'missing' | 'present' | 'symlink'>;
  /** The hash of each lockfile the recipe's `changed:` steps name, in the folder the plan runs in and in the main checkout. */
  lockHashes: Record<string, { here: string | null; main: string | null }>;
  /** Task mode: the migration files the branch added or changed. */
  migrations: string[];
  fingerprint: string | null;
  /** Main mode: where the person's checkout stands. */
  branchState: BranchState | null;
  /** Main mode: pending migrations, from the recipe's check; null when there is no check or it did not run. */
  pending: number | null;
  /** Main mode: this project already answers on the app port (a program run from another folder does not count). */
  serving: boolean;
  /** By port name: the folder of the program that holds a taken port, when it could be read. */
  portHolders?: Record<string, string>;
  /** The folder has unmerged paths (a merge, rebase or cherry-pick in progress). */
  unmerged: boolean;
  /** Paths with changes in the folder the plan runs in. */
  worktreeDirty: string[];
  /** Task mode: the other env files (ENV_FILES) the main checkout has and git ignores in the worktree. */
  envFiles: string[];
  /** The folder is a Laravel app (`artisan`), which cannot boot without a `.env`. */
  laravel: boolean;
  /** Task mode: the recipe's address is on a port the plan does not hold, and something answers there already. */
  urlAnswers: boolean;
  /** Task mode: env keys (main `.env` and ENV_FILES) whose value is a local database's address (DATABASE_URL, DB_URL), which a copy cannot replace. */
  dbUrls: string[];
  /** The programs the recipe's steps, services and pending check start that no PATH folder holds. */
  missingPrograms: string[];
  /** Programs several installed apps carry, with each copy, for the person to pick one. */
  programChoices?: Record<string, string[]>;
  /**
   * By lockfile of a `changed:` step: whether the dependency folder its install fills is there (task
   * mode: in the worktree or in the main checkout, which is cloned). A lockfile whose folder is not
   * known has no entry.
   */
  installed: Record<string, boolean>;
  /** Main mode: the template a missing `.env` is made from (`.env.example`); null when `.env` is there or there is none. */
  envTemplate: string | null;
  /** Task mode: the main checkout has no `.env` nor template, and the task folder's own `.env` is the source. */
  envOwn?: boolean;
  /** The paths the recipe's `missing:` steps name that are not there (task mode: in the worktree nor in the main checkout). */
  missingPaths: string[];
  /** Host-checked SQLite absence, including sidecars and symlink ancestors. */
  sqliteCopyAbsent?: boolean;
}

// ---------------------------------------------------------------------------------------------
// Shared pieces

const DEP_DIRS = ['vendor', 'node_modules'] as const;
/** Env files besides `.env` that apps read (Next.js, Vite): copied into a task's worktree as they are. */
export const ENV_FILES = ['.env.local', '.env.development', '.env.development.local'] as const;

/** A database's address on this machine: a SQLite file, or a server at localhost. */
export function isLocalDatabaseUrl(value: string): boolean {
  const match = /^(postgres(?:ql)?|mysql|mariadb|mongodb|sqlserver|sqlite|file):(.*)$/i.exec(value.trim());
  if (!match) return false;
  const scheme = match[1]!.toLowerCase();
  if (scheme === 'sqlite' || scheme === 'file') return true;
  try {
    const host = new URL(value.trim()).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0' || host === '';
  } catch {
    return false;
  }
}

/**
 * A Laravel try-out acts on nothing real: mail goes to the log, jobs are dropped, and cache and
 * sessions stay in the try-out (the person's Redis or mail server is never used from a copy).
 */
const LARAVEL_TRYOUT_ENV: Record<string, string> = {
  MAIL_MAILER: 'log',
  QUEUE_CONNECTION: 'null',
  CACHE_STORE: 'array',
  CACHE_DRIVER: 'array',
  SESSION_DRIVER: 'file',
  BROADCAST_CONNECTION: 'log',
  BROADCAST_DRIVER: 'log',
};
/** The plan's own step ids (see the header). */
const OWN_IDS = new Set(['env', 'env-template', 'deps', 'db-copy', 'commit', 'stash', 'checkout', 'pull']);
const UNMERGED_CODES = new Set(['UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD']);

const QUEUE_KEY = 'QUEUE_CONNECTION';

/** A list of names as the reader's language joins them: "vendor/ and node_modules/". */
const joined = (items: string[]): string => new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(items);

/** A key can be any name, even `__proto__`; fromEntries defines it as a plain property where an assignment would not. */
const record = <T>(entries: Iterable<[string, T]>): Record<string, T> => Object.fromEntries(entries);

/** The ports of the target: its record, and for main mode the app port the recipe says the person's own setup uses. */
function portsOf(input: Pick<PlanInput, 'target' | 'env' | 'resolved'>): Record<string, number> {
  const ports = { ...input.env.ports };
  const mainPort = input.resolved.recipe.mainPort;
  if (input.target.kind === 'main' && mainPort !== undefined) ports.app = mainPort;
  return ports;
}

/**
 * The input with the ports filled in every text of its recipe (`expandRecipe`), done once where the
 * plan and its facts take the recipe: no command, address, setting or check reaches a process or a
 * probe with a `{port}` in it.
 */
function withPorts<T extends Pick<PlanInput, 'target' | 'env' | 'resolved'>>(input: T): T {
  return { ...input, resolved: { ...input.resolved, recipe: expandRecipe(input.resolved.recipe, portsOf(input)) } };
}

/** A command as one line, with quotes only around what needs them. */
export function shown(argv: string[]): string {
  return argv.map((arg) => (/^[\w@%+=:,./~-]+$/.test(arg) ? arg : JSON.stringify(arg))).join(' ');
}

const lockOf = (step: RecipeStep): string | null => (step.when?.startsWith('changed:') ? step.when.slice('changed:'.length) : null);
const missingOf = (step: RecipeStep): string | null => (step.when?.startsWith('missing:') ? step.when.slice('missing:'.length) : null);

/**
 * The dependency folder a lockfile's install fills, next to the lockfile (`web/package-lock.json`
 * fills `web/node_modules`); null for a lockfile whose install puts its packages elsewhere.
 */
function installDirOf(lock: string): string | null {
  const slash = lock.lastIndexOf('/');
  const name = lock.slice(slash + 1);
  const dir = Object.hasOwn(INSTALL_DIR_OF_LOCK, name) ? INSTALL_DIR_OF_LOCK[name] : undefined;
  return dir === undefined ? null : `${lock.slice(0, slash + 1)}${dir}`;
}

/**
 * The rule every mode shares for `changed:` and `missing:` steps: a dependency folder that is not
 * there is installed, and a `missing:` path that is not there is made; `none` for a `missing:`
 * step whose path is there. Null when neither says, and the mode's own rule decides.
 */
function freshCheckoutRule(step: RecipeStep, facts: PlanFacts): { on: boolean; toggle: boolean; reason: string } | 'none' | null {
  const lock = lockOf(step);
  if (lock !== null && facts.installed[lock] === false) return { on: true, toggle: true, reason: m.srv_launch_reason_install_missing({ dir: `${installDirOf(lock) ?? ''}/` }) };
  const path = missingOf(step);
  if (path !== null) return facts.missingPaths.includes(path) ? { on: true, toggle: true, reason: m.srv_launch_reason_path_missing({ path }) } : 'none';
  return null;
}

function labelOf(item: { label?: string | undefined; device?: RecipeDevice | undefined }, argv: string[]): string {
  return item.label ?? item.device?.id ?? shown(argv).slice(0, 80);
}

/** The id an item gets in the plan: its own, unless that is one of the plan's. */
const planId = (id: string): string => (OWN_IDS.has(id) ? `recipe-${id}` : id);

function urlOf(recipe: Recipe): string | null {
  return recipe.url ?? null;
}

/** An env file's values; null when there is none (or it cannot be read). */
function readEnvFile(path: string): Map<string, string> | null {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch { return null; }
  return resolveDotenv(text);
}

/** The port an address names, its scheme's default when it names none; null for an address that is not one. */
function portOfUrl(url: string): number | null {
  try {
    const parsed = new URL(url);
    if (parsed.port) return Number(parsed.port);
    return parsed.protocol === 'https:' ? 443 : parsed.protocol === 'http:' ? 80 : null;
  } catch {
    return null;
  }
}

/**
 * The warning for a recipe whose address that opens a branch changed: where it goes now, or that the
 * address the app prints opens instead. `by` is who changed it: the task in task mode, the branch
 * the person's checkout is on in main mode.
 */
function urlWarning(url: string | null, by: 'task' | 'branch'): string {
  if (by === 'task') return url === null ? m.srv_launch_warning_task_removes_url() : m.srv_launch_warning_task_changes_url({ url });
  return url === null ? m.srv_launch_warning_branch_removes_url() : m.srv_launch_warning_branch_changes_url({ url });
}

function portsCheck(ports: Record<string, number>, portsFree: Record<string, boolean>, holders: Record<string, string> = {}): { check: PlanCheck; blockers: string[] } | null {
  const entries = Object.entries(ports);
  if (entries.length === 0) return null;
  const takenEntries = entries.filter(([name]) => portsFree[name] === false);
  const taken = [...new Set(takenEntries.map(([, port]) => port))];
  const list = [...new Set(entries.map(([, port]) => port))];
  const label = list.length === 1 ? m.srv_launch_check_port_free({ port: list[0]! }) : m.srv_launch_check_ports_free({ ports: list.join(' / ') });
  const check: PlanCheck = { id: 'ports', label, ok: taken.length === 0 };
  if (taken.length > 0) check.detail = taken.length === 1 ? m.srv_launch_check_port_in_use({ port: taken[0]! }) : m.srv_launch_check_ports_in_use({ ports: taken.join(', ') });
  const blockers = taken.map((port) => {
    const folder = takenEntries.map(([name, p]) => (p === port ? holders[name] : undefined)).find((held) => held !== undefined);
    return folder === undefined ? m.srv_launch_blocker_port_in_use({ port }) : m.srv_launch_blocker_port_held({ port, folder });
  });
  return { check, blockers };
}

/** The programs check: always shown, so the person sees it was looked at. Installable and manual programs block separately. */
function programsCheck(missing: string[], choices?: Record<string, string[]>): { check: PlanCheck; blockers: string[]; programs: MissingProgram[] } {
  const programs = describeMissing(missing, choices);
  const check: PlanCheck = { id: 'programs', label: m.srv_launch_check_programs(), ok: missing.length === 0, ...(missing.length > 0 ? { detail: m.srv_launch_check_programs_missing({ programs: missing.join(', ') }) } : {}) };
  const installable = programs.filter((p) => p.tool).map((p) => p.binary);
  const manual = programs.filter((p) => !p.tool).map((p) => p.binary);
  const blockers = [
    ...(installable.length > 0 ? [m.srv_launch_blocker_programs({ programs: installable.join(', ') })] : []),
    ...(manual.length > 0 ? [m.srv_launch_blocker_programs_manual({ programs: manual.join(', ') })] : []),
  ];
  return { check, blockers, programs };
}

/**
 * The development environment (spec section 6.0): ready when the machine and what was prepared
 * already have everything; otherwise what is added before the start and whether the computer asks
 * for approval; a blocker only for what nothing can provide.
 */
function environmentCheck(resolution: Resolution | undefined): { check: PlanCheck; blockers: string[] } | null {
  if (!resolution) return null;
  const offer = resolution.offer;
  const installing = offer !== null && offer.provider !== 'ready';
  // Names a source can check only once installed: they come along with an install it needs anyway, alone they wait.
  const unverified = resolution.unsatisfiable.filter((miss) => miss.reason === 'unverified').map((miss) => miss.need.name);
  const missing = resolution.unsatisfiable.filter((miss) => miss.reason !== 'unverified').map((miss) => miss.need.name);
  const waiting = installing ? [] : unverified;
  const gap = resolution.gap.map((need) => need.name).filter((name) => !missing.includes(name) && !waiting.includes(name));
  const detail = missing.length ? m.srv_launch_blocker_environment({ tools: missing.join(', ') })
    : waiting.length ? m.srv_launch_blocker_environment_unverified({ tools: waiting.join(', ') })
    : !gap.length ? undefined
      : offer && offer.provider !== 'ready' ? m.srv_launch_check_environment_gap_approval({ tools: gap.join(', ') })
        : m.srv_launch_check_environment_gap({ tools: gap.join(', '), size: String(Math.max(1, Math.round((offer?.downloadBytes ?? 0) / 1024 / 1024))) });
  return {
    check: { id: 'environment', label: m.srv_launch_check_environment(), ok: !missing.length && !waiting.length && !gap.length, ...(detail ? { detail } : {}) },
    blockers: [
      ...(missing.length ? [m.srv_launch_blocker_environment({ tools: missing.join(', ') })] : []),
      ...(waiting.length ? [m.srv_launch_blocker_environment_unverified({ tools: waiting.join(', ') })] : []),
    ],
  };
}

function serviceKind(service: RecipeService): PlanService['kind'] {
  return service.kind ?? 'other';
}

/**
 * When a service is ready: its own check, else, for a web service, an answer to `GET /` on its
 * address (spec "Services"). A dev server that stays up but never answers is not a running app.
 * The address is known for the app (the recipe's url, the address it prints, or the app port) and
 * for a web service with a port of its own; another web service, like every other kind, is ready
 * once it has stayed alive a few seconds.
 */
function readyOf(service: RecipeService, recipe: Recipe, ports: Record<string, number>): ReadyCheck | undefined {
  // A phone is running once it booted and started the app; a native app once its window is on screen.
  if (service.device) return { device: true };
  if (!service.ready && serviceKind(service) === 'app') return { window: true };
  if (service.ready || serviceKind(service) !== 'web') return service.ready;
  const app = recipe.services.find((candidate) => serviceKind(candidate) === 'web') === service;
  return app || ports[service.id] !== undefined ? { http: '/' } : undefined;
}

// ---------------------------------------------------------------------------------------------
// Task mode

interface TaskDatabase {
  config: DbConfig | null;
  mode: LaunchPlan['database']['mode'];
  migrations: string[];
  copyName: string | null;
  recreate: boolean;
  initialize: boolean;
  retryAbsent: boolean;
  /** The copy could not be named (the database name is too long); a blocker says so. */
  unnamable: boolean;
  /** The person switched the copy off: the task is on the shared database although its branch brings migrations. */
  copyOff: boolean;
}

/**
 * Which database the task gets. `copy` when the branch brings migrations (the shared database is
 * never migrated by a review), `shared` when it does not, `none` when the main `.env` names no
 * database Orqestria can copy.
 */
function taskDatabase(input: PlanInput, workItemId: string): TaskDatabase {
  const { facts, env, project, resolved } = input;
  const config = readDbConfig(input.mainEnv ?? new Map(), project.repoPath, resolved.recipe.database);
  const migrations = facts.migrations;
  const none = { config, migrations, copyName: null, recreate: false, initialize: false, retryAbsent: false, unnamable: false, copyOff: false };
  if (!config) return { ...none, mode: 'none' };
  // A try-out never runs on the person's database, migrations or not.
  if (migrations.length === 0 && !input.tryout && resolved.recipe.database?.taskStrategy !== 'initialize') return { ...none, mode: 'shared' };
  let name: string | null = null;
  let unnamable = false;
  try {
    name = copyName(config, copyKey(workItemId, env.slot), input.dbDir ?? input.launchDir);
  } catch (error) {
    if (!(error instanceof LaunchError)) throw error;
    unnamable = true;
  }
  const retryAbsent = config.connection === 'sqlite' && env.dbCopy?.connection === 'sqlite' && env.dbCopy.ready === false && env.dbCopy.name === name && facts.sqliteCopyAbsent === true;
  const recreate = resolved.recipe.database?.taskStrategy !== 'initialize' && env.dbCopy !== null && !retryAbsent && facts.fingerprint !== null && env.dbCopy.fingerprint !== facts.fingerprint;
  const initialize = resolved.recipe.database?.taskStrategy === 'initialize';
  return { config, mode: 'copy', migrations, copyName: name, recreate, initialize, retryAbsent, unnamable, copyOff: false };
}

/** The task's queue lives in the database it shares, so jobs must run inside the request: the one setting nothing may undo. */
const forcesSyncQueue = (db: TaskDatabase): boolean => db.mode !== 'copy';

/**
 * The `.env` values written over the main one, later ones winning: the recipe's, the database's,
 * `QUEUE_CONNECTION=sync` whenever the task has no database copy of its own, and the keys the
 * recipe blanks (all but that forced queue setting).
 */
function taskOverrides(input: PlanInput, db: TaskDatabase, ports: Record<string, number>): Record<string, string> {
  const { recipe } = input.resolved;
  const values = new Map<string, string>();
  for (const [key, value] of Object.entries(recipe.env)) values.set(key, value);
  if (db.config) {
    const own = db.mode === 'copy' ? (db.copyName === null ? {} : copyEnvOverrides(db.config, db.copyName)) : sharedEnvOverrides(db.config);
    for (const [key, value] of Object.entries(own)) values.set(key, value);
  }
  if (forcesSyncQueue(db)) values.set(QUEUE_KEY, 'sync');
  for (const key of blankedKeys(recipe, db)) values.set(key, '');
  if (input.tryout) {
    // Laravel's DB_URL would win over the copy's DB_* keys.
    if (db.mode === 'copy' && input.facts.dbUrls.includes('DB_URL')) values.set('DB_URL', '');
    if (input.facts.laravel) for (const [key, value] of Object.entries(LARAVEL_TRYOUT_ENV)) values.set(key, value);
  }
  // `artisan serve` hands its PHP server only the `.env` and a few variables: the error reporter reads its environment here.
  if (input.facts.laravel) values.set('ORQESTRIA_ENVIRONMENT', 'task');
  // A test sign-in replaces what the main .env says (the person's own password hash), never the launch's own settings.
  for (const [key, value] of Object.entries(input.signIn ?? {})) if (!values.has(key)) values.set(key, value);
  return record(values);
}

/** The keys the recipe blanks in task mode; the queue setting is not one of them while it is forced to `sync`. */
function blankedKeys(recipe: Recipe, db: TaskDatabase): string[] {
  return (recipe.taskMode?.blankEnv ?? []).filter((key) => !(key === QUEUE_KEY && forcesSyncQueue(db)));
}

function envReason(overrides: Record<string, string>): string {
  const keys = Object.keys(overrides);
  return keys.length === 0 ? m.srv_launch_reason_env_unchanged() : m.srv_launch_reason_env_values({ count: keys.length });
}

/** The folder a lockfile's install fills, by the lockfile's name (also the ones a task's worktree does not clone). */
export const INSTALL_DIR_OF_LOCK: Record<string, string> = {
  'composer.lock': 'vendor',
  'package-lock.json': 'node_modules',
  'npm-shrinkwrap.json': 'node_modules',
  'pnpm-lock.yaml': 'node_modules',
  'yarn.lock': 'node_modules',
  'bun.lock': 'node_modules',
  'bun.lockb': 'node_modules',
  'uv.lock': '.venv',
};

/** The dependency folder a lockfile's install fills, for the lockfiles at the project root. */
const DEP_DIR_OF_LOCK: Record<string, (typeof DEP_DIRS)[number]> = {
  'composer.lock': 'vendor',
  'package-lock.json': 'node_modules',
  'pnpm-lock.yaml': 'node_modules',
  'yarn.lock': 'node_modules',
  'bun.lock': 'node_modules',
  'bun.lockb': 'node_modules',
};

/**
 * Whether a recipe step runs in task mode, and why; null when it does not apply. A step that
 * migrates runs only on the task's database copy, whatever its `when` says: on the shared
 * database it would change the person's schema, which a review never does (Ruling 32).
 */
function taskStepRule(step: RecipeStep, input: PlanInput, db: TaskDatabase): { on: boolean; toggle: boolean; reason: string } | null {
  const rule = taskStepWhen(step, input, db);
  if (!rule?.on || db.mode === 'copy' || !migratesSchema(step.run)) return rule;
  const reason = db.copyOff ? m.srv_launch_reason_copy_off() : db.mode === 'none' ? m.srv_launch_reason_no_database() : m.srv_launch_reason_migrate_shared();
  return { on: false, toggle: false, reason };
}

/** What a recipe step's `when` says in task mode; null when it does not apply. */
function taskStepWhen(step: RecipeStep, input: PlanInput, db: TaskDatabase): { on: boolean; toggle: boolean; reason: string } | null {
  const fresh = freshCheckoutRule(step, input.facts);
  if (fresh !== null) return fresh === 'none' ? null : fresh;
  const when = step.when ?? 'always';
  if (when === 'always') return { on: true, toggle: true, reason: m.srv_launch_reason_every_time() };
  if (when === 'migrations') {
    // A try-out's copy of a branch that brings no migrations has nothing to migrate.
    if (db.mode === 'copy') return db.initialize ? { on: true, toggle: true, reason: m.srv_launch_reason_db_initialize_migrations() } : db.migrations.length > 0 ? { on: true, toggle: true, reason: m.srv_launch_reason_migrations_on_copy({ count: db.migrations.length }) } : null;
    // On the shared database it would change the person's schema, which a review never does (Ruling 32).
    if (db.copyOff) return { on: false, toggle: false, reason: m.srv_launch_reason_copy_off() };
    // The migrations would run on whatever database the .env names, so it is not offered to switch on.
    if (db.mode === 'none' && db.migrations.length > 0) return { on: false, toggle: false, reason: m.srv_launch_reason_no_database() };
    return null;
  }
  const lock = lockOf(step);
  const hashes = lock === null ? undefined : input.facts.lockHashes[lock];
  if (lock === null || !hashes || hashes.here === null) return null;
  // An install stamp says what the dependency folder held. A folder that is gone is cloned again
  // from the main repo (a send-back removes the clones, not the stamps), so it holds what main has.
  const dir = Object.hasOwn(DEP_DIR_OF_LOCK, lock) ? DEP_DIR_OF_LOCK[lock] : undefined;
  const stamp = dir !== undefined && input.facts.deps[dir] === 'missing' ? undefined : input.env.installStamps[lock];
  // Only a dependency directory the host actually clones can inherit main's install.
  // An arbitrary manifest (Python requirements, asset inputs, custom toolchains) has no
  // such proof: its first install in this checkout must run even when main matches.
  if (stamp === undefined && dir === undefined) return { on: true, toggle: true, reason: m.srv_launch_reason_no_install() };
  if (hashes.here === (stamp ?? hashes.main)) return null;
  return { on: true, toggle: true, reason: stamp === undefined ? m.srv_launch_reason_lock_differs({ file: lock }) : m.srv_launch_reason_lock_changed({ file: lock }) };
}

function taskService(service: RecipeService, recipe: Recipe, db: TaskDatabase, ports: Record<string, number>, changed: Set<string>, tryout: boolean): PlanService {
  const kind = serviceKind(service);
  let on = true;
  let toggle = true;
  let reason: string | null = null;
  if (tryout && (kind === 'queue' || kind === 'scheduler')) {
    // A worker on the copy would send the person's pending mail and calls for real.
    on = false;
    toggle = false;
    reason = m.srv_launch_reason_tryout_service_off();
  } else if (kind === 'scheduler') {
    on = false;
    reason = m.srv_launch_reason_scheduler_off();
  } else if (kind === 'queue') {
    if (db.mode === 'copy') {
      reason = m.srv_launch_reason_queue_on_copy();
    } else {
      on = false;
      toggle = false;
      reason = m.srv_launch_reason_queue_sync({ setting: `${QUEUE_KEY}=sync` });
    }
  }
  const argv = service.run;
  return { id: planId(service.id), label: labelOf(service, argv), argv, kind, on, toggle, reason, changedByTask: changed.has(service.id), ready: readyOf(service, recipe, ports), ...(service.device ? { device: service.device } : {}) };
}

function buildTask(input: PlanInput, workItemId: string): LaunchPlan {
  const { env, facts, resolved } = input;
  const { recipe } = resolved;
  const ports = portsOf(input);
  const changed = new Set(resolved.changedByBranch);
  // The person's `db-copy` choice is the one that changes what the plan is: with the copy off the
  // task is on the shared database. Every other choice is for `applyChoices`.
  const candidate = taskDatabase(input, workItemId);
  const choices = input.choices ?? {};
  const copyOff = candidate.mode === 'copy' && Object.hasOwn(choices, 'db-copy') && choices['db-copy'] === false;
  const db: TaskDatabase = copyOff ? { ...candidate, mode: 'shared', copyName: null, recreate: false, initialize: false, unnamable: false, copyOff } : candidate;
  const checks: PlanCheck[] = [];
  const warnings: string[] = [];
  const blockers: string[] = [];

  // Checks, and what blocks the start.
  const dirty = facts.worktreeDirty;
  checks.push({ id: 'clean', label: m.srv_launch_check_clean(), ok: dirty.length === 0, ...(dirty.length > 0 ? { detail: m.srv_launch_check_changed_files({ count: dirty.length }) } : {}) });
  const portCheck = portsCheck(ports, facts.portsFree, facts.portHolders);
  if (portCheck) {
    checks.push(portCheck.check);
    blockers.push(...portCheck.blockers);
  }
  const programs = programsCheck(facts.missingPrograms, facts.programChoices);
  checks.push(programs.check);
  blockers.push(...programs.blockers);
  const environment = environmentCheck(input.environment);
  if (environment) {
    checks.push(environment.check);
    blockers.push(...environment.blockers);
  }
  // The .env rules follow the app: one that has a .env needs it written (and ignored), and Laravel
  // cannot boot without one. An app with no .env at all (a Node app, Orqestria) needs neither.
  // A project with no .env yet has it made from its template (`facts.envTemplate`).
  const mainEnvThere = input.mainEnv !== null;
  const template = mainEnvThere ? null : facts.envTemplate;
  const envOwn = !mainEnvThere && facts.envOwn === true;
  // With no source at all, a recipe written for this project may make the `.env` itself; a detected one only guesses.
  const makers = !mainEnvThere && template === null && !envOwn && resolved.source !== 'detected' && facts.missingPaths.includes('.env')
    ? recipe.steps.filter((step) => missingOf(step) === '.env') : [];
  if (mainEnvThere || template !== null || envOwn || facts.laravel) {
    const envOk = mainEnvThere || template !== null || envOwn || makers.length > 0;
    const envDetail = template !== null ? m.srv_launch_check_main_env_template({ file: template }) : mainEnvThere ? null
      : envOwn ? m.srv_launch_check_main_env_own() : envOk ? m.srv_launch_check_main_env_recipe() : m.srv_launch_check_main_env_missing();
    checks.push({ id: 'main-env', label: m.srv_launch_check_main_env(), ok: envOk, ...(envDetail ? { detail: envDetail } : {}) });
    if (!envOk) blockers.push(m.srv_launch_blocker_main_env_missing());
    checks.push({ id: 'env-ignored', label: m.srv_launch_check_env_ignored(), ok: facts.envIgnored, ...(facts.envIgnored ? {} : { detail: m.srv_launch_check_env_not_ignored() }) });
    if (!facts.envIgnored) blockers.push(m.srv_launch_env_not_ignored());
  }
  // A fixed address another app already answers at would be photographed, or opened, instead of the task's.
  if (facts.urlAnswers) blockers.push(m.srv_launch_blocker_url_answers({ url: urlOf(recipe) ?? '', placeholder: '{port}' }));
  // A try-out never runs on the person's database: an address a copy cannot replace stops it. With a
  // copy, Laravel's DB_URL is blanked so its DB_* keys (the copy) are used.
  const uncopyable = input.tryout ? facts.dbUrls.filter((key) => !(key === 'DB_URL' && db.mode === 'copy')) : [];
  if (uncopyable.length > 0) blockers.push(m.srv_launch_blocker_tryout_db_url({ keys: joined(uncopyable) }));
  const linked = DEP_DIRS.filter((dir) => facts.deps[dir] === 'symlink');
  const linkedDetail = linked.length === 1 ? m.srv_launch_check_dep_symlink({ dir: linked[0]! }) : m.srv_launch_check_dep_symlinks({ dirs: linked.join(', ') });
  checks.push({ id: 'deps', label: m.srv_launch_check_deps(), ok: linked.length === 0, ...(linked.length > 0 ? { detail: linkedDetail } : {}) });
  for (const dir of linked) blockers.push(m.srv_launch_blocker_dep_symlink({ dir }));
  if (db.unnamable) blockers.push(m.srv_launch_blocker_copy_unnamable());
  if (db.mode === 'copy' && env.dbCopy?.ready === false && !db.retryAbsent) blockers.push(m.execution_policy_database_incomplete({ name: env.dbCopy.name }));
  else if (db.recreate && env.dbCopy) blockers.push(m.execution_policy_database_retained({ name: env.dbCopy.name }));

  // Warnings. Whether a passed-on value is a key of an outside service cannot be told from its name,
  // so any value the main .env passes on counts; with none passed on there is nothing live to warn of.
  const overrides = taskOverrides(input, db, ports);
  const passedOn = [...(input.mainEnv ?? new Map<string, string>())].some(([key, value]) => value !== '' && !Object.hasOwn(overrides, key));
  const blanked = blankedKeys(recipe, db);
  if (passedOn) warnings.push(blanked.length > 0 ? m.srv_launch_warning_live_keys_except({ keys: blanked.join(', ') }) : m.srv_launch_warning_live_keys());
  if (dirty.length > 0) warnings.push(m.srv_launch_warning_task_dirty());
  for (const section of ['taskMode', 'database'] as const) {
    if (changed.has(section)) warnings.push(m.srv_launch_warning_task_changes_section({ section }));
  }
  if (changed.has('url')) warnings.push(urlWarning(urlOf(recipe), 'task'));
  if (copyOff) warnings.push(m.srv_launch_warning_copy_off());
  if (db.mode === 'none' && db.migrations.length > 0 && mainEnvThere) {
    warnings.push(m.srv_launch_warning_migrations_not_run({ count: db.migrations.length }));
  }

  // Steps, in order.
  const steps: PlanStep[] = [];
  const recipeStep = (step: RecipeStep): void => {
    const rule = taskStepRule(step, input, db);
    if (rule) steps.push({ id: planId(step.id), label: labelOf(step, step.run), ...rule, changedByTask: changed.has(step.id), action: { type: 'run', argv: step.run } });
  };
  // A step that makes the `.env` runs first, so the task's values are written into what it made.
  makers.forEach(recipeStep);
  steps.push({
    id: 'env', label: m.srv_launch_step_env(), reason: template !== null ? m.srv_launch_reason_env_from_template({ file: template }) : envReason(overrides), on: true, toggle: false, changedByTask: changed.has('env'),
    action: { type: 'write-env', overrides, ...(input.signIn ? { hidden: Object.keys(input.signIn).filter((key) => overrides[key] === input.signIn![key]) } : {}) },
  });
  if (facts.envFiles.length > 0) {
    steps.push({
      id: 'env-files', label: m.srv_launch_step_env_files(), reason: m.srv_launch_reason_env_files({ files: joined(facts.envFiles) }),
      on: true, toggle: false, changedByTask: false, action: { type: 'copy-env-files', files: [...facts.envFiles] },
    });
  }
  const missing = DEP_DIRS.filter((dir) => facts.deps[dir] === 'missing');
  if (missing.length > 0) {
    steps.push({
      id: 'deps', label: m.srv_launch_step_deps(), reason: m.srv_launch_reason_deps_missing({ dirs: joined(missing.map((dir) => `${dir}/`)) }),
      on: true, toggle: false, changedByTask: false, action: { type: 'clone-deps', dirs: [...missing] },
    });
  }
  if (candidate.mode === 'copy') {
    // Always there when the branch brings migrations, so the person can switch the copy off.
    const on = !copyOff;
    if (candidate.initialize && (env.dbCopy === null || candidate.retryAbsent)) {
      steps.push({
        id: 'db-copy', label: m.srv_launch_step_db_initialize(), reason: m.srv_launch_reason_db_initialize(),
        on, toggle: true, changedByTask: false, action: { type: 'copy-db', recreate: false, initialize: true },
      });
    } else if (candidate.recreate) {
      steps.push({
        id: 'db-copy', label: m.srv_launch_step_db_recreate(), reason: m.srv_launch_reason_db_recreate(),
        on, toggle: true, changedByTask: false, action: { type: 'copy-db', recreate: true },
      });
    } else if (env.dbCopy !== null && !candidate.retryAbsent) {
      steps.push({
        id: 'db-copy', label: m.srv_launch_step_db_reused(), reason: m.srv_launch_reason_db_reused(),
        on, toggle: true, changedByTask: false, action: { type: 'copy-db', recreate: false },
      });
    } else {
      steps.push({
        id: 'db-copy', label: m.srv_launch_step_db_copy(),
        reason: db.migrations.length === 0 ? m.srv_launch_reason_db_copy_tryout() : m.srv_launch_reason_db_copy({ count: db.migrations.length }),
        on, toggle: true, changedByTask: false, action: { type: 'copy-db', recreate: false },
      });
    }
  }
  recipe.steps.filter((step) => !makers.includes(step)).forEach(recipeStep);

  const services = recipe.services.map((service) => taskService(service, recipe, db, ports, changed, input.tryout === true));
  return finish({
    target: input.target, title: input.workItemTitle, cwd: input.cwd, branch: input.branch, aheadOfMain: facts.aheadOfMain, ports,
    url: urlOf(recipe), recipeSource: resolved.source,
    database: { mode: db.mode, migrations: db.migrations, copyName: db.copyName, recreate: db.recreate, ...(db.initialize ? { initialize: true } : {}) },
    checks, steps, services, warnings, blockers, alreadyServing: false, missingPrograms: programs.programs,
  });
}

// ---------------------------------------------------------------------------------------------
// Main mode

/** Whether a recipe step runs in the person's own checkout, and why; null when it does not apply. */
function mainStepRule(step: RecipeStep, input: PlanInput): { on: boolean; toggle: boolean; reason: string } | null {
  const { facts, env, resolved } = input;
  const fresh = freshCheckoutRule(step, facts);
  if (fresh !== null) return fresh === 'none' ? null : fresh;
  const when = step.when ?? 'always';
  if (when === 'always') return { on: true, toggle: true, reason: m.srv_launch_reason_every_time() };
  if (when === 'migrations') {
    // A branch wrote this check, and it was not run to find out (see `gatherFacts`): the person decides.
    if (resolved.changedByBranch.includes('database')) return { on: false, toggle: true, reason: m.srv_launch_reason_check_changed() };
    if (!resolved.recipe.database?.pendingCheck) return { on: false, toggle: true, reason: m.srv_launch_reason_no_check() };
    // A checkout being set up cannot run the check before its install: its migrations run after it.
    if (facts.pending === null) return firstSetup(facts) ? { on: true, toggle: true, reason: m.srv_launch_reason_migrate_first_setup() } : { on: false, toggle: true, reason: m.srv_launch_reason_check_failed() };
    return facts.pending > 0 ? { on: true, toggle: true, reason: m.srv_launch_reason_pending({ count: facts.pending }) } : null;
  }
  const lock = lockOf(step);
  const here = lock === null ? null : facts.lockHashes[lock]?.here ?? null;
  if (lock === null || here === null) return null;
  const stamp = env.installStamps[lock];
  if (stamp === undefined) return { on: false, toggle: true, reason: m.srv_launch_reason_no_install() };
  return stamp === here ? null : { on: true, toggle: true, reason: m.srv_launch_reason_lock_changed({ file: lock }) };
}

/** Main mode: the checkout lacks a dependency folder or its `.env`, so this start sets it up. */
function firstSetup(facts: PlanFacts): boolean {
  return facts.envTemplate !== null || Object.values(facts.installed).includes(false);
}

function buildMain(input: PlanInput): LaunchPlan {
  const { project, facts, resolved } = input;
  const { recipe } = resolved;
  const ports = portsOf(input);
  const state = facts.branchState;
  // The checkout's own branch, which is null on a detached HEAD.
  const branch = state ? state.branch : input.branch;
  const base = {
    target: input.target, title: project.name, cwd: input.cwd, branch, aheadOfMain: null, ports, recipeSource: resolved.source,
    database: { mode: 'shared' as const, migrations: [], copyName: null, recreate: false },
  };

  const changed = new Set(resolved.changedByBranch);
  // What opens is the recipe's address, also when something already answers there.
  const warnings: string[] = changed.has('url') ? [urlWarning(urlOf(recipe), 'branch')] : [];
  if (facts.serving) {
    const url = urlOf(recipe) ?? (ports.app === undefined ? null : `http://localhost:${ports.app}`);
    return finish({ ...base, url, checks: [], steps: [], services: [], warnings, blockers: [], alreadyServing: true, missingPrograms: [] });
  }

  const checks: PlanCheck[] = [];
  const blockers: string[] = [];
  const portCheck = portsCheck(ports, facts.portsFree, facts.portHolders);
  if (portCheck) {
    checks.push(portCheck.check);
    blockers.push(...portCheck.blockers);
  }
  const programs = programsCheck(facts.missingPrograms, facts.programChoices);
  checks.push(programs.check);
  blockers.push(...programs.blockers);
  const environment = environmentCheck(input.environment);
  if (environment) {
    checks.push(environment.check);
    blockers.push(...environment.blockers);
  }
  if (state === null) blockers.push(m.srv_launch_blocker_state_unknown());
  if (facts.unmerged) blockers.push(m.srv_launch_blocker_unmerged());
  if (changed.has('database')) warnings.push(m.srv_launch_warning_branch_changes_database());

  const steps: PlanStep[] = [];
  if (state) {
    const onOther = state.branch !== project.defaultBranch;
    const where = state.branch ?? m.srv_launch_detached_head();
    if (onOther && state.dirty.length > 0) {
      const count = state.dirty.length;
      // A commit on a detached HEAD would belong to no branch, so only a stash is offered there.
      if (state.branch !== null) {
        steps.push({
          id: 'commit', label: m.srv_launch_step_commit(), reason: m.srv_launch_reason_commit({ count, where }),
          on: false, toggle: true, changedByTask: false, action: { type: 'git-commit' },
        });
      }
      steps.push({
        id: 'stash', label: m.srv_launch_step_stash(), reason: m.srv_launch_reason_stash({ count, where }),
        on: false, toggle: true, changedByTask: false, action: { type: 'git-stash' },
      });
    }
    if (onOther) {
      // Off until the person ticks it: no branch switch happens on its own (Ruling 33).
      steps.push({
        id: 'checkout', label: m.srv_launch_step_checkout({ branch: project.defaultBranch }), reason: m.srv_launch_reason_checkout({ where, branch: project.defaultBranch }),
        on: false, toggle: true, changedByTask: false, action: { type: 'git-checkout', branch: project.defaultBranch },
      });
    }
    if (state.hasUpstream && state.behind > 0) {
      steps.push({
        id: 'pull', label: m.srv_launch_step_pull(), reason: m.srv_launch_reason_pull({ count: state.behind }),
        on: true, toggle: true, changedByTask: false, action: { type: 'git-pull' },
      });
    }
  }
  if (facts.envTemplate !== null) {
    steps.push({
      id: 'env-template', label: m.srv_launch_step_env_template({ file: facts.envTemplate }), reason: m.srv_launch_reason_env_template(),
      on: true, toggle: true, changedByTask: false, action: { type: 'copy-file', from: facts.envTemplate, to: '.env' },
    });
  }
  for (const step of recipe.steps) {
    const rule = mainStepRule(step, input);
    if (!rule) continue;
    const argv = step.run;
    steps.push({ id: planId(step.id), label: labelOf(step, argv), ...rule, changedByTask: changed.has(step.id), action: { type: 'run', argv } });
  }

  const services = recipe.services.map((service): PlanService => {
    const argv = service.run;
    return { id: planId(service.id), label: labelOf(service, argv), argv, kind: serviceKind(service), on: true, toggle: true, reason: null, changedByTask: changed.has(service.id), ready: readyOf(service, recipe, ports), ...(service.device ? { device: service.device } : {}) };
  });
  return finish(settleSwitch({ ...base, url: urlOf(recipe), checks, steps, services, warnings, blockers, alreadyServing: false, missingPrograms: programs.programs }));
}

/** Main mode's branch switch: the checkout's branch and the default branch, and whether the switch is ticked; null without one. */
function branchSwitch(plan: Pick<LaunchPlan, 'steps' | 'branch'>): { branch: string; defaultBranch: string; on: boolean } | null {
  for (const step of plan.steps) {
    if (step.action.type === 'git-checkout') return { branch: plan.branch ?? m.srv_launch_detached_head(), defaultBranch: step.action.branch, on: step.on };
  }
  return null;
}

/**
 * What the branch switch decides once the person has chosen. Leaving a dirty branch needs the
 * changes committed or stashed first (a blocker); not switching runs the branch the checkout is on
 * (a warning, and a line in the Plan tab). The plan was built in this same call, so the texts it
 * compares are in the language of the ones it made, and running it again neither loses nor
 * repeats one.
 */
function settleSwitch(plan: Omit<LaunchPlan, 'lines'>): Omit<LaunchPlan, 'lines'> {
  const names = branchSwitch(plan);
  const saves = plan.steps.filter((step) => step.action.type === 'git-commit' || step.action.type === 'git-stash');
  const needSave = m.srv_launch_blocker_need_save();
  const blockers = plan.blockers.filter((blocker) => blocker !== needSave);
  if (names?.on && saves.length > 0 && !saves.some((step) => step.on)) blockers.push(needSave);
  if (!names) return { ...plan, blockers };
  const notSwitched = m.srv_launch_warning_not_switched({ branch: names.branch, defaultBranch: names.defaultBranch });
  const warnings = plan.warnings.filter((warning) => warning !== notSwitched);
  if (!names.on) warnings.push(notSwitched);
  return { ...plan, blockers, warnings };
}

// ---------------------------------------------------------------------------------------------
// The plan and its text

function finish(plan: Omit<LaunchPlan, 'lines'>): LaunchPlan {
  if (plan.steps.some(step => step.on && step.action.type === 'run' && destructiveDatabaseCommand(step.action.argv))
      || plan.services.some(service => service.on && destructiveDatabaseCommand(service.argv))) {
    plan.blockers.push(m.execution_policy_launch_unsafe());
  }
  return { ...plan, lines: renderLines(plan) };
}

/** What a service waits for, for the Plan; `port` is the one an http path is asked on (its own, else the app's). */
function readyNote(ready: ReadyCheck | undefined, port: number | undefined): string | null {
  if (!ready) return null;
  const parts: string[] = [];
  const at = port === undefined ? '' : `:${port}`;
  // Any HTTP answer counts as ready (supervisor.ts), not only a 200.
  if (ready.http) parts.push(m.srv_launch_line_ready_http({ url: `${ready.http.startsWith('/') ? at : ''}${ready.http}` }));
  if (ready.port) parts.push(port === undefined ? m.srv_launch_line_ready_port() : m.srv_launch_line_ready_port_number({ port }));
  if (ready.log) parts.push(m.srv_launch_line_ready_log({ pattern: ready.log }));
  return parts.length > 0 ? parts.join(', ') : null;
}

const migrationLines = (plan: Omit<LaunchPlan, 'lines'>): string[] => plan.database.migrations.map((file) => `     + ${file}`);

/** The lines a step adds to the Plan tab: what it does, then anything that belongs under it. */
function stepLines(step: PlanStep, plan: Omit<LaunchPlan, 'lines'>): string[] {
  const { action } = step;
  switch (action.type) {
    case 'write-env': {
      const pairs = Object.entries(action.overrides).map(([key, value]) => `${key}=${action.hidden?.includes(key) ? '•••' : value}`);
      return [pairs.length === 0 ? m.srv_launch_line_env_unchanged() : m.srv_launch_line_env({ values: pairs.join(', ') })];
    }
    case 'copy-env-files':
      return [`cp ${action.files.join(' ')}`];
    case 'copy-file':
      return [`cp -n ${shown([action.from, action.to])}`];
    case 'clone-deps':
      return [m.srv_launch_line_deps({ command: `cp -c ${action.dirs.map((dir) => `${dir}/`).join(' ')}` })];
    case 'copy-db': {
      const target = plan.database.copyName ?? m.srv_launch_line_the_copy();
      if (action.initialize) return [m.srv_launch_line_db_initialize({ name: target })];
      // The label tells the reused copy apart; plan and lines are made in the same call, so in the same language.
      if (!action.recreate && step.label === m.srv_launch_step_db_reused()) return [m.srv_launch_line_db_reused({ name: target })];
      return [
        action.recreate ? m.srv_launch_line_db_recreate({ name: target }) : m.srv_launch_line_db_copy({ name: target }),
        ...migrationLines(plan),
      ];
    }
    case 'git-commit':
      return [m.srv_launch_line_commit({ add: 'git add --all', commit: 'git commit' })];
    case 'git-stash':
      return ['git stash push --include-untracked'];
    case 'git-checkout':
      return [`git switch ${action.branch}`];
    case 'git-pull':
      return ['git pull --ff-only'];
    case 'run':
      return [shown(action.argv)];
  }
}

/** The Plan tab (mockup): the folder, the numbered steps that will run, the services, and the address that opens. */
function renderLines(plan: Omit<LaunchPlan, 'lines'>): string[] {
  const lines = [`# ${m.srv_launch_line_runs_in({ path: plan.cwd })}`];
  const names = branchSwitch(plan);
  if (names && !names.on) lines.push(`# ${m.srv_launch_line_not_switched({ branch: names.branch, defaultBranch: names.defaultBranch })}`);
  if (plan.alreadyServing) {
    lines.push(`# ${plan.url ? m.srv_launch_line_serving_at({ url: plan.url }) : m.srv_launch_line_serving()}`);
    if (plan.url) lines.push(`→ ${m.srv_launch_line_open({ url: plan.url })}`);
    return lines;
  }
  let n = 0;
  for (const step of plan.steps.filter((item) => item.on)) {
    n += 1;
    const [first = '', ...rest] = stepLines(step, plan);
    lines.push(`${String(n).padEnd(3)}${first}`, ...rest);
  }
  const running = plan.services.filter((service) => service.on);
  for (const service of running) {
    const note = readyNote(service.ready, plan.ports[service.id] ?? plan.ports.app);
    lines.push(`▶ ${shown(service.argv)}${note ? `   ${m.srv_launch_line_ready({ checks: note })}` : ''}`);
  }
  if (plan.url) lines.push(`→ ${m.srv_launch_line_open({ url: plan.url })}`);
  else if (running.length > 0) lines.push(`→ ${m.srv_launch_line_open_printed()}`);
  return lines;
}

// ---------------------------------------------------------------------------------------------
// The plan

export function buildPlan(given: PlanInput): LaunchPlan {
  const input = withPorts(given);
  return input.target.kind === 'main' ? buildMain(input) : buildTask(input, input.target.workItemId);
}

/**
 * Switches the steps and services the person chose. Only an item with `toggle: true` changes; the
 * rest keep their state whatever `choices` says. Main mode then settles the branch switch again
 * (`settleSwitch`). The text of the Plan is made again.
 */
export function applyChoices(plan: LaunchPlan, choices: Record<string, boolean>): LaunchPlan {
  const chosen = (id: string, toggle: boolean, on: boolean): boolean => {
    const wanted = Object.hasOwn(choices, id) ? choices[id] : undefined;
    return toggle && typeof wanted === 'boolean' ? wanted : on;
  };
  const steps = plan.steps.map((step) => ({ ...step, on: chosen(step.id, step.toggle, step.on) }));
  const services = plan.services.map((service) => ({ ...service, on: chosen(service.id, service.toggle, service.on) }));
  return finish(settleSwitch({ ...plan, steps, services }));
}

// ---------------------------------------------------------------------------------------------
// Facts

/** Whether a port can be listened on at 127.0.0.1 (listen, then close). Any error counts as not free. */
export function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolveFree) => {
    const server = createServer();
    server.unref();
    server.once('error', () => resolveFree(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolveFree(true)));
  });
}

/**
 * The working folder of the program listening on a local port, read with `lsof`; null when it cannot
 * be read (no `lsof`, no permission) or is the filesystem root, as system services and container
 * proxies have, which says nothing about whose app it is.
 */
function portHolder(port: number): Promise<string | null> {
  return new Promise((done) => {
    execFile('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { timeout: 3000 }, (error, stdout) => {
      const pid = error ? undefined : stdout.split('\n').map((line) => line.trim()).find((line) => /^\d+$/.test(line)); // keyword-ok: lsof output
      if (pid === undefined) return done(null);
      execFile('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn'], { timeout: 3000 }, (cwdError, out) => {
        const folder = cwdError ? undefined : out.split('\n').find((line) => line.startsWith('n'))?.slice(1); // keyword-ok: lsof -F output
        done(folder && folder !== '/' ? real(folder) : null);
      });
    });
  });
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Whether `path` is one of `roots` or inside one, symlinks resolved. */
function insideAny(path: string, roots: string[]): boolean {
  return roots.some((root) => {
    const rel = relative(real(root), path);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  });
}

async function commitsAhead(cwd: string, defaultBranch: string): Promise<number | null> {
  if (defaultBranch === '' || defaultBranch.startsWith('-')) return null;
  const result = await git(cwd, ['rev-list', '--count', `${defaultBranch}..HEAD`, '--'], { allowFailure: true });
  if (result.exitCode !== 0) return null;
  const count = Number.parseInt(result.stdout.trim(), 10);
  return Number.isNaN(count) ? null : count;
}

async function dependencyFacts(cwd: string, repoPath: string): Promise<PlanFacts['deps']> {
  const found: Array<[string, 'missing' | 'present' | 'symlink']> = [];
  for (const dir of DEP_DIRS) {
    const here = await dependencyState(cwd, dir);
    if (here !== 'missing' || (await dependencyState(repoPath, dir)) !== 'missing') found.push([dir, here]);
  }
  return record(found);
}

/** Whether the folder each `changed:` lockfile's install fills is in one of the roots (the worktree, then the main checkout it is cloned from). */
function installedFacts(recipe: Recipe, roots: string[]): PlanFacts['installed'] {
  const found: Array<[string, boolean]> = [];
  for (const lock of new Set(recipe.steps.map(lockOf).filter((value): value is string => value !== null))) {
    const dir = installDirOf(lock);
    if (dir !== null) found.push([lock, roots.some((root) => holdsPackages(join(root, dir)))]);
  }
  return record(found);
}

function lockFacts(recipe: Recipe, cwd: string, repoPath: string): PlanFacts['lockHashes'] {
  const locks = new Set(recipe.steps.map(lockOf).filter((lock): lock is string => lock !== null));
  return record([...locks].map((lock): [string, { here: string | null; main: string | null }] => [lock, { here: fileHash(join(cwd, lock)), main: fileHash(join(repoPath, lock)) }]));
}

/**
 * The pending-migration count from the recipe's check; null when there is no check or it failed (the
 * plan says so). A check the branch wrote or changed is not run: it would run before the person has
 * seen it in the Plan.
 */
async function pendingFacts(input: Omit<PlanInput, 'facts'>, ports: Record<string, number>, programs?: Pick<ProviderProbeRunner, 'runProgram'>): Promise<number | null> {
  const check = input.resolved.recipe.database?.pendingCheck;
  if (!check || input.resolved.changedByBranch.includes('database')) return null;
  try {
    return await pendingMigrations(input.cwd, { run: check.run, pattern: check.pattern }, programs, programAccess(input.cwd, ports, input.resolved.recipe.database, { env: input.mainEnv ?? projectEnvironment(input.project.repoPath), repoPath: input.project.repoPath }));
  } catch (error) {
    if (error instanceof LaunchError) return null;
    throw error;
  }
}

/**
 * What the plan needs to know about the machine. It only reads: git, files, a listen-and-close on
 * each port at 127.0.0.1, and (main mode) one request to the app's port. Whatever cannot be read at
 * all (a worktree that is gone, git failing) throws, so the plan is not built on a guess.
 */
export async function gatherFacts(given: Omit<PlanInput, 'facts'>, programs?: Pick<ProviderProbeRunner, 'runProgram'>, apps?: Pick<InstalledPrograms, 'locate'>): Promise<PlanFacts> {
  const input = withPorts(given);
  const { project, cwd, resolved } = input;
  const { recipe } = resolved;
  const isMain = input.target.kind === 'main';
  const ports = portsOf(input);

  const answering = isMain && ports.app !== undefined ? await answers(`http://localhost:${ports.app}/`) : false;
  // Something answering is this project only if it runs from this checkout: another project's server
  // on the same port is not opened as this one (and could not be stopped from here).
  const appHolder = answering ? await portHolder(ports.app!) : null;
  const serving = answering && (appHolder === null || insideAny(appHolder, [cwd, project.repoPath]));
  const free = serving ? [] : await Promise.all(Object.entries(ports).map(async ([name, port]): Promise<[string, boolean]> => [name, await isPortFree(port)]));
  const portsFree = record(free);
  const portHolders: Record<string, string> = answering && !serving && appHolder !== null ? { app: appHolder } : {};
  const status = await snapshot(cwd);
  const unmerged = status.some((line) => UNMERGED_CODES.has(line.slice(0, 2)));
  const worktreeDirty = status.map((line) => line.slice(3));
  const lockHashes = lockFacts(recipe, cwd, project.repoPath);

  const laravel = existsSync(join(cwd, 'artisan'));
  const runs = [...recipe.steps.map((step) => step.run), ...recipe.services.flatMap((service) => (service.device ? [['emulator'], ['adb']] : [service.run])), ...(recipe.database?.pendingCheck ? [recipe.database.pendingCheck.run] : [])];
  // Programs the declared environment provides are not missing: preparing it brings them.
  const provided = new Set((recipe.environment && given.environment ? toolNeeds(recipe.environment) : []).flatMap((need) => entryOf(need.name).binaries));
  let absent = serving ? [] : (await missingPrograms(programsOf(runs))).filter((program) => !provided.has(program));
  // A program an installed app carries (an engine, a 3D tool) goes on PATH; several copies wait for the person's choice.
  // Only what Orqestria cannot install: a missing `node` never becomes a copy bundled inside some app.
  const manual = describeMissing(absent).filter((program) => !program.tool).map((program) => program.binary);
  const programChoices = manual.length > 0 && apps ? await apps.locate(manual) : {};
  if (absent.length > 0 && apps) absent = await missingPrograms(absent);
  const roots = isMain ? [cwd] : [cwd, project.repoPath];
  const installed = installedFacts(recipe, roots);
  const missingPaths = [...new Set(recipe.steps.map(missingOf).filter((path): path is string => path !== null))].filter((path) => roots.every((root) => !existsSync(join(root, path))));
  if (isMain) {
    const state = await branchState(cwd);
    const pending = serving ? null : await pendingFacts(input, ports, programs);
    const envTemplate = existsSync(join(cwd, '.env')) ? null : envTemplateOf(cwd);
    return {
      aheadOfMain: null, portsFree, envIgnored: true, deps: {}, lockHashes, migrations: [], fingerprint: null,
      branchState: state, pending, serving, unmerged, worktreeDirty: state.dirty, envFiles: [], laravel, urlAnswers: false, dbUrls: [], missingPrograms: absent, programChoices,
      installed, envTemplate, missingPaths, ...(Object.keys(portHolders).length > 0 ? { portHolders } : {}),
    };
  }

  const dbConfig = readDbConfig(input.mainEnv ?? new Map(), project.repoPath, recipe.database);
  const sqliteFacts = dbConfig?.connection === 'sqlite' && input.target.kind === 'task' ? {
    sqliteCopyAbsent: await sqliteCopyAbsent(copyName(dbConfig, copyKey(input.target.workItemId, input.env.slot), input.dbDir ?? input.launchDir)),
  } : {};
  const migrations = recipe.database ? await migrationsAdded(cwd, project.defaultBranch, recipe.database.migrations) : [];
  const envFiles: string[] = [];
  for (const file of ENV_FILES) {
    if (existsSync(join(project.repoPath, file)) && (await isIgnored(cwd, file))) envFiles.push(file);
  }
  // A recipe address on a port the plan does not hold is fixed (http://localhost:4317): whatever
  // answers there before the start is not the task's app.
  const url = urlOf(recipe);
  const urlPort = url === null ? null : portOfUrl(url);
  const urlAnswers = urlPort !== null && !Object.values(ports).includes(urlPort) && (await answers(url!));
  // A project with no .env yet (a fresh clone, or its first task): the task's .env comes from a template, or is its own.
  const envSource = taskEnvSource(project.repoPath, cwd);
  const spare = envSource && envSource.path !== join(project.repoPath, '.env') ? envSource : null;
  // Keys naming a local database by address, in the .env (or what stands in for it) and the other env files the app reads.
  const sources = [input.mainEnv, ...(spare ? [readEnvFile(spare.path)] : []), ...ENV_FILES.map((file) => readEnvFile(join(project.repoPath, file)))];
  const dbUrls = [...new Set(sources.flatMap((env) => (env ? [...env].filter(([, value]) => isLocalDatabaseUrl(value)).map(([key]) => key) : [])))];
  return {
    ...sqliteFacts,
    envFiles,
    dbUrls,
    laravel,
    urlAnswers,
    aheadOfMain: await commitsAhead(cwd, project.defaultBranch),
    portsFree,
    envIgnored: await isIgnored(cwd, '.env'),
    deps: await dependencyFacts(cwd, project.repoPath),
    lockHashes,
    migrations,
    fingerprint: migrations.length > 0 ? migrationFingerprint(cwd, migrations) : null,
    branchState: null,
    pending: null,
    serving: false,
    unmerged,
    worktreeDirty,
    missingPrograms: absent,
    programChoices,
    installed,
    envTemplate: spare && spare.file !== '.env' ? spare.file : null,
    ...(spare?.file === '.env' ? { envOwn: true } : {}),
    missingPaths,
  };
}
