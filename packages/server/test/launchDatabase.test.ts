/**
 * Database mode and copies (launch/database.ts): reading the project's database settings, finding
 * the migrations a branch brings, and making and dropping a per-task copy of the shared local
 * database. SQLite and git are real; MySQL and PostgreSQL go through an injected runner, because
 * there is no server to talk to: what matters there is the argv (no password in it), the env (the
 * password in `MYSQL_PWD` / `PGPASSWORD`), the order of the steps and what is cleaned up.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import type { runProcess } from '@orqestria/providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { git } from '../src/git.ts';
import {
  copyDatabase,
  initializeDatabase,
  sqliteCopyAbsent,
  copyEnvOverrides,
  copyName,
  dropDatabaseCopy,
  migrationFingerprint,
  migrationsAdded,
  readDbConfig,
  sharedEnvOverrides,
  type DbConfig,
} from '../src/launch/database.ts';
import { LaunchError } from '../src/launch/workspace.ts';
import { cleanup, makeRepo, scratchDir } from './helpers.ts';

vi.mock('node:sqlite', async importOriginal => {
  const actual = await importOriginal<typeof import('node:sqlite')>();
  return { ...actual, backup: vi.fn(actual.backup) };
});

const COMMIT = ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false'];
const PASSWORD = 'S3cr3t-pw';
const DUMP_ROWS = 'INSERT INTO users VALUES (1,"ada@example.com");';
const SIGNAL = () => new AbortController().signal;

let dir: string;

beforeEach(() => {
  dir = scratchDir();
});

afterEach(() => {
  cleanup(dir);
});

// ---------------------------------------------------------------------------------------------
// A runner that records every call and plays the part of mysql / mysqldump / psql / createdb.

interface Call { binary: string; args: string[]; options: Parameters<typeof runProcess>[2]; dumpMode?: number }
type Reply = Partial<Awaited<ReturnType<typeof runProcess>>>;

function fakeRunner(reply: (call: Call, index: number) => Reply = () => ({})) {
  const calls: Call[] = [];
  const run = (async (binary: string, args: string[], options: Parameters<typeof runProcess>[2]) => {
    const call: Call = { binary, args, options };
    // A dump tool writes the dump where it was told to; note how the file looked when it got there.
    const dump = args.find((a) => a.startsWith('--result-file=') || a.startsWith('--file='))?.replace(/^--[a-z-]+=/, '');
    if (dump && (binary === 'mysqldump' || binary === 'pg_dump')) {
      call.dumpMode = statSync(dump).mode & 0o777;
      writeFileSync(dump, DUMP_ROWS);
    }
    calls.push(call);
    return { exitCode: 0, signal: null, timedOut: false, cancelled: false, durationMs: 1, stdout: '', stderr: '', truncated: false, ...reply(call, calls.length - 1) };
  }) as typeof runProcess;
  return { run, calls };
}

const mysqlSource: DbConfig = { connection: 'mysql', database: 'shop', host: '127.0.0.1', port: '3306', username: 'root', password: PASSWORD };
const pgSource: DbConfig = { connection: 'pgsql', database: 'shop', host: 'db.local', port: '5432', username: 'app', password: PASSWORD };
const WORK_ITEM = 'ABC12345-0000-4000-8000-000000000000';

function expectNoPassword(calls: Call[]): void {
  for (const call of calls) expect(JSON.stringify([call.binary, call.args, call.options.cwd])).not.toContain(PASSWORD);
}

async function failure(promise: Promise<unknown>): Promise<LaunchError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(LaunchError);
    return error as LaunchError;
  }
  throw new Error('expected the call to fail');
}

// ---------------------------------------------------------------------------------------------

describe('readDbConfig', () => {
  it('reads a Laravel sqlite config and makes the default path absolute', () => {
    expect(readDbConfig(new Map([['DB_CONNECTION', 'sqlite']]), '/r')).toEqual({ connection: 'sqlite', database: '/r/database/database.sqlite', root: '/r' });
  });

  it('resolves a relative sqlite path against the repository and keeps an absolute one', () => {
    expect(readDbConfig(new Map([['DB_CONNECTION', 'sqlite'], ['DB_DATABASE', 'storage/app.db']]), '/r')?.database).toBe('/r/storage/app.db');
    expect(readDbConfig(new Map([['DB_CONNECTION', 'sqlite'], ['DB_DATABASE', '/data/app.db']]), '/r')?.database).toBe('/data/app.db');
    expect(readDbConfig(new Map([['DB_CONNECTION', 'sqlite'], ['DB_DATABASE', '']]), '/r')?.database).toBe('/r/database/database.sqlite');
  });

  it('has nothing to copy for an in-memory or URI sqlite database', () => {
    expect(readDbConfig(new Map([['DB_CONNECTION', 'sqlite'], ['DB_DATABASE', ':memory:']]), '/r')).toBeNull();
    expect(readDbConfig(new Map([['DB_CONNECTION', 'sqlite'], ['DB_DATABASE', 'file:app?mode=memory']]), '/r')).toBeNull();
  });

  it('reads mysql and pgsql connection details, and leaves out what the env does not say', () => {
    const env = new Map([['DB_CONNECTION', 'mysql'], ['DB_HOST', '127.0.0.1'], ['DB_PORT', '3306'], ['DB_DATABASE', 'shop'], ['DB_USERNAME', 'root'], ['DB_PASSWORD', PASSWORD]]);
    expect(readDbConfig(env, '/r')).toEqual(mysqlSource);
    expect(readDbConfig(new Map([['DB_CONNECTION', 'pgsql'], ['DB_DATABASE', 'shop']]), '/r')).toEqual({ connection: 'pgsql', database: 'shop' });
    expect(Object.keys(readDbConfig(new Map([['DB_CONNECTION', 'mysql'], ['DB_DATABASE', 'shop'], ['DB_PASSWORD', '']]), '/r')!)).toEqual(['connection', 'database']);
  });

  it('maps mariadb to mysql and postgres to pgsql, and gives up on any other connection', () => {
    expect(readDbConfig(new Map([['DB_CONNECTION', 'mariadb'], ['DB_DATABASE', 'shop']]), '/r')?.connection).toBe('mysql');
    expect(readDbConfig(new Map([['DB_CONNECTION', 'postgres'], ['DB_DATABASE', 'shop']]), '/r')?.connection).toBe('pgsql');
    expect(readDbConfig(new Map([['DB_CONNECTION', 'sqlsrv'], ['DB_DATABASE', 'shop']]), '/r')).toBeNull();
    expect(readDbConfig(new Map([['DB_DATABASE', 'shop']]), '/r')).toBeNull();
    expect(readDbConfig(new Map(), '/r')).toBeNull();
  });

  it('has nothing to copy for mysql or pgsql without a database name', () => {
    expect(readDbConfig(new Map([['DB_CONNECTION', 'mysql']]), '/r')).toBeNull();
    expect(readDbConfig(new Map([['DB_CONNECTION', 'pgsql'], ['DB_DATABASE', '']]), '/r')).toBeNull();
  });

  it('lets the recipe say which database it is, and where the sqlite file is', () => {
    const recipe = { migrations: 'db/migrate', connection: 'sqlite' as const, path: 'db/dev.sqlite3' };
    expect(readDbConfig(new Map(), '/r', recipe)).toEqual({ connection: 'sqlite', database: '/r/db/dev.sqlite3', root: '/r' });
    expect(readDbConfig(new Map([['DB_CONNECTION', 'mysql'], ['DB_DATABASE', 'shop']]), '/r', recipe)).toEqual({ connection: 'sqlite', database: '/r/db/dev.sqlite3', root: '/r' });
    // A recipe connection with no path: a name in DB_DATABASE is the env's own database, not a sqlite file.
    expect(readDbConfig(new Map([['DB_CONNECTION', 'mysql'], ['DB_DATABASE', 'shop']]), '/r', { migrations: 'm', connection: 'sqlite' })?.database).toBe('/r/database/database.sqlite');
    // The recipe names the kind, the env still holds the details.
    expect(readDbConfig(new Map([['DB_DATABASE', 'shop'], ['DB_HOST', 'h']]), '/r', { migrations: 'm', connection: 'pgsql' })).toEqual({ connection: 'pgsql', database: 'shop', host: 'h' });
    // A recipe that gives only the migrations folder changes nothing.
    expect(readDbConfig(new Map([['DB_CONNECTION', 'sqlite']]), '/r', { migrations: 'm' })?.database).toBe('/r/database/database.sqlite');
  });
});

// ---------------------------------------------------------------------------------------------

describe('migrationsAdded', () => {
  async function commitAll(repo: string, message: string): Promise<void> {
    await git(repo, ['add', '-A']);
    await git(repo, [...COMMIT, 'commit', '-q', '-m', message]);
  }

  it('lists migrations the branch added or changed since the default branch', async () => {
    const repo = await makeRepo(dir);
    mkdirSync(join(repo, 'database/migrations'), { recursive: true });
    writeFileSync(join(repo, 'database/migrations/2020_old.php'), '<?php // old');
    writeFileSync(join(repo, 'database/migrations/2020_gone.php'), '<?php // gone');
    await commitAll(repo, 'base migrations');
    await git(repo, ['checkout', '-q', '-b', 'task']);
    writeFileSync(join(repo, 'database/migrations/2026_x.php'), '<?php // new');
    writeFileSync(join(repo, 'database/migrations/2020_old.php'), '<?php // changed');
    writeFileSync(join(repo, 'README.md'), '# changed\n');
    await git(repo, ['rm', '-q', 'database/migrations/2020_gone.php']);
    await commitAll(repo, 'task work');

    expect(await migrationsAdded(repo, 'main', 'database/migrations')).toEqual(['database/migrations/2020_old.php', 'database/migrations/2026_x.php']);
  });

  it('sees a renamed migration as one the branch brings, and has none to list without changes', async () => {
    const repo = await makeRepo(dir);
    mkdirSync(join(repo, 'database/migrations'), { recursive: true });
    writeFileSync(join(repo, 'database/migrations/2020_a.php'), '<?php // a long enough body so that git sees a rename\n'.repeat(5));
    await commitAll(repo, 'base');
    await git(repo, ['checkout', '-q', '-b', 'task']);
    expect(await migrationsAdded(repo, 'main', 'database/migrations')).toEqual([]);
    await git(repo, ['mv', 'database/migrations/2020_a.php', 'database/migrations/2026_a.php']);
    await commitAll(repo, 'rename');
    expect(await migrationsAdded(repo, 'main', 'database/migrations/')).toEqual(['database/migrations/2026_a.php']);
  });

  it('names files with unusual characters exactly, and ignores uncommitted work', async () => {
    const repo = await makeRepo(dir);
    await git(repo, ['checkout', '-q', '-b', 'task']);
    mkdirSync(join(repo, 'db/migrate'), { recursive: true });
    writeFileSync(join(repo, 'db/migrate/20260101 é"q.rb'), 'x');
    await commitAll(repo, 'odd name');
    writeFileSync(join(repo, 'db/migrate/uncommitted.rb'), 'x');
    expect(await migrationsAdded(repo, 'main', 'db/migrate')).toEqual(['db/migrate/20260101 é"q.rb']);
  });

  it('fails as a launch problem when the default branch is not there, and refuses an option for a branch', async () => {
    const repo = await makeRepo(dir);
    expect((await failure(migrationsAdded(repo, 'nope', 'database/migrations'))).fault).toBe('environment');
    expect((await failure(migrationsAdded(repo, '--output=/tmp/x', 'database/migrations'))).fault).toBe('environment');
  });
});

describe('migrationFingerprint', () => {
  function files(entries: Record<string, string>): string {
    const root = scratchDir();
    for (const [name, body] of Object.entries(entries)) {
      mkdirSync(join(root, name, '..'), { recursive: true });
      writeFileSync(join(root, name), body);
    }
    return root;
  }

  it('is the same for the same files in any order, and changes with a path or a byte', () => {
    const root = files({ 'm/a.php': 'one', 'm/b.php': 'two' });
    const fp = migrationFingerprint(root, ['m/a.php', 'm/b.php']);
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(migrationFingerprint(root, ['m/b.php', 'm/a.php'])).toBe(fp);
    expect(migrationFingerprint(root, ['m/a.php'])).not.toBe(fp);
    writeFileSync(join(root, 'm/b.php'), 'twO');
    expect(migrationFingerprint(root, ['m/a.php', 'm/b.php'])).not.toBe(fp);
    cleanup(root);
  });

  it('cannot be fooled by moving bytes from a path into the content next to it', () => {
    const one = files({ a: 'bc' });
    const two = files({ ab: 'c' });
    expect(migrationFingerprint(one, ['a'])).not.toBe(migrationFingerprint(two, ['ab']));
    cleanup(one);
    cleanup(two);
  });

  it('has no files to hash for a branch without migrations, and treats a missing file as a change', () => {
    const root = files({ 'm/a.php': 'one' });
    expect(migrationFingerprint(root, [])).toMatch(/^[0-9a-f]{64}$/);
    expect(migrationFingerprint(root, ['m/gone.php'])).not.toBe(migrationFingerprint(root, []));
    expect(migrationFingerprint(root, ['m/gone.php'])).not.toBe(migrationFingerprint(root, ['m/a.php']));
    cleanup(root);
  });
});

// ---------------------------------------------------------------------------------------------

describe('copyName and the env overrides', () => {
  const launchDir = '/home/u/.orqestria/launch/proj/' + WORK_ITEM;

  it('names a sqlite copy by its file under the launch folder, and a server copy per task', () => {
    expect(copyName({ connection: 'sqlite', database: '/r/database/database.sqlite' }, WORK_ITEM, launchDir)).toBe(`${launchDir}/database.sqlite`);
    expect(copyName(mysqlSource, WORK_ITEM, launchDir)).toBe('shop_tabc12345');
    expect(copyName(pgSource, WORK_ITEM, launchDir)).toBe('shop_tabc12345');
  });

  it('is different for another task, the same for the same task, and never the shared name', () => {
    const other = copyName(mysqlSource, 'ffff0000-0000-4000-8000-000000000000', launchDir);
    expect(other).toBe('shop_tffff0000');
    expect(copyName(mysqlSource, WORK_ITEM, launchDir)).toBe(copyName(mysqlSource, WORK_ITEM, '/elsewhere'));
    expect(copyName(mysqlSource, WORK_ITEM, launchDir)).not.toBe(mysqlSource.database);
  });

  it('keeps the name safe inside quotes: other characters become underscores, the task part is lower case', () => {
    expect(copyName({ ...mysqlSource, database: 'my-shop`; DROP' }, 'AB-CD 99!XYZ', launchDir)).toBe('my_shop___DROP_tab_cd_99');
  });

  it('refuses a name that is too long for the server, or a task without an id', () => {
    expect(copyName({ ...mysqlSource, database: 'a'.repeat(63 - 10) }, WORK_ITEM, launchDir)).toHaveLength(63);
    expect(() => copyName({ ...mysqlSource, database: 'a'.repeat(63 - 9) }, WORK_ITEM, launchDir)).toThrow(LaunchError);
    expect(() => copyName(mysqlSource, '', launchDir)).toThrow(LaunchError);
  });

  it('points the shared run at the main sqlite file and the copy at the copy', () => {
    const sqlite: DbConfig = { connection: 'sqlite', database: '/r/database/database.sqlite' };
    expect(sharedEnvOverrides(sqlite)).toEqual({ DB_DATABASE: '/r/database/database.sqlite' });
    expect(sharedEnvOverrides(mysqlSource)).toEqual({});
    expect(sharedEnvOverrides(pgSource)).toEqual({});
    expect(copyEnvOverrides(sqlite, '/x/database.sqlite')).toEqual({ DB_DATABASE: '/x/database.sqlite' });
    expect(copyEnvOverrides(mysqlSource, 'shop_tabc12345')).toEqual({ DB_DATABASE: 'shop_tabc12345' });
  });
});

// ---------------------------------------------------------------------------------------------

describe('isolated task database initialization', () => {
  it('creates an empty private SQLite database without reading or changing an existing source', async () => {
    const source = join(dir, 'source.sqlite');
    writeFileSync(source, 'source contents must not be read or changed');
    const target = join(dir, 'launch', 'sensor', 'task', 'database.sqlite');
    await initializeDatabase({ connection: 'sqlite', database: source }, target, dir, SIGNAL());
    expect(readFileSync(source, 'utf8')).toBe('source contents must not be read or changed');
    expect(statSync(target).mode & 0o777).toBe(0o600);
    const db = new DatabaseSync(target);
    db.exec('CREATE TABLE readings (value INTEGER); INSERT INTO readings VALUES (4)');
    db.close();
    await expect(initializeDatabase({ connection: 'sqlite', database: source }, target, dir, SIGNAL())).rejects.toBeInstanceOf(LaunchError);
    const retained = new DatabaseSync(target, { readOnly: true });
    expect(retained.prepare('SELECT value FROM readings').get()).toEqual({ value: 4 });
    retained.close();
  });

  it.each(['-wal', '-shm', '-journal', '.partial'])('retains %s artifacts and refuses to infer an absent database', async suffix => {
    const folder = join(dir, 'launch'); mkdirSync(folder);
    const target = join(folder, 'database.sqlite');
    const artifact = suffix === '.partial' ? join(folder, '.copy-owned.partial') : `${target}${suffix}`;
    writeFileSync(artifact, 'retained data');
    expect(await sqliteCopyAbsent(target)).toBe(false);
    await expect(initializeDatabase({ connection: 'sqlite', database: join(dir, 'source.sqlite') }, target, dir, SIGNAL())).rejects.toBeInstanceOf(LaunchError);
    expect(readFileSync(artifact, 'utf8')).toBe('retained data');
    expect(existsSync(target)).toBe(false);
  });

  it('refuses symlink targets and ancestors, including dangling links', async () => {
    const elsewhere = join(dir, 'outside'); mkdirSync(elsewhere);
    const linked = join(dir, 'linked'); symlinkSync(elsewhere, linked);
    expect(await sqliteCopyAbsent(join(linked, 'database.sqlite'))).toBe(false);
    const target = join(dir, 'database.sqlite'); symlinkSync(join(dir, 'missing.sqlite'), target);
    expect(await sqliteCopyAbsent(target)).toBe(false);
    await expect(initializeDatabase({ connection: 'sqlite', database: join(dir, 'source.sqlite') }, target, dir, SIGNAL())).rejects.toBeInstanceOf(LaunchError);
    expect(existsSync(join(dir, 'missing.sqlite'))).toBe(false);
  });

  it('does not provision after cancellation or overwrite a concurrently created target', async () => {
    const target = join(dir, 'database.sqlite');
    const source: DbConfig = { connection: 'sqlite', database: join(dir, 'source.sqlite') };
    const cancelled = new AbortController(); cancelled.abort();
    await expect(initializeDatabase(source, target, dir, cancelled.signal)).rejects.toBeInstanceOf(LaunchError);
    expect(existsSync(target)).toBe(false);
    const results = await Promise.allSettled([initializeDatabase(source, target, dir, SIGNAL()), initializeDatabase(source, target, dir, SIGNAL())]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(existsSync(target)).toBe(true);
  });

  it.each([mysqlSource, pgSource])('uses only create-only provisioning for $connection', async source => {
    const fake = fakeRunner();
    await initializeDatabase(source, 'shop_tabc12345', dir, SIGNAL(), fake.run);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.binary).toBe(source.connection === 'mysql' ? 'mysql' : 'createdb');
    expect(fake.calls[0]!.args.join(' ')).not.toMatch(/IF NOT EXISTS|template|dump|DROP/);
    expectNoPassword(fake.calls);
    const before = fake.calls.length;
    await expect(initializeDatabase(source, 'other_database', dir, SIGNAL(), fake.run)).rejects.toBeInstanceOf(LaunchError);
    expect(fake.calls).toHaveLength(before);
  });
});

describe('copyDatabase (sqlite)', () => {
  let sourcePath: string;
  let scratch: string;
  let launchDir: string;

  beforeEach(() => {
    sourcePath = join(dir, 'main', 'database.sqlite');
    mkdirSync(join(dir, 'main'));
    scratch = join(dir, 'scratch');
    mkdirSync(scratch);
    launchDir = join(dir, 'home', 'launch', 'proj', WORK_ITEM);
  });

  const sqlite = (): DbConfig => ({ connection: 'sqlite', database: sourcePath });
  const count = (path: string): number => {
    const db = new DatabaseSync(path);
    try {
      return (db.prepare('SELECT count(*) AS n FROM t').get() as { n: number }).n;
    } finally {
      db.close();
    }
  };

  it('refuses a sqlite file outside the project folder, through a link too, and copies nothing', async () => {
    const outside = join(dir, 'secret.sqlite');
    const db = new DatabaseSync(outside); db.exec('CREATE TABLE t(v)'); db.close();
    symlinkSync(outside, sourcePath);
    for (const database of [outside, sourcePath]) {
      const target = copyName({ connection: 'sqlite', database }, WORK_ITEM, launchDir);
      await expect(copyDatabase({ connection: 'sqlite', database, root: join(dir, 'main') }, target, scratch, SIGNAL())).rejects.toBeInstanceOf(LaunchError);
      expect(existsSync(target)).toBe(false);
    }
  });

  it('copies a WAL sqlite database including rows not yet checkpointed', async () => {
    const src = new DatabaseSync(sourcePath);
    src.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(v); INSERT INTO t VALUES (1)');
    expect(statSync(`${sourcePath}-wal`).size).toBeGreaterThan(0);
    const target = copyName(sqlite(), WORK_ITEM, launchDir);

    await copyDatabase(sqlite(), target, scratch, SIGNAL());

    const copy = new DatabaseSync(target);
    expect(copy.prepare('SELECT count(*) AS n FROM t').get()).toEqual({ n: 1 });
    copy.close();
    // Whatever the shared database does next, the copy no longer follows it.
    src.exec('INSERT INTO t VALUES (2)');
    expect(count(target)).toBe(1);
    src.close();
  });

  it('publishes a whole WAL database and retains its recovery snapshot', async () => {
    const src = new DatabaseSync(sourcePath);
    src.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(v); INSERT INTO t VALUES (1), (2), (3)');
    src.close();
    const target = join(launchDir, 'database.sqlite');

    await copyDatabase(sqlite(), target, scratch, SIGNAL());

    expect(count(target)).toBe(3);
    expect(readdirSync(launchDir).filter(name => !name.startsWith('.copy-'))).toEqual(['database.sqlite']);
  });

  it('waits for a writer that holds the shared database for a moment', async () => {
    const src = new DatabaseSync(sourcePath);
    src.exec('CREATE TABLE t(v); INSERT INTO t VALUES (1)');
    src.exec('BEGIN EXCLUSIVE; INSERT INTO t VALUES (2)');
    setTimeout(() => src.exec('COMMIT'), 300);
    const target = join(launchDir, 'database.sqlite');

    await copyDatabase(sqlite(), target, scratch, SIGNAL());

    expect(count(target)).toBe(2);
    src.close();
  });

  it('copies a database nothing has open, and leaves the shared one as it was', async () => {
    const src = new DatabaseSync(sourcePath);
    src.exec('CREATE TABLE t(v); INSERT INTO t VALUES (1), (2)');
    src.close();
    const before = readFileSync(sourcePath);
    const target = join(launchDir, 'database.sqlite');

    await copyDatabase(sqlite(), target, scratch, SIGNAL());

    expect(count(target)).toBe(2);
    expect(readFileSync(sourcePath).equals(before)).toBe(true);
    expect(readdirSync(join(dir, 'main'))).toEqual(['database.sqlite']);
  });

  it('creates the launch folder private and retains the copy and recovery snapshot', async () => {
    const src = new DatabaseSync(sourcePath);
    src.exec('CREATE TABLE t(v)');
    src.close();
    const target = join(launchDir, 'database.sqlite');

    await copyDatabase(sqlite(), target, scratch, SIGNAL());

    expect(statSync(launchDir).mode & 0o777).toBe(0o700);
    expect(readdirSync(launchDir).filter(name => !name.startsWith('.copy-'))).toEqual(['database.sqlite']);
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('preserves a target created while the source backup is running', async () => {
    const src = new DatabaseSync(sourcePath);
    src.exec('CREATE TABLE readings (value); INSERT INTO readings VALUES (3)');
    src.close();
    const target = join(launchDir, 'database.sqlite');
    const actual = await vi.importActual<typeof import('node:sqlite')>('node:sqlite');
    vi.mocked(backup).mockImplementationOnce(async (...args) => {
      const result = await actual.backup(...args);
      writeFileSync(target, 'concurrent data must survive', { flag: 'wx' });
      return result;
    });
    await expect(copyDatabase(sqlite(), target, scratch, SIGNAL())).rejects.toBeInstanceOf(LaunchError);
    expect(readFileSync(target, 'utf8')).toBe('concurrent data must survive');
    expect(readdirSync(launchDir).some(name => name.startsWith('.copy-'))).toBe(true);
  });

  it('retains a completed staging snapshot when publication is interrupted', async () => {
    const src = new DatabaseSync(sourcePath);
    src.exec('CREATE TABLE t(v); INSERT INTO t VALUES (11)');
    src.close();
    const actual = await vi.importActual<typeof import('node:sqlite')>('node:sqlite');
    vi.mocked(backup).mockImplementationOnce(async (...args) => {
      await actual.backup(...args);
      throw new Error('injected interruption after backup');
    });
    const target = join(launchDir, 'database.sqlite');
    await expect(copyDatabase(sqlite(), target, scratch, SIGNAL())).rejects.toBeInstanceOf(LaunchError);
    expect(existsSync(target)).toBe(false);
    const partial = readdirSync(launchDir).find(name => name.startsWith('.copy-'))!;
    expect(count(join(launchDir, partial))).toBe(1);
    expect(await sqliteCopyAbsent(target)).toBe(false);
  });

  it('refuses to overwrite a copy that is there, and does not touch it', async () => {
    const src = new DatabaseSync(sourcePath);
    src.exec('CREATE TABLE t(v); INSERT INTO t VALUES (1)');
    src.close();
    const target = join(launchDir, 'database.sqlite');
    await copyDatabase(sqlite(), target, scratch, SIGNAL());
    const again = new DatabaseSync(target);
    again.exec('INSERT INTO t VALUES (2)');
    again.close();

    const error = await failure(copyDatabase(sqlite(), target, scratch, SIGNAL()));

    expect(error.fault).toBe('environment');
    expect(count(target)).toBe(2);
    expect(readdirSync(launchDir).filter(name => !name.startsWith('.copy-'))).toEqual(['database.sqlite']);
  });

  it('fails as a launch problem when the shared database is not there, and leaves nothing behind', async () => {
    const target = join(launchDir, 'database.sqlite');
    const error = await failure(copyDatabase(sqlite(), target, scratch, SIGNAL()));
    expect(error.fault).toBe('environment');
    expect(error.message).toContain(sourcePath);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(sourcePath)).toBe(false);
  });

  it('stops when cancelled without publishing an incomplete copy or deleting backup artifacts', async () => {
    const src = new DatabaseSync(sourcePath);
    src.exec('CREATE TABLE t(v)');
    for (let i = 0; i < 40; i++) src.exec(`CREATE TABLE x${i}(a); INSERT INTO x${i} VALUES (${i})`);
    src.close();
    const target = join(launchDir, 'database.sqlite');

    const early = new AbortController();
    early.abort();
    await failure(copyDatabase(sqlite(), target, scratch, early.signal));
    expect(existsSync(target)).toBe(false);

    const late = new AbortController();
    const running = copyDatabase(sqlite(), target, scratch, late.signal);
    late.abort();
    await failure(running);
    expect(existsSync(target)).toBe(false);
    expect((existsSync(launchDir) ? readdirSync(launchDir) : []).every(name => name.startsWith('.copy-'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------

describe('copyDatabase (mysql)', () => {
  let scratch: string;
  beforeEach(() => {
    scratch = join(dir, 'scratch');
    mkdirSync(scratch);
  });

  it('creates the copy, dumps the shared database and restores the dump, with the password only in the env', async () => {
    const { run, calls } = fakeRunner();
    const signal = SIGNAL();

    await copyDatabase(mysqlSource, 'shop_tabc12345', scratch, signal, run);

    expect(calls.map((c) => c.binary)).toEqual(['mysql', 'mysqldump', 'mysql']);
    const [create, dump, restore] = calls as [Call, Call, Call];
    const connection = ['--host=127.0.0.1', '--port=3306', '--user=root'];
    expect(create.args).toEqual([...connection, '--execute=CREATE DATABASE `shop_tabc12345`']);
    const dumpFile = dump.args.find((a) => a.startsWith('--result-file='))!.slice('--result-file='.length);
    expect(dumpFile.startsWith(`${scratch}/`)).toBe(true);
    expect(dump.args).toEqual([...connection, '--single-transaction', '--routines', `--result-file=${dumpFile}`, 'shop']);
    expect(restore.args).toEqual([...connection, '--database=shop_tabc12345', `--execute=source ${dumpFile.slice(scratch.length + 1)}`]);
    expect(restore.options.cwd).toBe(scratch);
    for (const call of calls) {
      expect(call.options.env?.MYSQL_PWD).toBe(PASSWORD);
      expect(call.options.signal).toBe(signal);
      expect(call.options.timeoutMs).toBeGreaterThan(0);
    }
    expectNoPassword(calls);
  });

  it('keeps the dump private while it exists and removes it afterwards', async () => {
    const { run, calls } = fakeRunner();
    await copyDatabase(mysqlSource, 'shop_tabc12345', scratch, SIGNAL(), run);
    expect(calls[1]!.dumpMode).toBe(0o600);
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('inherits the environment and sends no password variable when there is no password', async () => {
    const { run, calls } = fakeRunner();
    const { password: _password, ...open } = mysqlSource;
    await copyDatabase(open, 'shop_tabc12345', scratch, SIGNAL(), run);
    for (const call of calls) {
      expect(call.options.env?.PATH).toBe(process.env.PATH);
      expect(Object.keys(call.options.env ?? {})).not.toContain('MYSQL_PWD');
    }
    expect(calls[0]!.args).toEqual(['--host=127.0.0.1', '--port=3306', '--user=root', '--execute=CREATE DATABASE `shop_tabc12345`']);
  });

  it('names the tool and the exit code when a step fails, never the password or the dump', async () => {
    const { run, calls } = fakeRunner((call) =>
      call.binary === 'mysql' && call.args.some((a) => a.startsWith('--execute=source'))
        ? { exitCode: 1, stderr: `ERROR 1064 near '${DUMP_ROWS}' using ${PASSWORD}` }
        : {},
    );

    const error = await failure(copyDatabase(mysqlSource, 'shop_tabc12345', scratch, SIGNAL(), run));

    expect(error.fault).toBe('environment');
    expect(error.message).toContain('mysql');
    expect(error.message).toContain('1');
    expect(error.message).not.toContain(PASSWORD);
    expect(error.message).not.toContain('ada@example.com');
    expect(error.message).not.toContain('INSERT');
    expect(JSON.stringify(error)).not.toContain(PASSWORD);
    expect(readdirSync(scratch)).toEqual([]);
    // A failed restore must retain the database for inspection, never auto-drop it.
    const last = calls.at(-1)!;
    expect(last.binary).toBe('mysql');
    expect(calls.some(call => call.args.some(arg => arg.includes('DROP DATABASE')))).toBe(false);
    expectNoPassword(calls);
  });

  it('shows why a step that carries no data failed, with the password blanked out', async () => {
    const { run } = fakeRunner((call) =>
      call.binary === 'mysqldump' ? { exitCode: 2, stderr: `mysqldump: Got error: 1045: Access denied (password ${PASSWORD})\nsecond line` } : {},
    );
    const error = await failure(copyDatabase(mysqlSource, 'shop_tabc12345', scratch, SIGNAL(), run));
    expect(error.message).toContain('mysqldump');
    expect(error.message).toContain('Access denied');
    expect(error.message).not.toContain(PASSWORD);
    expect(error.message).not.toContain('second line');
  });

  it('does not drop a database it did not create when the create step fails', async () => {
    const { run, calls } = fakeRunner(() => ({ exitCode: 1, stderr: "ERROR 1007: Can't create database; database exists" }));
    const error = await failure(copyDatabase(mysqlSource, 'shop_tabc12345', scratch, SIGNAL(), run));
    expect(error.message).toContain('exists');
    expect(calls).toHaveLength(1);
  });

  it('says so when a tool is missing, times out or is cancelled', async () => {
    const missing = fakeRunner(() => ({ exitCode: null, stderr: 'spawn mysql ENOENT' }));
    expect((await failure(copyDatabase(mysqlSource, 'shop_tabc12345', scratch, SIGNAL(), missing.run))).message).toMatch(/could not be started/);
    const slow = fakeRunner((call) => (call.binary === 'mysqldump' ? { exitCode: null, timedOut: true } : {}));
    expect((await failure(copyDatabase(mysqlSource, 'shop_tabc12345', scratch, SIGNAL(), slow.run))).message).toMatch(/mysqldump.*timed out/);
    const stopped = fakeRunner((call) => (call.binary === 'mysqldump' ? { exitCode: null, cancelled: true } : {}));
    expect((await failure(copyDatabase(mysqlSource, 'shop_tabc12345', scratch, SIGNAL(), stopped.run))).message).toMatch(/mysqldump.*cancelled/);
  });

  it('runs nothing for a copy name that could be anything but a copy, or a source name that could be an option', async () => {
    for (const bad of ['shop', 'shop_t', 'shop_tABC', 'other_tabc12345', 'shop_tabc12345`; DROP DATABASE x; --', 'postgres']) {
      const { run, calls } = fakeRunner();
      await failure(copyDatabase(mysqlSource, bad, scratch, SIGNAL(), run));
      expect(calls).toHaveLength(0);
    }
    for (const bad of ['-h evil', 'a b', 'host=evil dbname=x', 'postgresql://evil/x', '']) {
      const { run, calls } = fakeRunner();
      for (const source of [{ ...mysqlSource, database: bad }, { ...pgSource, database: bad }]) {
        await failure(copyDatabase(source, copyName(source, WORK_ITEM, ''), scratch, SIGNAL(), run));
      }
      expect(calls).toHaveLength(0);
    }
  });

  it('accepts the database names real projects use', async () => {
    const { run, calls } = fakeRunner();
    await copyDatabase({ ...mysqlSource, database: 'my-shop.v2' }, copyName({ ...mysqlSource, database: 'my-shop.v2' }, WORK_ITEM, ''), scratch, SIGNAL(), run);
    expect(calls[1]!.args.at(-1)).toBe('my-shop.v2');
    expect(calls[0]!.args.at(-1)).toBe('--execute=CREATE DATABASE `my_shop_v2_tabc12345`');
  });
});

describe('copyDatabase (pgsql)', () => {
  let scratch: string;
  beforeEach(() => {
    scratch = join(dir, 'scratch');
    mkdirSync(scratch);
  });
  const connection = ['--no-password', '--host=db.local', '--port=5432', '--username=app'];

  it('creates the copy from the shared database as a template, in one step', async () => {
    const { run, calls } = fakeRunner();
    await copyDatabase(pgSource, 'shop_tabc12345', scratch, SIGNAL(), run);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.binary).toBe('createdb');
    expect(calls[0]!.args).toEqual([...connection, '--template=shop', 'shop_tabc12345']);
    expect(calls[0]!.options.env?.PGPASSWORD).toBe(PASSWORD);
    expectNoPassword(calls);
  });

  it('falls back to a dump and a restore when the template is busy', async () => {
    const { run, calls } = fakeRunner((call) =>
      call.binary === 'createdb' && call.args.some((a) => a.startsWith('--template='))
        ? { exitCode: 1, stderr: 'createdb: error: source database "shop" is being accessed by other users' }
        : {},
    );

    await copyDatabase(pgSource, 'shop_tabc12345', scratch, SIGNAL(), run);

    expect(calls.map((c) => c.binary)).toEqual(['createdb', 'createdb', 'pg_dump', 'psql']);
    const [, plain, dump, restore] = calls as [Call, Call, Call, Call];
    expect(plain.args).toEqual([...connection, 'shop_tabc12345']);
    const dumpFile = dump.args.find((a) => a.startsWith('--file='))!.slice('--file='.length);
    expect(dumpFile.startsWith(`${scratch}/`)).toBe(true);
    expect(dump.args).toEqual([...connection, `--file=${dumpFile}`, '--dbname=shop']);
    expect(restore.args).toEqual([...connection, '--no-psqlrc', '--set=ON_ERROR_STOP=1', '--dbname=shop_tabc12345', `--file=${dumpFile}`]);
    for (const call of calls) expect(call.options.env?.PGPASSWORD).toBe(PASSWORD);
    expect(dump.dumpMode).toBe(0o600);
    expect(readdirSync(scratch)).toEqual([]);
    expectNoPassword(calls);
  });

  it('retains the half-made copy when the restore fails, and says nothing of the data', async () => {
    const { run, calls } = fakeRunner((call) => {
      if (call.binary === 'createdb' && call.args.some((a) => a.startsWith('--template='))) return { exitCode: 1, stderr: 'busy' };
      if (call.binary === 'psql') return { exitCode: 3, stderr: `psql: error: ${DUMP_ROWS} ${PASSWORD}` };
      return {};
    });

    const error = await failure(copyDatabase(pgSource, 'shop_tabc12345', scratch, SIGNAL(), run));

    expect(error.fault).toBe('environment');
    expect(error.message).toContain('psql');
    expect(error.message).toContain('3');
    expect(error.message).not.toContain(PASSWORD);
    expect(error.message).not.toContain('ada@example.com');
    expect(calls.some(call => call.binary === 'dropdb')).toBe(false);
    expect(readdirSync(scratch)).toEqual([]);
    expectNoPassword(calls);
  });

  it('does not drop a database it did not create when both ways of creating it fail', async () => {
    const { run, calls } = fakeRunner(() => ({ exitCode: 1, stderr: 'createdb: error: database "shop_tabc12345" already exists' }));
    const error = await failure(copyDatabase(pgSource, 'shop_tabc12345', scratch, SIGNAL(), run));
    expect(error.message).toContain('already exists');
    expect(calls.map((c) => c.binary)).toEqual(['createdb', 'createdb']);
  });
});

// ---------------------------------------------------------------------------------------------

describe('dropDatabaseCopy', () => {
  const layout = () => join(dir, 'home', 'launch', 'proj', WORK_ITEM);
  const sqliteSource = (): DbConfig => ({ connection: 'sqlite', database: join(dir, 'main', 'database.sqlite') });
  /** The environment the record belongs to: its task, and its launch folder. */
  const owner = () => ({ workItemId: WORK_ITEM, launchDir: layout() });

  function makeCopy(): string {
    const target = join(layout(), 'database.sqlite');
    mkdirSync(layout(), { recursive: true });
    writeFileSync(target, 'x');
    writeFileSync(`${target}-wal`, 'x');
    writeFileSync(join(layout(), 'other.txt'), 'x');
    return target;
  }

  it('retains the exact owned sqlite copy and its WAL without specific human approval', async () => {
    const target = makeCopy();
    const before = readFileSync(target);
    const error = await failure(dropDatabaseCopy({ connection: 'sqlite', name: target, fingerprint: 'f' }, sqliteSource(), owner()));
    expect(error.message).toContain('approval');
    expect(readFileSync(target)).toEqual(before);
    expect(existsSync(`${target}-wal`)).toBe(true);
    expect(existsSync(join(layout(), 'other.txt'))).toBe(true);
  });

  it('does not infer destructive authority from missing project settings', async () => {
    const target = makeCopy();
    await failure(dropDatabaseCopy({ connection: 'sqlite', name: target, fingerprint: 'f' }, null, owner()));
    expect(existsSync(target)).toBe(true);
  });

  it('removes nothing unless the record is the database.sqlite in the environment\'s own launch folder', async () => {
    const target = makeCopy();
    const main = join(dir, 'main');
    mkdirSync(main);
    writeFileSync(join(main, 'database.sqlite'), 'x');
    const otherTask = join(dir, 'home', 'launch', 'proj', 'other-item');
    mkdirSync(otherTask);
    writeFileSync(join(otherTask, 'database.sqlite'), 'x');
    const refused = [
      'database.sqlite',
      `${layout()}/../${WORK_ITEM}/other.txt`,
      `${layout()}/../${WORK_ITEM}/database.sqlite`,
      join(layout(), 'app.db'),
      join(otherTask, 'database.sqlite'),
      join(dir, 'main', 'database.sqlite'),
      '/database.sqlite',
      join(dir, 'database.sqlite'),
      '',
    ];
    for (const name of refused) {
      expect((await failure(dropDatabaseCopy({ connection: 'sqlite', name, fingerprint: 'f' }, null, owner()))).fault).toBe('environment');
    }
    expect(existsSync(target)).toBe(true);
    expect(existsSync(join(layout(), 'other.txt'))).toBe(true);
    expect(existsSync(join(main, 'database.sqlite'))).toBe(true);
    expect(existsSync(join(otherTask, 'database.sqlite'))).toBe(true);
  });

  it('never removes the shared database, even from a record that points at it', async () => {
    const shared = join(dir, 'home', 'launch', 'proj', 'x', 'database.sqlite');
    mkdirSync(join(shared, '..'), { recursive: true });
    writeFileSync(shared, 'x');
    await failure(dropDatabaseCopy({ connection: 'sqlite', name: shared, fingerprint: 'f' }, { connection: 'sqlite', database: shared }, { workItemId: 'x', launchDir: join(shared, '..') }));
    expect(existsSync(shared)).toBe(true);
  });

  it.each([mysqlSource, pgSource])('never dispatches a SQL drop without a separate approval ($connection)', async (source) => {
    const { run, calls } = fakeRunner();
    const error = await failure(dropDatabaseCopy({ connection: source.connection, name: 'shop_tabc12345', fingerprint: 'f' }, source, owner(), run));
    expect(error.message).toContain('approval');
    expect(calls).toHaveLength(0);
  });

  it('cannot drop a server copy without the connection details, and says so', async () => {
    const { run, calls } = fakeRunner();
    const error = await failure(dropDatabaseCopy({ connection: 'mysql', name: 'shop_tabc12345', fingerprint: 'f' }, null, owner(), run));
    expect(error.fault).toBe('environment');
    expect(calls).toHaveLength(0);
  });

  it('only drops the exact copy name of the environment\'s own task', async () => {
    const names = [
      'shop', 'postgres', 'mysql', 'other_tabc12345', 'shop_t', 'shop_tABC', 'shop_tabc123456', 'shop_tabc12345`; DROP DATABASE x', 'shop_t1 x',
      // named like a copy, but not this task's: another database the person made, another task's copy
      'shop_test', 'shop_tabc1234', 'shop_tdef67890',
    ];
    for (const name of names) {
      const { run, calls } = fakeRunner();
      const pg = await failure(dropDatabaseCopy({ connection: 'pgsql', name, fingerprint: 'f' }, { ...pgSource, database: 'shop' }, owner(), run));
      const my = await failure(dropDatabaseCopy({ connection: 'mysql', name, fingerprint: 'f' }, mysqlSource, owner(), run));
      expect([pg.fault, my.fault]).toEqual(['environment', 'environment']);
      expect(calls).toHaveLength(0);
    }
    const refused = await failure(dropDatabaseCopy({ connection: 'mysql', name: 'shop_test', fingerprint: 'f' }, mysqlSource, owner(), fakeRunner().run));
    expect(refused.message).toBe('"shop_test" is not named like a per-task copy of the database "shop", so it is left alone.');
  });

  it('does not drop a copy of one kind with the settings of another', async () => {
    const { run, calls } = fakeRunner();
    await failure(dropDatabaseCopy({ connection: 'mysql', name: 'shop_tabc12345', fingerprint: 'f' }, pgSource, owner(), run));
    await failure(dropDatabaseCopy({ connection: 'pgsql', name: 'shop_tabc12345', fingerprint: 'f' }, sqliteSource(), owner(), run));
    expect(calls).toHaveLength(0);
  });


});
