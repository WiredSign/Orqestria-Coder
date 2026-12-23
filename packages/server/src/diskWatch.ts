/**
 * Free space for the work, watched before it runs out. On 2026-12-16 the disk filled up: merged tasks kept their
 * folders because their cleanup had stopped once and was never tried again, and check copies an interrupted runtime
 * left behind stayed for good. Every few minutes this looks at the free space of Orqestria's home, removes check
 * copies nobody has touched for hours (copies of the work, never the person's data), and tries the cleanup of merged
 * work whose task is over once more. When the space is still short after that, the person is told, once in a while.
 */
import { readdir, rm, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db } from './db.ts';
import type { EventStore } from './events.ts';
import type { NoticeService } from './notices.ts';
import type { WorktreeManager } from './worktrees.ts';
import { containsDatabase } from './launch/workspace.ts';
import { leadTaskForWorkItem } from './projectLeadResources.ts';

const GIB = 1024 ** 3;
/** Short: below 10 GiB or 5% of the disk, whichever is more. */
const LOW_FLOOR = 10 * GIB;
const LOW_SHARE = 0.05;
/** A check copy (`_integration-`, `_mutation-check-`, …) untouched this long was left by a check that is gone. */
const SCRATCH_AGE_MS = 12 * 3_600_000;
/** A merged folder's cleanup is tried again this often, or on every look while space is short. */
const RETRY_MS = 6 * 3_600_000;
/** The person hears about short space at most this often. */
const TELL_MS = 12 * 3_600_000;
const INTERVAL_MS = 15 * 60_000;
const FINISHED = new Set(['done', 'failed', 'cancelled']);

export interface DiskSpace { freeBytes: number; totalBytes: number }

export interface DiskWatchDeps {
  home: string;
  worktreeRoot: string;
  db: Db;
  events: Pick<EventStore, 'append' | 'matching'>;
  worktrees: Pick<WorktreeManager, 'finalizeIntegrated'>;
  notices: Pick<NoticeService, 'notify'>;
  space?: (path: string) => Promise<DiskSpace>;
  now?: () => number;
  intervalMs?: number;
}

export function isShort(space: DiskSpace): boolean {
  return space.freeBytes < Math.max(LOW_FLOOR, space.totalBytes * LOW_SHARE);
}

async function freeSpace(path: string): Promise<DiskSpace> {
  const fs = await statfs(path);
  return { freeBytes: fs.bavail * fs.bsize, totalBytes: fs.blocks * fs.bsize };
}

export class DiskWatch {
  private readonly d: DiskWatchDeps;
  private timer: NodeJS.Timeout | null = null;
  private readonly tried = new Map<string, number>();
  private toldAt = 0;
  private running: Promise<void> | null = null;

  constructor(deps: DiskWatchDeps) {
    this.d = deps;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.look(), this.d.intervalMs ?? INTERVAL_MS);
    this.timer.unref();
    void this.look();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One look; a look still going makes the next one wait for it instead of running twice. */
  look(): Promise<void> {
    this.running ??= this.once().catch(() => undefined).finally(() => { this.running = null; });
    return this.running;
  }

  private async once(): Promise<void> {
    const space = this.d.space ?? freeSpace;
    const now = (this.d.now ?? Date.now)();
    const short = isShort(await space(this.d.home));
    await this.sweepCopies(now);
    await this.retryCleanups(now, short);
    const after = await space(this.d.home);
    if (isShort(after) && now - this.toldAt >= TELL_MS) {
      this.toldAt = now;
      this.d.notices.notify({ type: 'disk', freeGb: Math.floor(after.freeBytes / GIB), subject: { kind: 'disk', projectId: null, title: '' } });
    }
  }

  /**
   * Check copies a check that is gone left in a project's folder: a runtime stopped while the check ran. A merge
   * workspace kept in place for its database (`integration.workspace_preserved`) is never one of them, and neither is
   * any folder that holds a database: cleanup never removes data.
   */
  private async sweepCopies(now: number): Promise<void> {
    const projects = await readdir(this.d.worktreeRoot).catch(() => [] as string[]);
    for (const project of projects) {
      const folder = join(this.d.worktreeRoot, project);
      const entries = await readdir(folder).catch(() => [] as string[]);
      for (const entry of entries.filter((name) => name.startsWith('_'))) {
        const path = join(folder, entry);
        if (now - await lastTouched(path) < SCRATCH_AGE_MS) continue;
        if (this.preserved(project, path) || await containsDatabase(path).catch(() => true)) continue;
        await rm(path, { recursive: true, force: true }).catch(() => undefined);
        this.d.events.append({ projectId: project, type: 'disk.copy_removed', payload: { path: entry }, actor: 'orqestria:disk' });
      }
    }
  }

  private preserved(projectId: string, path: string): boolean {
    return ['destination', 'source'].some((field) => this.d.events.matching(projectId, 'integration.workspace_preserved', field, path).length > 0);
  }

  /** Merged work whose task is over but whose folder stayed: its cleanup stopped once and nothing tried it again. */
  private async retryCleanups(now: number, short: boolean): Promise<void> {
    const rows = this.d.db.prepare(`SELECT w.id, w.work_item_id AS itemId FROM worktrees w JOIN work_items i ON i.id = w.work_item_id
      WHERE w.status = 'active' AND i.state = 'done' AND EXISTS (SELECT 1 FROM integrations g WHERE g.work_item_id = i.id AND g.state IN ('completed', 'nothing_to_integrate'))`)
      .all() as Array<{ id: string; itemId: string }>;
    for (const row of rows) {
      if (!short && now - (this.tried.get(row.id) ?? 0) < RETRY_MS) continue;
      // A task still going cleans its own folders when it ends (chat.ts): this is only for those it could not.
      const taskId = leadTaskForWorkItem(this.d.db, row.itemId);
      const status = taskId ? (this.d.db.prepare('SELECT status FROM chat_tasks WHERE id = ?').get(taskId) as { status: string } | undefined)?.status : null;
      if (status && !FINISHED.has(status)) continue;
      this.tried.set(row.id, now);
      await this.d.worktrees.finalizeIntegrated(row.id, { actor: 'orqestria:disk' }).catch(() => undefined);
    }
  }
}

/** The latest change in a folder or its top-level entries: a check copy that is in use is written to. */
async function lastTouched(path: string): Promise<number> {
  const own = await stat(path).then((s) => s.mtimeMs, () => 0);
  const entries = await readdir(path).catch(() => [] as string[]);
  const times = await Promise.all(entries.map((entry) => stat(join(path, entry)).then((s) => s.mtimeMs, () => 0)));
  return Math.max(own, ...times);
}
