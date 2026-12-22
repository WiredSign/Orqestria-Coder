/**
 * Folder browsing for "Register a project". A web page cannot learn the absolute path of a folder
 * picked in the native file dialog, so the runtime lists folders itself: directory names only
 * (never files or contents), marked when they are Git repository roots, already registered, or
 * not allowed (temp directories, the Orqestria data folder). Read-only and behind the API token.
 */
import { access, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { m } from '@orqestria/i18n';
import { samePath } from '@orqestria/providers';
import type { RuntimeConfig } from './config.ts';
import { DomainError } from './errors.ts';
import { isInside } from './paths.ts';

const MAX_ENTRIES = 1000;

export interface FolderEntry {
  name: string;
  path: string;
  /** A Git repository root (a .git directory, not a linked worktree's .git file). */
  repository: boolean;
  registered: boolean;
  /** Why this folder cannot be registered, if it cannot. */
  blocked: string | null;
}

export interface FolderListing {
  path: string;
  /** The folder above, or null at the top: `/`, or on Windows a drive root or a network share. */
  parent: string | null;
  /** Windows only, and only when `parent` is null: the drives that exist (`C:\`, `D:\`…), the places above this folder. Empty elsewhere. */
  drives: string[];
  home: string;
  repository: boolean;
  registered: boolean;
  blocked: string | null;
  /** Nothing in it at all, hidden files included. */
  empty: boolean;
  entries: FolderEntry[];
  truncated: boolean;
}

/** The folder above `path`; null for the top of the tree (`/`, `C:\`, `\\server\share\`). */
export function parentFolder(path: string, platform: NodeJS.Platform = process.platform): string | null {
  const rules = platform === 'win32' ? win32 : posix;
  return rules.parse(path).root === path ? null : rules.dirname(path);
}

/** How long one drive may take to answer before it counts as absent: a disconnected network drive can hang for many seconds. */
const DRIVE_PROBE_MS = 1000;

export interface DriveProbe {
  /** Whether the drive root exists; injectable for tests. */
  probe?: (drive: string) => Promise<boolean>;
  timeoutMs?: number;
}

/**
 * The drives that exist on Windows, `A:\` to `Z:\`, in that order; none anywhere else. All 26 are
 * asked at once and each is given `timeoutMs`, so a drive that never answers costs one bound, not
 * the whole listing. (A probe that hangs keeps one libuv thread until the system gives up.)
 */
export async function existingDrives(platform: NodeJS.Platform = process.platform, options: DriveProbe = {}): Promise<string[]> {
  if (platform !== 'win32') return [];
  const probe = options.probe ?? ((drive: string) => access(drive).then(() => true, () => false));
  const drives = Array.from({ length: 26 }, (_, i) => `${String.fromCharCode(65 + i)}:\\`);
  const answers = await Promise.all(drives.map(async (drive) => {
    let timer: NodeJS.Timeout | undefined;
    const silence = new Promise<boolean>((done) => { timer = setTimeout(() => done(false), options.timeoutMs ?? DRIVE_PROBE_MS); });
    try {
      return await Promise.race([Promise.resolve().then(() => probe(drive)).catch(() => false), silence]);
    } finally {
      clearTimeout(timer);
    }
  }));
  return drives.filter((_, i) => answers[i]);
}

export interface FolderContext {
  config: RuntimeConfig;
  registered: Set<string>;
  /** Defaults to the running platform; injectable for tests. */
  platform?: NodeJS.Platform;
  drives?: DriveProbe;
}

export async function listFolders(input: { path?: string; showHidden?: boolean }, ctx: FolderContext): Promise<FolderListing> {
  const home = homedir();
  const platform = ctx.platform ?? process.platform;
  // On Windows a path typed in another case is the same folder; elsewhere the exact path is.
  const isRegistered = (p: string) => (platform === 'win32' ? [...ctx.registered].some((r) => samePath(r, p, platform)) : ctx.registered.has(p));
  const raw = input.path?.trim() || home;
  if (!isAbsolute(raw)) throw new DomainError('validation_error', m.srv_core_folder_path_not_absolute({ example: platform === 'win32' ? 'C:\\Users\\you\\code' : '/Users/you/code' }));
  const path = resolve(raw);
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new DomainError('not_found', m.srv_core_folder_missing({ path }));
  }
  if (!info.isDirectory()) throw new DomainError('validation_error', m.srv_core_folder_not_folder({ path }));

  const blockedReason = (p: string): string | null => {
    const root = ctx.config.forbiddenRoots.find((r) => isInside(p, r));
    if (root) return m.srv_core_folder_blocked_temp();
    if (isInside(p, ctx.config.home)) return m.srv_core_folder_blocked_data();
    return null;
  };

  let dirents;
  try {
    dirents = await readdir(path, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new DomainError('forbidden', code === 'EPERM' || code === 'EACCES'
      ? m.srv_core_folder_no_permission({ path })
      : m.srv_core_folder_unreadable({ path }));
  }
  const entries: FolderEntry[] = [];
  let truncated = false;
  for (const d of dirents.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }))) {
    if (!input.showHidden && d.name.startsWith('.')) continue;
    const full = join(path, d.name);
    let dir = d.isDirectory();
    if (d.isSymbolicLink()) {
      try {
        dir = (await stat(full)).isDirectory();
      } catch {
        dir = false;
      }
    }
    if (!dir) continue;
    if (entries.length >= MAX_ENTRIES) {
      truncated = true;
      break;
    }
    entries.push({ name: d.name, path: full, repository: await gitRoot(full), registered: isRegistered(full), blocked: blockedReason(full) });
  }
  const parent = parentFolder(path, platform);
  return {
    path,
    parent,
    drives: parent === null ? await existingDrives(platform, ctx.drives) : [],
    home,
    repository: await gitRoot(path),
    registered: isRegistered(path),
    blocked: blockedReason(path),
    empty: dirents.length === 0,
    entries,
    truncated,
  };
}

/** A repository root has a .git directory; a linked worktree has a .git file and is refused at registration. */
async function gitRoot(path: string): Promise<boolean> {
  try {
    return (await stat(join(path, '.git'))).isDirectory();
  } catch {
    return false;
  }
}
