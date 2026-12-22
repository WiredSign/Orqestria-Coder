/** Git through argv (no shell), never prompting for credentials, with a bounded runtime. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { lstat, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { m } from '@orqestria/i18n';
import { runProcess } from '@orqestria/providers';
import { DomainError } from './errors.ts';

export interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  /** git printed more than the output bound: the rest of stdout is missing, perhaps from the middle of a record. */
  truncated: boolean;
}

/** Config entries (key, value), as `-c key=value` would set them. */
export type GitConfig = ReadonlyArray<readonly [key: string, value: string]>;

/**
 * `env` with `config` after the GIT_CONFIG_COUNT entries it has already: config through the
 * environment overrides every config file (a later entry wins, `-c` on a call wins over all), and
 * no key or value is parsed out of an argument, so any filter name a repository uses fits.
 */
export function withConfig(env: NodeJS.ProcessEnv, config: GitConfig): NodeJS.ProcessEnv {
  if (config.length === 0) return env;
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  const first = Number.isSafeInteger(count) && count > 0 ? count : 0;
  const out: NodeJS.ProcessEnv = { ...env, GIT_CONFIG_COUNT: String(first + config.length) };
  config.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${first + i}`] = key;
    out[`GIT_CONFIG_VALUE_${first + i}`] = value;
  });
  return out;
}

/**
 * What every git command gets on top of the server's environment. That environment is read at each
 * call, never copied once: the setup assistant puts Git on the server's PATH while it runs
 * (refreshSystemPath), and the next git command must find it there.
 */
const GIT_VARS = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
};
const offlineGit = new AsyncLocalStorage<true>();
const PROGRAMS_OFF: GitConfig = [['core.fsmonitor', 'false'], ['log.showSignature', 'false'], ['merge.verifySignatures', 'false']];

/**
 * Every git call runs no repository hook (unless it asks for `runHooks`), no fsmonitor program and
 * no gpg to show a signature or to verify a merged one, whatever the repository's own config says:
 * an agent can write that config (the task worktrees share it). The orchestrator's commits and
 * merges pass hooksPath themselves too.
 */
function gitEnv(runHooks = false, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const base = { ...process.env, ...GIT_VARS, ...(offlineGit.getStore() ? { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' } : {}) };
  // With `runHooks` the repository's hooks run as its config says.
  return withConfig(base, runHooks ? PROGRAMS_OFF : [...PROGRAMS_OFF, ['core.hooksPath', defaultHooksPath(platform)]]);
}

/** Prevent even implicit promisor fetches during an application read. Older Git honors the empty protocol allowlist. */
export function withOfflineGit<T>(read: () => Promise<T>): Promise<T> {
  return offlineGit.run(true, read);
}

/** The data folder whose empty hooks folder every git call names on Windows (useHooksFolderOf). */
let hooksDataDir: string | null = null;

/**
 * Has every later git call on Windows point `core.hooksPath` at the empty folder in `dataDir`
 * (noHooksConfig) instead of /dev/null, which is no folder there. The runtime calls it at start.
 */
export function useHooksFolderOf(dataDir: string): void {
  hooksDataDir = dataDir;
}

function defaultHooksPath(platform: NodeJS.Platform): string {
  return platform === 'win32' && hooksDataDir ? noHooksPath(hooksDataDir, platform) : '/dev/null';
}

export interface GitOptions {
  /** Only an explicit owner's Git-page commit may run content filters (for example Git LFS). */
  ownerContentFilters?: boolean;
  allowFailure?: boolean;
  timeoutMs?: number;
  /**
   * Runs the repository's hooks, as git in a terminal would. Only main mode's commit sets it
   * (launch/gitSteps.ts): the person's own commit in their own checkout, made with their hooks.
   */
  runHooks?: boolean;
  /** Config for this call only, after the config every call has. */
  config?: GitConfig;
  /** Variables for this call; undefined removes one. */
  env?: Record<string, string | undefined>;
  /** The output bound (runProcess's 4 MiB by default); tests set a small one. */
  maxBytes?: number;
  /** Text written once to stdin, for commands such as an atomic update-ref transaction. */
  input?: string;
  /** The platform git runs on (the running one by default); tests set another. */
  platform?: NodeJS.Platform;
}

/**
 * Task worktrees by path, each with the project checkout whose repository has it. A git call in one
 * (or below it) takes the worktree's gitdir from that repository (`GIT_DIR`, `GIT_WORK_TREE`), never
 * from the worktree's own `.git` file: an agent run can rewrite that file (Antigravity's file tool,
 * Claude Code when the path holds a `[`), and a pointer to a gitdir of the run's own would hand git
 * its config, with a filter or merge driver in it. The gitdir is looked up once and kept.
 */
const pinned = new Map<string, { repoPath: string; gitDir?: Promise<string | null> }>();

/**
 * Has every later git call in `workTree` use the gitdir that `repoPath`'s repository registered for
 * it, under the path as given and under its real path (`git worktree list` names that one).
 */
export function pinWorktree(workTree: string, repoPath: string): void {
  const pin = { repoPath };
  pinned.set(resolve(workTree), pin);
  try {
    pinned.set(realpathSync(workTree), pin);
  } catch {
    // A folder that is gone: git does not run there.
  }
}

/** The pinned task worktree that holds `cwd`, with its gitdir; null when `cwd` is in none. */
async function pinOf(cwd: string): Promise<{ workTree: string; gitDir: string | null } | null> {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const pin = pinned.get(dir);
    if (pin) {
      pin.gitDir ??= registeredGitDir(pin.repoPath, dir);
      const gitDir = await pin.gitDir;
      // Not found is not kept: the next call looks again.
      if (!gitDir) delete pin.gitDir;
      return { workTree: dir, gitDir };
    }
    if (dirname(dir) === dir) return null;
  }
}

/**
 * The gitdir `repoPath`'s repository registered for the linked worktree at `workTree`: the folder
 * under its common dir's `worktrees/` whose `gitdir` file names `<workTree>/.git` (git names the
 * folder after the worktree's, with a number when that is taken). Read from the repository, never
 * from the worktree's `.git` file; null when no folder there names it.
 */
export async function registeredGitDir(repoPath: string, workTree: string): Promise<string | null> {
  const common = await runProcess('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repoPath, timeoutMs: 20_000, env: gitEnv() });
  if (common.exitCode !== 0) return null;
  const admin = join(common.stdout.trim(), 'worktrees');
  const want = await realpath(workTree).catch(() => resolve(workTree));
  const names = await readdir(admin).catch(() => [] as string[]);
  const own = basename(workTree);
  for (const name of [...names.filter((n) => n === own), ...names.filter((n) => n !== own)]) {
    const dir = join(admin, name);
    const pointer = (await readFile(join(dir, 'gitdir'), 'utf8').catch(() => '')).trim();
    if (!pointer) continue;
    // A relative path (worktree.useRelativePaths) is relative to the folder the file is in.
    const named = dirname(resolve(dir, pointer));
    if ((await realpath(named).catch(() => named)) === want) return dir;
  }
  return null;
}

/**
 * Puts back the `.git` pointer of the pinned task worktree at `workTree` when it no longer names
 * the gitdir its repository registered: git as a person runs it in the worktree (a terminal, an
 * editor) follows the pointer. Returns `{ found }`, the file's text (at most 200 characters, null
 * when it was missing, not a file or too long), when it put it back; null when the pointer was as
 * git wrote it, or `workTree` is not a pinned worktree whose gitdir is known.
 */
export async function restoreGitPointer(workTree: string): Promise<{ found: string | null } | null> {
  if (!pinned.has(resolve(workTree))) return null;
  const pin = await pinOf(workTree);
  if (!pin?.gitDir) return null;
  const path = join(pin.workTree, '.git');
  const info = await lstat(path).catch(() => null);
  const text = info?.isFile() && info.size <= 4096 ? (await readFile(path, 'utf8')).trim() : null;
  const named = text === null ? undefined : /^gitdir: (.+)$/.exec(text)?.[1];
  if (named !== undefined) {
    const target = resolve(pin.workTree, named);
    if ((await realpath(target).catch(() => target)) === (await realpath(pin.gitDir).catch(() => pin.gitDir))) return null;
  }
  // Removed first: a link would have the write land where it points.
  await rm(path, { recursive: true, force: true });
  await writeFile(path, `gitdir: ${pin.gitDir}\n`, { flag: 'wx' });
  return { found: text === null ? null : text.slice(0, 200) };
}

/**
 * `platform` defaults to the running one and is injectable. On win32 every command runs with
 * core.longpaths, because worktree paths start with two UUIDs and get past 260 characters. Every
 * command, on every platform, runs with core.fsmonitor=false and no repository hook (gitEnv), and
 * the write commands also pass noHooksConfig themselves (on Windows /dev/null is no folder: it needs
 * the data folder). The patches Orqestria reads are asked for with --no-textconv and --no-ext-diff.
 */
/** A repository that could not be read: git failed there, or the folder it ran in is gone. Callers that leave such a folder out test this. */
export function repositoryUnreadable(error: unknown): error is DomainError {
  return error instanceof DomainError && (error.code === 'git_error' || (error.code === 'not_found' && error.details?.reason === 'folder_missing'));
}

/**
 * A short read-only git command run synchronously, for the few callers that cannot await (the version
 * label, the Roadmap's proof freshness): the same environment as git() (no hook, no fsmonitor program,
 * long paths on Windows), and git's output, or null when it fails or takes longer than `timeoutMs`.
 */
export function gitSync(cwd: string, args: string[], options: { timeoutMs?: number; maxBuffer?: number } = {}): string | null {
  const platform = process.platform;
  const argv = [...(platform === 'win32' ? ['-c', 'core.longpaths=true'] : []), '-c', 'core.fsmonitor=false',
    ...(['show', 'log'].includes(gitCommand(args)) ? [args[0]!, '--no-ext-diff', '--no-textconv', ...args.slice(1)] : args)];
  try {
    return execFileSync('git', argv, { cwd, encoding: 'utf8', env: gitEnv(false, platform), timeout: options.timeoutMs ?? 5000, maxBuffer: options.maxBuffer ?? 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  } catch {
    return null;
  }
}

export async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<GitResult> {
  const base = gitEnv(options.runHooks === true, options.platform);
  let env = options.config || options.env ? { ...withConfig(base, options.config ?? []), ...options.env } : base;
  const pin = await pinOf(cwd);
  if (pin) {
    if (!pin.gitDir) throw new DomainError('git_error', m.srv_core_git_worktree_unregistered(), { path: pin.workTree });
    env = { ...env, GIT_DIR: pin.gitDir, GIT_WORK_TREE: pin.workTree };
  }
  const command = gitCommand(args);
  let metadataFailure: GitMetadataFailure | undefined;
  if (!['config', 'rev-parse', 'symbolic-ref', 'cat-file', 'write-tree', 'update-ref', 'show-ref', 'for-each-ref', 'init', 'version'].includes(command)) {
    try {
      env = withConfig(env, await repositoryProgramsOff(cwd, env, options.ownerContentFilters === true));
    } catch (error) {
      if (!(error instanceof GitMetadataFailure)) throw error;
      metadataFailure = error;
    }
  }
  // A .gitmodules written by an agent overrides the config setting, so use the actual argv
  // option. A submodule's checked-out commit remains visible; its programs are never run.
  let safeArgs = args;
  const boundary = args.indexOf('--');
  const at = boundary < 0 ? args.length : boundary;
  if (['status', 'diff'].includes(command) && !args.slice(0, at).some((arg) => arg.startsWith('--ignore-submodules'))) {
    safeArgs = [...args.slice(0, at), '--ignore-submodules=dirty', ...args.slice(at)];
  }
  if (['diff', 'show', 'log'].includes(command)) {
    const separator = safeArgs.indexOf('--');
    const beforePaths = separator < 0 ? safeArgs.length : separator;
    safeArgs = [...safeArgs.slice(0, beforePaths), '--no-ext-diff', '--no-textconv', ...safeArgs.slice(beforePaths)];
  }
  const argv = [...((options.platform ?? process.platform) === 'win32' ? ['-c', 'core.longpaths=true'] : []), '-c', 'core.fsmonitor=false', ...safeArgs];
  // A failed safety inspection never runs the requested command. Preserve allowFailure so
  // callers still classify a broken checkout as an environment failure, with Git's diagnostic.
  const result = metadataFailure?.result ?? await runProcess('git', argv, { cwd, timeoutMs: options.timeoutMs ?? 60_000, env, ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }), ...(options.input === undefined ? {} : { input: options.input }) });
  const out = { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, truncated: result.truncated };
  if (!options.allowFailure && result.exitCode !== 0) {
    // Nothing started in a folder that is not there (an unplugged drive, a deleted checkout): the person's to put back,
    // and no fault of git or of the program. Node reports it as the program missing, which would send them the wrong way.
    if (result.exitCode === null && !result.timedOut && !existsSync(cwd)) throw new DomainError('not_found', m.srv_core_folder_missing({ path: cwd }), { reason: 'folder_missing' });
    // git's own words (LC_ALL=C) are passed on as they are; only the frame is translated.
    // The last line is often just 'adding files failed'; retain the preceding cause too.
    const diagnostic = result.stderr.trim();
    const detail = diagnostic.length > 2000
      ? `${diagnostic.slice(0, 800)}\n…\n${diagnostic.slice(-1200)}`
      : diagnostic || m.srv_core_git_unknown_error();
    throw new DomainError('git_error', m.srv_core_git_failed({ command: gitCommand(args), detail }), {
      args: args.slice(0, 6),
      exitCode: result.exitCode,
      timedOut: result.timedOut,
    });
  }
  return out;
}

/**
 * Where `core.hooksPath` points for Orqestria's own git commands that can run a hook (commit, merge,
 * checkout, add, every ref update, new worktrees), so repository hooks never run from them. A call
 * of a command that is not known to be read-only, without this config, fails test/gitHooks.test.ts,
 * which reads the server source (a call it cannot read fails too). /dev/null does not exist on
 * Windows: there an empty folder in the data folder stands in.
 */
function noHooksPath(dataDir: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return '/dev/null';
  const folder = join(dataDir, 'hooks-empty');
  mkdirSync(folder, { recursive: true });
  return folder;
}

/** The `-c` option that switches repository hooks off for one git command. */
export function noHooksConfig(dataDir: string, platform: NodeJS.Platform = process.platform): string[] {
  return ['-c', `core.hooksPath=${noHooksPath(dataDir, platform)}`];
}

/** The `-c` options of a commit or merge made by the runtime: no repository hooks, no signing prompts. */
export function safeCommitConfig(dataDir: string, platform: NodeJS.Platform = process.platform): string[] {
  return [...noHooksConfig(dataDir, platform), '-c', 'commit.gpgsign=false'];
}

/** The git command an argument list runs: the first argument after its leading options (`-c <option>` pairs among them). */
function gitCommand(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '-c' || arg === '-C' || arg === '--git-dir' || arg === '--work-tree') { i++; continue; }
    if (!arg.startsWith('-')) return arg;
  }
  return '';
}

/** Read only names, never secret-bearing values. These metadata commands start no repository programs. */
async function repositoryProgramsOff(cwd: string, env: NodeJS.ProcessEnv, ownerFilters: boolean): Promise<GitConfig> {
  const names = new Set<string>();
  const seen = new Set<string>();
  const queue = [{ cwd, env }];
  while (queue.length > 0) {
    const scope = queue.shift()!;
    const path = await realpath(scope.cwd).catch(() => resolve(scope.cwd));
    if (seen.has(path)) continue;
    seen.add(path);
    // Bound metadata discovery and fail closed rather than silently omitting a repository.
    if (seen.size > 256) throw new GitMetadataFailure();
    const listed = await runProcess('git', ['config', '-z', '--name-only', '--get-regexp', '^(filter|merge|diff)\\.'], { ...scope, timeoutMs: 20_000 });
    if (listed.truncated || listed.timedOut || (listed.exitCode !== 0 && listed.exitCode !== 1)) throw new GitMetadataFailure(listed);
    for (const key of listed.stdout.split('\0').filter(Boolean)) names.add(key);

    // A root's driver names do not cover a submodule's own config. `add --all` asks whether
    // gitlinks are dirty too, even though status/diff ignore them. Also include existing,
    // untracked embedded repositories: ls-files reports these as paths ending in '/'.
    // No --directory: it would collapse an ordinary parent hiding an embedded repository.
    const top = await runProcess('git', ['rev-parse', '--show-toplevel'], { ...scope, timeoutMs: 20_000 });
    if (top.truncated || top.timedOut) throw new GitMetadataFailure(top);
    if (top.exitCode !== 0) continue; // A bare repository or a --no-index diff has no worktree.
    const root = top.stdout.replace(/\r?\n$/, '');
    const files = await runProcess('git', ['ls-files', '--stage', '--others', '--exclude-standard', '--full-name', '-z'], { ...scope, timeoutMs: 20_000 });
    if (files.truncated || files.timedOut || files.exitCode !== 0) throw new GitMetadataFailure(files);
    for (const entry of files.stdout.split('\0').filter(Boolean)) {
      const nested = /^160000 [a-f0-9]+ [0-3]\t(.+)$/s.exec(entry)?.[1]
        ?? (!/^\d{6} /.test(entry) && entry.endsWith('/') ? entry.slice(0, -1) : undefined);
      if (!nested) continue;
      const child = resolve(root, nested);
      // Git's index paths are relative to its worktree; never follow a malformed escape.
      const rel = relative(root, child);
      if (!rel || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) throw new GitMetadataFailure();
      if (!(await lstat(join(child, '.git')).catch(() => null))) continue;
      const childEnv = { ...scope.env };
      // A pinned root/temporary commit index must not make a child query inspect the root again.
      for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX']) delete childEnv[key];
      queue.push({ cwd: child, env: childEnv });
    }
  }
  const config: Array<readonly [string, string]> = [['diff.external', ''], ['commit.gpgsign', 'false']];
  const filters = new Set<string>();
  for (const key of names) {
    const filter = /^filter\.(.+)\.[^.]+$/is.exec(key)?.[1];
    if (filter && !ownerFilters) filters.add(filter);
    if (/^merge\..+\.driver$/is.test(key)) config.push([key, '/usr/bin/false']);
    if (/^diff\..+\.(?:command|textconv)$/is.test(key)) config.push([key, '']);
  }
  for (const name of filters) config.push([`filter.${name}.clean`, ''], [`filter.${name}.smudge`, ''], [`filter.${name}.process`, ''], [`filter.${name}.required`, 'false']);
  return config;
}

class GitMetadataFailure extends Error {
  readonly result: GitResult & { timedOut?: boolean };
  constructor(result?: GitResult & { timedOut?: boolean }) {
    super('git_metadata_failed'); // Internal control flow; the translated Git error is created by git().
    this.result = {
      stdout: '', stderr: result?.stderr.trim() || m.srv_core_git_unknown_error(),
      exitCode: result?.exitCode === 0 || result?.exitCode === undefined ? 1 : result.exitCode,
      truncated: result?.truncated ?? false, timedOut: result?.timedOut,
    };
  }
}

export async function gitText(cwd: string, args: string[]): Promise<string> {
  return (await git(cwd, args)).stdout.trim();
}

export interface WorktreeListEntry {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  detached: boolean;
  prunable: boolean;
}

/** Parses `git worktree list --porcelain`. */
export function parseWorktreeList(text: string): WorktreeListEntry[] {
  const entries: WorktreeListEntry[] = [];
  let current: WorktreeListEntry | null = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { path: line.slice(9), head: null, branch: null, bare: false, detached: false, prunable: false };
    } else if (current) {
      if (line.startsWith('HEAD ')) current.head = line.slice(5);
      else if (line.startsWith('branch ')) current.branch = line.slice(7).replace(/^refs\/heads\//, '');
      else if (line === 'bare') current.bare = true;
      else if (line === 'detached') current.detached = true;
      else if (line.startsWith('prunable')) current.prunable = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

/** Parses `git status --porcelain=v1 -z` into paths with their two-letter status. */
export function parseStatus(text: string): Array<{ status: string; path: string }> {
  const out: Array<{ status: string; path: string }> = [];
  const parts = text.split('\0').filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] ?? '';
    const status = entry.slice(0, 2);
    out.push({ status, path: entry.slice(3) });
    if (status.startsWith('R') || status.startsWith('C')) i++; // skip the rename source
  }
  return out;
}
