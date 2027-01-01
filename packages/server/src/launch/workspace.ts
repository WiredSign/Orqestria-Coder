/**
 * Workspace preparation for "Open project" (spec "Task mode"): what Orqestria puts into a task's
 * git worktree before it starts the project, and how it takes it back.
 *
 * - `.env`: the main checkout's `.env` with the recipe's overrides, written into the worktree only
 *   when git ignores it there (otherwise it would show up as a change) and never into the main one.
 * - Dependency folders (`node_modules`, `vendor`): cloned from the main checkout, copy-on-write where
 *   the volume supports it. A folder that already exists in the worktree is never cloned over, and a
 *   link is never followed: the Preview phase links the project's own `node_modules` while it runs,
 *   and installing through that link would write into the person's checkout.
 * - `git status` stays as it was: `snapshot` before a step, `enforceClean` after it puts tracked files
 *   back and reports what the step left behind, and the tracked changes it could not undo apart. It
 *   deletes nothing; `removePlaced` removes, at stop, exactly what Orqestria recorded as placed.
 *
 * Nothing here writes into `repoPath`, and no secret value is put into an error message.
 */
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { m, type LocalizedString } from '@orqestria/i18n';
import { runProcess } from '@orqestria/providers';
import { git } from '../git.ts';
import { cloneThroughLocal } from './localPackages.ts';

/**
 * A launch step could not go on. `fault` says whose problem it is: the task's code or this machine's
 * setup. Like DomainError, it takes a LocalizedString: m.srv_launch_…(), or verbatim() for tool output.
 */
export class LaunchError extends Error {
  declare message: LocalizedString;
  readonly fault: 'task' | 'environment';
  /** The step's or service's process ended on its own (an exit code, a crash): its output says why. */
  readonly exited: boolean;

  constructor(message: LocalizedString, fault: 'task' | 'environment', exited = false) {
    super(message);
    this.name = 'LaunchError';
    this.fault = fault;
    this.exited = exited;
  }
}

/** Copying a dependency folder may be big; the same bound as a setup step. */
const COPY_TIMEOUT_MS = 10 * 60_000;

// ---------------------------------------------------------------------------------------------
// .env text

const LINE = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_.-]*)(\s*=\s*)(.*)$/;
const KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
/** Characters a dotenv reader takes as they are, with no quotes. */
const PLAIN_VALUE = /^[A-Za-z0-9_@%+=:,./-]*$/;

interface DotenvEntry {
  key: string;
  value: string;
  raw?: string;
  quote?: string;
  /** The line the entry starts on and the line it ends on (a quoted value may run over several). */
  from: number;
  to: number;
  /** What came before the key on its first line: indentation and `export `. */
  prefix: string;
}

function splitLines(text: string): string[] {
  return text === '' ? [] : text.split(/\r?\n/);
}

/** Index of the quote that closes `text`, or -1. Only a double-quoted value has escapes. */
function closingQuote(text: string, quote: string): number {
  for (let i = 0; i < text.length; i++) {
    if (quote === '"' && text[i] === '\\') i++;
    else if (text[i] === quote) return i;
  }
  return -1;
}

function unescapeDouble(text: string): string {
  return text.replace(/\\(["\\nr$])/g, (_all, char: string) => (char === 'n' ? '\n' : char === 'r' ? '\r' : char));
}

function scanDotenv(lines: string[]): DotenvEntry[] {
  const entries: DotenvEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const match = LINE.exec(lines[i]!);
    if (!match) continue;
    const prefix = match[1]!;
    const key = match[2]!;
    const rest = match[4]!;
    const quote = rest[0];
    if (quote === '"' || quote === "'") {
      let body = rest.slice(1);
      let end = i;
      let close = closingQuote(body, quote);
      while (close === -1 && end + 1 < lines.length) {
        end++;
        body += `\n${lines[end]!}`;
        close = closingQuote(body, quote);
      }
      if (close !== -1) {
        const raw = body.slice(0, close);
        entries.push({ key, raw, quote, value: quote === '"' ? unescapeDouble(raw) : raw, from: i, to: end, prefix });
        i = end;
        continue;
      }
      // A quote that never closes: only its own line is the value, the file is not swallowed.
      entries.push({ key, quote, value: rest.slice(1), from: i, to: i, prefix });
      continue;
    }
    entries.push({ key, value: rest.replace(/\s+#.*$/, '').trim(), from: i, to: i, prefix });
  }
  return entries;
}

/** The `KEY=value` pairs of a `.env` file. A key that appears twice keeps its last value. */
export function parseDotenv(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const entry of scanDotenv(splitLines(text))) values.set(entry.key, entry.value);
  return values;
}

/** Resolve launch configuration without shell evaluation or access to runtime secrets.
 * File definitions win, including empty values. Only host identity/path variables are inherited.
 * Single quotes are literal; shell parameter operators are deliberately unsupported.
 */
export function resolveDotenv(text: string): Map<string, string> {
  const entries = new Map(scanDotenv(splitLines(text)).map(entry => [entry.key, entry]));
  const resolved = new Map<string, string>();
  const visiting = new Set<string>();
  const inherited = new Set(['USER', 'LOGNAME', 'HOME', 'TMPDIR']);
  const invalid = (key: string): never => { throw new LaunchError(m.srv_launch_env_reference_invalid({ key }), 'environment'); };
  const resolveKey = (key: string, owner: string): string => {
    if (resolved.has(key)) return resolved.get(key)!;
    const entry = entries.get(key);
    if (!entry) {
      const value = inherited.has(key) ? process.env[key] : undefined;
      return value === undefined ? invalid(owner) : value;
    }
    if (visiting.has(key)) return invalid(owner);
    visiting.add(key);
    const value = entry.quote === "'" ? entry.value : (entry.raw ?? entry.value).replace(
      /\\[\s\S]|\$\{[^}]*\}?|\$[A-Za-z_][A-Za-z0-9_]*/g,
      token => {
        if (token.startsWith('\\')) {
          if (token === '\\$') return '$';
          return entry.quote === '"' ? unescapeDouble(token) : token;
        }
        const name = token.startsWith('${') ? token.slice(2, -1) : token.slice(1);
        if ((token.startsWith('${') && !token.endsWith('}')) || !KEY.test(name)) return invalid(key);
        return resolveKey(name, key);
      },
    );
    visiting.delete(key);
    resolved.set(key, value);
    return value;
  };
  for (const key of entries.keys()) resolveKey(key, key);
  return resolved;
}

/** A value as a dotenv reader gets it back: bare when it can be, quoted when not, never over a line break. */
function dotenvValue(value: string): string {
  if (PLAIN_VALUE.test(value)) return value;
  if (!/['\r\n]/.test(value)) return `'${value}'`;
  return `"${value.replace(/[\\"$]/g, '\\$&').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;
}

/**
 * `base` with `overrides` applied: a key that is already there is replaced where it stands (every
 * copy of it), the others are appended, and everything else, comments and blank lines included,
 * stays byte for byte.
 */
export function renderDotenv(base: string, overrides: Record<string, string>): string {
  for (const key of Object.keys(overrides)) {
    if (!KEY.test(key)) throw new LaunchError(m.srv_launch_env_key_invalid({ key: JSON.stringify(key) }), 'task');
  }
  const eol = base.includes('\r\n') ? '\r\n' : '\n';
  const lines = splitLines(base);
  const endsWithNewline = lines.length > 0 && lines[lines.length - 1] === '';
  if (endsWithNewline) lines.pop();
  const starts = new Map(scanDotenv(lines).map((entry) => [entry.from, entry]));
  const wanted = new Map(Object.entries(overrides));
  const done = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const entry = starts.get(i);
    if (entry && wanted.has(entry.key)) {
      out.push(`${entry.prefix}${entry.key}=${dotenvValue(wanted.get(entry.key)!)}`);
      done.add(entry.key);
      i = entry.to;
    } else {
      out.push(lines[i]!);
    }
  }
  let appended = false;
  for (const [key, value] of wanted) {
    if (done.has(key)) continue;
    out.push(`${key}=${dotenvValue(value)}`);
    appended = true;
  }
  if (out.length === 0) return '';
  return out.join(eol) + (endsWithNewline || appended ? eol : '');
}

// ---------------------------------------------------------------------------------------------
// Paths

function leaves(from: string, to: string): boolean {
  const back = relative(from, to);
  return back === '..' || back.startsWith(`..${sep}`) || isAbsolute(back);
}

/** The real path of the nearest folder at or above `path` that exists. */
async function nearestReal(path: string): Promise<string> {
  let current = path;
  for (;;) {
    try {
      return await realpath(current);
    } catch (error) {
      const parent = dirname(current);
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === current) throw error;
      current = parent;
    }
  }
}

/** `rel` inside `root`, as an absolute path. Refused when it is empty, is `root`, or leaves it, also through a link in a parent folder. */
async function resolveInside(root: string, rel: string): Promise<string> {
  const full = resolve(root, rel);
  if (rel === '' || full === resolve(root) || leaves(resolve(root), full)) {
    throw new LaunchError(m.srv_launch_path_outside({ path: JSON.stringify(rel), root }), 'environment');
  }
  if (leaves(await realpath(root), await nearestReal(dirname(full)))) {
    throw new LaunchError(m.srv_launch_path_link_outside({ path: JSON.stringify(rel), root }), 'environment');
  }
  return full;
}

function codeOf(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? m.srv_launch_unknown_error();
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return false;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// .env

/** Whether git ignores `path` in `cwd` (`git check-ignore -q`). A tracked file is not ignored. */
export async function isIgnored(cwd: string, path: string): Promise<boolean> {
  const result = await git(cwd, ['check-ignore', '-q', '--', path], { allowFailure: true });
  return result.exitCode === 0;
}

/**
 * Writes `<cwd>/.env`: `taskEnvSource` with `overrides` applied. Throws a LaunchError (fault
 * `environment`) and writes nothing when git does not ignore `.env` in the worktree or there is no
 * source. A `.env` that is a link is replaced, not written through.
 */
/** The templates a project keeps its `.env` in, in the order they are looked for. */
const ENV_TEMPLATES = ['.env.example', '.env.sample', '.env.dist', '.env.template'] as const;

/** The template a missing `.env` in `dir` is made from; null when there is none. Only a plain file: a committed link could lead anywhere on the host. */
export function envTemplateOf(dir: string): string | null {
  return ENV_TEMPLATES.find((file) => lstatSync(join(dir, file), { throwIfNoEntry: false })?.isFile()) ?? null;
}

/**
 * The file in a task's own folder its `.env` can come from, for a project whose main checkout has none yet (its first
 * task: nothing is merged): a template, else the `.env` the task made. Only a plain file: a link an agent made could lead
 * anywhere on the host.
 */
function ownEnvSourceOf(cwd: string): string | null {
  return [...ENV_TEMPLATES, '.env'].find((file) => lstatSync(join(cwd, file), { throwIfNoEntry: false })?.isFile()) ?? null;
}

/**
 * The file a task's `.env` is made from: the main checkout's `.env` or template, else the task's own (`ownEnvSourceOf`).
 * Null when there is none.
 */
export function taskEnvSource(repoPath: string, cwd: string): { file: string; path: string } | null {
  const main = existsSync(join(repoPath, '.env')) ? '.env' : envTemplateOf(repoPath);
  if (main !== null) return { file: main, path: join(repoPath, main) };
  const own = ownEnvSourceOf(cwd);
  return own === null ? null : { file: own, path: join(cwd, own) };
}

export async function writeTaskEnv(input: { cwd: string; repoPath: string; overrides: Record<string, string> }): Promise<void> {
  const { cwd, repoPath, overrides } = input;
  if ((await realpath(cwd)) === (await realpath(repoPath))) {
    throw new LaunchError(m.srv_launch_env_task_is_project(), 'environment');
  }
  if (!(await isIgnored(cwd, '.env'))) {
    throw new LaunchError(m.srv_launch_env_not_ignored(), 'environment');
  }
  const source = taskEnvSource(repoPath, cwd)?.path ?? join(repoPath, '.env');
  let base: string;
  try {
    base = await readFile(source, 'utf8');
  } catch (error) {
    const message = codeOf(error) === 'ENOENT'
      ? m.srv_launch_env_main_missing({ path: source })
      : m.srv_launch_env_main_unreadable({ code: codeOf(error), path: source });
    throw new LaunchError(message, 'environment');
  }
  const target = join(cwd, '.env');
  const text = renderDotenv(base, overrides);
  try {
    await rm(target, { force: true });
    await writeFile(target, text, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    throw new LaunchError(m.srv_launch_env_write_failed({ path: target, code: codeOf(error) }), 'environment');
  }
}

// ---------------------------------------------------------------------------------------------
// Dependency folders

/** What `<cwd>/<dir>` is: nothing, a folder, or a link (even one that leads nowhere). */
export async function dependencyState(cwd: string, dir: string): Promise<'missing' | 'present' | 'symlink'> {
  const path = await resolveInside(cwd, dir);
  try {
    return (await lstat(path)).isSymbolicLink() ? 'symlink' : 'present';
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return 'missing';
    throw error;
  }
}

async function copyTree(from: string, to: string, flags: string[]): Promise<{ ok: boolean; timedOut: boolean; stderr: string }> {
  const result = await runProcess('cp', [...flags, from, to], { cwd: dirname(to), timeoutMs: COPY_TIMEOUT_MS });
  return { ok: result.exitCode === 0, timedOut: result.timedOut, stderr: result.stderr };
}

/**
 * Whether a dependency folder holds packages, not just tool caches (.cache, .vitest-cache): a package name never starts
 * with a dot. An empty or cache-only folder (Orqestria Finance, 2026-12-15) is no install, wherever it is asked.
 */
export function holdsPackages(dir: string): boolean {
  try { return readdirSync(dir).some((name) => !name.startsWith('.')); } // keyword-ok: file names
  catch { return false; }
}

/** Copies a folder to a new place: a copy-on-write clone, a plain copy when the volume cannot clone. Whether it worked. */
export async function cloneTree(from: string, to: string): Promise<boolean> {
  await mkdir(dirname(to), { recursive: true });
  if ((await copyTree(from, to, ['-c', '-R'])).ok) return true;
  await rm(to, { recursive: true, force: true });
  if ((await copyTree(from, to, ['-R'])).ok) return true;
  await rm(to, { recursive: true, force: true });
  return false;
}

/**
 * Deletes a folder Orqestria made. A package may ship a folder nobody can enter (pngjs ships `drw-r--r--`), which
 * stops a plain recursive delete: such folders are opened up for their owner, never following a link, and the delete
 * runs again.
 */
export function removeTree(path: string): void {
  try { rmSync(path, { recursive: true, force: true }); return; }
  catch (error) { if (!['EACCES', 'EPERM', 'ENOTEMPTY'].includes(codeOf(error) ?? '')) throw error; }
  const openUp = (dir: string): void => {
    try { chmodSync(dir, 0o700); } catch { return; }
    for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) openUp(join(dir, entry.name));
  };
  openUp(path);
  rmSync(path, { recursive: true, force: true });
}

/**
 * Copies `<repoPath>/<dir>` to `<cwd>/<dir>`: `cp -c -R` (a copy-on-write clone), then `cp -R` when
 * the clone fails; packages on another volume come through one local copy (localPackages.ts). 'absent' when the main checkout has no such folder. Only for a folder that is
 * missing in the worktree: an existing one, a link included, is an error and is left as it is. A
 * folder git does not ignore is an error too (`environment`, naming `.gitignore`), and nothing is written.
 * `beforeCopy` runs once every check has passed, right before anything is written, so the caller
 * can record the folder as its own first: a copy cut short then still gets removed.
 */
export async function cloneDependency(repoPath: string, cwd: string, dir: string, beforeCopy?: () => void | Promise<void>): Promise<'cloned' | 'copied' | 'absent'> {
  const target = await resolveInside(cwd, dir);
  if (await exists(target)) {
    throw new LaunchError(m.srv_launch_dep_exists({ dir }), 'environment');
  }
  const source = await resolveInside(repoPath, dir);
  let from: string;
  try {
    if (!(await stat(source)).isDirectory()) return 'absent';
    // A folder the project itself links to is copied as the real folder: a link would lead back into it.
    from = await realpath(source);
    // Copied, a folder without packages would pass for installed ones and keep the install from running.
    if (!holdsPackages(from)) return 'absent';
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return 'absent';
    throw error;
  }
  // Only what git ignores is written, so a clone cannot show up as untracked files.
  if (!(await isIgnored(cwd, `${relative(cwd, target)}/`))) {
    throw new LaunchError(m.srv_launch_dep_not_ignored({ dir }), 'environment');
  }
  await beforeCopy?.();
  await mkdir(dirname(target), { recursive: true });
  if (await cloneThroughLocal(from, target)) return 'cloned';
  const clone = await copyTree(from, target, ['-c', '-R']);
  if (clone.ok) return 'cloned';
  // A failed clone can leave part of the folder behind, and `cp -R` onto it would nest the copy.
  await rm(target, { recursive: true, force: true });
  if (!clone.timedOut) {
    const copy = await copyTree(from, target, ['-R']);
    if (copy.ok) return 'copied';
    await rm(target, { recursive: true, force: true });
    throw new LaunchError(m.srv_launch_dep_copy_failed({ dir, reason: lastLine(copy.stderr) }), 'environment');
  }
  throw new LaunchError(m.srv_launch_dep_copy_slow({ dir }), 'environment');
}

function lastLine(text: string): string {
  return text.trim().split('\n').slice(-1)[0] || m.srv_launch_cp_failed();
}

/** SHA-256 of a file's bytes, hex; null when there is no such file. */
export function fileHash(path: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch (error) {
    const code = codeOf(error);
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// git status

/**
 * Changed and untracked files by path, with their two-letter status, from `git status --porcelain=v1 -z`.
 * Unlike `worktreeChanges` in preview.ts, a git that fails is an error here: an empty answer would read
 * as "clean", and `enforceClean` would then take every file the person had changed for the step's own work.
 */
export async function statusEntries(cwd: string): Promise<Map<string, string>> {
  const result = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { allowFailure: true });
  if (result.exitCode !== 0) {
    const why = result.exitCode === null ? m.srv_launch_git_not_finished() : lastLine(result.stderr);
    throw new LaunchError(m.srv_launch_git_status_failed({ path: cwd, reason: why }), 'environment');
  }
  const changes = new Map<string, string>();
  const parts = result.stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!;
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    changes.set(entry.slice(3), code);
    if (code.includes('R') || code.includes('C')) i++; // the next field is where it was renamed or copied from
  }
  return changes;
}

/** The worktree's changed and untracked files as sorted "XY path" lines, as `git status --porcelain` shows them. Throws a LaunchError when git cannot tell. */
export async function snapshot(cwd: string): Promise<string[]> {
  const lines: string[] = [];
  for (const [path, code] of await statusEntries(cwd)) lines.push(`${code} ${path}`);
  return lines.sort();
}

/**
 * After a step: what changed since `baseline` (a `snapshot`) is undone where it can be. A tracked
 * file the step changed is restored with `git checkout`. A new untracked file is a stray: it is
 * listed and left where it is, because only `removePlaced` deletes. What the baseline already had,
 * with the same status, is not touched. A tracked change that cannot be undone (a staged one, for
 * example) is listed in `unrestored`, never as a stray: removing it would delete a file of the branch.
 * Throws a LaunchError, and restores nothing it has not read, when git cannot report the status.
 */
export async function enforceClean(cwd: string, baseline: string[]): Promise<{ restored: string[]; strays: string[]; unrestored: string[] }> {
  const known = new Map(baseline.map((line) => [line.slice(3), line.slice(0, 2)]));
  const tracked: string[] = [];
  const strays: string[] = [];
  for (const [path, code] of await statusEntries(cwd)) {
    if (known.get(path) === code) continue;
    (code === '??' ? strays : tracked).push(path);
  }
  const restored: string[] = [];
  const unrestored: string[] = [];
  if (tracked.length > 0) {
    // Literal, so a file name with a wildcard in it cannot also restore somebody else's file.
    const safe: string[] = [];
    for (const path of tracked) if (!(await containsDatabase(join(cwd, path)))) safe.push(path);
    if (safe.length > 0) await git(cwd, ['--literal-pathspecs', 'checkout', '--', ...safe], { allowFailure: true });
    const after = await statusEntries(cwd);
    // Back as git has it (clean) or as the baseline had it, or not.
    for (const path of tracked) {
      const now = after.get(path);
      (now === undefined || now === known.get(path) ? restored : unrestored).push(path);
    }
  }
  return { restored: restored.sort(), strays: strays.sort(), unrestored: unrestored.sort() };
}

/** Start of the folder a check's own start data lives in, inside the throwaway folder the check runs in: it goes with that folder (service.ts `prepare`). */
export const TRY_DIR = '.orqestria-try-';

/**
 * Removes what Orqestria placed in the worktree, by path relative to it. A path that leaves the
 * worktree is refused, and then nothing is removed. A worktree that is already gone has nothing
 * left to remove: teardown runs this after `git worktree remove` has deleted the folder.
 */
export async function removePlaced(cwd: string, placed: string[]): Promise<void> {
  try {
    await realpath(cwd);
  } catch (error) {
    const code = codeOf(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    throw error;
  }
  const paths: string[] = [];
  for (const path of placed) paths.push(await resolveInside(cwd, path));
  for (const path of paths) {
    if (await containsDatabase(path)) throw new LaunchError(m.execution_policy_launch_data_retained({ path }), 'environment');
  }
  for (const path of paths) await rm(path, { recursive: true, force: true });
}

/** Protect recognizable database files, including extensionless SQLite, before automatic cleanup.
 * Do not follow links: unlinking a link does not delete its target. Unknown file formats still
 * require the agent's data-retention policy; this narrow check is not arbitrary storage analysis.
 */
export async function containsDatabase(path: string): Promise<boolean> {
  if (/\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$/i.test(path)) return true;
  let info;
  try { info = await lstat(path); }
  catch (error) { if (codeOf(error) === 'ENOENT') return false; throw error; }
  if (info.isSymbolicLink()) return false;
  if (info.isDirectory()) {
    for (const name of await readdir(path)) if (await containsDatabase(join(path, name))) return true;
    return false;
  }
  if (!info.isFile() || info.size < 16) return false;
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(16);
    await file.read(header, 0, header.length, 0);
    return header.toString('ascii') === 'SQLite format 3\0';
  } finally { await file.close(); }
}
