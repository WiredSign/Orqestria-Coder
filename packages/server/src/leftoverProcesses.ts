/**
 * Processes still running in a task worktree when it is cleaned up: what an agent started in the
 * background (a dev server under `timeout`, a watcher) and left when its shell ended. They run in a
 * session of their own, so stopping the agent CLI's process group misses them (coffee run 12), and
 * they keep writing the worktree while it is moved aside.
 *
 * Only processes whose working directory is inside the folder count, and of those only ones with no
 * controlling terminal that this runtime did not start: a person's terminal in the worktree is theirs.
 * Given `since` (the worktree's creation), only processes started after it are looked at.
 */
import { execFile } from 'node:child_process';
import { readlink, realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { isInside } from './paths.ts';

const run = promisify(execFile);

export interface LeftoverProcess { pid: number; name: string }

interface ProcessRow { pid: number; ppid: number; tty: string; seconds: number; name: string }

async function processTable(): Promise<ProcessRow[]> {
  // The person's own processes; etime is how long each has run: [[dd-]hh:]mm:ss.
  const { stdout } = await run('ps', ['x', '-o', 'pid=,ppid=,tty=,etime=,comm='], { maxBuffer: 16 * 1024 * 1024 });
  return stdout.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.+)$/.exec(line);
    if (!match) return [];
    const seconds = ((Number(match[4] ?? 0) * 24 + Number(match[5] ?? 0)) * 60 + Number(match[6])) * 60 + Number(match[7]);
    return [{ pid: Number(match[1]), ppid: Number(match[2]), tty: match[3]!, seconds, name: basename(match[8]!.trim()) }];
  });
}

/** Working directories by pid: lsof on macOS, /proc elsewhere. A process that is gone or not ours has none. */
async function workingDirectories(pids: number[]): Promise<Map<number, string>> {
  const found = new Map<number, string>();
  if (process.platform === 'darwin') {
    const { stdout } = await run('lsof', ['-a', '-d', 'cwd', '-F', 'pn', '-p', pids.join(',')], { maxBuffer: 16 * 1024 * 1024 }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? '' }));
    let pid = 0;
    for (const line of stdout.split('\n')) {
      if (line.startsWith('p')) pid = Number(line.slice(1));
      else if (line.startsWith('n') && pid) found.set(pid, line.slice(1));
    }
    return found;
  }
  await Promise.all(pids.map(async (pid) => {
    const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => null);
    if (cwd) found.set(pid, cwd);
  }));
  return found;
}

export async function leftoverProcesses(folder: string, since?: Date, platform: NodeJS.Platform = process.platform): Promise<LeftoverProcess[]> {
  // This is supplementary POSIX discovery, not the tracked CLI/launch process cleanup.
  // Windows exposes neither this ps table nor /proc cwd ownership. Do not execute a
  // Git-for-Windows ps or infer ownership from a command line and kill unrelated apps.
  // Managed Windows process trees retain the provider runner's taskkill /T handling.
  if (platform === 'win32') return [];
  const table = await processTable();
  // A minute of slack for the clock's granularity.
  const longest = since ? (Date.now() - since.getTime()) / 1000 + 60 : Infinity;
  const parent = new Map(table.map((row) => [row.pid, row.ppid]));
  const ours = (pid: number) => {
    for (let at = pid, hops = 0; at > 1 && hops < 64; at = parent.get(at) ?? 0, hops++) if (at === process.pid) return true;
    return false;
  };
  // "??" (macOS) or "?" (Linux): no controlling terminal.
  const candidates = table.filter((row) => /^\?+$/.test(row.tty) && row.seconds <= longest && !ours(row.pid));
  if (!candidates.length) return [];
  const cwd = await workingDirectories(candidates.map((row) => row.pid));
  // The system reports real paths (/private/var for /var on macOS).
  const real = await realpath(folder);
  return candidates.filter((row) => { const at = cwd.get(row.pid); return at !== undefined && isInside(at, real); }).map(({ pid, name }) => ({ pid, name }));
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** SIGTERM, up to graceMs to leave, then SIGKILL. Returns what was running. */
export async function stopLeftoverProcesses(folder: string, options: { since?: Date; graceMs?: number } = {}): Promise<LeftoverProcess[]> {
  const found = await leftoverProcesses(folder, options.since);
  const graceMs = options.graceMs ?? 5000;
  if (!found.length) return found;
  const signal = (pid: number, name: NodeJS.Signals) => { try { process.kill(pid, name); } catch { /* already gone */ } };
  for (const { pid } of found) signal(pid, 'SIGTERM');
  for (const deadline = Date.now() + graceMs; Date.now() < deadline && found.some(({ pid }) => alive(pid));) await new Promise((r) => setTimeout(r, 50));
  for (const { pid } of found) if (alive(pid)) signal(pid, 'SIGKILL');
  for (let i = 0; i < 20 && found.some(({ pid }) => alive(pid)); i++) await new Promise((r) => setTimeout(r, 50));
  return found;
}
