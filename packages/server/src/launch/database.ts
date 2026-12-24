/**
 * Database mode and copies for "Open project" (spec "Task mode", "Database"): which database the
 * project uses, whether a branch brings migrations, and the per-task copy of the shared local
 * database that a branch with migrations gets for its review environment.
 *
 * - SQLite: the copy is made with SQLite's own backup, from a read-only connection, so rows that
 *   are only in the `-wal` file are in it and the shared database is not touched. It is written
 *   under a temporary name and published exclusively; the staging snapshot is retained for recovery.
 * - MySQL / MariaDB and PostgreSQL: through the server's own tools (`mysql`, `mysqldump`, `createdb`,
 *   `pg_dump`, `psql`), run as argv lists without a shell. The password goes in `MYSQL_PWD`
 *   / `PGPASSWORD`, never in argv, and neither it nor any dump contents are put into an error.
 * - The runner is the last parameter of `copyDatabase` and `dropDatabaseCopy`, so tests can watch
 *   the commands without a server.
 *
 * Database names that reach a command (the shared one, the copy) are checked first. A copy is made
 * only under a name shaped like a copy of the shared database. Local launch never drops databases.
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { m, verbatim, type LocalizedString } from '@orqestria/i18n';
import { runProcess } from '@orqestria/providers';
import { git } from '../git.ts';
import type { RecipeDatabase } from './recipe.ts';
import type { DbCopy } from './store.ts';
import { LaunchError } from './workspace.ts';

export interface DbConfig {
  connection: 'sqlite' | 'mysql' | 'pgsql';
  /** A SQLite file as an absolute path; the name of the database for MySQL and PostgreSQL. */
  database: string;
  /** SQLite: the project folder the file must stay inside, links resolved. */
  root?: string;
  host?: string;
  port?: string;
  username?: string;
  password?: string;
}

type Connection = DbConfig['connection'];
type Runner = typeof runProcess;
type RunOptions = Parameters<typeof runProcess>[2];

/** Laravel's default: `database_path('database.sqlite')`. */
const DEFAULT_SQLITE = 'database/database.sqlite';
/** The most characters a database name may have on MySQL (64) and PostgreSQL (63). */
const NAME_MAX = 63;
/** Creating or dropping a database is quick; a dump and a restore may be big (the same as a setup step). */
const QUICK_TIMEOUT_MS = 60_000;
const DUMP_TIMEOUT_MS = 10 * 60_000;
/** How long a SQLite reader waits for a lock, and how many pages a backup copies between two checks for a cancel. */
const BUSY_TIMEOUT_MS = 10_000;
const PAGES_PER_STEP = 256;

const CONNECTIONS = new Map<string, Connection>([
  ['sqlite', 'sqlite'],
  ['mysql', 'mysql'],
  ['mariadb', 'mysql'],
  ['pgsql', 'pgsql'],
  ['postgres', 'pgsql'],
]);

/** The kind of database a connection name stands for (`mariadb` is MySQL, `postgres` is PostgreSQL); null for a name of the project's own. */
export function connectionKind(name: string): Connection | null {
  return CONNECTIONS.get(name.trim().toLowerCase()) ?? null;
}

// ---------------------------------------------------------------------------------------------
// What the project uses

/**
 * The project's database from its `.env` (Laravel's `DB_*` keys), with the recipe's `connection`
 * and `path` on top. `null` when there is nothing to copy: no (or an unsupported) connection, an
 * in-memory SQLite database, or no database name. A relative SQLite path is relative to the
 * project folder, as Laravel reads it.
 */
export function readDbConfig(env: Map<string, string>, repoPath: string, recipe?: RecipeDatabase): DbConfig | null {
  const named = (env.get('DB_CONNECTION') ?? '').trim();
  const fromEnv = CONNECTIONS.get(named.toLowerCase()) ?? null;
  const connection = recipe?.connection ?? fromEnv;
  if (!connection) return null;
  // The `DB_*` keys describe the connection the `.env` names. When the recipe says it is another
  // kind of database, a `DB_DATABASE` of the first kind (a name, a file) means nothing for it.
  const own = named === '' || fromEnv === connection;
  const value = (key: string): string | undefined => {
    const text = own ? env.get(key) : undefined;
    return text === undefined || text === '' ? undefined : text;
  };

  if (connection === 'sqlite') {
    const path = recipe?.path ?? value('DB_DATABASE') ?? DEFAULT_SQLITE;
    if (path === ':memory:' || path.startsWith('file:')) return null;
    return { connection, database: resolve(repoPath, path), root: repoPath };
  }

  const database = value('DB_DATABASE');
  if (database === undefined) return null;
  const config: DbConfig = { connection, database };
  for (const [key, field] of [['DB_HOST', 'host'], ['DB_PORT', 'port'], ['DB_USERNAME', 'username'], ['DB_PASSWORD', 'password']] as const) {
    const text = value(key);
    if (text !== undefined) config[field] = text;
  }
  return config;
}

// ---------------------------------------------------------------------------------------------
// Migrations

/**
 * The migration files the branch added or changed since it left the default branch, sorted. A
 * renamed file counts as added. Only commits count, not work in the folder that is not committed.
 */
export async function migrationsAdded(cwd: string, defaultBranch: string, migrationsDir: string): Promise<string[]> {
  if (defaultBranch === '' || defaultBranch.startsWith('-')) {
    throw new LaunchError(m.srv_launch_db_compare_not_a_branch({ branch: defaultBranch }), 'environment');
  }
  const dir = migrationsDir.replace(/\/+$/, '');
  if (dir === '') return [];
  const result = await git(
    cwd,
    ['diff', '--name-only', '--no-renames', '--diff-filter=AM', '-z', `refs/heads/${defaultBranch}...HEAD`, '--', `:(literal)${dir}`],
    { allowFailure: true },
  );
  if (result.exitCode !== 0) {
    const why = result.stderr.trim().split('\n').slice(-1)[0] ?? m.srv_launch_unknown_error();
    throw new LaunchError(m.srv_launch_db_migrations_failed({ branch: defaultBranch, reason: why }), 'environment');
  }
  return result.stdout.split('\0').filter((file) => file !== '').sort();
}

/**
 * A hash of the migration files: each path and its bytes, in path order. It changes when a file
 * is added, removed, renamed or edited, so a copy made for older migrations can be told from one
 * that fits the current ones. A file that is not there counts as its own state.
 */
export function migrationFingerprint(cwd: string, files: string[]): string {
  const hash = createHash('sha256');
  for (const file of [...new Set(files)].sort()) {
    const name = Buffer.from(file);
    hash.update(`${name.length}:`);
    hash.update(name);
    const content = readIfThere(join(cwd, file));
    if (content === null) hash.update('!');
    else {
      hash.update(`=${content.length}:`);
      hash.update(content);
    }
    hash.update('\n');
  }
  return hash.digest('hex');
}

function readIfThere(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Names

const sanitize = (text: string): string => text.replace(/[^A-Za-z0-9_]/g, '_');

/** What a copy is named after: the task, and for a preview beside its own (`slot`) one of its own. */
export const copyKey = (workItemId: string, slot = 0): string =>
  // Letters no uuid has: a second preview's copy never gets the name of another task's.
  slot === 0 ? workItemId : `${(slot + 15).toString(36)}${workItemId}`;

/**
 * Where a task's copy lives. SQLite: the file `database.sqlite` in the task's launch folder
 * (`<home>/launch/<projectId>/<workItemId>`, outside the worktree). MySQL / PostgreSQL:
 * `<db>_t<first 8 characters of the work item id>`, with every character that is not a letter,
 * digit or underscore turned into `_`, so the name is safe inside backticks or double quotes.
 */
export function copyName(source: DbConfig, workItemId: string, launchDir: string): string {
  if (source.connection === 'sqlite') return join(launchDir, 'database.sqlite');
  const task = sanitize(workItemId.toLowerCase()).slice(0, 8);
  if (task === '') throw new LaunchError(m.srv_launch_db_no_task_id(), 'environment');
  const name = `${sanitize(source.database)}_t${task}`;
  if (name.length > NAME_MAX) {
    throw new LaunchError(m.srv_launch_db_name_too_long({ name: source.database, max: NAME_MAX }), 'environment');
  }
  return name;
}

/** A name a database copy may have: the shared database's name (made safe), `_t`, and up to 8 characters of the task id. */
function assertCopyName(source: DbConfig, name: string): void {
  const prefix = `${sanitize(source.database)}_t`;
  if (name.length > NAME_MAX || !name.startsWith(prefix) || !/^[a-z0-9_]{1,8}$/.test(name.slice(prefix.length))) {
    throw new LaunchError(m.srv_launch_db_not_a_copy_name({ name, database: source.database }), 'environment');
  }
}

/** The shared database's name goes into argv: no leading `-`, and nothing a client could take for a connection string. */
function assertSourceName(source: DbConfig): void {
  if (!/^[A-Za-z0-9_$][A-Za-z0-9_$.-]*$/.test(source.database)) {
    throw new LaunchError(m.srv_launch_db_name_unsafe(), 'environment');
  }
}

/** The env for a review of the main checkout's database from the task's worktree: SQLite needs the absolute path. */
export function sharedEnvOverrides(source: DbConfig): Record<string, string> {
  return source.connection === 'sqlite' ? { DB_DATABASE: source.database } : {};
}

/** The env that points the task's environment at its copy. */
export function copyEnvOverrides(_source: DbConfig, target: string): Record<string, string> {
  return { DB_DATABASE: target };
}

// ---------------------------------------------------------------------------------------------
// Running the database tools

interface StepOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  /** The password, blanked out of anything shown. */
  secret?: string;
  /** Whether the tool's first error line may be shown. Not for a restore: its errors quote the rows. */
  detail: boolean;
}

async function runStep(run: Runner, binary: string, args: string[], step: StepOptions): Promise<void> {
  const options: RunOptions = { cwd: step.cwd, timeoutMs: step.timeoutMs, env: step.env };
  if (step.signal) options.signal = step.signal;
  const result = await run(binary, args, options);
  if (result.exitCode === 0 && !result.timedOut && !result.cancelled) return;
  throw new LaunchError(failureText(binary, result, step), 'environment');
}

function failureText(binary: string, result: Awaited<ReturnType<Runner>>, step: StepOptions): LocalizedString {
  const what = result.timedOut
    ? m.srv_launch_tool_timed_out({ tool: binary })
    : result.cancelled
      ? m.srv_launch_tool_cancelled({ tool: binary })
      : result.signal
        ? m.srv_launch_tool_signal({ tool: binary, signal: result.signal })
        : result.exitCode === null
          ? m.srv_launch_tool_not_started({ tool: binary })
          : m.srv_launch_tool_exit_code({ tool: binary, code: result.exitCode });
  if (!step.detail) return what;
  let line = result.stderr.split('\n').map((text) => text.trim()).find((text) => text !== '') ?? '';
  if (step.secret) line = line.split(step.secret).join('***');
  line = line.replace(/[\u0000-\u001f]+/g, ' ').slice(0, 300);
  // The message is already in the reader's language; the tool's own line is added as it is.
  return line === '' ? what : verbatim(`${what}: ${line}`);
}

function toolEnv(source: DbConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (source.password) env[source.connection === 'mysql' ? 'MYSQL_PWD' : 'PGPASSWORD'] = source.password;
  return env;
}

/** Connection options as `--name=value`, so a value is never taken for an option. */
function mysqlConnection(source: DbConfig): string[] {
  const args: string[] = [];
  if (source.host) args.push(`--host=${source.host}`);
  if (source.port) args.push(`--port=${source.port}`);
  if (source.username) args.push(`--user=${source.username}`);
  return args;
}

function pgConnection(source: DbConfig): string[] {
  const args = ['--no-password'];
  if (source.host) args.push(`--host=${source.host}`);
  if (source.port) args.push(`--port=${source.port}`);
  if (source.username) args.push(`--username=${source.username}`);
  return args;
}

const createMysql = (target: string): string => `--execute=CREATE DATABASE \`${target}\``;

interface DumpFile { name: string; path: string }

/** An empty dump file only its owner can read, made before the tool writes the dump into it. */
async function newDumpFile(scratch: string): Promise<DumpFile> {
  const name = `dump-${randomUUID()}.sql`;
  const path = join(scratch, name);
  await writeFile(path, '', { mode: 0o600, flag: 'wx' });
  return { name, path };
}

// ---------------------------------------------------------------------------------------------
// Copy

/**
 * Makes `target` a copy of the shared database. It does not overwrite: a copy that is there is an
 * error. A failure after the copy was created retains it for inspection; automatic deletion
 * is never recovery. `scratch` is a folder it may write the dump into (MySQL and
 * PostgreSQL), and the dump is removed afterwards; SQLite does not use it.
 */
export async function copyDatabase(source: DbConfig, target: string, scratch: string, signal: AbortSignal, run: Runner = runProcess): Promise<void> {
  if (signal.aborted) throw cancelled();
  if (source.connection === 'sqlite') return copySqlite(source, target, signal);
  assertSourceName(source);
  assertCopyName(source, target);
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  return source.connection === 'mysql' ? copyMysql(source, target, scratch, signal, run) : copyPostgres(source, target, scratch, signal, run);
}

/** Absence is proven only for a regular path and all SQLite sidecars; unreadable paths fail closed. */
export async function sqliteDatabaseAbsent(path: string): Promise<boolean> {
  if (!isAbsolute(path) || resolve(path) !== path) return false;
  try {
    for (const suffix of ['', '-wal', '-shm', '-journal']) if (await exists(path + suffix)) return false;
    for (let parent = dirname(path); ; parent = dirname(parent)) {
      try {
        const info = await lstat(parent);
        if (!info.isDirectory() || info.isSymbolicLink()) return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
      if (dirname(parent) === parent) return true;
    }
  } catch {
    return false;
  }
}

/** A failed copy can retry only when no database, sidecar or interrupted copy artifact exists. */
export async function sqliteCopyAbsent(target: string): Promise<boolean> {
  if (!(await sqliteDatabaseAbsent(target))) return false;
  try {
    // keyword-ok: these are host-generated SQLite staging filenames, never prose.
    return !(await readdir(dirname(target))).some(name => name.startsWith('.copy-') && name.includes('.partial'));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** Allocates a new isolated database; the recipe owns schema/data preparation. Existing data is never replaced. */
export async function initializeDatabase(source: DbConfig, target: string, scratch: string, signal: AbortSignal, run: Runner = runProcess): Promise<void> {
  if (signal.aborted) throw cancelled();
  if (source.connection !== 'sqlite') {
    assertSourceName(source);
    assertCopyName(source, target);
    await mkdir(scratch, { recursive: true, mode: 0o700 });
    const options = { cwd: scratch, env: toolEnv(source), signal, timeoutMs: QUICK_TIMEOUT_MS, detail: true, ...(source.password ? { secret: source.password } : {}) };
    if (source.connection === 'mysql') await runStep(run, 'mysql', [...mysqlConnection(source), createMysql(target)], options);
    else await runStep(run, 'createdb', [...pgConnection(source), target], options);
    return;
  }
  if (source.database === target || !(await sqliteCopyAbsent(target))) {
    throw new LaunchError(m.srv_launch_db_initialization_changed(), 'environment');
  }
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  if (signal.aborted) throw cancelled();
  if (!(await sqliteCopyAbsent(target))) throw new LaunchError(m.srv_launch_db_initialization_changed(), 'environment');
  // Exclusive creation is the final race guard: a file appearing after the checks is never overwritten.
  // A failure or cancellation retains any created file; recovery never deletes database artifacts.
  await writeFile(target, '', { flag: 'wx', mode: 0o600 });
}

const cancelled = (): LaunchError => new LaunchError(m.srv_launch_db_copy_cancelled(), 'environment');

async function copySqlite(source: DbConfig, target: string, signal: AbortSignal): Promise<void> {
  if (!isAbsolute(target)) throw new LaunchError(m.srv_launch_db_copy_not_absolute(), 'environment');
  if (!(await exists(source.database))) {
    throw new LaunchError(m.srv_launch_db_sqlite_missing({ path: source.database }), 'environment');
  }
  // A recipe or `.env` an agent wrote must not make the host copy a database from elsewhere (a link included).
  if (source.root !== undefined) {
    const inside = relative(await realpath(source.root), await realpath(source.database));
    if (inside === '' || inside.split(sep)[0] === '..' || isAbsolute(inside)) {
      throw new LaunchError(m.srv_launch_db_sqlite_outside({ path: source.database }), 'environment');
    }
  }
  if (!(await sqliteCopyAbsent(target))) {
    throw new LaunchError(m.srv_launch_db_copy_exists({ path: target }), 'environment');
  }
  const folder = dirname(target);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  if (signal.aborted) throw cancelled();

  // Written next to its place under another name; publication never overwrites a concurrent file.
  const partial = join(folder, `.copy-${randomUUID()}.partial`);
  let reader: DatabaseSync | undefined;
  try {
    reader = new DatabaseSync(source.database, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
    await backup(reader, partial, {
      rate: PAGES_PER_STEP,
      progress: () => {
        if (signal.aborted) throw cancelled();
      },
    });
    if (signal.aborted) throw cancelled();
    if (!(await sqliteDatabaseAbsent(target))) throw new LaunchError(m.srv_launch_db_copy_exists({ path: target }), 'environment');
    await copyFile(partial, target, constants.COPYFILE_EXCL);
  } catch (error) {
    // Keep any interrupted SQLite backup and its sidecars for inspection; never delete data to retry.
    if (signal.aborted) throw cancelled();
    if (error instanceof LaunchError) throw error;
    throw new LaunchError(m.srv_launch_db_sqlite_copy_failed({ path: source.database, reason: (error as Error).message }), 'environment');
  } finally {
    reader?.close();
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function copyMysql(source: DbConfig, target: string, scratch: string, signal: AbortSignal, run: Runner): Promise<void> {
  const connection = mysqlConnection(source);
  const env = toolEnv(source);
  const base = { env, signal, ...(source.password ? { secret: source.password } : {}) };
  const dump = await newDumpFile(scratch);
  try {
    await runStep(run, 'mysql', [...connection, createMysql(target)], { ...base, cwd: scratch, timeoutMs: QUICK_TIMEOUT_MS, detail: true });
    await runStep(run, 'mysqldump', [...connection, '--single-transaction', '--routines', `--result-file=${dump.path}`, source.database], {
      ...base, cwd: scratch, timeoutMs: DUMP_TIMEOUT_MS, detail: true,
    });
    // `source` reads a file name from the SQL text, so it is given a plain one, relative to the scratch folder.
    await runStep(run, 'mysql', [...connection, `--database=${target}`, `--execute=source ${dump.name}`], {
      ...base, cwd: scratch, timeoutMs: DUMP_TIMEOUT_MS, detail: false,
    });
  } finally {
    await rm(dump.path, { force: true });
  }
}

async function copyPostgres(source: DbConfig, target: string, scratch: string, signal: AbortSignal, run: Runner): Promise<void> {
  const connection = pgConnection(source);
  const base = { env: toolEnv(source), signal, ...(source.password ? { secret: source.password } : {}) };
  let dump: DumpFile | undefined;
  try {
    try {
      // The quick way: the shared database as the template. It fails while somebody is connected to it.
      await runStep(run, 'createdb', [...connection, `--template=${source.database}`, target], { ...base, cwd: scratch, timeoutMs: DUMP_TIMEOUT_MS, detail: true });
      return;
    } catch (error) {
      if (signal.aborted) throw error;
    }
    dump = await newDumpFile(scratch);
    await runStep(run, 'createdb', [...connection, target], { ...base, cwd: scratch, timeoutMs: QUICK_TIMEOUT_MS, detail: true });
    await runStep(run, 'pg_dump', [...connection, `--file=${dump.path}`, `--dbname=${source.database}`], { ...base, cwd: scratch, timeoutMs: DUMP_TIMEOUT_MS, detail: true });
    await runStep(run, 'psql', [...connection, '--no-psqlrc', '--set=ON_ERROR_STOP=1', `--dbname=${target}`, `--file=${dump.path}`], {
      ...base, cwd: scratch, timeoutMs: DUMP_TIMEOUT_MS, detail: false,
    });
  } finally {
    if (dump) await rm(dump.path, { force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Drop

/** The environment a copy belongs to: its task, and its launch folder `<home>/launch/<projectId>/<workItemId>`. */
export interface CopyOwner { workItemId: string; launchDir: string }

/**
 * The local launch API has no target-bound human approval and recovery receipt. Refuse deletion
 * even for an owned copy; ownership proves which database it is, never permission to destroy it.
 * Keep the injected runner argument for callers that verify that no command was dispatched.
 */
export async function dropDatabaseCopy(copy: DbCopy, source: DbConfig | null, owner: CopyOwner, _run: Runner = runProcess): Promise<void> {
  if (copy.connection === 'sqlite') {
    validateSqliteCopy(copy.name, source, owner);
    throw new LaunchError(m.execution_policy_database_retained({ name: copy.name }), 'environment');
  }
  if (!source) {
    throw new LaunchError(m.srv_launch_db_drop_no_settings({ name: copy.name }), 'environment');
  }
  if (source.connection !== copy.connection) {
    throw new LaunchError(m.srv_launch_db_drop_other_kind({ name: copy.name, kind: copy.connection, current: source.connection }), 'environment');
  }
  assertCopyName(source, copy.name);
  if (copy.name !== copyName(source, owner.workItemId, owner.launchDir)) {
    throw new LaunchError(m.srv_launch_db_not_a_copy_name({ name: copy.name, database: source.database }), 'environment');
  }
  throw new LaunchError(m.execution_policy_database_retained({ name: copy.name }), 'environment');
}

function validateSqliteCopy(name: string, source: DbConfig | null, owner: CopyOwner): void {
  const folder = dirname(name);
  const inLaunchFolder = basename(dirname(dirname(folder))) === 'launch';
  const own = name === copyName({ connection: 'sqlite', database: '' }, owner.workItemId, owner.launchDir);
  if (!isAbsolute(name) || resolve(name) !== name || basename(name) !== 'database.sqlite' || !inLaunchFolder || !own) {
    throw new LaunchError(m.srv_launch_db_drop_not_in_launch_folder(), 'environment');
  }
  if (source?.connection === 'sqlite' && resolve(source.database) === name) {
    throw new LaunchError(m.srv_launch_db_drop_own_database(), 'environment');
  }
}
