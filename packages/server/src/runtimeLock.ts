/**
 * One runtime per data folder (Mac app design, "Decisions"): the runtime holds `runtime.lock` in its
 * data folder, with its pid and when the Mac started, for as long as it runs. A second runtime on the
 * same folder (a second app copy, or the app next to a developer's `npm start`) is refused. A lock
 * whose process is gone, that was written before the Mac last started (a power loss leaves the file,
 * and the old pid may belong to another process by now), or that holds nothing usable, is taken over.
 * The lock also records when its holder started: a live pid that started at another time was reused
 * by an unrelated program in the same boot, and its lock is taken over too.
 */
import { randomBytes } from 'node:crypto';
import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { processStartTime } from '@orqestria/providers';

export const LOCK_FILE = 'runtime.lock';
/** The boot time read twice differs by a second or two; a restart moves it by far more. */
const SAME_BOOT_SECONDS = 5;

export type RuntimeLock = { ok: true; release(): void } | { ok: false; heldBy: number };

/** When the Mac started, in seconds since 1970. */
export function currentBootTime(): number {
  return Math.round(Date.now() / 1000 - uptime());
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** When a process started, in whole seconds since 1970 (`ps` reads seconds); null when it cannot be read. */
function startSeconds(read: (pid: number) => Date | null, pid: number): number | null {
  const at = read(pid);
  return at ? Math.round(at.getTime() / 1000) : null;
}

export function acquireRuntimeLock(
  home: string,
  o: { pid?: number; bootTime?: number; isAlive?: (pid: number) => boolean; processStartTime?: (pid: number) => Date | null } = {},
): RuntimeLock {
  const pid = o.pid ?? process.pid;
  const boot = o.bootTime ?? currentBootTime();
  const isAlive = o.isAlive ?? alive;
  const readStart = o.processStartTime ?? processStartTime;
  const path = join(home, LOCK_FILE);
  const started = startSeconds(readStart, pid);
  const content = started === null ? `${pid} ${boot}` : `${pid} ${boot} ${started}`;
  // The whole content goes into a file of our own first; linking it to the lock path either makes a
  // complete lock appear at once or fails because one is there, so no starter reads a half-written lock.
  const temp = join(home, `${LOCK_FILE}.${pid}.${randomBytes(4).toString('hex')}.tmp`);
  writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
  try {
    try {
      linkSync(temp, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const [holder, holderBoot, holderStart] = readFileSync(path, 'utf8').trim().split(/\s+/).map(Number);
      const sameBoot = holderBoot !== undefined && Number.isFinite(holderBoot) && Math.abs(holderBoot - boot) <= SAME_BOOT_SECONDS;
      if (holder !== undefined && Number.isInteger(holder) && holder > 0 && holder !== pid && sameBoot && isAlive(holder)) {
        // A lock with the holder's start time is the holder's only while that pid still runs the
        // process that started then; a later start means the pid was given to another program. A start
        // time that cannot be read now counts as the holder (fail closed), as does a lock without one.
        const reused = holderStart !== undefined && Number.isFinite(holderStart) && (() => {
          const now = startSeconds(readStart, holder);
          return now !== null && now !== holderStart;
        })();
        if (!reused) return { ok: false, heldBy: holder };
      }
      renameSync(temp, path);
    }
  } finally {
    rmSync(temp, { force: true });
  }
  return {
    ok: true,
    release: () => {
      try {
        // Only our own lock: one another runtime took over after a crash stays.
        if (readFileSync(path, 'utf8').trim() === content) rmSync(path, { force: true });
      } catch {
        // Already gone.
      }
    },
  };
}
