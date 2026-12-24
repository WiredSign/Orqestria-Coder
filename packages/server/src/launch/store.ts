/**
 * Persistence for "Open project": the launch environments (one per project target) and the process
 * groups each start spawned (launch_processes), so a restarted Orqestria can find and stop leftovers.
 *
 * Plain rows with JSON text columns, mapped to camelCase records by toEnv()/toProcess(), the same
 * way worktrees.ts maps its rows. No events and no processes here: the store only remembers.
 */
import { randomUUID } from 'node:crypto';
import { m } from '@orqestria/i18n';
import { now, transaction, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';

export type EnvState = 'stopped' | 'preparing' | 'running' | 'failed';

export interface DbCopy {
  connection: 'sqlite' | 'mysql' | 'pgsql';
  name: string;
  fingerprint: string;
  /** False while copying or after a failed copy. Older records are complete. */
  ready?: boolean;
}

export interface EnvRecord {
  id: string;
  projectId: string;
  /** Null for main mode, the project folder itself. */
  workItemId: string | null;
  mode: 'task' | 'main';
  /** 0: the target's own environment. Above it: a check's preview that runs beside another one. */
  slot?: number;
  cwd: string;
  state: EnvState;
  ports: Record<string, number>;
  url: string | null;
  dbCopy: DbCopy | null;
  /** What Orqestria put into the worktree on purpose (`.env`, cloned dependency folders); kept until teardown. */
  placed: string[];
  /** Untracked files a step left in the worktree; removed when the environment stops. */
  strays: string[];
  baseline: string[];
  installStamps: Record<string, string>;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProcessRecord {
  id: string;
  environmentId: string;
  serviceId: string;
  pgid: number;
  startedAt: string;
  stoppedAt: string | null;
}

export type EnvPatch = Partial<Omit<EnvRecord, 'id' | 'projectId' | 'workItemId' | 'mode' | 'slot' | 'createdAt'>>;

interface EnvRow {
  id: string;
  project_id: string;
  work_item_id: string | null;
  mode: EnvRecord['mode'];
  slot: number;
  cwd: string;
  state: EnvState;
  ports: string;
  url: string | null;
  db_copy: string | null;
  placed: string;
  strays: string;
  baseline: string;
  install_stamps: string;
  error: string | null;
  created_at: string;
  updated_at: string;
}

interface ProcessRow {
  id: string;
  environment_id: string;
  service_id: string;
  pgid: number;
  started_at: string;
  stopped_at: string | null;
}

export class LaunchStore {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /** The environment of one target: the project folder (workItemId null) or one work item. */
  forTarget(projectId: string, workItemId: string | null, slot = 0): EnvRecord | null {
    const row = this.db
      .prepare("SELECT * FROM launch_environments WHERE project_id = ? AND COALESCE(work_item_id, '') = ? AND slot = ?")
      .get(projectId, workItemId ?? '', slot) as EnvRow | undefined;
    return row ? toEnv(row) : null;
  }

  /** Every environment of a task, the previews beside its own included. */
  allOf(projectId: string, workItemId: string): EnvRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM launch_environments WHERE project_id = ? AND work_item_id = ? ORDER BY slot')
      .all(projectId, workItemId) as unknown as EnvRow[];
    return rows.map(toEnv);
  }

  /** A second environment for the same target and slot throws the unique-index violation (isUniqueViolation). */
  create(input: Pick<EnvRecord, 'projectId' | 'workItemId' | 'mode' | 'slot' | 'cwd' | 'ports'>): EnvRecord {
    const id = randomUUID();
    const at = now();
    this.db
      .prepare(`
        INSERT INTO launch_environments (id, project_id, work_item_id, mode, slot, cwd, ports, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(id, input.projectId, input.workItemId, input.mode, input.slot ?? 0, input.cwd, JSON.stringify(input.ports), at, at);
    return this.get(id);
  }

  get(id: string): EnvRecord {
    const row = this.db.prepare('SELECT * FROM launch_environments WHERE id = ?').get(id) as EnvRow | undefined;
    if (!row) throw new DomainError('not_found', m.srv_launch_environment_not_found({ id }), { environmentId: id });
    return toEnv(row);
  }

  /** Applies the fields present in the patch (undefined leaves a field alone, null clears it) and bumps updated_at. */
  update(id: string, patch: EnvPatch): EnvRecord {
    return transaction(this.db, () => {
      this.get(id);
      const sets: string[] = [];
      const values: Array<string | null> = [];
      const set = (column: string, value: string | null | undefined): void => {
        if (value === undefined) return;
        sets.push(`${column} = ?`);
        values.push(value);
      };
      set('cwd', patch.cwd);
      set('state', patch.state);
      set('ports', patch.ports === undefined ? undefined : JSON.stringify(patch.ports));
      set('url', patch.url);
      set('db_copy', patch.dbCopy === undefined ? undefined : patch.dbCopy === null ? null : JSON.stringify(patch.dbCopy));
      set('placed', patch.placed === undefined ? undefined : JSON.stringify(patch.placed));
      set('strays', patch.strays === undefined ? undefined : JSON.stringify(patch.strays));
      set('baseline', patch.baseline === undefined ? undefined : JSON.stringify(patch.baseline));
      set('install_stamps', patch.installStamps === undefined ? undefined : JSON.stringify(patch.installStamps));
      set('error', patch.error);
      set('updated_at', patch.updatedAt ?? now());
      this.db.prepare(`UPDATE launch_environments SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
      return this.get(id);
    });
  }

  /** The environments of the project's targets, without the previews beside them. */
  list(projectId: string): EnvRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM launch_environments WHERE project_id = ? AND slot = 0 ORDER BY created_at, rowid')
      .all(projectId) as unknown as EnvRow[];
    return rows.map(toEnv);
  }

  /** Removes the environment and the process rows it started. */
  delete(id: string): void {
    transaction(this.db, () => {
      this.db.prepare('DELETE FROM launch_processes WHERE environment_id = ?').run(id);
      this.db.prepare('DELETE FROM launch_environments WHERE id = ?').run(id);
    });
  }

  addProcess(environmentId: string, serviceId: string, pgid: number, startedAt: string): ProcessRecord {
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO launch_processes (id, environment_id, service_id, pgid, started_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, environmentId, serviceId, pgid, startedAt);
    const row = this.db.prepare('SELECT * FROM launch_processes WHERE id = ?').get(id) as unknown as ProcessRow;
    return toProcess(row);
  }

  /** Records when the group stopped; stopping it twice keeps the first time. */
  markStopped(processId: string): void {
    this.db.prepare('UPDATE launch_processes SET stopped_at = ? WHERE id = ? AND stopped_at IS NULL').run(now(), processId);
  }

  /** The processes not yet marked stopped, oldest first: of one environment, or of every environment. */
  liveProcesses(environmentId?: string): ProcessRecord[] {
    const rows = (environmentId === undefined
      ? this.db.prepare('SELECT * FROM launch_processes WHERE stopped_at IS NULL ORDER BY started_at, rowid').all()
      : this.db
          .prepare('SELECT * FROM launch_processes WHERE environment_id = ? AND stopped_at IS NULL ORDER BY started_at, rowid')
          .all(environmentId)) as unknown as ProcessRow[];
    return rows.map(toProcess);
  }
}

function toEnv(row: EnvRow): EnvRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    workItemId: row.work_item_id,
    mode: row.mode,
    slot: row.slot,
    cwd: row.cwd,
    state: row.state,
    ports: JSON.parse(row.ports) as Record<string, number>,
    url: row.url,
    dbCopy: row.db_copy === null ? null : (JSON.parse(row.db_copy) as DbCopy),
    placed: JSON.parse(row.placed) as string[],
    strays: JSON.parse(row.strays) as string[],
    baseline: JSON.parse(row.baseline) as string[],
    installStamps: JSON.parse(row.install_stamps) as Record<string, string>,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toProcess(row: ProcessRow): ProcessRecord {
  return {
    id: row.id,
    environmentId: row.environment_id,
    serviceId: row.service_id,
    pgid: row.pgid,
    startedAt: row.started_at,
    stoppedAt: row.stopped_at,
  };
}
