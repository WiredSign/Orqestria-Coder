import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { openDatabase, transaction, savepoint, afterCommit, type Db } from '../src/db.ts';
import { cleanup, scratchDir } from './helpers.ts';

const opened: Db[] = [], dirs: string[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); for (const dir of dirs.splice(0)) cleanup(dir); });
it('uses power-loss durable commits before releasing an externally visible execution receipt, including after reopen', () => {
  const dir = scratchDir(); dirs.push(dir); const file = join(dir, 'receipts.db');
  const db = openDatabase(file, { migrations: [] }); opened.push(db);
  db.exec('CREATE TABLE receipts (id TEXT PRIMARY KEY, state TEXT NOT NULL)');
  const published: Array<{ state: string; synchronous: number; fullfsync: number }> = [];
  transaction(db, () => {
    db.prepare('INSERT INTO receipts VALUES (?,?)').run('import-once', 'dispatched');
    afterCommit(db, () => {
      const reader = openDatabase(file, { migrations: [] }); opened.push(reader);
      published.push({
        state: (reader.prepare('SELECT state FROM receipts WHERE id=?').get('import-once') as { state: string }).state,
        synchronous: (db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous,
        fullfsync: (db.prepare('PRAGMA fullfsync').get() as { fullfsync: number }).fullfsync,
      });
      expect((reader.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous).toBeGreaterThanOrEqual(2);
    });
  });
  expect(published).toHaveLength(1);
  expect(published[0]?.state).toBe('dispatched');
  expect(published[0]?.synchronous).toBeGreaterThanOrEqual(2);
  if (process.platform === 'darwin') expect(published[0]?.fullfsync).toBe(1);
});


it.each(['transaction', 'savepoint'] as const)('preserves the original SQLite error after automatic rollback in a %s and discards uncommitted callbacks', kind => {
  const db = openDatabase(':memory:', { migrations: [] }); opened.push(db);
  db.exec('CREATE TABLE unique_receipts (id TEXT UNIQUE ON CONFLICT ROLLBACK)');
  db.prepare('INSERT INTO unique_receipts VALUES (?)').run('existing');
  const published: string[] = [];
  let original: unknown;
  expect(() => transaction(db, () => {
    afterCommit(db, () => published.push('must not publish'));
    const fail = () => {
      db.prepare('INSERT INTO unique_receipts VALUES (?)').run('uncommitted');
      try { db.prepare('INSERT INTO unique_receipts VALUES (?)').run('existing'); }
      catch (error) { original = error; throw error; }
    };
    if (kind === 'savepoint') savepoint(db, fail); else fail();
  })).toThrowError(expect.objectContaining({ errcode: 2067 }));
  expect(original).toMatchObject({ errcode: 2067 });
  expect(db.isTransaction).toBe(false);
  expect(db.prepare('SELECT id FROM unique_receipts').all()).toEqual([{ id: 'existing' }]);
  expect(published).toEqual([]);
  transaction(db, () => {
    db.prepare('INSERT INTO unique_receipts VALUES (?)').run('next');
    afterCommit(db, () => published.push('committed'));
  });
  expect(published).toEqual(['committed']);
});
