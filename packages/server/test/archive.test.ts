/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted field by field */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { boardSnapshot, projectStats } from '../src/board.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let projectId: string;

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  projectId = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 't')).id;
});

afterEach(() => {
  rt.close();
  cleanup(dir);
});

const onBoard = () => boardSnapshot(rt, projectId).cards.map((c) => c.title).sort();
const archived = () => rt.workItems.list(projectId, { archived: true }).map((i) => i.title).sort();

function openRun(workItemId: string): void {
  const at = '2026-10-17T00:00:00.000Z';
  rt.db.prepare(`INSERT INTO runs (id, project_id, work_item_id, template, phases, state, current_phase_index, budget, execution_count, created_at, updated_at)
    VALUES (?, ?, ?, 'small', '["implementation"]', 'active', 0, '{"maxExecutions":5}', 0, ?, ?)`).run(`run-${workItemId}`, projectId, workItemId, at, at);
}

function finish(workItemId: string): void {
  for (const to of ['ready', 'running', 'validating', 'done'] as const) rt.workItems.transition(workItemId, to, { actor: 't' });
}

describe('archive and delete (ContentTrail drop zones)', () => {
  it('archives a work item with its subtasks, off the board and out of the counts', () => {
    const epic = rt.workItems.create({ projectId, type: 'epic', title: 'Epic' }, 't');
    const child = rt.workItems.create({ projectId, type: 'subtask', title: 'Child', parentId: epic.id }, 't');
    rt.workItems.create({ projectId, type: 'subtask', title: 'Grandchild', parentId: child.id }, 't');
    rt.workItems.create({ projectId, type: 'task', title: 'Other' }, 't');

    const result = rt.workItems.archive(epic.id, 'gabor');
    expect(result.map((i) => i.title)).toEqual(['Epic', 'Child', 'Grandchild']);
    expect(result.every((i) => i.archivedAt)).toBe(true);
    expect(onBoard()).toEqual(['Other']);
    expect(archived()).toEqual(['Child', 'Epic', 'Grandchild']);
    expect(projectStats(rt, projectId).total).toBe(1);
    expect(rt.events.readAfter({ projectId }).at(-1)).toMatchObject({ type: 'work_item.archived', actor: 'gabor', payload: { workItemId: epic.id, title: 'Epic' } });
    expect(rt.workItems.archive(epic.id, 'gabor')).toEqual([]); // already archived: nothing happens
  });

  it('restores the item with the subtasks archived together with it, not those archived before', () => {
    const parent = rt.workItems.create({ projectId, type: 'task', title: 'Parent' }, 't');
    const early = rt.workItems.create({ projectId, type: 'subtask', title: 'Archived earlier', parentId: parent.id }, 't');
    rt.workItems.create({ projectId, type: 'subtask', title: 'Child', parentId: parent.id }, 't');
    rt.workItems.archive(early.id, 't');
    rt.db.prepare('UPDATE work_items SET archived_at = ? WHERE id = ?').run('2026-01-01T00:00:00.000Z', early.id);
    rt.workItems.archive(parent.id, 't');

    const restored = rt.workItems.restore(parent.id, 'gabor');
    expect(restored.map((i) => i.title)).toEqual(['Parent', 'Child']);
    expect(onBoard()).toEqual(['Child', 'Parent']);
    expect(archived()).toEqual(['Archived earlier']);
    const event = rt.events.readAfter({ projectId }).at(-1)!;
    expect(event).toMatchObject({ type: 'work_item.restored', payload: { workItemId: parent.id } });
    expect((event.payload.workItems as Array<{ title: string; dependsOn: string[] }>).map((i) => i.title)).toEqual(['Parent', 'Child']);
    expect(() => rt.workItems.restore(parent.id, 't')).toThrowError(expect.objectContaining({ code: 'conflict' }));
  });

  it('deletes the item with every subtask, archived ones too, and keeps the history', () => {
    const parent = rt.workItems.create({ projectId, type: 'task', title: 'Parent' }, 't');
    const child = rt.workItems.create({ projectId, type: 'subtask', title: 'Child', parentId: parent.id }, 't');
    rt.workItems.archive(child.id, 't');
    const deleted = rt.workItems.remove(parent.id, 'gabor');
    expect(deleted.map((i) => i.title)).toEqual(['Parent', 'Child']);
    expect(onBoard()).toEqual([]);
    expect(archived()).toEqual([]);
    expect(rt.workItems.onBoard(parent.id)).toBe(false);
    expect(rt.events.readAfter({ projectId }).filter((e) => e.type === 'work_item.created')).toHaveLength(2);
    expect(() => rt.workItems.remove(parent.id, 't')).toThrowError(expect.objectContaining({ code: 'not_found' }));
    expect(() => rt.workItems.archive(parent.id, 't')).toThrowError(expect.objectContaining({ code: 'not_found' }));
  });

  it('refuses while an agent works on the item or one of its subtasks', () => {
    const parent = rt.workItems.create({ projectId, type: 'task', title: 'Parent' }, 't');
    const child = rt.workItems.create({ projectId, type: 'subtask', title: 'Busy child', parentId: parent.id }, 't');
    openRun(child.id);
    for (const act of [() => rt.workItems.archive(parent.id, 't'), () => rt.workItems.remove(parent.id, 't')]) {
      expect(act).toThrowError(expect.objectContaining({ code: 'conflict', message: expect.stringContaining('Busy child') }));
    }
    expect(onBoard()).toEqual(['Busy child', 'Parent']);
  });

  it('archives every done item at once, keeping done work with an open subtask or run', () => {
    const done = rt.workItems.create({ projectId, type: 'task', title: 'Done' }, 't');
    finish(done.id);
    const tree = rt.workItems.create({ projectId, type: 'task', title: 'Done tree' }, 't');
    const leaf = rt.workItems.create({ projectId, type: 'subtask', title: 'Done leaf', parentId: tree.id }, 't');
    finish(leaf.id);
    finish(tree.id);
    const waiting = rt.workItems.create({ projectId, type: 'task', title: 'Done, open subtask' }, 't');
    rt.workItems.create({ projectId, type: 'subtask', title: 'Open subtask', parentId: waiting.id }, 't');
    finish(waiting.id);
    const busy = rt.workItems.create({ projectId, type: 'task', title: 'Done, open run' }, 't');
    finish(busy.id);
    openRun(busy.id);
    rt.workItems.create({ projectId, type: 'task', title: 'Not done' }, 't');

    const result = rt.workItems.archiveDone(projectId, 'gabor');
    expect(result.archived.sort()).toEqual([done.id, tree.id, leaf.id].sort());
    expect(result.kept.sort()).toEqual([waiting.id, busy.id].sort());
    expect(onBoard()).toEqual(['Done, open run', 'Done, open subtask', 'Not done', 'Open subtask']);
    expect(archived()).toEqual(['Done', 'Done leaf', 'Done tree']);
    // The tree goes in one move, so restoring it brings the leaf back too.
    const events = rt.events.readAfter({ projectId }).filter((e) => e.type === 'work_item.archived');
    expect(events.map((e) => [e.payload.workItemId, e.actor])).toEqual(expect.arrayContaining([[done.id, 'gabor'], [tree.id, 'gabor']]));
    expect(events.find((e) => e.payload.workItemId === tree.id)!.payload.workItemIds).toEqual([tree.id, leaf.id]);
    expect(rt.workItems.archiveDone(projectId, 'gabor').archived).toEqual([]);
  });

  it('leaves archived and deleted work out of dependencies and epic children', () => {
    const dep = rt.workItems.create({ projectId, type: 'task', title: 'Dependency' }, 't');
    const item = rt.workItems.create({ projectId, type: 'task', title: 'Waits', dependsOn: [dep.id] }, 't');
    const epic = rt.workItems.create({ projectId, type: 'epic', title: 'Epic' }, 't');
    const child = rt.workItems.create({ projectId, type: 'subtask', title: 'Child', parentId: epic.id }, 't');
    rt.workItems.archive(dep.id, 't');
    rt.workItems.remove(child.id, 't');
    expect(rt.workItems.dependencies(item.id)).toEqual([]);
    expect(rt.workItems.children(epic.id)).toEqual([]);
    rt.workItems.restore(dep.id, 't');
    expect(rt.workItems.dependencies(item.id).map((d) => d.title)).toEqual(['Dependency']);
  });
});

describe('archive HTTP API', () => {
  let server: Server;
  let base: string;
  let token: string;

  beforeEach(async () => {
    token = loadOrCreateToken(rt.config.tokenPath);
    server = createHttpServer(rt, { token, allowedOrigins: ['http://localhost:5178'] });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const call = async (method: string, path: string) => {
    const res = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
    return { status: res.status, body: await res.json() as any };
  };

  it('archives, lists the archive with parent titles, restores and deletes', async () => {
    const parent = rt.workItems.create({ projectId, type: 'task', title: 'Parent' }, 't');
    const child = rt.workItems.create({ projectId, type: 'subtask', title: 'Child', parentId: parent.id }, 't');

    expect(await call('POST', `/api/work-items/${child.id}/archive`)).toEqual({ status: 200, body: { archived: [child.id] } });
    const list = await call('GET', `/api/projects/${projectId}/archive`);
    expect(list.body).toEqual([expect.objectContaining({ id: child.id, title: 'Child', parentTitle: 'Parent', archivedAt: expect.any(String) })]);
    expect((await call('GET', `/api/projects/${projectId}/board`)).body.cards.map((c: any) => c.title)).toEqual(['Parent']);

    expect(await call('POST', `/api/work-items/${child.id}/restore`)).toEqual({ status: 200, body: { restored: [child.id] } });
    expect(await call('DELETE', `/api/work-items/${parent.id}`)).toEqual({ status: 200, body: { deleted: [parent.id, child.id] } });
    expect((await call('GET', `/api/projects/${projectId}/board`)).body.cards).toEqual([]);
    expect((await call('DELETE', `/api/work-items/${parent.id}`)).status).toBe(404);
  });

  it('archives every done item of the project and says which stayed', async () => {
    const done = rt.workItems.create({ projectId, type: 'task', title: 'Done' }, 't');
    finish(done.id);
    const busy = rt.workItems.create({ projectId, type: 'task', title: 'Busy' }, 't');
    finish(busy.id);
    openRun(busy.id);
    rt.workItems.create({ projectId, type: 'task', title: 'Open' }, 't');

    expect(await call('POST', `/api/projects/${projectId}/archive-done`)).toEqual({ status: 200, body: { archived: [done.id], kept: [busy.id] } });
    expect((await call('GET', `/api/projects/${projectId}/board`)).body.cards.map((c: any) => c.title).sort()).toEqual(['Busy', 'Open']);
    expect((await call('POST', '/api/projects/nope/archive-done')).status).toBe(404);
  });

  it('answers 409 for work with an open run, and allows DELETE from the dev UI origin', async () => {
    const item = rt.workItems.create({ projectId, type: 'task', title: 'Running' }, 't');
    openRun(item.id);
    expect((await call('POST', `/api/work-items/${item.id}/archive`)).status).toBe(409);
    const preflight = await fetch(`${base}/api/work-items/${item.id}`, { method: 'OPTIONS', headers: { Origin: 'http://localhost:5178' } });
    expect(preflight.headers.get('access-control-allow-methods')).toContain('DELETE');
  });
});
