/**
 * SQLite through Node's built-in node:sqlite (no native build step). One writer process; every
 * state change and its event are written in one BEGIN IMMEDIATE transaction.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrations, type Migration } from './migrations.ts';

export type Db = DatabaseSync;

export interface OpenOptions {
  /** The migrations to apply; all of them unless a test says otherwise. */
  migrations?: Migration[];
  /**
   * Called before migrations change a database that already had some: a new version is about to
   * alter the person's data, and this is the moment to copy it. Not called for a new database.
   */
  beforeMigrate?: (db: Db, pending: string[]) => void;
}

export function openDatabase(path: string, options: OpenOptions = {}): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  // Dispatch intents and finished results must survive power loss before external work proceeds.
  db.exec('PRAGMA synchronous = FULL');
  if (process.platform === 'darwin') db.exec('PRAGMA fullfsync = ON');
  const list = options.migrations ?? migrations;
  if (options.beforeMigrate && recordedMigrations(db).size > 0) {
    const pending = pendingMigrations(db, list);
    if (pending.length) options.beforeMigrate(db, pending);
  }
  migrate(db, list);
  return db;
}

/** The ids a database has recorded; empty for a new one. */
function recordedMigrations(db: Db): Set<string> {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!table) return new Set();
  return new Set((db.prepare('SELECT id FROM schema_migrations').all() as Array<{ id: string }>).map((r) => r.id));
}

/** The migrations `migrate` would run SQL for: not recorded, under their own id or a former one. */
export function pendingMigrations(db: Db, list: Migration[] = migrations): string[] {
  const applied = recordedMigrations(db);
  return list.filter((m) => !applied.has(m.id) && !m.replaces?.some((former) => applied.has(former))).map((m) => m.id);
}

/**
 * Applies the migrations a database has not recorded, in order, and returns the ids whose SQL it
 * ran. A migration the database recorded under one of its former ids (`replaces`) is recorded
 * under its own id without running its SQL, and is not in the returned list.
 */
export function migrate(db: Db, list: Migration[] = migrations): string[] {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const applied = new Set(
    (db.prepare('SELECT id FROM schema_migrations').all() as Array<{ id: string }>).map((r) => r.id),
  );
  const ran: string[] = [];
  const apply = () => {
    for (const migration of list) {
      if (applied.has(migration.id)) continue;
      if (migration.replaces?.some((former) => applied.has(former))) {
        transaction(db, () => {
          db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(migration.id, now());
        });
        continue;
      }
      // PRAGMA foreign_keys is a no-op inside a transaction, so it is switched outside it.
      const toggleForeignKeys = migration.foreignKeysOff && !db.isTransaction;
      if (toggleForeignKeys) db.exec('PRAGMA foreign_keys = OFF');
      try {
        transaction(db, () => {
          db.exec(migration.sql);
          if (migration.foreignKeysOff) {
            const violations = db.prepare('PRAGMA foreign_key_check').all();
            if (violations.length) throw new Error(`Migration ${migration.id} left ${violations.length} foreign key violation(s)`);
          }
          db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(migration.id, now());
        });
      } finally {
        if (toggleForeignKeys) db.exec('PRAGMA foreign_keys = ON');
      }
      ran.push(migration.id);
    }
  };
  // Initial creation is one logical operation: no usable application exists midway.
  // Existing data retains per-migration recovery points and the pre-upgrade backup.
  const empty = applied.size === 0 && !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' LIMIT 1").get();
  if (!empty) apply();
  else {
    // Table-rebuild migrations need this outside the outer transaction too. Validate
    // the complete schema before its single durable commit, then restore enforcement.
    const foreignKeysOff = list.some(migration => migration.foreignKeysOff);
    if (foreignKeysOff) db.exec('PRAGMA foreign_keys = OFF');
    try {
      transaction(db, () => {
        apply();
        if (foreignKeysOff) {
          const violations = db.prepare('PRAGMA foreign_key_check').all();
          if (violations.length) throw new Error(`Initial schema left ${violations.length} foreign key violation(s)`);
        }
      });
    } finally {
      if (foreignKeysOff) db.exec('PRAGMA foreign_keys = ON');
    }
  }
  return ran;
}

const afterCommitHooks = new WeakMap<Db, Array<() => void>>();
const committedHooks = new WeakMap<Db, Array<() => void>>();

function dispatchCommitted(db: Db, hooks: Array<() => void>): void {
  const pending = committedHooks.get(db);
  if (pending) {
    pending.push(...hooks);
    return;
  }
  // Queue the entire committed batch before notifying observers. An observer can
  // commit another transaction; its events must follow this batch, not overtake it.
  const queue = [...hooks];
  committedHooks.set(db, queue);
  try {
    for (let index = 0; index < queue.length; index += 1) queue[index]!();
  } finally {
    committedHooks.delete(db);
  }
}

/**
 * Runs fn in a write transaction; nested calls join the outer transaction. Callbacks queued
 * with afterCommit run only once the outermost transaction has committed.
 */
export function transaction<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  afterCommitHooks.set(db, []);
  let result: T;
  try {
    result = fn();
    db.exec('COMMIT');
  } catch (error) {
    try {
      // SQLite can already have rolled back after a constraint, I/O or resource error.
      if (db.isOpen && db.isTransaction) db.exec('ROLLBACK');
    } catch (rollbackError) {
      console.error('db: transaction rollback failed', rollbackError); // i18n-ignore: developer diagnostic
    } finally {
      afterCommitHooks.delete(db);
    }
    throw error;
  }
  const hooks = afterCommitHooks.get(db) ?? [];
  afterCommitHooks.delete(db);
  dispatchCommitted(db, hooks);
  return result;
}

let savepoints = 0;

/**
 * Runs fn inside a SAVEPOINT of the current transaction (outside one, it is a transaction of its own). When
 * fn throws, what it wrote and the afterCommit callbacks it queued are undone and the error is rethrown; the
 * transaction around it goes on. For work that rides along with a write and must never undo that write.
 */
export function savepoint<T>(db: Db, fn: () => T): T {
  if (!db.isTransaction) return transaction(db, fn);
  const hooks = afterCommitHooks.get(db);
  const queued = hooks?.length ?? 0;
  const name = `sp_${(savepoints += 1)}`;
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = fn();
    db.exec(`RELEASE ${name}`);
    return result;
  } catch (error) {
    try {
      if (db.isOpen && db.isTransaction) {
        db.exec(`ROLLBACK TO ${name}`);
        db.exec(`RELEASE ${name}`);
      }
    } catch (rollbackError) {
      console.error('db: savepoint rollback failed', rollbackError); // i18n-ignore: developer diagnostic
    } finally {
      if (hooks) hooks.length = queued;
    }
    throw error;
  }
}

/** Defers a side effect (event emission) until the current transaction commits. */
export function afterCommit(db: Db, hook: () => void): void {
  const hooks = afterCommitHooks.get(db);
  if (hooks && db.isTransaction) hooks.push(hook);
  else dispatchCommitted(db, [hook]);
}

export function now(): string {
  return new Date().toISOString();
}

/** SQLite constraint codes surfaced by node:sqlite as `errcode`. */
export function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'errcode' in error && (error as { errcode: number }).errcode === 2067;
}
