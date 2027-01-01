/**
 * What each step of a launch plan does (spec "Task mode", "Main mode"), for LaunchService: write
 * the task's `.env`, clone the dependency folders, make or reuse the database copy, the git steps
 * of main mode, and the recipe's own commands. Also what keeps a task's worktree as it was: the
 * check after every step, the record of what was placed there, and the worktree's own `.env`, kept
 * aside while Orqestria's is in its place and put back at teardown (ruling 16).
 *
 * A step that cannot go on throws a LaunchError; its `fault` is `task` only when the failure can
 * be traced to the task's own changes (ruling 8). No `.env` value is written into a log line.
 */
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { m } from '@orqestria/i18n';
import { destructiveDatabaseCommand } from '../testCommand.ts';
import { isolatedAgentEnvironment } from '@orqestria/providers';
import { git } from '../git.ts';
import type { ProviderProbeRunner } from '../execution/providerProbe.ts';
import { copyDatabase, migrationFingerprint, readDbConfig, initializeDatabase, sqliteCopyAbsent } from './database.ts';
import { androidBuild } from './androidDevice.ts';
import { checkout, commitAll, pullFastForward, stashAll } from './gitSteps.ts';
import { INSTALL_DIR_OF_LOCK, shown } from './plan.ts';
import type { ProgramAccess } from './programs.ts';
import type { LaunchPlan, PlanStep } from './plan.ts';
import type { RecipeStep, ResolvedRecipe } from './recipe.ts';
import { expandRecipe } from './recipe.ts';
import type { LaunchStore } from './store.ts';
import { runStep } from './supervisor.ts';
import { LaunchError, TRY_DIR, cloneDependency, enforceClean, fileHash, statusEntries, taskEnvSource, writeTaskEnv } from './workspace.ts';

/** Spec: a setup step may take up to 10 minutes. */
const STEP_TIMEOUT_MS = 10 * 60_000;
/** The worktree's own `.env`, in the launch folder while Orqestria's is in its place. */
const ENV_BACKUP = 'env.before';

/** The environment a step runs for. */
export interface StepRun {
  envId: string;
  mode: 'task' | 'main';
  workItemId: string | null;
  cwd: string;
  repoPath: string;
  /** `<home>/launch/<projectId>/<workItemId>`: the SQLite copy and the kept `.env` live here. */
  launchDir: string;
  plan: LaunchPlan;
  resolved: ResolvedRecipe;
  /** The main checkout's `.env`, parsed (task mode); null in main mode or when it has none. */
  mainEnv: Map<string, string> | null;
  commitMessage: string | undefined;
  programAccess?: ProgramAccess;
  /** How the environment's own services are reached (REDIS_URL and the like), for every step and service. */
  serviceEnv?: Record<string, string>;
}

export interface StepTools {
  store: LaunchStore;
  signal: AbortSignal;
  /** One line into the setup log. */
  log: (line: string) => void;
  /** A line the step's own command printed (the setup log has Orqestria's lines too). */
  output?: (line: string) => void;
  programs?: Pick<ProviderProbeRunner, 'runProgram'>;
}

/** Runs one step of the plan in the environment's folder. */
export async function runPlanStep(run: StepRun, step: PlanStep, tools: StepTools): Promise<void> {
  const { action } = step;
  tools.log(`▸ ${step.label}`);
  switch (action.type) {
    case 'write-env':
      return writeEnv(run, action.overrides, tools);
    case 'copy-env-files':
      return copyEnvFiles(run, action.files, tools);
    case 'copy-file':
      return copyFile(run, action.from, action.to, tools);
    case 'clone-deps':
      for (const dir of action.dirs) {
        // Recorded as placed before the copy starts (M7), so a copy cut short is removed at teardown too.
        // cloneDependency refuses a folder that is already there, so nothing of anybody else's is recorded.
        const how = await cloneDependency(run.repoPath, run.cwd, dir, () => place(run, dir, tools));
        if (how === 'absent') continue;
        tools.log(how === 'cloned' ? m.srv_launch_log_dep_cloned({ dir }) : m.srv_launch_log_dep_copied({ dir }));
      }
      return;
    case 'copy-db':
      return copyDb(run, action.recreate, tools, action.initialize === true);
    case 'git-commit':
      return commitAll(run.cwd, run.commitMessage ?? '');
    case 'git-stash':
      return stashAll(run.cwd);
    case 'git-checkout':
      return checkout(run.cwd, action.branch);
    case 'git-pull':
      return pullFastForward(run.cwd);
    case 'run':
      return runCommand(run, step, action.argv, tools);
  }
}

/**
 * After a step in a task's worktree (and after its services stop): tracked files that changed are
 * put back, and new untracked files are recorded as strays, to be removed when the environment
 * stops. A tracked change that could not be put back is never a stray, since removing it would
 * delete a file of the branch: it throws a LaunchError that names it, once the rest is recorded.
 */
export async function keepClean(run: StepRun, tools: StepTools): Promise<void> {
  const row = tools.store.get(run.envId);
  const { restored, strays, unrestored } = await enforceClean(run.cwd, row.baseline);
  if (restored.length > 0) tools.log(m.srv_launch_log_restored({ files: restored.join(', ') }));
  const known = new Set([...row.placed, ...row.strays]);
  const fresh = strays.filter((path) => !known.has(path) && !path.startsWith(TRY_DIR));
  if (fresh.length > 0) {
    tools.store.update(run.envId, { strays: [...row.strays, ...fresh] });
    tools.log(m.srv_launch_log_strays({ files: fresh.join(', ') }));
  }
  if (unrestored.length > 0) throw new LaunchError(m.srv_launch_tracked_not_restored({ files: unrestored.join(', ') }), 'environment');
}

/**
 * Steps and services receive the recipe's expanded environment in both modes, without changing
 * the main checkout's .env. Task overrides (including blanked keys) win over the recipe. In
 * task mode `ORQESTRIA_HOME` is always the task's own folder, whatever the recipe says: an
 * Orqestria started from a task never opens the person's data.
 */
export function processEnv(run: Pick<StepRun, 'mode' | 'plan' | 'resolved' | 'launchDir' | 'serviceEnv'>): NodeJS.ProcessEnv {
  const entries: Array<[string, string | undefined]> = [
    ...Object.entries(isolatedAgentEnvironment(process.env)),
    ...Object.entries(expandRecipe(run.resolved.recipe, run.plan.ports).env),
  ];
  const app = run.plan.ports.app;
  if (app !== undefined) entries.push(['PORT', String(app)]);
  if (run.mode === 'task') {
    const action = run.plan.steps.find((step) => step.action.type === 'write-env')?.action;
    if (action?.type === 'write-env') entries.push(...Object.entries(action.overrides));
    entries.push(['ORQESTRIA_HOME', join(run.launchDir, 'orqestria-home')]);
  }
  entries.push(...Object.entries(run.serviceEnv ?? {}));
  // A mobile app's build finds the Android SDK and Java (the person's own settings win).
  if (run.resolved.recipe.services.some((service) => service.device)) {
    for (const [key, value] of Object.entries(androidBuild(process.env, homedir(), process.platform).env)) if (!entries.some(([name]) => name === key)) entries.push([key, value]);
  }
  // fromEntries defines every key as a plain property, whatever its name.
  return Object.fromEntries(entries);
}

/** Ruling 8: a step's failure is the task's own when its branch changed the step, or it runs the migrations the branch brings. */
export function traceable(run: Pick<StepRun, 'mode' | 'plan' | 'resolved'>, step: PlanStep): boolean {
  if (run.mode !== 'task') return false;
  return step.changedByTask || (recipeStep(run, step)?.when === 'migrations' && run.plan.database.migrations.length > 0);
}

/** Puts the worktree's own `.env` back where Orqestria's was (after it was removed), and drops the kept copy. */
export async function restoreEnvBackup(cwd: string, launchDir: string): Promise<void> {
  const backup = join(launchDir, ENV_BACKUP);
  const saved = await readIfThere(backup);
  if (saved === null) return;
  if (await pathExists(cwd)) {
    const target = join(cwd, '.env');
    await rm(target, { force: true });
    await writeFile(target, saved, { mode: 0o600, flag: 'wx' });
  }
  await rm(backup, { force: true });
}

// ---------------------------------------------------------------------------------------------

/** Writes the task's `.env`, keeping a `.env` that was already there (and not Orqestria's) to put back at teardown. */
async function writeEnv(run: StepRun, overrides: Record<string, string>, tools: StepTools): Promise<void> {
  // An app with no .env of its own gets the values through its environment (processEnv) alone.
  const source = taskEnvSource(run.repoPath, run.cwd);
  if (source === null) {
    tools.log(m.srv_launch_log_env_none());
    return;
  }
  const target = join(run.cwd, '.env');
  if (!tools.store.get(run.envId).placed.includes('.env') && (await pathExists(target))) {
    await keepCopy(run.launchDir, await readFile(target));
    tools.log(m.srv_launch_log_env_kept());
  }
  await writeTaskEnv({ cwd: run.cwd, repoPath: run.repoPath, overrides });
  place(run, '.env', tools);
  const keys = Object.keys(overrides);
  if (source.file !== '.env') tools.log(m.srv_launch_reason_env_from_template({ file: source.file }));
  else tools.log(keys.length > 0 ? m.srv_launch_log_env_written_with({ keys: keys.join(', ') }) : m.srv_launch_log_env_written());
}

/**
 * Copies the main checkout's other env files (`.env.local` and the like) into the worktree as they
 * are. Only a file missing there, or one Orqestria placed before, is written; each is recorded as
 * placed first, so teardown takes it away.
 */
async function copyEnvFiles(run: StepRun, files: string[], tools: StepTools): Promise<void> {
  const placed = tools.store.get(run.envId).placed;
  const copied: string[] = [];
  for (const file of files) {
    const target = join(run.cwd, file);
    if (!placed.includes(file) && (await pathExists(target))) continue;
    place(run, file, tools);
    await rm(target, { force: true });
    await writeFile(target, await readFile(join(run.repoPath, file)), { mode: 0o600, flag: 'wx' });
    copied.push(file);
  }
  if (copied.length > 0) tools.log(m.srv_launch_log_env_files_copied({ files: copied.join(', ') }));
}

/** Copies a file of the folder to a path that is not there (the `.env` from its template). One that appeared since the plan is kept as it is. */
async function copyFile(run: StepRun, from: string, to: string, tools: StepTools): Promise<void> {
  const target = join(run.cwd, to);
  if (await pathExists(target)) {
    tools.log(m.srv_launch_log_file_kept({ file: to }));
    return;
  }
  await writeFile(target, await readFile(join(run.cwd, from)), { mode: 0o600, flag: 'wx' });
  tools.log(m.srv_launch_log_file_copied({ from, to }));
}

/** Makes a new copy or reuses a complete one. Resetting a retained copy is never implicit. */
async function copyDb(run: StepRun, recreate: boolean, tools: StepTools, initialize = false): Promise<void> {
  const config = readDbConfig(run.mainEnv ?? new Map(), run.repoPath, run.resolved.recipe.database);
  // The plan's own name: the services' settings point at that one.
  const name = run.plan.database.copyName;
  if (!config || run.workItemId === null || name === null) throw new LaunchError(m.srv_launch_db_copy_no_settings(), 'environment');
  let current = tools.store.get(run.envId).dbCopy;
  if (current?.ready === false && current.connection === 'sqlite' && config.connection === 'sqlite' && current.name === name && await sqliteCopyAbsent(name)) current = null;
  if (current?.ready === false) throw new LaunchError(m.execution_policy_database_incomplete({ name: current.name }), 'environment');
  if (current && (current.name !== name || current.connection !== config.connection)) throw new LaunchError(m.execution_policy_database_retained({ name: current.name }), 'environment');
  if (current && !recreate) {
    tools.log(m.srv_launch_log_db_reused({ name: current.name }));
    return;
  }
  if (current) throw new LaunchError(m.execution_policy_database_retained({ name: current.name }), 'environment');
  await mkdir(run.launchDir, { recursive: true, mode: 0o700 });
  tools.log(initialize ? m.srv_launch_log_db_initializing({ name }) : m.srv_launch_log_db_copying({ name }));
  const fingerprint = migrationFingerprint(run.cwd, run.plan.database.migrations);
  // Record before dispatch: a failed or interrupted SQL restore may already contain data.
  tools.store.update(run.envId, { dbCopy: { connection: config.connection, name, fingerprint, ready: false } });
  if (initialize) await initializeDatabase(config, name, join(run.launchDir, 'scratch'), tools.signal);
  else await copyDatabase(config, name, join(run.launchDir, 'scratch'), tools.signal);
  tools.store.update(run.envId, { dbCopy: { connection: config.connection, name, fingerprint } });
  tools.log(initialize ? m.srv_launch_log_db_initialized({ name }) : m.srv_launch_log_db_ready({ name }));
}

async function runCommand(run: StepRun, step: PlanStep, argv: string[], tools: StepTools): Promise<void> {
  if (destructiveDatabaseCommand(argv)) throw new LaunchError(m.execution_policy_launch_unsafe(), 'environment');
  tools.log(`$ ${shown(argv)}`);
  // Only tidying: a folder whose status git cannot tell still opens.
  const before = run.mode === 'main' ? await statusEntries(run.cwd).catch(() => null) : null;
  const result = await runStep({
    argv, cwd: run.cwd, env: processEnv(run), timeoutMs: STEP_TIMEOUT_MS, signal: tools.signal,
    ...(tools.programs ? { programs: tools.programs } : {}), access: run.programAccess ?? { allowedLoopbackPorts: Object.values(run.plan.ports) },
    onLine: (line) => {
      tools.log(line);
      tools.output?.(line);
    },
  });
  const id = step.id;
  // Before the stamp, which is the lockfile as it stays. (A task's folder is put back whole: keepClean.)
  if (before) await restoreLockfiles(run.cwd, before, tools);
  if (result.ok) {
    stampInstall(run, step, tools);
    return;
  }
  if (result.cancelled) throw new LaunchError(m.srv_launch_step_cancelled({ id }), 'environment');
  if (result.timedOut) throw new LaunchError(m.srv_launch_step_timed_out({ id, minutes: STEP_TIMEOUT_MS / 60_000 }), 'environment');
  if (result.exitCode === null) throw new LaunchError(m.srv_launch_step_not_started({ id }), 'environment');
  throw new LaunchError(m.srv_launch_step_exit_code({ id, code: result.exitCode }), traceable(run, step) ? 'task' : 'environment', true);
}

/** The file a person edits to change what a lockfile holds, by the folder the lockfile's install fills. */
const MANIFEST_OF_DIR: Record<string, string> = { node_modules: 'package.json', vendor: 'composer.json', '.venv': 'pyproject.toml' };

/**
 * In the main folder an install may rewrite a committed lockfile (npm reorders it), and that uncommitted change then
 * holds back every merge that touches it. Only a lockfile that was clean before the step goes back, and only while no
 * manifest of its kind is being changed: then the new lockfile belongs to the person's edit.
 */
async function restoreLockfiles(cwd: string, before: Map<string, string>, tools: StepTools): Promise<void> {
  const after = await statusEntries(cwd).catch(() => before);
  const edited = new Set([...before.keys(), ...after.keys()].map((path) => basename(path)));
  const files = [...after].filter(([path, code]) => {
    const dir = Object.hasOwn(INSTALL_DIR_OF_LOCK, basename(path)) ? INSTALL_DIR_OF_LOCK[basename(path)]! : null;
    return code === ' M' && !before.has(path) && dir !== null && !edited.has(MANIFEST_OF_DIR[dir]!);
  }).map(([path]) => path);
  if (files.length === 0) return;
  if ((await git(cwd, ['--literal-pathspecs', 'checkout', '--', ...files], { allowFailure: true })).exitCode === 0) tools.log(m.srv_launch_log_restored({ files: files.join(', ') }));
}

/** After an install, the lockfile's hash: the next plan installs again only when it changes. */
function stampInstall(run: StepRun, step: PlanStep, tools: StepTools): void {
  const when = recipeStep(run, step)?.when;
  if (!when?.startsWith('changed:')) return;
  const lock = when.slice('changed:'.length);
  const hash = fileHash(join(run.cwd, lock));
  if (hash === null) return;
  const stamps = tools.store.get(run.envId).installStamps;
  tools.store.update(run.envId, { installStamps: Object.fromEntries([...Object.entries(stamps), [lock, hash]]) });
}

/** The recipe step a plan step came from (the plan names it `recipe-<id>` when its id is one of the plan's own). */
function recipeStep(run: Pick<StepRun, 'resolved'>, step: PlanStep): RecipeStep | undefined {
  const steps = run.resolved.recipe.steps;
  return steps.find((s) => s.id === step.id) ?? steps.find((s) => `recipe-${s.id}` === step.id);
}

function place(run: StepRun, path: string, tools: StepTools): void {
  const placed = tools.store.get(run.envId).placed;
  if (!placed.includes(path)) tools.store.update(run.envId, { placed: [...placed, path] });
}

/** Writes the kept `.env` (owner-only) into the launch folder. */
async function keepCopy(launchDir: string, content: Buffer): Promise<void> {
  const backup = join(launchDir, ENV_BACKUP);
  await mkdir(launchDir, { recursive: true, mode: 0o700 });
  await rm(backup, { force: true });
  await writeFile(backup, content, { mode: 0o600, flag: 'wx' });
}

async function readIfThere(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
