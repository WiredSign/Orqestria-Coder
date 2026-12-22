/**
 * A backup before a new version changes an existing database (Mac app design, "Installing"): the
 * copy is taken before the first migration of the new version runs, never for a new or an
 * up-to-date database.
 */
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate, openDatabase, pendingMigrations, type Db } from '../src/db.ts';
import { backupFileName } from '../src/maintenance.ts';
import { migrations, type Migration } from '../src/migrations.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

const dirs: string[] = [];
const open: Db[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
  for (const dir of dirs.splice(0)) cleanup(dir);
});

function folder(): string {
  const dir = scratchDir();
  dirs.push(dir);
  return dir;
}

function track(db: Db): Db {
  open.push(db);
  return db;
}

const ids = (file: string) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare('SELECT id FROM schema_migrations').all() as Array<{ id: string }>).map((r) => r.id);
  } finally {
    db.close();
  }
};

describe('a backup before new migrations', () => {
  it('initializes an empty schema atomically instead of leaving a half-created application', () => {
    const db = track(openDatabase(':memory:', { migrations: [] }));
    const list: Migration[] = [
      { id: 'one', sql: 'CREATE TABLE records (id INTEGER PRIMARY KEY)' },
      { id: 'two', sql: 'INSERT INTO missing_table VALUES (1)' },
    ];
    expect(() => migrate(db, list)).toThrow();
    expect(db.prepare('SELECT id FROM schema_migrations').all()).toEqual([]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='records'").all()).toEqual([]);
    expect(db.prepare('PRAGMA foreign_keys').get()).toMatchObject({ foreign_keys: 1 });
    expect(migrate(db, [list[0]!])).toEqual(['one']);
  });

  it('validates foreign keys before committing an initial schema batch and restores enforcement after failure', () => {
    const db = track(openDatabase(':memory:', { migrations: [] }));
    expect(() => migrate(db, [
      { id: 'parent', sql: 'CREATE TABLE parent (id INTEGER PRIMARY KEY)' },
      { id: 'child', foreignKeysOff: true, sql: 'CREATE TABLE child (parent_id REFERENCES parent(id)); INSERT INTO child VALUES (99)' },
    ])).toThrow(/foreign key/);
    expect(db.prepare('SELECT id FROM schema_migrations').all()).toEqual([]);
    expect(db.prepare('PRAGMA foreign_keys').get()).toMatchObject({ foreign_keys: 1 });
  });

  it('keeps already committed upgrade steps and existing records when a later upgrade fails', () => {
    const db = track(openDatabase(':memory:', { migrations: [{ id: 'base', sql: 'CREATE TABLE records (id INTEGER PRIMARY KEY)' }] }));
    db.prepare('INSERT INTO records VALUES (7)').run();
    expect(() => migrate(db, [
      { id: 'upgrade', sql: 'ALTER TABLE records ADD COLUMN label TEXT' },
      { id: 'failure', sql: 'INSERT INTO missing_table VALUES (1)' },
    ])).toThrow();
    expect(db.prepare('SELECT * FROM records').all()).toEqual([{ id: 7, label: null }]);
    expect(db.prepare('SELECT id FROM schema_migrations ORDER BY id').all()).toEqual([{ id: 'base' }, { id: 'upgrade' }]);
  });

  it('backs up an existing database before new migrations run', () => {
    const dir = folder();
    const path = join(dir, 'orqestria.db');
    openDatabase(path, { migrations: migrations.slice(0, -1) }).close();
    const backup = join(dir, 'before.db');
    const seen: string[][] = [];
    track(openDatabase(path, {
      beforeMigrate: (db, pending) => {
        seen.push(pending);
        db.exec(`VACUUM INTO '${backup}'`);
      },
    }));
    const last = migrations.at(-1)!.id;
    expect(seen).toEqual([[last]]);
    expect(existsSync(backup)).toBe(true);
    expect(ids(backup)).not.toContain(last);
    expect(ids(path)).toContain(last);
  });

  it('does not back up a new database', () => {
    const beforeMigrate = vi.fn();
    track(openDatabase(join(folder(), 'orqestria.db'), { beforeMigrate }));
    expect(beforeMigrate).not.toHaveBeenCalled();
  });

  it('does not back up an up-to-date database', () => {
    const path = join(folder(), 'orqestria.db');
    openDatabase(path).close();
    const beforeMigrate = vi.fn();
    track(openDatabase(path, { beforeMigrate }));
    expect(beforeMigrate).not.toHaveBeenCalled();
  });

  it('skips a migration recorded under a former id', () => {
    const db = track(openDatabase(':memory:', { migrations: [] }));
    const list: Migration[] = [
      { id: 'one', sql: 'CREATE TABLE one (x)' },
      { id: 'two', sql: 'CREATE TABLE two (x)', replaces: ['old'] },
    ];
    migrate(db, [list[0]!]);
    db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES ('old', 'then')").run();
    expect(pendingMigrations(db, list)).toEqual([]);
    expect(pendingMigrations(db, [...list, { id: 'three', sql: 'CREATE TABLE three (x)' }])).toEqual(['three']);
  });

  it('the runtime backs up its data folder before migrating it', () => {
    const dir = folder();
    const home = join(dir, 'home');
    openDatabase(join(home, 'orqestria.db'), { migrations: migrations.slice(0, -1) }).close();
    const rt = makeRuntime(dir);
    try {
      const backups = rt.maintenance.backups();
      expect(backups).toHaveLength(1);
      expect(ids(join(home, 'backups', backups[0]!.file))).not.toContain(migrations.at(-1)!.id);
      expect(statSync(join(home, 'backups', backups[0]!.file)).mode & 0o777).toBe(0o600);
    } finally {
      rt.close();
    }
  });

  it('the runtime makes no backup for a new data folder', () => {
    const rt = makeRuntime(folder());
    try {
      expect(rt.maintenance.backups()).toEqual([]);
    } finally {
      rt.close();
    }
  });

  it('names a backup the way the daily backups are named', () => {
    expect(backupFileName(new Date('2026-10-22T08:05:09.123Z'))).toBe('orqestria-20261022T080509Z.db');
  });
});
