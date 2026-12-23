/**
 * Packages of a project on another volume (an external drive), kept once on the worktrees' own volume.
 *
 * A worktree's `node_modules` or `vendor` is a copy-on-write clone of the main checkout's, which takes seconds.
 * Volumes cannot share a clone: every worktree would copy all the files again, for a minute or more. So the first
 * copy is kept here (`<root>/<source>/<fingerprint>`) and later worktrees clone that one.
 *
 * The fingerprint covers every file's path, size and time, so a changed package, by any package manager or by hand,
 * makes a new copy. Nothing here throws: where no copy can be kept, the caller copies from the project as before.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, renameSync } from 'node:fs';
import { lstat, readdir, stat, utimes } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cloneTree, removeTree } from './workspace.ts';

/** A copy no worktree asked for this long goes (its project was moved or removed). */
const UNUSED_MS = 14 * 24 * 60 * 60_000;

type SameVolume = (a: string, b: string) => Promise<boolean>;
const onSameVolume: SameVolume = async (a, b) => (await stat(a)).dev === (await stat(b)).dev;

let root: string | null = null;
let sameVolume: SameVolume = onSameVolume;
/** The copy being made for a source folder: starts that come meanwhile wait for it. */
const making = new Map<string, Promise<string | null>>();
/** How many clones read a copy now: it is not removed under them. */
const reading = new Map<string, number>();

/** Where local copies live (the runtime's `<home>/package-store/local`), or null to keep none. */
export function useLocalPackages(path: string | null, options: { sameVolume?: SameVolume } = {}): void {
  root = path;
  sameVolume = options.sameVolume ?? onSameVolume;
}

/**
 * Clones the package folder `from` to `to` through its local copy; false when that is no help (the same volume) or
 * did not work, with nothing left at `to`.
 */
export async function cloneThroughLocal(from: string, to: string): Promise<boolean> {
  // A data folder that is gone (a runtime that was stopped and removed) gets no store made again.
  if (!root || !existsSync(dirname(root))) return false;
  try {
    if (await sameVolume(from, dirname(to))) return false;
    const pending = making.get(from) ?? localCopy(join(root, digest(from)), from).finally(() => making.delete(from));
    making.set(from, pending);
    const copy = await pending;
    if (!copy) return false;
    reading.set(copy, (reading.get(copy) ?? 0) + 1);
    try {
      return await cloneTree(copy, to);
    } finally {
      const left = reading.get(copy)! - 1;
      if (left) reading.set(copy, left);
      else reading.delete(copy);
    }
  } catch (error) {
    console.warn(`launch: no local copy of ${from}: ${error instanceof Error ? error.message : String(error)}`); // i18n-ignore: the log
    return false;
  }
}

/** The up-to-date copy of `from` in `folder`, made when it is missing; null when it could not be made. */
async function localCopy(folder: string, from: string): Promise<string | null> {
  const before = await fingerprint(from);
  const copy = join(folder, before);
  if (!existsSync(copy)) {
    // `making` lets one copy per source run, so any `.part-` here was left by a runtime that stopped.
    await prune(folder, () => true);
    const part = `${copy}.part-${randomUUID().slice(0, 8)}`;
    // An install that ran meanwhile leaves a mix of old and new packages: such a copy is not kept.
    if (!(await cloneTree(from, part)) || await fingerprint(from) !== before) {
      if (existsSync(part)) removeTree(part);
      return null;
    }
    renameSync(part, copy);
    for (const source of await readdir(dirname(folder))) {
      const other = join(dirname(folder), source);
      if (other !== folder) await prune(other, async (path) => Date.now() - (await stat(path)).mtimeMs > UNUSED_MS);
    }
  }
  // The folder's own time says when it was last used.
  await utimes(copy, new Date(), new Date());
  return copy;
}

async function prune(folder: string, outdated: (path: string) => boolean | Promise<boolean>): Promise<void> {
  for (const name of await readdir(folder).catch(() => [])) {
    const path = join(folder, name);
    if (!reading.has(path) && await outdated(path)) removeTree(path);
  }
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32);

/** Every file's path, size and time below `folder`. Tool caches (`.cache`, `.vite`) change without an install and are left out. */
async function fingerprint(folder: string, top = true): Promise<string> {
  const entries = (await readdir(folder, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
  const lines = await Promise.all(entries.map(async (entry) => {
    if (entry.isDirectory()) {
      // pnpm keeps the packages themselves in `.pnpm`.
      if (top && entry.name.startsWith('.') && entry.name !== '.pnpm') return ''; // keyword-ok: folder names
      return `${entry.name}/${await fingerprint(join(folder, entry.name), false)}`;
    }
    const { size, mtimeMs } = await lstat(join(folder, entry.name));
    return `${entry.name}\0${size}\0${mtimeMs}`;
  }));
  return digest(lines.filter(Boolean).join('\n'));
}
