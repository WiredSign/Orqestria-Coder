/**
 * Decides whether the compiled messages are still what a compile would produce, so build.ts can
 * skip the seconds-long compile on every start, test run and typecheck when nothing changed.
 *
 * After a successful compile a record (the "stamp") is stored next to the output. It holds a
 * fingerprint of everything that shapes the output (catalog files, project settings, compiler and
 * plugin versions, compiler options, the build scripts) and a digest of the files the compile
 * wrote (names and sizes). The compile is skipped only when the fingerprint still matches and the
 * output is complete; anything else, and any record that cannot be read, means "compile".
 *
 * The record is trustworthy because of the order of things, under a lock that serialises the runs:
 *   1. the old record is deleted before the compile starts, so a compile that dies halfway leaves
 *      no claim of fresh output (not even when the catalogs are later put back as they were);
 *   2. the new record is written after the compile finished, to a temporary name and renamed;
 *   3. it is written only if the inputs are the same as before the compile started.
 * A run that finds the output fresh never takes the lock; a run that does not takes it, looks
 * again (the run it waited for has probably done the work) and only then compiles.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

/** Bumped when the record's layout or the fingerprint's recipe changes: older records then count as stale. */
const SCHEMA = 1;

export interface FreshnessConfig {
  /** Every `*.json` below it is a catalog: its relative path and content count. */
  messagesDir: string;
  /** Other single files that shape the output (project settings, the build scripts), by a stable label. */
  files: Record<string, string>;
  /** Installed versions of the compiler and its plugins; `undefined` when one is not installed. */
  versions: Record<string, string | undefined>;
  /** The compiler options, as the compiler gets them. */
  options: unknown;
  /** The folder the compile writes into. The record and the lock sit next to it, not in it. */
  outDir: string;
}

export interface EnsureOptions {
  /** Compile even when the output is fresh. */
  force?: boolean;
  /** A lock nobody has touched for this long (ms) was abandoned by a run that died. */
  lockStaleMs?: number;
  /** After waiting this long (ms) for a live lock, take it over. */
  lockWaitMs?: number;
  /** How often (ms) a waiting run looks at the lock. */
  lockPollMs?: number;
}

export interface EnsureResult {
  /** False when the output was already fresh. */
  compiled: boolean;
  count: number;
}

export interface Stamp {
  schema: number;
  fingerprint: string;
  /** Digest of the output files' names and sizes. */
  output: string;
  files: number;
  /** How many messages the compile produced. */
  count: number;
}

const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const posix = (path: string): string => path.split(sep).join('/');
const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

let counter = 0;

export const stampPath = (outDir: string): string => `${outDir}.fingerprint.json`;
const lockPathOf = (outDir: string): string => `${outDir}.lock`;

/** A file, or a symlink to one (a catalog may be linked in from elsewhere). A dangling link is no file. */
function isFileEntry(entry: fs.Dirent): boolean {
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return fs.statSync(join(entry.parentPath, entry.name)).isFile();
  } catch {
    return false;
  }
}

/**
 * Removes a file or folder, retrying a few times, and never throws: Windows answers ENOTEMPTY, EPERM
 * or EBUSY for a moment while another run is reading what is being removed. Returns whether it is gone.
 */
async function removeQuietly(path: string): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
      return true;
    } catch {
      await sleep(40 * (attempt + 1));
    }
  }
  return !fs.existsSync(path);
}

function hashFile(file: string): string {
  try {
    return sha256(fs.readFileSync(file));
  } catch {
    return 'missing';
  }
}

/** The catalogs below `dir`, as sorted relative paths with forward slashes. */
function catalogFiles(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true, recursive: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.name.toLowerCase().endsWith('.json') && isFileEntry(entry))
    .map((entry) => posix(relative(dir, join(entry.parentPath, entry.name))))
    .sort(byName);
}

/** A hash of everything that decides what the compile produces. Paths outside the config are not part of it. */
export function computeFingerprint(config: FreshnessConfig): string {
  const hash = createHash('sha256');
  const add = (kind: string, name: string, value: string) => hash.update(`${kind}\0${name}\0${value}\n`);
  add('schema', '', String(SCHEMA));
  for (const rel of catalogFiles(config.messagesDir)) add('catalog', rel, hashFile(join(config.messagesDir, ...rel.split('/'))));
  for (const [label, file] of Object.entries(config.files).sort(([a], [b]) => byName(a, b))) add('file', label, hashFile(file));
  for (const [name, version] of Object.entries(config.versions).sort(([a], [b]) => byName(a, b))) add('version', name, version ?? 'missing');
  add('options', '', JSON.stringify(config.options ?? null));
  return hash.digest('hex');
}

/** Names and sizes of the compiled files (temporary files of a compile in progress excluded); undefined when unreadable or empty. */
function outputDigest(outDir: string): { digest: string; files: number } | undefined {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(outDir, { withFileTypes: true, recursive: true });
  } catch {
    return undefined;
  }
  const lines: string[] = [];
  for (const entry of entries) {
    if (entry.name.includes('.tmp-') || !isFileEntry(entry)) continue;
    const file = join(entry.parentPath, entry.name);
    try {
      lines.push(`${posix(relative(outDir, file))}\0${fs.statSync(file).size}`);
    } catch {
      return undefined;
    }
  }
  if (lines.length === 0) return undefined;
  return { digest: sha256(lines.sort(byName).join('\n')), files: lines.length };
}

export function readStamp(outDir: string): Stamp | undefined {
  try {
    const data = JSON.parse(fs.readFileSync(stampPath(outDir), 'utf8')) as Partial<Stamp> | null;
    if (!data || typeof data !== 'object' || data.schema !== SCHEMA) return undefined;
    if (typeof data.fingerprint !== 'string' || typeof data.output !== 'string') return undefined;
    if (!Number.isInteger(data.files) || !Number.isInteger(data.count)) return undefined;
    return data as Stamp;
  } catch {
    return undefined;
  }
}

/** The record, if it describes exactly these inputs and the output on disk is the one it describes. */
function freshStamp(config: FreshnessConfig, fingerprint: string): Stamp | undefined {
  const stamp = readStamp(config.outDir);
  if (!stamp || stamp.fingerprint !== fingerprint) return undefined;
  const output = outputDigest(config.outDir);
  return output && output.digest === stamp.output && output.files === stamp.files ? stamp : undefined;
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      // Windows refuses a rename while a virus scanner or another reader holds the target for a moment.
      const busy = ['EPERM', 'EBUSY', 'EACCES'].includes(errorCode(error) ?? '');
      if (!busy || attempt >= 4) throw error;
      await sleep(25 * (attempt + 1));
    }
  }
}

/** Atomic: a reader sees the old record, no record or the new one, never half of one. Failing to write it only costs the next run a compile; returns whether it was written. */
async function writeStamp(outDir: string, stamp: Stamp): Promise<boolean> {
  const file = stampPath(outDir);
  const tmp = `${file}.tmp-${process.pid}-${++counter}`;
  try {
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(stamp));
    await renameWithRetry(tmp, file);
    return true;
  } catch {
    await removeQuietly(tmp);
    return false;
  }
}

/**
 * Makes sure the record of the last compile cannot be taken for a fresh one while a compile that may
 * rewrite the output is under way: removes it, and where something keeps it in place, empties it
 * (an unreadable record counts as none). Returns false when it still sits there readable.
 */
async function invalidateStamp(outDir: string): Promise<boolean> {
  const file = stampPath(outDir);
  if (await removeQuietly(file)) return true;
  try {
    fs.writeFileSync(file, '');
    return true;
  } catch {
    return false;
  }
}

interface LockSettings {
  staleMs: number;
  waitMs: number;
  pollMs: number;
}

function readOwner(lockPath: string): { pid?: unknown; token?: unknown } | undefined {
  try {
    return JSON.parse(fs.readFileSync(join(lockPath, 'owner.json'), 'utf8')) as { pid?: unknown; token?: unknown };
  } catch {
    return undefined;
  }
}

function processAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

/** Abandoned: its owner is gone, or nobody has touched it for the stale time (the owner touches it while it works). */
function abandoned(lockPath: string, staleMs: number): boolean {
  const owner = readOwner(lockPath);
  if (owner && !processAlive(owner.pid)) return true;
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs > staleMs;
  } catch {
    return false;
  }
}

/** Moves the lock aside under a name of its own first: of several runs that find it abandoned, one wins the rename. */
async function breakLock(lockPath: string): Promise<boolean> {
  const aside = `${lockPath}.stale-${process.pid}-${++counter}`;
  try {
    fs.renameSync(lockPath, aside);
  } catch (error) {
    return errorCode(error) === 'ENOENT';
  }
  await removeQuietly(aside);
  return true;
}

/**
 * Runs `work` while holding a lock directory (mkdir is atomic, also on Windows). Where no lock can
 * be made (a read-only or missing folder) the work runs without one: the compile writes every file
 * atomically anyway, the lock only keeps runs from repeating each other's work.
 */
async function withLock<T>(lockPath: string, settings: LockSettings, work: () => Promise<T>): Promise<T> {
  const token = `${process.pid}-${randomBytes(6).toString('hex')}`;
  const deadline = Date.now() + settings.waitMs;
  let held = false;
  for (let takeovers = 0, refusals = 0; ;) {
    try {
      fs.mkdirSync(lockPath);
      held = true;
      break;
    } catch (error) {
      const code = errorCode(error);
      if (code === 'EEXIST') {
        // Held by another run: wait for it, or take over from one that is gone or stuck.
        if (Date.now() >= deadline || abandoned(lockPath, settings.staleMs)) {
          if (takeovers++ >= 3 || !(await breakLock(lockPath))) break;
          continue;
        }
      } else if (!['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '') || refusals++ >= 10) {
        break;
      }
      // Also Windows' answer for a moment while the lock of the run that just finished is being deleted.
    }
    await sleep(settings.pollMs);
  }
  let heartbeat: NodeJS.Timeout | undefined;
  if (held) {
    try {
      fs.writeFileSync(join(lockPath, 'owner.json'), JSON.stringify({ pid: process.pid, token }));
    } catch {
      // Without an owner file the lock still works; it is only recognised as abandoned by its age.
    }
    heartbeat = setInterval(() => {
      try {
        const now = new Date();
        fs.utimesSync(lockPath, now, now);
      } catch {
        // The lock was taken over or removed; nothing to keep alive.
      }
    }, Math.max(1000, settings.staleMs / 4));
    heartbeat.unref();
  }
  try {
    return await work();
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    // A run that was waited out may have lost its lock to another one: only remove what is still ours.
    const owner = readOwner(lockPath);
    // Best effort: a lock left behind is taken over by the next run once this process is gone.
    if (held && (!owner || owner.token === token)) await removeQuietly(lockPath);
  }
}

/**
 * Brings the output up to date: returns at once when it is fresh, otherwise runs `compile` (alone,
 * under the lock) and records the result. `compile` returns how many messages it produced.
 */
export async function ensureCompiled(config: FreshnessConfig, compile: () => Promise<number>, options: EnsureOptions = {}): Promise<EnsureResult> {
  const settings: LockSettings = { staleMs: options.lockStaleMs ?? 60_000, waitMs: options.lockWaitMs ?? 180_000, pollMs: options.lockPollMs ?? 100 };
  const skip = (fingerprint: string): EnsureResult | undefined => {
    const stamp = options.force ? undefined : freshStamp(config, fingerprint);
    return stamp ? { compiled: false, count: stamp.count } : undefined;
  };
  const quick = skip(computeFingerprint(config));
  if (quick) return quick;
  return withLock(lockPathOf(config.outDir), settings, async () => {
    const fingerprint = computeFingerprint(config);
    // The run holding the lock before us has probably done what we came for.
    const already = skip(fingerprint);
    if (already) return already;
    const invalidated = await invalidateStamp(config.outDir);
    let recorded = false;
    try {
      const count = await compile();
      if (computeFingerprint(config) === fingerprint) {
        const output = outputDigest(config.outDir);
        if (output) recorded = await writeStamp(config.outDir, { schema: SCHEMA, fingerprint, output: output.digest, files: output.files, count });
      }
      return { compiled: true, count };
    } finally {
      // A record that could not be put out of the way before the compile must not outlive a compile that did not replace it.
      if (!invalidated && !recorded) await invalidateStamp(config.outDir);
    }
  });
}

/** The version of the nearest installed copy of `name`, looking in node_modules folders from `from` upwards; undefined when none or unreadable. */
export function findInstalledVersion(name: string, from: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const manifest = join(dir, 'node_modules', ...name.split('/'), 'package.json');
    if (fs.existsSync(manifest)) {
      try {
        const { version } = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { version?: unknown };
        return typeof version === 'string' ? version : undefined;
      } catch {
        return undefined;
      }
    }
    if (dirname(dir) === dir) return undefined;
  }
}
