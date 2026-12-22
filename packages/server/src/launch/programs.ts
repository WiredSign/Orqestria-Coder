/** Access selected before project code runs, with no inherited runtime authority. */
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { ProgramOptions } from '../execution/providerProbe.ts';
import { connectionKind, readDbConfig, type DbConfig } from './database.ts';
import type { RecipeDatabase } from './recipe.ts';
import { resolveDotenv } from './workspace.ts';

export type ProgramAccess = Pick<ProgramOptions, 'allowedLoopbackPorts' | 'readPaths' | 'writePaths' | 'applicationEnv' | 'pathPrefix'>;
export interface DatabaseAuthority {
  /** Snapshot from the owner's original checkout, taken before any project command. */
  env: ReadonlyMap<string, string>;
  repoPath: string;
  /** Exact path/name produced by the host's approved database-copy plan. */
  copyName?: string;
  copyRoot?: string;
}
export function projectEnvironment(cwd: string): Map<string, string> {
  let text: string;
  try { text = readFileSync(join(cwd, '.env'), 'utf8'); } catch { return new Map(); }
  return resolveDotenv(text);
}
const inside = (path: string, root: string) => { const tail = relative(root, path); return tail === '' || (!tail.startsWith('..') && !isAbsolute(tail)); };
/** Reject symlink components and multiply-linked files, including SQLite sidecars. */
function regularPath(path: string, stop: string): boolean {
  for (let current = resolve(path); ; current = dirname(current)) {
    try { const info = lstatSync(current); if (info.isSymbolicLink() || (info.isFile() && info.nlink !== 1)) return false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false; }
    if (current === stop || dirname(current) === current) return true;
  }
}

/** Workspace data is safe; a network DB or external copy needs host-captured authority. */
export function programAccess(cwd: string, ports: Record<string, number>, database?: RecipeDatabase, authority?: DatabaseAuthority): ProgramAccess {
  const allowedLoopbackPorts = Object.values(ports);
  const db = readDbConfig(authority ? new Map(authority.env) : projectEnvironment(cwd), authority?.repoPath ?? cwd, database);
  const applicationEnv: NonNullable<ProgramOptions['applicationEnv']> = {};
  if (authority && db) {
    applicationEnv.DB_CONNECTION = db.connection;
    applicationEnv.DB_DATABASE = authority.copyName ?? db.database;
    if (db.host) applicationEnv.DB_HOST = db.host;
    if (db.port) applicationEnv.DB_PORT = db.port;
    if (db.username) applicationEnv.DB_USERNAME = db.username;
    if (db.password) applicationEnv.DB_PASSWORD = db.password;
  }
  if (db?.connection === 'sqlite') {
    const file = authority?.copyName ?? db.database;
    let root: string; try { root = realpathSync(cwd); } catch { return { allowedLoopbackPorts, applicationEnv: {} }; }
    const local = resolve(root, relative(resolve(cwd), file));
    const suffixes = ['', '-wal', '-shm', '-journal'];
    const paths = suffixes.map(suffix => `${file}${suffix}`);
    const copy = authority?.copyName === file && !!authority.copyRoot && inside(file, resolve(authority.copyRoot));
    let base = root; let selectedPath = local;
    if (copy) {
      try { base = realpathSync(authority!.copyRoot!); } catch { return { allowedLoopbackPorts, applicationEnv: {} }; }
      selectedPath = resolve(base, relative(resolve(authority!.copyRoot!), file));
    }
    const checked = suffixes.map(suffix => `${selectedPath}${suffix}`);
    if ((!inside(local, root) && !copy) || !checked.every(path => regularPath(path, base))) return { allowedLoopbackPorts, applicationEnv: {} };
    return { allowedLoopbackPorts, readPaths: paths, writePaths: paths, applicationEnv };
  }
  if (authority && db && ['localhost', '127.0.0.1', '::1', '[::1]'].includes(db.host ?? 'localhost')) {
    const port = Number(db.port ?? (db.connection === 'mysql' ? 3306 : 5432));
    if (Number.isInteger(port) && port >= 1024 && port <= 65535) allowedLoopbackPorts.push(port);
  }
  return { allowedLoopbackPorts: [...new Set(allowedLoopbackPorts)], applicationEnv };
}

/** The port a database server listens on when the project's settings name none. */
const DEFAULT_PORT = { mysql: 3306, pgsql: 5432 } as const;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

/**
 * What a test run needs to reach the database a person approved for the tests (testCommand.ts):
 * the connection and the name pinned and, for a server database, the server on this machine that
 * the application's own settings name (`own`: its port and login, never its database). Tests run
 * where local connections are closed, so only that one port is opened.
 * Null when the run cannot be given exactly that: a connection name of the project's own, or a
 * server that is not on this machine.
 */
export function testDatabaseAccess(target: { connection: string; database: string }, own: DbConfig | null): Required<Pick<ProgramOptions, 'applicationEnv' | 'allowedLoopbackPorts'>> | null {
  const kind = connectionKind(target.connection);
  if (!kind) return null;
  const applicationEnv: NonNullable<ProgramOptions['applicationEnv']> = { DB_CONNECTION: target.connection, DB_DATABASE: target.database };
  // A file in the folder the tests run in: nothing to open.
  if (kind === 'sqlite') return { applicationEnv, allowedLoopbackPorts: [] };
  const server = own?.connection === kind ? own : null;
  if (server?.host && !LOOPBACK.has(server.host.toLowerCase())) return null;
  const port = server?.port === undefined ? DEFAULT_PORT[kind] : Number(server.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  // An address, not a name: a MySQL client reads "localhost" as a socket file, which the tests cannot open.
  applicationEnv.DB_HOST = '127.0.0.1';
  applicationEnv.DB_PORT = String(port);
  if (server?.username) applicationEnv.DB_USERNAME = server.username;
  if (server?.password) applicationEnv.DB_PASSWORD = server.password;
  return { applicationEnv, allowedLoopbackPorts: [port] };
}
