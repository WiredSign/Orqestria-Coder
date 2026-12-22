/**
 * The run guard (Windows only). On Windows not every agent CLI can be confined to its task worktree
 * (Claude Code has no OS sandbox there), so a write-mode run could change the person's own checkout
 * of the project. The orchestrator takes a snapshot of that checkout before each write-mode run and
 * another after it; when they differ, the item stops at the approval step. Nothing is ever undone.
 *
 * A snapshot holds:
 * - every file `git status --porcelain=v1 -z --untracked-files=all` lists (changed, staged or
 *   untracked; not gitignored ones), with its status and a hash of its content, so a second edit to
 *   an already modified file counts too. Only the listed files are read, never the whole tree;
 * - the repository's Git settings: .git/config, every file in .git/hooks, .git/info/attributes,
 *   .git/info/exclude and .gitattributes, .git/HEAD (a branch switch), and where git finds its
 *   folders: the checkout's .git (a folder, or a gitfile in a linked worktree) and .git/commondir;
 * - the commit of the checked-out branch (followed through symbolic refs, such as master naming
 *   main), so a commit, pull or reset in the checkout counts even when git status is clean before
 *   and after. Orqestria's own move of it (an integration's fast-forward, announced through
 *   allowMove before it happens) does not count.
 *
 * Its git calls run with core.fsmonitor off and hooks off. After a run the settings are read
 * through node:fs before any git call, and when they changed no git command runs at all (a planted
 * filter would run through git status): settings someone planted cannot run code through the guard.
 * Once the folders are known, git is pinned to them (GIT_DIR, GIT_COMMON_DIR, GIT_WORK_TREE), so
 * a gitfile or commondir rewritten after the settings were read cannot bring in other settings,
 * hooks or attributes, and the branch's commit is read from them through node:fs. git's ref store
 * still follows a commondir file even when pinned, so such a rewrite can change what git status
 * compares the staged files with, and hide a staged edit. That is why, after a run, the settings
 * are read once more after the git calls: the rewritten commondir is reported then. Only a
 * process that plants it and removes it again between git status and that read would pass.
 * git status's output is bounded (MAX_STATUS_BYTES); a longer list fails the snapshot rather than
 * compare a cut one.
 *
 * Not watched: Orqestria's task worktrees and the other refs (.git/worktrees, other branches),
 * gitignored files and the rest of the disk.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getLocale, m } from '@orqestria/i18n';
import { DomainError } from './errors.ts';
import { git, noHooksConfig, parseStatus } from './git.ts';

export interface CheckoutSnapshot {
  /** A listed file's path (relative, as git lists it) → its status and content fingerprint. */
  files: Map<string, string>;
  /** A settings file ('.git/config', '.git/HEAD', '.git/hooks/<name>', …) → its content fingerprint. */
  gitSettings: Map<string, string>;
  /** The checked-out branch and its commit; null when HEAD is detached (.git/HEAD then holds the commit). */
  tip: BranchTip | null;
  /** The checkout's Git folder (HEAD) and the common one (config, hooks, info), absolute. */
  gitDir: string;
  commonDir: string;
}

/**
 * The checked-out branch: `via` holds the symbolic refs followed from the one HEAD names (empty
 * for an ordinary branch), `ref` the branch that holds the commit. `sha` is empty while it has none.
 */
export interface BranchTip {
  ref: string;
  sha: string;
  via: string[];
}

/** Orqestria's own move of a project's branch (integration.ts), announced before it happens. */
export interface BranchMove {
  projectId: string;
  ref: string;
  from: string;
  to: string;
}

export interface SnapshotOptions {
  /**
   * Orqestria's data folder, where the empty hooks folder of win32 lives (git.ts). Without it the
   * user's temporary folder stands in (per user on Windows; other platforms need no folder).
   */
  dataDir?: string;
  platform?: NodeJS.Platform;
  /**
   * The snapshot before the run. Its Git folders are reused, so the settings are read before any
   * git call; when they changed since, no git command runs and its files and tip are kept.
   */
  since?: CheckoutSnapshot;
  /** Upper bound for git status's output; defaults to MAX_STATUS_BYTES (tests lower it). */
  maxStatusBytes?: number;
}

/** At most this many changed paths are kept for the approval summary; the count says how many there were. */
export const SHOWN_PATHS = 20;
/** git status's output past this fails the snapshot: a folder of generated files that is not gitignored. */
export const MAX_STATUS_BYTES = 64_000_000;
const GIT_TIMEOUT_MS = 120_000;
const PARALLEL_READS = 16;

export async function snapshotCheckout(repoPath: string, options: SnapshotOptions = {}): Promise<CheckoutSnapshot> {
  const platform = options.platform ?? process.platform;
  const safe = ['-c', 'core.fsmonitor=false', ...noHooksConfig(options.dataDir ?? tmpdir(), platform)];
  const run = (args: string[], extra: { allowFailure?: boolean; maxBytes?: number; env?: Record<string, string> } = {}) =>
    git(repoPath, [...safe, ...args], { platform, timeoutMs: GIT_TIMEOUT_MS, ...extra });
  const { since } = options;
  const dirs = since ? { gitDir: since.gitDir, commonDir: since.commonDir } : await gitDirs(repoPath, (args) => run(args));
  const gitSettings = await settingsOf(repoPath, dirs);
  if (since && !sameEntries(since.gitSettings, gitSettings)) return { ...since, files: new Map(since.files), gitSettings };
  const pinned = { GIT_DIR: dirs.gitDir, GIT_COMMON_DIR: dirs.commonDir, GIT_WORK_TREE: repoPath };
  const tip = await tipOf(dirs, (args) => run(args, { allowFailure: true, env: pinned }));
  const maxBytes = options.maxStatusBytes ?? MAX_STATUS_BYTES;
  const status = await run(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { maxBytes, env: pinned });
  if (status.truncated) throw new DomainError('payload_too_large', m.srv_work_checkout_status_too_long({ size: formatSize(maxBytes) }), { maxBytes });
  const entries = parseStatus(status.stdout);
  const files = new Map<string, string>();
  for (let i = 0; i < entries.length; i += PARALLEL_READS) {
    await Promise.all(entries.slice(i, i + PARALLEL_READS).map(async ({ status, path }) => {
      files.set(path, `${status}:${(await fingerprint(join(repoPath, path))) ?? 'missing'}`);
    }));
  }
  // After a run: what changed while git ran counts too (the before-snapshot is the baseline as read).
  return { files, gitSettings: since ? await settingsOf(repoPath, dirs) : gitSettings, tip, ...dirs };
}

/**
 * What differs between two snapshots: sorted paths, relative to the checkout ('.git/…' for
 * settings, '.git/refs/heads/<branch>' when the checked-out branch moved).
 */
export function changedPaths(before: CheckoutSnapshot, after: CheckoutSnapshot): string[] {
  const changed = new Set<string>();
  for (const [a, b] of [[before.files, after.files], [before.gitSettings, after.gitSettings]] as const) {
    for (const key of new Set([...a.keys(), ...b.keys()])) if (a.get(key) !== b.get(key)) changed.add(key);
  }
  const moved = branchChange(before.tip, after.tip);
  if (moved) changed.add(moved);
  return [...changed].sort();
}

/**
 * How the checked-out branch changed, as a path: the branch whose commit moved, or the symbolic
 * ref that now names another branch. Another branch named by HEAD, or a detached HEAD, already
 * shows as .git/HEAD.
 */
function branchChange(before: BranchTip | null, after: BranchTip | null): string | null {
  if (!before || !after) return null;
  const a = [...before.via, before.ref];
  const b = [...after.via, after.ref];
  const split = Array.from({ length: Math.max(a.length, b.length) }, (_, i) => i).find((i) => a[i] !== b[i]);
  if (split === undefined) return before.sha === after.sha ? null : `.git/${before.ref}`;
  return split > 0 ? `.git/${a[split - 1]}` : null;
}

/** What a write run's window saw: files that changed (the first SHOWN_PATHS), or a checkout it could not check. */
export type CheckoutFinding =
  | { kind: 'changed'; paths: string[]; count: number; others: number }
  | { kind: 'unchecked'; error: string; others: number };

export interface CheckoutWindow {
  /** Takes the second snapshot and compares it with the first; null when nothing changed. Never throws. */
  close(): Promise<CheckoutFinding | null>;
  /** Ends the window without a snapshot (the runtime is stopping). */
  discard(): void;
}

interface OpenWindow {
  runId: string;
  /** When it opened, on the guard's sequence. */
  openedAt: number;
  /** The other runs of the project whose windows overlapped this one. */
  others: Set<string>;
}

interface AnnouncedMove extends BranchMove {
  /** When the move was made, on the guard's sequence; null while it is under way. */
  settledAt: number | null;
}

/**
 * The windows of the write runs in flight. Each one compares its own two snapshots, so every
 * overlapping run whose window saw a change stops; `others` says how many other write runs of the
 * project overlapped it, because the guard cannot tell which of them made the change.
 */
export class CheckoutGuard {
  private readonly platform: NodeJS.Platform;
  private readonly dataDir: string;
  private readonly maxStatusBytes: number | undefined;
  private readonly inFlight = new Map<string, Set<OpenWindow>>();
  /** Orqestria's own branch moves per project that an open window may still have seen. */
  private readonly moves = new Map<string, AnnouncedMove[]>();
  /** Orders window openings and settled moves. */
  private sequence = 0;

  constructor(options: { platform?: NodeJS.Platform; dataDir: string; maxStatusBytes?: number }) {
    this.platform = options.platform ?? process.platform;
    this.dataDir = options.dataDir;
    this.maxStatusBytes = options.maxStatusBytes;
  }

  /**
   * Orqestria is about to move a project's branch itself (an integration's fast-forward): a window
   * that sees the checked-out branch go from `from` to `to` does not count it. Announced before
   * the move, so no window can see it first. The returned function says how it went: a move that
   * did not happen is withdrawn; one that did stays only for the windows already open, which may
   * have seen it, and is dropped once they have closed, so it can never be replayed later.
   */
  allowMove(move: BranchMove): (moved: boolean) => void {
    const announced: AnnouncedMove = { ...move, settledAt: null };
    this.moves.set(move.projectId, [...(this.moves.get(move.projectId) ?? []), announced]);
    let finished = false;
    return (moved) => {
      if (finished) return;
      finished = true;
      if (moved) announced.settledAt = ++this.sequence;
      else this.moves.set(move.projectId, (this.moves.get(move.projectId) ?? []).filter((m) => m !== announced));
      this.prune(move.projectId);
    };
  }

  /**
   * Opens a write run's window with the snapshot before it; null off Windows, where nothing is
   * checked. A snapshot that fails does not pass silently: close() reports the checkout unchecked.
   */
  async open(projectId: string, runId: string, repoPath: string): Promise<CheckoutWindow | null> {
    if (this.platform !== 'win32') return null;
    const window: OpenWindow = { runId, openedAt: ++this.sequence, others: new Set() };
    const windows = this.inFlight.get(projectId) ?? new Set<OpenWindow>();
    this.inFlight.set(projectId, windows);
    for (const other of windows) {
      if (other.runId === runId) continue;
      other.others.add(runId);
      window.others.add(other.runId);
    }
    windows.add(window);
    const leave = () => {
      windows.delete(window);
      if (!windows.size && this.inFlight.get(projectId) === windows) this.inFlight.delete(projectId);
      this.prune(projectId);
    };
    const options = { dataDir: this.dataDir, platform: this.platform, ...(this.maxStatusBytes ? { maxStatusBytes: this.maxStatusBytes } : {}) };
    let before: CheckoutSnapshot | null = null;
    let failure = '';
    try {
      before = await snapshotCheckout(repoPath, options);
    } catch (error) {
      failure = oneLine(error);
    }
    return {
      close: async () => {
        try {
          if (!before) return { kind: 'unchecked', error: failure, others: window.others.size };
          const after = await snapshotCheckout(repoPath, { ...options, since: before });
          const ownMove = this.movedByOrqestria(projectId, window, before.tip, after.tip);
          const paths = changedPaths(before, ownMove ? { ...after, tip: before.tip } : after);
          return paths.length ? { kind: 'changed', paths: paths.slice(0, SHOWN_PATHS), count: paths.length, others: window.others.size } : null;
        } catch (error) {
          return { kind: 'unchecked', error: oneLine(error), others: window.others.size };
        } finally {
          leave();
        }
      },
      discard: leave,
    };
  }

  /**
   * Whether Orqestria's own moves that this window may have seen (under way, or made after it
   * opened) take the branch from the tip before to the tip after. Every such move counts, in any
   * order: a stale one from the same commit does not hide the real one.
   */
  private movedByOrqestria(projectId: string, window: OpenWindow, before: BranchTip | null, after: BranchTip | null): boolean {
    if (!before || !after || before.sha === after.sha || [...before.via, before.ref].join(' ') !== [...after.via, after.ref].join(' ')) return false;
    const seen = (this.moves.get(projectId) ?? []).filter((m) => m.ref === before.ref && (m.settledAt === null || window.openedAt < m.settledAt));
    const reached = new Set([before.sha]);
    for (let grew = true; grew && !reached.has(after.sha);) {
      grew = false;
      for (const m of seen) {
        if (reached.has(m.from) && !reached.has(m.to)) {
          reached.add(m.to);
          grew = true;
        }
      }
    }
    return reached.has(after.sha);
  }

  /** Drops the made moves that no open window of the project can have seen any more. */
  private prune(projectId: string): void {
    const open = [...(this.inFlight.get(projectId) ?? [])];
    const kept = (this.moves.get(projectId) ?? []).filter(({ settledAt }) => settledAt === null || open.some((w) => w.openedAt < settledAt));
    if (kept.length) this.moves.set(projectId, kept);
    else this.moves.delete(projectId);
  }
}

/** The checkout's Git folder and the common one: .git for both in a main checkout. */
async function gitDirs(repoPath: string, run: (args: string[]) => Promise<{ stdout: string }>): Promise<{ gitDir: string; commonDir: string }> {
  const [gitDir = '', commonDir = ''] = (await run(['rev-parse', '--git-dir', '--git-common-dir'])).stdout.split('\n').map((line) => line.trim());
  return { gitDir: resolve(repoPath, gitDir), commonDir: resolve(repoPath, commonDir) };
}

/**
 * The checked-out branch from .git/HEAD, followed through symbolic refs, and its commit; null when
 * HEAD is detached. A loop, a long chain or a ref that is not a commit hash fails the snapshot.
 */
async function tipOf(dirs: { gitDir: string; commonDir: string }, run: (args: string[]) => Promise<{ stdout: string; exitCode: number | null }>): Promise<BranchTip | null> {
  let ref = symbolicTarget((await readFile(join(dirs.gitDir, 'HEAD'), 'utf8')).trim());
  if (!ref) return null;
  const via: string[] = [];
  for (;;) {
    const read = await readRef(dirs.commonDir, ref);
    const target = read === null ? null : symbolicTarget(read);
    if (!target) {
      if (read !== null && COMMIT_HASH.test(read)) return { ref, sha: read, via };
      // A branch without a commit, or a ref file that does not hold a hash: git (pinned) resolves it.
      const head = await run(['rev-parse', '--verify', '--quiet', 'HEAD']);
      const sha = head.stdout.trim();
      if (head.exitCode === 0 && COMMIT_HASH.test(sha)) return { ref, sha, via };
      if (read === null) return { ref, sha: '', via };
      throw new DomainError('conflict', m.srv_work_checkout_branch_unresolved({ branch: ref }), { ref, via });
    }
    via.push(ref);
    // A loop or a chain longer than any real alias never passes: the checkout counts as unchecked.
    if (via.length > MAX_SYMBOLIC_REFS) throw new DomainError('conflict', m.srv_work_checkout_branch_unresolved({ branch: via[0]! }), { via });
    ref = target;
  }
}

const COMMIT_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_SYMBOLIC_REFS = 5;

/** The ref a symbolic ref's text names ("ref: refs/heads/main"); null for anything else. */
function symbolicTarget(text: string): string | null {
  return /^ref: (refs\/\S+)$/.exec(text)?.[1] ?? null;
}

/** A branch's ref text from the common Git folder: its loose ref file (a hash, or "ref: …"), else its hash in packed-refs; null when neither has it. */
async function readRef(commonDir: string, ref: string): Promise<string | null> {
  try {
    return (await readFile(join(commonDir, ...ref.split('/')), 'utf8')).trim();
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  try {
    for (const line of (await readFile(join(commonDir, 'packed-refs'), 'utf8')).split('\n')) {
      const [sha = '', name] = line.trim().split(' ');
      if (name === ref) return sha;
    }
    return null;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** The Git settings files, each with its fingerprint, read through node:fs; a missing one is left out. */
async function settingsOf(repoPath: string, { gitDir, commonDir }: { gitDir: string; commonDir: string }): Promise<Map<string, string>> {
  const hooks = join(commonDir, 'hooks');
  const files: Array<[string, string]> = [
    // Where git finds its folders: a rewritten gitfile or commondir points it at other settings.
    ['.git', join(repoPath, '.git')],
    ['.git/commondir', join(gitDir, 'commondir')],
    ['.git/HEAD', join(gitDir, 'HEAD')],
    ['.git/config', join(commonDir, 'config')],
    ['.git/info/attributes', join(commonDir, 'info', 'attributes')],
    ['.git/info/exclude', join(commonDir, 'info', 'exclude')],
    ['.gitattributes', join(repoPath, '.gitattributes')],
    ...(await namesIn(hooks)).map((name): [string, string] => [`.git/hooks/${name}`, join(hooks, name)]),
  ];
  const settings = new Map<string, string>();
  for (const [label, path] of files) {
    const print = await fingerprint(path);
    if (print !== null) settings.set(label, print);
  }
  return settings;
}

async function namesIn(folder: string): Promise<string[]> {
  try {
    return (await readdir(folder)).sort();
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** A file's content as a hash (a link's target, a folder's kind); null when it does not exist. */
async function fingerprint(path: string): Promise<string | null> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  // A submodule or a nested repository: git status lists it as one entry, its status tells the change.
  if (info.isDirectory()) return 'folder';
  // A FIFO or a device would block or never end: its kind is all that is compared.
  if (!info.isFile() && !info.isSymbolicLink()) return `special:${info.mode}`;
  try {
    return info.isSymbolicLink() ? `link:${digest(await readlink(path))}` : `sha256:${await hashFile(path)}`;
  } catch (error) {
    if (isMissing(error)) return null;
    // Locked by another program (common on Windows) or not readable by this user: size and time stand in.
    if (['EACCES', 'EPERM', 'EBUSY'].includes(errorCode(error))) return `stat:${info.size}:${info.mtimeMs}`;
    throw error;
  }
}

function hashFile(path: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolvePromise(hash.digest('hex')));
  });
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** A byte count in the locale's numbers and units (kB, MB), for the summary of a status too long to compare. */
function formatSize(bytes: number): string {
  const mega = bytes >= 1_000_000;
  return new Intl.NumberFormat(getLocale(), { style: 'unit', unit: mega ? 'megabyte' : 'kilobyte', maximumFractionDigits: 1 }).format(bytes / (mega ? 1_000_000 : 1000));
}

function sameEntries(a: Map<string, string>, b: Map<string, string>): boolean {
  return a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);
}

const errorCode = (error: unknown) => String((error as NodeJS.ErrnoException | null)?.code ?? '');
const isMissing = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes(errorCode(error));

/** An error's first line, for the approval summary and the event. */
function oneLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text.trim().split('\n')[0] ?? '').slice(0, 300);
}
