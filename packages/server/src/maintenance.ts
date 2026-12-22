/**
 * Runtime upkeep: file permissions, database integrity, backups and pruning.
 *
 * - The data directory, worktree root and backups are owner-only (0700); the database, its WAL
 *   files and backups are 0600. The API token and secrets already were.
 * - `PRAGMA quick_check` at startup; the result is shown in GET /api/system.
 * - Backups are consistent snapshots made with `VACUUM INTO` (safe while the runtime runs), on a
 *   schedule and on request. Restore: stop the runtime and copy a backup over orqestria.db.
 * - Idempotency records older than 7 days are pruned (they only protect retried requests).
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { BACKUPS_FOLDER, type RuntimeConfig } from './config.ts';
import type { Db } from './db.ts';
import type { EventStore } from './events.ts';
import type { SettingsStore } from './settings.ts';
import { HubSuggestionStore } from './hubSuggestionStore.ts';

/** Backups made before the rename to Orqestria are named codersai-…; they still count. */
const BACKUP_NAME = /^(?:orqestria|codersai)-\d{8}T\d{6}Z\.db$/;

/** A backup's file name for a moment, as BACKUP_NAME lists it: `orqestria-20261022T080509Z.db`. */
export function backupFileName(at: Date): string {
  return `orqestria-${at.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}.db`;
}
const IDEMPOTENCY_DAYS = 7;

export interface BackupInfo {
  file: string;
  bytes: number;
  createdAt: string;
}

/**
 * What `orqestria doctor` says about a file's mode: it should not be readable by others (`want` is
 * the mode the runtime sets). Windows has ACLs instead of modes, so there it is not applicable.
 */
export function modeCheck(path: string, want: number, platform: NodeJS.Platform = process.platform): { ok: boolean; warn: boolean; detail: string } {
  if (platform === 'win32') return { ok: true, warn: false, detail: 'not applicable on Windows (ACLs)' };
  if (!existsSync(path)) return { ok: true, warn: true, detail: 'not created yet (made on first start)' };
  const mode = statSync(path).mode & 0o777;
  const ownerOnly = (mode & 0o077) === 0;
  return { ok: ownerOnly, warn: false, detail: `${mode.toString(8)}${ownerOnly ? '' : ` — readable by others; run: chmod ${want.toString(8)} ${path}`}` };
}

export class MaintenanceService {
  private readonly db: Db;
  private readonly events: EventStore;
  private readonly config: RuntimeConfig;
  private readonly settings: SettingsStore;
  private timer: NodeJS.Timeout | null = null;
  private integrity: { checkedAt: string; result: string } | null = null;
  readonly backupDir: string;

  constructor(deps: { db: Db; events: EventStore; config: RuntimeConfig; settings: SettingsStore }) {
    this.db = deps.db;
    this.events = deps.events;
    this.config = deps.config;
    this.settings = deps.settings;
    this.backupDir = join(deps.config.home, BACKUPS_FOLDER);
  }

  /** Owner-only modes on everything the runtime keeps. Missing paths are skipped. */
  secureFiles(): void {
    const set = (path: string, mode: number) => {
      if (existsSync(path)) chmodSync(path, mode);
    };
    set(this.config.home, 0o700);
    // The worktree root holds copies of every project's code: create it owner-only up front.
    mkdirSync(this.config.worktreeRoot, { recursive: true, mode: 0o700 });
    set(this.config.worktreeRoot, 0o700);
    set(this.backupDir, 0o700);
    // "Open project" keeps per-task database copies and a task folder's own .env here.
    set(join(this.config.home, 'launch'), 0o700);
    for (const suffix of ['', '-wal', '-shm']) set(`${this.config.dbPath}${suffix}`, 0o600);
  }

  checkIntegrity(): { checkedAt: string; result: string } {
    const rows = this.db.prepare('PRAGMA quick_check').all() as Array<Record<string, string>>;
    const messages = rows.map((r) => Object.values(r)[0]).filter(Boolean);
    this.integrity = { checkedAt: new Date().toISOString(), result: messages.join('; ') || 'ok' };
    if (this.integrity.result !== 'ok') {
      this.events.append({ projectId: null, type: 'system.integrity_failed', payload: { result: this.integrity.result.slice(0, 2000) }, actor: 'system' });
    }
    return this.integrity;
  }

  lastIntegrity(): { checkedAt: string; result: string } | null {
    return this.integrity;
  }

  backup(actor: string): BackupInfo {
    mkdirSync(this.backupDir, { recursive: true, mode: 0o700 });
    const file = join(this.backupDir, backupFileName(new Date()));
    if (!existsSync(file)) {
      // VACUUM INTO takes a literal; the path is built here from the data directory, never from input.
      this.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
      chmodSync(file, 0o600);
    }
    const keep = this.settings.get('backups.keep');
    const backups = this.backups();
    for (const old of backups.slice(keep)) rmSync(join(this.backupDir, old.file), { force: true });
    const info = this.info(file);
    this.events.append({ projectId: null, type: 'system.backup_created', payload: { file: info.file, bytes: info.bytes, pruned: Math.max(0, backups.length - keep) }, actor });
    return info;
  }

  /** Newest first. */
  backups(): BackupInfo[] {
    if (!existsSync(this.backupDir)) return [];
    return readdirSync(this.backupDir).filter((f) => BACKUP_NAME.test(f)).map((f) => this.info(join(this.backupDir, f))).sort((a, b) => b.file.localeCompare(a.file));
  }

  pruneIdempotency(): number {
    const cutoff = new Date(Date.now() - IDEMPOTENCY_DAYS * 86_400_000).toISOString();
    return Number(this.db.prepare('DELETE FROM http_idempotency WHERE created_at < ?').run(cutoff).changes);
  }

  /** Startup checks plus a periodic loop for backups and pruning. */
  start(): void {
    this.secureFiles();
    this.checkIntegrity();
    this.pruneIdempotency();
    const loop = () => {
      try {
        const hours = this.settings.get('backups.intervalHours');
        const last = this.backups()[0];
        if (hours > 0 && (!last || Date.now() - Date.parse(last.createdAt) >= hours * 3_600_000)) this.backup('system');
        this.pruneIdempotency();
        new HubSuggestionStore(this.db).pruneReplaced();
        this.secureFiles();
      } catch (error) {
        console.error('maintenance failed', error);
      }
    };
    loop();
    this.timer = setInterval(loop, 60 * 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  dbBytes(): number {
    return ['', '-wal'].reduce((n, s) => n + (existsSync(`${this.config.dbPath}${s}`) ? statSync(`${this.config.dbPath}${s}`).size : 0), 0);
  }

  private info(path: string): BackupInfo {
    const s = statSync(path);
    return { file: basename(path), bytes: s.size, createdAt: s.mtime.toISOString() };
  }
}
