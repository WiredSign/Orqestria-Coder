/**
 * What go-live keeps (golive/store.ts): one row per work item with its state and latest reason, the
 * entries a task's timeline shows, and the person's grants, open until used or 24 hours old.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../../src/db.ts';
import { GoLiveStore } from '../../src/golive/store.ts';

const AT = '2026-10-22T10:00:00.000Z';
let db: Db;
let store: GoLiveStore;
let projectId: string;

beforeEach(() => {
  db = openDatabase(':memory:');
  store = new GoLiveStore(db);
  projectId = randomUUID();
  db.prepare("INSERT INTO projects (id, name, repo_path, default_branch, created_at, updated_at) VALUES (?, 'shop', '/repos/shop', 'main', ?, ?)").run(projectId, AT, AT);
});

afterEach(() => {
  db.close();
});

function addItem(title: string): string {
  const id = randomUUID();
  db.prepare("INSERT INTO work_items (id, project_id, type, title, priority, state, created_at, updated_at) VALUES (?, ?, 'task', ?, 'medium', 'done', ?, ?)").run(id, projectId, title, AT, AT);
  return id;
}

describe('go-live items', () => {
  it('an item keeps one row and its latest reason', () => {
    const id = addItem('Checkout');
    expect(store.item(id)).toBeNull();
    store.setItem({ workItemId: id, projectId, state: 'held', reason: { code: 'merge_only' }, releaseId: null });
    store.setItem({ workItemId: id, projectId, state: 'waiting', reason: { code: 'rules', reason: 'Fridays are off.', quote: 'Never on Fridays.' }, releaseId: null });
    expect(store.item(id)).toMatchObject({ workItemId: id, projectId, state: 'waiting', reason: { code: 'rules', quote: 'Never on Fridays.' }, releaseId: null });
    store.setItem({ workItemId: id, projectId, state: 'live', reason: null, releaseId: 'release-1' });
    expect(store.item(id)).toMatchObject({ state: 'live', reason: null, releaseId: 'release-1' });
    expect(db.prepare('SELECT count(*) AS n FROM golive_items').get()).toEqual({ n: 1 });
  });

  it('heldIn returns held and waiting items only', () => {
    const [held, waiting, live, none] = [addItem('a'), addItem('b'), addItem('c'), addItem('d')];
    store.setItem({ workItemId: held, projectId, state: 'held', reason: { code: 'merge_only' }, releaseId: null });
    store.setItem({ workItemId: waiting, projectId, state: 'waiting', reason: { code: 'no_decision' }, releaseId: null });
    store.setItem({ workItemId: live, projectId, state: 'live', reason: null, releaseId: 'r' });
    expect(store.heldIn(projectId, [held, waiting, live, none]).map((item) => item.workItemId).sort()).toEqual([held, waiting].sort());
    expect(store.heldIn(projectId, [])).toEqual([]);
  });

  it('liveIds lists the items that are live', () => {
    const [a, b] = [addItem('a'), addItem('b')];
    store.setItem({ workItemId: a, projectId, state: 'live', reason: null, releaseId: 'r' });
    store.setItem({ workItemId: b, projectId, state: 'waiting', reason: { code: 'no_decision' }, releaseId: null });
    expect([...store.liveIds(projectId)]).toEqual([a]);
  });
});

describe('go-live entries', () => {
  it('entries come back oldest first', () => {
    const id = addItem('Checkout');
    const first = store.addEntry({ projectId, workItemId: id, kind: 'waiting', payload: { reason: { code: 'merge_only' } } });
    const second = store.addEntry({ projectId, workItemId: id, kind: 'published', payload: { environment: 'live', sha: 'abc', url: 'https://shop.vercel.app' } });
    expect(store.entriesFor(id).map((entry) => entry.id)).toEqual([first.id, second.id]);
    expect(store.entriesFor(id)[1]).toMatchObject({ kind: 'published', payload: { environment: 'live', url: 'https://shop.vercel.app' } });
    expect(store.entriesFor(addItem('Other'))).toEqual([]);
  });
});

describe('grants', () => {
  it('an expired or used grant is not open', () => {
    const now = new Date('2026-10-22T12:00:00.000Z');
    expect(store.openGrant(projectId, now)).toBeNull();
    const old = store.addGrant({ projectId, actor: 'gabor', workItemIds: [], ruleIds: [], expiresAt: '2026-10-22T11:00:00.000Z' });
    expect(store.openGrant(projectId, now)).toBeNull();
    const fresh = store.addGrant({ projectId, actor: 'gabor', workItemIds: ['w1'], ruleIds: ['rule-1'], expiresAt: '2026-10-23T12:00:00.000Z' });
    expect(store.openGrant(projectId, now)).toMatchObject({ id: fresh.id, workItemIds: ['w1'], ruleIds: ['rule-1'], usedAt: null });
    store.useGrant(fresh.id, now);
    expect(store.openGrant(projectId, now)).toBeNull();
    expect(old.id).not.toBe(fresh.id);
  });

  it('the newest open grant wins', () => {
    const now = new Date('2026-10-22T12:00:00.000Z');
    store.addGrant({ projectId, actor: 'gabor', workItemIds: [], ruleIds: [], expiresAt: '2026-10-23T12:00:00.000Z' });
    const newer = store.addGrant({ projectId, actor: 'gabor', workItemIds: [], ruleIds: [], expiresAt: '2026-10-23T13:00:00.000Z' });
    expect(store.openGrant(projectId, now)!.id).toBe(newer.id);
  });
});
