/**
 * The test command of a project (design 2026-10-21-test-command-detection): the project's own
 * `settings.testCommand`, or the one its files show. Read where the tests run, a task's worktree or
 * the merge's, so a task that adds a test script is tested by it; the main checkout for display.
 *
 * - Node: a package.json `test` script that is not npm's placeholder, run with the lock file's
 *   package manager (launch/detect.ts). Always `run test`: `bun test` is Bun's own runner.
 * - PHP: a PHPUnit configuration and a `tests` folder; `php artisan test` in Laravel, else PHPUnit.
 *   Not run (`unsafe`) when a test resets the database it connects to (Laravel's RefreshDatabase
 *   and its kin) unless the configuration explicitly selects SQLite `:memory:`. A database name
 *   containing "test" is not permission to destroy server data. The orchestrator sends such a
 *   run to a visible block for safe scoped validation or explicit database approval.
 * - That approval is the project's `settings.testDatabase`: a person said that the one database the
 *   suite's configuration names is theirs to reset (boardSettings.ts refuses the database the
 *   application itself uses). The suite then runs pinned to exactly that database
 *   (launch/programs.ts `testDatabaseAccess`), one run at a time. A destructive command, a
 *   connection URL, a cached configuration or any other database is not covered by it.
 *
 * Other stacks keep their packages where a worktree cannot reach them yet, so they are not
 * detected: such a project sets its command. Nothing here reads a `.env`'s contents.
 */
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { connectionKind } from './launch/database.ts';
import { packageManagerOf } from './launch/detect.ts';
import { destructiveReason } from './launch/recipe.ts';

/** A database as a test configuration names it: its connection (`DB_CONNECTION`) and its name or file (`DB_DATABASE`). */
export interface TestDatabase { connection: string; database: string }

export type TestDetection =
  /** `database`: the suite resets this database, which a person approved for it; the run is pinned to it (launch/programs.ts `testDatabaseAccess`) and waits its turn (withTestDatabase). */
  | { kind: 'command'; argv: string[]; database?: TestDatabase }
  /** `database`: the one database every selected configuration names, which a person may approve; absent when there is no such single target. */
  | { kind: 'unsafe'; argv: string[]; reason: 'resets_database'; database?: TestDatabase }
  | { kind: 'none' };
/** `off`: the project switched its tests off (`settings.testCommand: false`), for a suite that cannot run here. */
export type TestResolution = (TestDetection | { kind: 'off' }) & { source: 'setting' | 'detected' };

/** What `npm init` writes as the test script. */
const NPM_PLACEHOLDER = /no test specified/;
const RESETS_DATABASE = /\b(?:RefreshDatabase|LazilyRefreshDatabase|DatabaseMigrations|DatabaseTruncation)\b/;
/** Enough test files to find a database trait in; a bigger suite is read only this far. */
const MAX_TEST_FILES = 2000;

/** Known destructive commands only. This is an early safeguard, not a shell parser or an
 * authorization boundary for arbitrary scripts, SQL files or executable code. */
export function destructiveDatabaseCommand(command: string | readonly string[]): boolean {
  const text = typeof command === 'string' ? command : command.join(' ');
  return destructiveReason(typeof command === 'string' ? [command] : [...command]) !== null
    || /\b(?:migrate:(?:fresh|refresh|reset)|db:wipe|doctrine:(?:database|schema):drop|prisma\s+migrate\s+reset|dropdb|DROP\s+(?:DATABASE|SCHEMA|TABLE)|TRUNCATE(?:\s+TABLE)?\s+[\w"`])/i.test(text);
}

function readText(dir: string, path: string): string | null {
  try {
    return readFileSync(join(dir, path), 'utf8');
  } catch {
    return null;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function nodeCommand(dir: string): string[] | null {
  const text = readText(dir, 'package.json');
  if (text === null) return null;
  let pkg: unknown;
  try {
    pkg = JSON.parse(text);
  } catch {
    return null;
  }
  const scripts = typeof pkg === 'object' && pkg !== null ? (pkg as { scripts?: unknown }).scripts : undefined;
  const test = typeof scripts === 'object' && scripts !== null ? (scripts as Record<string, unknown>).test : undefined;
  if (typeof test !== 'string' || !test.trim() || NPM_PLACEHOLDER.test(test)) return null;
  return [packageManagerOf(dir).id, 'run', 'test'];
}

function nodeTypecheckCommand(dir: string): string[] | null {
  const text = readText(dir, 'package.json');
  if (text === null) return null;
  let pkg: unknown;
  try {
    pkg = JSON.parse(text);
  } catch {
    return null;
  }
  const scripts = typeof pkg === 'object' && pkg !== null ? (pkg as { scripts?: unknown }).scripts : undefined;
  if (typeof scripts !== 'object' || scripts === null) return null;
  const record = scripts as Record<string, unknown>;
  const typecheck = record.typecheck;
  if (typeof typecheck !== 'string' || !typecheck.trim() || NPM_PLACEHOLDER.test(typecheck)) return null;
  const test = typeof record.test === 'string' ? record.test : '';
  // keyword-ok: package.json script command text
  if (/\b(?:typecheck|tsc|vue-tsc|svelte-check)\b/.test(test)) return null;
  return [packageManagerOf(dir).id, 'run', 'typecheck'];
}

/** PHP without its comments, so a commented-out `use RefreshDatabase;` does not count. */
function phpCode(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(?:\/\/|#).*$/gm, '');
}

/** The `.php` files under `tests`, depth first, at most MAX_TEST_FILES. */
function testFiles(dir: string): string[] {
  const found: string[] = [];
  const walk = (folder: string) => {
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= MAX_TEST_FILES) return;
      const path = join(folder, entry.name);
      if (entry.isDirectory() && entry.name !== 'vendor' && entry.name !== 'node_modules') walk(path);
      else if (entry.isFile() && entry.name.endsWith('.php')) found.push(path);
    }
  };
  walk(join(dir, 'tests'));
  return found;
}

/** A process-local database cannot delete an existing localhost/production database. */
function hasMemoryDatabase(config: string): boolean {
  const live = config.replace(/<!--[\s\S]*?-->/g, '');
  const values = new Map<string, string>();
  for (const [tag] of live.matchAll(/<(?:env|server)\b[^>]*>/g)) {
    const attrs = Object.fromEntries([...tag.matchAll(/\b(name|value)\s*=\s*(["'])(.*?)\2/g)].map(([, name, , value]) => [name!, value!]));
    const { name, value } = attrs;
    if (name === undefined || value === undefined) continue;
    if ((name === 'DB_URL' || name === 'DATABASE_URL') && value.trim()) return false;
    if (name === 'DB_CONNECTION' && value !== 'sqlite' || name === 'DB_DATABASE' && value !== ':memory:') return false;
    values.set(name, value);
  }
  return values.get('DB_CONNECTION') === 'sqlite' && values.get('DB_DATABASE') === ':memory:';
}

const sameDatabase = (a: TestDatabase | null | undefined, b: TestDatabase | null | undefined): boolean =>
  !!a && !!b && a.connection === b.connection && a.database === b.database;

/**
 * The one database this configuration names, for a person to approve: an explicit connection and
 * an explicit name, each given once (or the same every time) and no connection URL beside them.
 * The connection is a kind the run can be given access to (launch/programs.ts `testDatabaseAccess`).
 * Null for anything else, an in-memory database included: there is nothing to approve then.
 */
function configDatabase(config: string): TestDatabase | null {
  const live = config.replace(/<!--[\s\S]*?-->/g, '');
  const values = new Map<string, string>();
  for (const [tag] of live.matchAll(/<(?:env|server)\b[^>]*>/g)) {
    const attrs = Object.fromEntries([...tag.matchAll(/\b(name|value)\s*=\s*(["'])(.*?)\2/g)].map(([, name, , value]) => [name!, value!]));
    const { name, value } = attrs;
    if (name === undefined || value === undefined) continue;
    if ((name === 'DB_URL' || name === 'DATABASE_URL') && value.trim()) return null;
    if (name !== 'DB_CONNECTION' && name !== 'DB_DATABASE') continue;
    if (values.has(name) && values.get(name) !== value) return null;
    values.set(name, value);
  }
  const connection = values.get('DB_CONNECTION') ?? '';
  const database = values.get('DB_DATABASE') ?? '';
  // keyword-ok: a configuration value, checked for the shape of a name or path
  if (!connectionKind(connection) || connection !== connection.trim() || !/^[^\0\r\n]{1,200}$/.test(database) || database !== database.trim() || database === ':memory:') return null;
  return { connection, database };
}

/** Laravel reads a cached configuration instead of the environment, so the run could not be pinned to a database. */
function configCached(dir: string): boolean {
  return isFile(join(dir, 'bootstrap/cache/config.php'));
}

/** What a configuration that is not in-memory names for approval; null when the folder cannot be pinned. */
function approvable(config: string | null, dir: string): TestDatabase | null {
  return config === null || configCached(dir) ? null : configDatabase(config);
}

/** The database a person approved for this project's tests (`settings.testDatabase`), else null. */
export function approvedTestDatabase(settings: Record<string, unknown>): TestDatabase | null {
  const own = settings.testDatabase;
  if (typeof own !== 'object' || own === null) return null;
  const { connection, database } = own as Record<string, unknown>;
  return typeof connection === 'string' && connection && typeof database === 'string' && database ? { connection, database } : null;
}

/** Whether a test resets its database; a suite too big to read through counts as one that does. */
function resetsDatabase(dir: string): boolean {
  const files = testFiles(dir);
  if (files.length >= MAX_TEST_FILES) return true;
  return files.some((path) => {
    try {
      return RESETS_DATABASE.test(phpCode(readFileSync(path, 'utf8')));
    } catch {
      return false;
    }
  });
}

function phpDetection(dir: string, approved: TestDatabase | null): TestDetection | null {
  const config = readText(dir, 'phpunit.xml') ?? readText(dir, 'phpunit.xml.dist');
  if (config === null || !isFolder(join(dir, 'tests'))) return null;
  const argv = isFile(join(dir, 'artisan')) ? ['php', 'artisan', 'test'] : ['php', 'vendor/bin/phpunit'];
  if (hasMemoryDatabase(config) || !resetsDatabase(dir)) return { kind: 'command', argv };
  const database = approvable(config, dir);
  if (sameDatabase(database, approved)) return { kind: 'command', argv, database: database! };
  return { kind: 'unsafe', argv, reason: 'resets_database', ...(database ? { database } : {}) };
}

/** Read only the configuration this PHP invocation selects. An absent or ambiguous override
 * cannot inherit a safe default. Keep the complete trait scan: a filter does not prove that
 * shared TestCase/Pest/bootstrap code will not reset a database. */
function phpConfigurations(text: string, dir: string): (string | null)[] {
  const configs: (string | null)[] = [];
  for (const match of text.matchAll(/(?:^|[\s"'])(?:[^\s"']*\/)?(?:artisan\s+test|phpunit(?:\.phar)?|pest)(?=\s|$|["'])/g)) {
    const tail = text.slice(match.index + match[0].length).split(/[;&|\r\n]/, 1)[0]!;
    const words = [...tail.matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)/g)].map(([, double, single, bare]) => double ?? single ?? bare!);
    let selected: string | undefined;
    let invalid = words.includes('--no-configuration');
    for (let at = 0; at < words.length; at++) {
      const word = words[at]!;
      if (word === '--') break;
      let value: string | undefined;
      if (word === '-c' || word === '--configuration') value = words[++at] ?? '';
      else if (word.startsWith('--configuration=')) value = word.slice('--configuration='.length);
      else if (word.startsWith('-c') && word.length > 2) value = word.slice(2);
      if (value !== undefined) {
        if (selected !== undefined || !value || value.startsWith('-')) invalid = true;
        selected = value;
      }
    }
    if (invalid) configs.push(null);
    else if (selected === undefined) configs.push(readText(dir, 'phpunit.xml') ?? readText(dir, 'phpunit.xml.dist'));
    else {
      const path = resolve(dir, selected);
      configs.push(isFolder(path)
        ? readText(path, 'phpunit.xml') ?? readText(path, 'phpunit.xml.dist')
        : readText(dirname(path), path.slice(dirname(path).length + 1)));
    }
  }
  return configs;
}

/** Check the selected command, including common npm script references and lifecycle hooks.
 * Deliberately bounded: this does not attempt to infer arbitrary programs' side effects.
 * `approved`: the database a person approved; a suite whose every resetting configuration names
 * exactly it is a command. A destructive command is never one. */
export function checkedCommand(argv: string[], dir: string, selectedConfigs?: (string | null)[], approved: TestDatabase | null = null): TestDetection {
  let scripts: Record<string, unknown> = {};
  try {
    const pkg = JSON.parse(readText(dir, 'package.json') ?? '{}');
    if (pkg.scripts && typeof pkg.scripts === 'object') scripts = pkg.scripts;
  } catch { /* No readable package script; inspect the command itself. */ }
  const visited = new Set<string>();
  /** What each resetting configuration read so far names; a destructive command leaves nothing to approve. */
  const named: (TestDatabase | null)[] = [];
  let destructive = false;
  const unsafe = (text: string): boolean => {
    if (destructiveDatabaseCommand(text)) {
      destructive = true;
      return true;
    }
    const configs = phpConfigurations(text, dir);
    selectedConfigs?.push(...configs);
    const resetting = configs.filter(config => config === null || !hasMemoryDatabase(config));
    if (resetting.length && resetsDatabase(dir)) {
      const targets = resetting.map(config => approvable(config, dir));
      named.push(...targets);
      if (!targets.every(target => sameDatabase(target, approved))) return true;
    }
    for (const match of text.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+/g)) {
      const reference = text.slice(match.index + match[0].length).split(/[;&|\r\n]/, 1)[0]!;
      const words = parseCommandLine(reference) ?? [];
      let at = 0;
      // Only known flags without operands may be skipped. Unknown flags (especially --prefix,
      // --cwd and --filter) must not turn their operand into a script in this package.
      const skipFlags = () => {
        while (/^(?:--(?:silent|quiet|if-present)|-[sq])$/.test(words[at] ?? '')) at++;
      };
      skipFlags();
      if (words[at] === 'run' || words[at] === 'run-script') { at++; skipFlags(); }
      const script = /^[\w.:][\w:.-]*/.exec(words[at] ?? '')?.[0];
      if (!script) continue;
      const forwarded = words.slice(at + 1);
      if (forwarded[0] === '--') forwarded.shift();
      for (const name of [`pre${script}`, script, `post${script}`]) {
        if (visited.has(name)) continue;
        visited.add(name);
        const body = scripts[name];
        if (typeof body === 'string' && unsafe(name === script && forwarded.length ? `${body} ${commandLine(forwarded)}` : body)) return true;
        visited.delete(name);
      }
    }
    return false;
  };
  if (unsafe(commandLine(argv))) {
    const database = destructive || !named.length || !named.every(target => sameDatabase(target, named[0])) ? null : named[0]!;
    return { kind: 'unsafe', argv, reason: 'resets_database', ...(database ? { database } : {}) };
  }
  // Every resetting configuration named the approved database, or none resets one.
  return { kind: 'command', argv, ...(named.length ? { database: approved! } : {}) };
}

/** The test command this folder's files show; `approved` is the database a person approved for the tests. */
export function detectTestCommand(dir: string, approved: TestDatabase | null = null): TestDetection {
  const node = nodeCommand(dir);
  if (node) return checkedCommand(node, dir, undefined, approved);
  return phpDetection(dir, approved) ?? { kind: 'none' };
}

/** The standalone typecheck command this folder's files show when the test script does not already run it. */
export function detectTypecheckCommand(dir: string): TestDetection {
  const node = nodeTypecheckCommand(dir);
  return node ? checkedCommand(node, dir) : { kind: 'none' };
}

/** The project's own `testCommand`: an argv list of non-empty strings, else null. */
export function ownTestCommand(settings: Record<string, unknown>): string[] | null {
  return argvOf(settings.testCommand);
}

function argvOf(own: unknown): string[] | null {
  return Array.isArray(own) && own.length > 0 && own.every((part) => typeof part === 'string' && part.length > 0) ? own as string[] : null;
}

/** The project's own `testCommand` when it has one, else the folder's; `false` switches the tests off. */
export function resolveTestCommand(settings: Record<string, unknown>, dir: string): TestResolution {
  if (settings.testCommand === false) return { kind: 'off', source: 'setting' };
  const own = ownTestCommand(settings);
  const approved = approvedTestDatabase(settings);
  return own ? { ...checkedCommand(own, dir, undefined, approved), source: 'setting' } : { ...detectTestCommand(dir, approved), source: 'detected' };
}

/** Both task and integration checks use the project's affected command by default. An explicit
 * full-scope request wins. When no affected command exists, retain the project's usual command
 * and record that fallback instead of claiming dependency-aware test discovery. */
export function selectTestCommand(settings: Record<string, unknown>, dir: string, scope: 'all' | 'affected' = 'affected'): {
  resolution: TestResolution; scope: 'all' | 'affected'; fallback: boolean;
} {
  const affected = argvOf(settings.testCommandAffected);
  if (settings.testCommand !== false && scope === 'affected' && affected) {
    return { resolution: { ...checkedCommand(affected, dir, undefined, approvedTestDatabase(settings)), source: 'setting' }, scope: 'affected', fallback: false };
  }
  const resolution = resolveTestCommand(settings, dir);
  return { resolution, scope: 'all', fallback: scope === 'affected' && resolution.kind === 'command' };
}

/** How long a step's or a merge's typecheck or test command may run before it is stopped. */
export const CHECK_TIME_LIMIT_MS = 15 * 60_000;

/**
 * Whether a step's check may run the tests the developer named for its change (workflow/affectedTests.ts): only where
 * the project's tests are on and the person set no affected command of their own, which always wins.
 */
export function namedTestsAllowed(settings: Record<string, unknown>): boolean {
  return settings.testCommand !== false && !argvOf(settings.testCommandAffected);
}

/** The developer's named tests as the step's affected check, refused like any command that would reset a database. */
export function namedTestCommand(argv: string[], dir: string, settings: Record<string, unknown>): ReturnType<typeof selectTestCommand> {
  return { resolution: { ...checkedCommand(argv, dir, undefined, approvedTestDatabase(settings)), source: 'setting' }, scope: 'affected', fallback: false };
}

/** The pre-review fast gate commands: an optional typecheck gate followed by the selected test command. */
export function selectPreReviewCommands(settings: Record<string, unknown>, dir: string, scope: 'all' | 'affected' = 'affected'): {
  typecheck: TestDetection | null;
  test: ReturnType<typeof selectTestCommand>;
} {
  const test = selectTestCommand(settings, dir, scope);
  if (settings.testCommand === false || settings.typecheckCommand === false) return { typecheck: null, test };
  const ownTypecheck = argvOf(settings.typecheckCommand);
  if (ownTypecheck) return { typecheck: checkedCommand(ownTypecheck, dir), test };
  if (test.resolution.source !== 'detected') return { typecheck: null, test };
  const detected = detectTypecheckCommand(dir);
  return { typecheck: detected.kind === 'none' ? null : detected, test };
}

/**
 * The tests' environment. A Laravel worktree has no `.env` (copying one would hand the tests the
 * real database), and a feature test cannot boot without an app key: it gets a throwaway one.
 */
export function testEnv(cwd: string, argv?: string[]): NodeJS.ProcessEnv {
  const configs: (string | null)[] = [];
  if (argv) checkedCommand(argv, cwd, configs);
  else configs.push(readText(cwd, 'phpunit.xml') ?? readText(cwd, 'phpunit.xml.dist'));
  const memoryOnly = configs.length > 0 && configs.every(config => config !== null && hasMemoryDatabase(config));
  // The host's DB_* values must not redirect an explicitly in-memory suite to a real database.
  const env = memoryOnly ? { ...process.env, DB_CONNECTION: 'sqlite', DB_DATABASE: ':memory:', DB_URL: '', DATABASE_URL: '' } : process.env;
  if (!isFile(join(cwd, 'artisan')) || isFile(join(cwd, '.env'))) return env;
  return { ...env, APP_KEY: `base64:${randomBytes(32).toString('base64')}` };
}

/** The project keys a run on an approved database gets: none that names a database, so nothing leads the run to another one. */
export function keysBesideTestDatabase(keys: Record<string, string>): Record<string, string> {
  // keyword-ok: environment variable names
  return Object.fromEntries(Object.entries(keys).filter(([name]) => !/^(?:DB_|DATABASE_)/i.test(name)));
}

/** A suite whose approved database this run cannot be given (launch/programs.ts `testDatabaseAccess`): not run, and nothing left to approve. */
export function withoutTestDatabase<T extends { resolution: TestResolution }>(selected: T): T {
  const { resolution } = selected;
  if (resolution.kind !== 'command' || !resolution.database) return selected;
  return { ...selected, resolution: { kind: 'unsafe', argv: resolution.argv, reason: 'resets_database', source: resolution.source } };
}

const databaseQueues = new Map<string, Promise<unknown>>();

/**
 * Runs `work` when no other test run of this runtime uses the same database: two suites that
 * reset one database at the same time fail each other. Without a database it runs at once.
 */
export async function withTestDatabase<T>(database: TestDatabase | undefined, work: () => Promise<T>): Promise<T> {
  if (!database) return work();
  const key = `${database.connection}\0${database.database}`;
  const before = databaseQueues.get(key) ?? Promise.resolve();
  const run = before.then(work, work);
  const settled = run.catch(() => undefined);
  databaseQueues.set(key, settled);
  try {
    return await run;
  } finally {
    if (databaseQueues.get(key) === settled) databaseQueues.delete(key);
  }
}

/**
 * `not_started`: a configured check could not start; it is never accepted as passing.
 * `timed_out`: it ran into the time limit and was stopped; nothing failed, and nothing is proved either.
 * `stood_in`: it cannot run here, and the project lead let an independent review verify the criteria instead.
 * `inherited`: it failed, and the commit the work started from fails it the same way (baseCheck.ts): not the change's to fix.
 */
export type TestsResult = 'passed' | 'failed' | 'none' | 'unsafe' | 'off' | 'not_started' | 'timed_out' | 'stood_in' | 'inherited';
const RESULTS: readonly string[] = ['passed', 'failed', 'none', 'unsafe', 'off', 'not_started', 'timed_out', 'stood_in', 'inherited'];

/** A `tests.finished` event's result and command; one from before results were recorded reads from `passed` and `skipped`. */
export function testsOf(payload: Record<string, unknown>): { result: TestsResult; command: string[] | null } {
  const result = typeof payload.result === 'string' && RESULTS.includes(payload.result) ? payload.result as TestsResult
    : payload.skipped === true ? 'none' : payload.passed === true ? 'passed' : 'failed';
  const command = Array.isArray(payload.command) && payload.command.every((part) => typeof part === 'string') ? payload.command as string[] : null;
  return { result, command };
}

/**
 * Only recognizable prose documentation: a change of these alone needs no check. Tests, configs,
 * lockfiles, MDX, scripts and unfamiliar paths do, whatever the step that wrote them is called.
 */
export function proseOnly(paths: string[]): boolean {
  return paths.every((path) => /^(?:docs?\/.*\.(?:md|rst|txt)|(?:readme|changelog|contributing|license)(?:\.(?:md|rst|txt))?)$/i.test(path));
}

/** An argv as one line for a person; a part with a space is quoted. */
export function commandLine(argv: string[]): string {
  return argv.map((part) => (/\s/.test(part) ? `"${part}"` : part)).join(' ');
}

/**
 * A command a person typed, as `commandLine` shows one: words split on whitespace, a part in double
 * quotes kept whole (no shell, no escapes); null when nothing is left.
 */
export function parseCommandLine(text: string): string[] | null {
  const words = [...text.matchAll(/"([^"]*)"|(\S+)/g)].map(([, quoted, word]) => quoted ?? word!);
  return words.length ? words : null;
}
