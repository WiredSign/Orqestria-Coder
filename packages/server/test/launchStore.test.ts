import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isUniqueViolation } from '../src/db.ts';
import { DomainError } from '../src/errors.ts';
import { LaunchStore } from '../src/launch/store.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let projectId: string;
let store: LaunchStore;

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  projectId = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 't')).id;
  store = new LaunchStore(rt.db);
});

afterEach(() => {
  rt.close();
  cleanup(dir);
});

const newItem = (title = 'Fix the login redirect') => rt.workItems.create({ projectId, type: 'task', title }, 't');

describe('LaunchStore environments', () => {
  it('creates one environment per target and finds it again', () => {
    const item = newItem();
    const main = store.create({ projectId, workItemId: null, mode: 'main', cwd: '/repo', ports: { web: 8000 } });
    const task = store.create({ projectId, workItemId: item.id, mode: 'task', cwd: '/worktree', ports: { web: 8001 } });

    expect(main.id).not.toBe(task.id);
    expect(store.forTarget(projectId, null)?.id).toBe(main.id);
    expect(store.forTarget(projectId, item.id)?.id).toBe(task.id);
    expect(store.forTarget(projectId, 'missing')).toBeNull();
    expect(store.list(projectId).map((e) => e.id).sort()).toEqual([main.id, task.id].sort());

    for (const [workItemId, mode] of [[null, 'main'], [item.id, 'task']] as const) {
      let error: unknown;
      try {
        store.create({ projectId, workItemId, mode, cwd: '/again', ports: {} });
      } catch (e) {
        error = e;
      }
      expect(isUniqueViolation(error)).toBe(true);
    }
    expect(store.list(projectId)).toHaveLength(2);
  });

  it('starts an environment stopped with empty JSON columns', () => {
    const env = store.create({ projectId, workItemId: null, mode: 'main', cwd: '/repo', ports: { web: 8000 } });
    expect(env).toMatchObject({
      projectId,
      workItemId: null,
      mode: 'main',
      cwd: '/repo',
      state: 'stopped',
      ports: { web: 8000 },
      url: null,
      dbCopy: null,
      placed: [],
      strays: [],
      baseline: [],
      installStamps: {},
      error: null,
    });
    expect(env.createdAt).toBe(env.updatedAt);
    expect(store.get(env.id)).toEqual(env);
  });

  it('round-trips JSON columns', () => {
    const item = newItem();
    const env = store.create({ projectId, workItemId: item.id, mode: 'task', cwd: '/worktree', ports: { web: 8001, vite: 5174 } });
    const dbCopy = { connection: 'mysql', name: 'app_t12345678', fingerprint: 'abc123' } as const;

    const updated = store.update(env.id, {
      state: 'running',
      ports: { web: 8002, vite: 5175 },
      url: 'http://localhost:8002',
      dbCopy,
      placed: ['.env', 'storage/app'],
      strays: ['notes.txt'],
      baseline: ['vendor', 'node_modules'],
      installStamps: { composer: 'sha-1', npm: 'sha-2' },
      error: null,
    });

    const expected = {
      state: 'running',
      ports: { web: 8002, vite: 5175 },
      url: 'http://localhost:8002',
      dbCopy,
      placed: ['.env', 'storage/app'],
      strays: ['notes.txt'],
      baseline: ['vendor', 'node_modules'],
      installStamps: { composer: 'sha-1', npm: 'sha-2' },
      error: null,
    };
    expect(updated).toMatchObject(expected);
    expect(store.get(env.id)).toMatchObject(expected);
    expect(store.forTarget(projectId, item.id)).toMatchObject(expected);
    expect(store.list(projectId)[0]).toMatchObject(expected);

    // A dbCopy of null is stored as SQL NULL and read back as null.
    expect(store.update(env.id, { dbCopy: null }).dbCopy).toBeNull();
    const raw = rt.db.prepare('SELECT db_copy FROM launch_environments WHERE id = ?').get(env.id) as { db_copy: string | null };
    expect(raw.db_copy).toBeNull();

    // Fields that are not in the patch stay as they were.
    expect(store.get(env.id)).toMatchObject({ placed: ['.env', 'storage/app'], installStamps: { composer: 'sha-1', npm: 'sha-2' } });
  });

  it('bumps updated_at on update and keeps the identity columns', async () => {
    const env = store.create({ projectId, workItemId: null, mode: 'main', cwd: '/repo', ports: {} });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const updated = store.update(env.id, { state: 'preparing', error: 'boom' });
    expect(updated.state).toBe('preparing');
    expect(updated.error).toBe('boom');
    expect(updated.updatedAt > env.updatedAt).toBe(true);
    expect(updated).toMatchObject({ id: env.id, projectId, workItemId: null, mode: 'main', createdAt: env.createdAt });
  });

  it('throws not_found for an unknown environment', () => {
    expect(() => store.get('nope')).toThrow(DomainError);
    expect(() => store.get('nope')).toThrow(expect.objectContaining({ code: 'not_found' }));
    expect(() => store.update('nope', { state: 'running' })).toThrow(expect.objectContaining({ code: 'not_found' }));
  });

  it('rejects a state outside the allowed set', () => {
    const env = store.create({ projectId, workItemId: null, mode: 'main', cwd: '/repo', ports: {} });
    expect(() => store.update(env.id, { state: 'bogus' as never })).toThrow();
  });

  it('deletes an environment together with its processes', () => {
    const a = store.create({ projectId, workItemId: null, mode: 'main', cwd: '/repo', ports: {} });
    const item = newItem();
    const b = store.create({ projectId, workItemId: item.id, mode: 'task', cwd: '/worktree', ports: {} });
    store.addProcess(a.id, 'web', 111, '2026-10-19T10:00:00.000Z');
    store.addProcess(a.id, 'queue', 112, '2026-10-19T10:00:01.000Z');
    const keep = store.addProcess(b.id, 'web', 221, '2026-10-19T10:00:02.000Z');

    store.delete(a.id);

    expect(store.forTarget(projectId, null)).toBeNull();
    expect(() => store.get(a.id)).toThrow(expect.objectContaining({ code: 'not_found' }));
    expect(store.liveProcesses()).toEqual([keep]);
    const left = rt.db.prepare('SELECT COUNT(*) AS n FROM launch_processes WHERE environment_id = ?').get(a.id) as { n: number };
    expect(left.n).toBe(0);
    // The target is free again.
    expect(store.create({ projectId, workItemId: null, mode: 'main', cwd: '/repo', ports: {} }).id).not.toBe(a.id);
  });
});

describe('LaunchStore processes', () => {
  it('lists live processes until marked stopped', () => {
    const env = store.create({ projectId, workItemId: null, mode: 'main', cwd: '/repo', ports: {} });
    const web = store.addProcess(env.id, 'web', 4001, '2026-10-19T10:00:00.000Z');
    const queue = store.addProcess(env.id, 'queue', 4002, '2026-10-19T10:00:05.000Z');

    expect(web).toMatchObject({ environmentId: env.id, serviceId: 'web', pgid: 4001, startedAt: '2026-10-19T10:00:00.000Z', stoppedAt: null });
    expect(store.liveProcesses(env.id)).toEqual([web, queue]);

    store.markStopped(web.id);

    expect(store.liveProcesses(env.id)).toEqual([queue]);
    const stopped = rt.db.prepare('SELECT stopped_at FROM launch_processes WHERE id = ?').get(web.id) as { stopped_at: string | null };
    expect(stopped.stopped_at).not.toBeNull();

    // Marking it again leaves the first stop time alone.
    store.markStopped(web.id);
    const again = rt.db.prepare('SELECT stopped_at FROM launch_processes WHERE id = ?').get(web.id) as { stopped_at: string | null };
    expect(again.stopped_at).toBe(stopped.stopped_at);

    store.markStopped(queue.id);
    expect(store.liveProcesses(env.id)).toEqual([]);
  });

  it('lists the live processes of every environment, oldest first, when no environment is given', () => {
    const item = newItem();
    const main = store.create({ projectId, workItemId: null, mode: 'main', cwd: '/repo', ports: {} });
    const task = store.create({ projectId, workItemId: item.id, mode: 'task', cwd: '/worktree', ports: {} });
    const late = store.addProcess(main.id, 'web', 10, '2026-10-19T10:00:09.000Z');
    const early = store.addProcess(task.id, 'web', 20, '2026-10-19T10:00:01.000Z');
    const middle = store.addProcess(task.id, 'queue', 30, '2026-10-19T10:00:05.000Z');
    const gone = store.addProcess(main.id, 'queue', 40, '2026-10-19T10:00:02.000Z');
    store.markStopped(gone.id);

    expect(store.liveProcesses()).toEqual([early, middle, late]);
    expect(store.liveProcesses(task.id)).toEqual([early, middle]);
    expect(store.liveProcesses(main.id)).toEqual([late]);
  });

  it('refuses a process for an environment that does not exist', () => {
    expect(() => store.addProcess('nope', 'web', 1, '2026-10-19T10:00:00.000Z')).toThrow();
  });
});
