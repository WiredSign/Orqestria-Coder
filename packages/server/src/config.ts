import { existsSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, win32 } from 'node:path';

export interface RuntimeConfig {
  /** Runtime data directory (database, token, worktrees). */
  home: string;
  dbPath: string;
  tokenPath: string;
  /** Parent folder of all task worktrees; never inside a temp dir or a project repository. */
  worktreeRoot: string;
  host: '127.0.0.1';
  port: number;
  /** Existing task supervisor safety sweep; 0 disables only the timer, not event reconciliation. */
  supervisionIntervalMs: number;
  /**
   * Folders projects and worktrees may never live in. Temp dirs are here because both the
   * Claude Code and Codex sandboxes treat them as writable, which lets agent shell commands
   * escape a worktree placed there (PROVIDER-SMOKE-REPORT.md, write confinement).
   */
  forbiddenRoots: string[];
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * A Windows path as the system names it: `realpathSync.native` expands 8.3 short names such as
 * RUNNER~1, which a path typed or found by the person never uses. A path that does not exist
 * stays as it is.
 */
function realWindows(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return win32.resolve(path);
  }
}

/**
 * Temp folders are forbidden for projects and worktrees. `platform` and `env` default to the
 * running ones and can be injected, so the Windows list is tested on any machine.
 */
export function defaultForbiddenRoots(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === 'win32') {
    const roots = new Set<string>([realWindows(tmpdir())]);
    const named = [env.TEMP, env.TMP, env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, 'Temp'), env.SystemRoot && win32.join(env.SystemRoot, 'Temp')];
    for (const folder of named) {
      if (!folder) continue;
      roots.add(win32.resolve(folder)); // as written, short name and all
      roots.add(realWindows(folder));
    }
    return [...roots];
  }
  const roots = new Set<string>(['/tmp', '/private/tmp', '/var/folders', '/private/var/folders', '/var/tmp', '/private/var/tmp']);
  roots.add(real(tmpdir()));
  if (process.env.TMPDIR) roots.add(real(process.env.TMPDIR));
  return [...roots];
}

/**
 * ~/.orqestria, unless only ~/.codersai exists: the data folder from before the rename to
 * Orqestria stays in use, since its worktrees are registered in Git under that path.
 */
export function defaultHome(): string {
  const home = join(homedir(), '.orqestria');
  const legacy = join(homedir(), '.codersai');
  return (!existsSync(home) || !existsSync(join(home, 'token'))) && existsSync(legacy) ? legacy : home;
}

/** The names a data folder's database file has had: the current one, and the one from before the rename. */
export const DATABASE_FILES = ['orqestria.db', 'codersai.db'] as const;

/** The data folder's folder of database backups (MaintenanceService): full copies of the database. */
export const BACKUPS_FOLDER = 'backups';

/**
 * The data folder's folder of what Git ignored in a merged task worktree (worktrees.ts finalizeIntegrated):
 * build outputs, caches, a .env, a local database, moved there per worktree instead of deleted.
 */
export const PRESERVED_FOLDER = 'preserved-files';

/**
 * The folders of the data folder no agent run may read (execution/backend.ts denyReadDirsOf): the secret
 * values, Publish's CLI sign-ins, logs and run folders, the database backups, and the files preserved from
 * merged worktrees (a .env, a local database among them). The runtime makes them
 * owner-only when it starts, so each exists when a run starts and is named by its denial from the first
 * run on (Ruling 105); a folder made during a long run would not be denied to it.
 */
export const DENIED_FOLDERS = ['secrets', 'publish', BACKUPS_FOLDER, 'git-hosting', PRESERVED_FOLDER] as const;

/** orqestria.db, or the codersai.db a data folder from before the rename already has. */
function databasePath(home: string): string {
  const db = join(home, DATABASE_FILES[0]);
  const legacy = join(home, DATABASE_FILES[1]);
  return !existsSync(db) && existsSync(legacy) ? legacy : db;
}

export function resolveConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  const home = resolve(overrides.home ?? env.ORQESTRIA_HOME ?? defaultHome());
  const port = overrides.port ?? Number(env.ORQESTRIA_PORT ?? 4317);
  const supervisionIntervalMs = overrides.supervisionIntervalMs ?? Number(env.ORQESTRIA_SUPERVISION_INTERVAL_MS ?? 30_000);
  return {
    home,
    dbPath: overrides.dbPath ?? databasePath(home),
    tokenPath: overrides.tokenPath ?? join(home, 'token'),
    worktreeRoot: resolve(overrides.worktreeRoot ?? env.ORQESTRIA_WORKTREE_ROOT ?? join(home, 'worktrees')),
    host: '127.0.0.1',
    port: Number.isInteger(port) && port >= 0 && port < 65536 ? port : 4317,
    supervisionIntervalMs: Number.isSafeInteger(supervisionIntervalMs) && supervisionIntervalMs >= 0 && supervisionIntervalMs <= 2_147_483_647 ? supervisionIntervalMs : 30_000,
    forbiddenRoots: overrides.forbiddenRoots ?? defaultForbiddenRoots(),
  };
}
