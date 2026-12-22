/**
 * Which CLI installs Orqestria can put back after an update, and how. Only the vendors' own installers are known:
 * anything else (Homebrew, npm, Windows) has no restore here, so it is not updated. Only the program is touched,
 * never a CLI's configuration or sign-in data.
 */
import { constants, type Stats } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, readdir, readlink, rename, rm, stat, symlink } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type { ProviderId } from '@orqestria/providers';
import { isInside } from '../paths.ts';

type CommandLink = { link: string; target: string };

/**
 * Plain JSON: an update interrupted by a restart is restored from the stored value. `size` is that of a version that
 * is one file; `commands` are the command links that run through `link`, which is then a folder's.
 */
export type Snapshot =
  | { kind: 'link'; link: string; target: string; keep?: string; size?: number; commands?: CommandLink[] }
  | { kind: 'file'; path: string; copy: string };

export interface Layout {
  /** Never call while an update is pending or unrestored: it replaces what was kept for the earlier one. */
  snapshot(): Promise<Snapshot>;
}

/** What is installed now, or null when it is not laid out the way the installer does it. */
type Read = () => Promise<Snapshot | null>;

async function entry(path: string): Promise<Stats | null> {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

/** Where a symlink points, as an absolute path; null when `path` is not a symlink. */
async function linkTarget(path: string): Promise<string | null> {
  return (await entry(path))?.isSymbolicLink() ? resolve(dirname(path), await readlink(path)) : null;
}

/**
 * Makes `path` in one step: it is built beside and renamed over, so it is never missing or half written.
 * The rename does nothing when both names are already one hard-linked file, hence the second removal.
 */
async function replace(path: string, make: (beside: string) => Promise<void>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const beside = `${path}.orqestria-new`;
  await rm(beside, { recursive: true, force: true });
  try {
    await make(beside);
    await rename(beside, path);
  } finally {
    await rm(beside, { recursive: true, force: true });
  }
}

/** A copy that is complete and on disk, or an error: a full volume must not leave a program cut short. */
async function duplicate(from: string, to: string): Promise<void> {
  await copyFile(from, to, constants.COPYFILE_FICLONE);
  if ((await stat(to)).size !== (await stat(from)).size) throw new Error(`The copy of ${from} is incomplete.`); // i18n-ignore: an internal failure, the updater reports it
  const written = await open(to, 'r');
  try {
    await written.sync();
  } finally {
    await written.close();
  }
}

/** A second name for a file that is never rewritten in place; a copy where the volume cannot hard-link. */
const secondName = (from: string, to: string) => link(from, to).catch(() => duplicate(from, to));

const copy = (from: string, to: string) => replace(to, (beside) => duplicate(from, beside));
const hardLink = (from: string, to: string) => replace(to, (beside) => secondName(from, beside));
const point = (path: string, target: string) => replace(path, (beside) => symlink(target, beside));

async function linkTree(from: string, to: string): Promise<void> {
  await mkdir(to);
  for (const item of await readdir(from, { withFileTypes: true })) {
    const [source, made] = [join(from, item.name), join(to, item.name)];
    if (item.isDirectory()) await linkTree(source, made);
    else if (item.isSymbolicLink()) await symlink(await readlink(source), made);
    else await secondName(source, made);
  }
}

/** A folder cannot be renamed over one with content, so the old one steps aside first. */
async function replaceTree(from: string, to: string): Promise<void> {
  const aside = `${to}.orqestria-old`;
  await replace(to, async (beside) => {
    await linkTree(from, beside);
    await rm(aside, { recursive: true, force: true });
    if (await entry(to)) await rename(to, aside);
  });
  await rm(aside, { recursive: true, force: true });
}

/** Whether `folder` still has everything that is in `kept`, each file at its size. */
async function holds(folder: string, kept: string): Promise<boolean> {
  if (!await entry(folder)) return false;
  for (const item of await readdir(kept, { withFileTypes: true })) {
    const [there, saved] = [join(folder, item.name), join(kept, item.name)];
    const found = await entry(there);
    if (!found) return false;
    if (item.isDirectory()) {
      if (!found.isDirectory() || !await holds(there, saved)) return false;
    } else if (found.size !== (await lstat(saved)).size) return false;
  }
  return true;
}

const runs = (path: string) => stat(path).then((found) => found.isFile(), () => false);

/** Claude Code installs every version as a file of its own and points the command at one. */
function claude(command: string, home: string, keepDir: string): Read {
  const versions = join(home, '.local', 'share', 'claude', 'versions');
  return async () => {
    const target = await linkTarget(command);
    if (!target || target === versions || !isInside(target, versions)) return null;
    return { kind: 'link', link: command, target, keep: join(keepDir, 'claude-code', basename(target)) };
  };
}

/**
 * Codex points its commands through `current`, a link to the release in use. Its installer owns those command links
 * too, and may move or remove them with a release, so they are part of what is restored.
 */
function codex(command: string, home: string, keepDir: string): Read {
  const current = join(home, '.codex', 'packages', 'standalone', 'current');
  return async () => {
    if (!await entry(command)) return null;
    const commands: CommandLink[] = [];
    const bin = dirname(command);
    for (const name of await readdir(bin)) {
      const path = join(bin, name);
      const target = await linkTarget(path);
      if (target && isInside(target, current) && await runs(path)) commands.push({ link: path, target });
    }
    if (!commands.some((found) => found.link === command)) return null;
    const target = await linkTarget(current);
    return target ? { kind: 'link', link: current, target, keep: join(keepDir, 'codex', basename(target)), commands } : null;
  };
}

/** Antigravity is one program file, which its installer overwrites in place: only a real copy preserves it. */
function antigravity(command: string, keepDir: string): Read {
  return async () => (await entry(command))?.isFile()
    ? { kind: 'file', path: command, copy: join(keepDir, 'antigravity', basename(command)) }
    : null;
}

const COMMANDS: Record<ProviderId, string> = { 'claude-code': 'claude', codex: 'codex', antigravity: 'agy' };

/**
 * Where Orqestria runs a CLI's update itself: only where its update and restore were tried on a real machine.
 * Elsewhere the CLI is only checked when its version changes, and shown as not managed.
 */
const UPDATED_ON: Record<ProviderId, readonly NodeJS.Platform[]> = { 'claude-code': ['darwin'], codex: ['darwin'], antigravity: [] };

export function updatesOn(provider: ProviderId, platform: NodeJS.Platform): boolean {
  return UPDATED_ON[provider].includes(platform);
}

/**
 * Stores what the snapshot refers to and returns it complete. Throws if it cannot: an update must not run without a
 * way back.
 */
async function preserve(snapshot: Snapshot): Promise<Snapshot> {
  if (snapshot.kind === 'file') {
    await copy(snapshot.path, snapshot.copy);
    return snapshot;
  }
  const found = await stat(snapshot.target);
  if (!snapshot.keep) return snapshot;
  if (found.isDirectory()) await replaceTree(snapshot.target, snapshot.keep);
  else await hardLink(snapshot.target, snapshot.keep);
  // What was kept for earlier updates is done with, and each is hundreds of megabytes once pruned.
  const folder = dirname(snapshot.keep);
  for (const name of await readdir(folder)) {
    if (name !== basename(snapshot.keep)) await rm(join(folder, name), { recursive: true, force: true });
  }
  return found.isDirectory() ? snapshot : { ...snapshot, size: found.size };
}

/** null: Orqestria does not know how to restore this install, so it does not update it. */
export async function restorableLayout(
  provider: ProviderId,
  binaryPath: string,
  o: { home: string; keepDir: string; platform: NodeJS.Platform },
): Promise<Layout | null> {
  const command = join(o.home, '.local', 'bin', COMMANDS[provider]);
  if (o.platform === 'win32' || resolve(binaryPath) !== command) return null;
  const read = {
    'claude-code': () => claude(command, o.home, o.keepDir),
    codex: () => codex(command, o.home, o.keepDir),
    antigravity: () => antigravity(command, o.keepDir),
  }[provider]();
  if (!await read()) return null;
  return {
    async snapshot() {
      const snapshot = await read();
      if (!snapshot) throw new Error(`The install of ${command} is no longer one that can be restored.`); // i18n-ignore: an internal failure, the updater reports it
      return preserve(snapshot);
    },
  };
}

type LinkSnapshot = Extract<Snapshot, { kind: 'link' }>;

/** A release folder the updater pruned, wholly or in part, is rebuilt from the kept one. */
async function restoreRelease({ link: current, target, keep, commands = [] }: LinkSnapshot): Promise<void> {
  if (keep && await entry(keep) && !await holds(target, keep)) await replaceTree(keep, target);
  // Before `current` moves: every command must find its program in the release it is about to run.
  for (const command of commands) await stat(join(target, relative(current, command.target)));
}

/** A version that is one file comes from the kept copy; the file in place is trusted only when that is gone. */
async function restoreVersion({ target, keep, size }: LinkSnapshot): Promise<void> {
  const source = keep && await entry(keep) ? keep : target;
  const found = await stat(source);
  if (size !== undefined && found.size !== size) throw new Error(`${source} is not the version that was recorded.`); // i18n-ignore: an internal failure, the updater reports it
  if (source !== target) await hardLink(source, target);
}

/** Throws, rather than leave a command that does not run, when the old version cannot be brought back. */
export async function restoreSnapshot(snapshot: Snapshot): Promise<void> {
  if (snapshot.kind === 'file') return copy(snapshot.copy, snapshot.path);
  const commands = snapshot.commands ?? [];
  await (snapshot.commands ? restoreRelease(snapshot) : restoreVersion(snapshot));
  await point(snapshot.link, snapshot.target);
  for (const command of commands) await point(command.link, command.target);
  for (const path of [snapshot.link, ...commands.map((command) => command.link)]) await stat(path);
}
