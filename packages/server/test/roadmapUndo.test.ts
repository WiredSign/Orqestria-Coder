import { m } from '@orqestria/i18n';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DomainError } from '../src/errors.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';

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

function refusal(fn: () => unknown): { code: string; message: string } | null {
  try {
    fn();
    return null;
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    return { code: error.code, message: error.message };
  }
}

const titles = (parentId: string | null) => rt.roadmap.items(projectId).filter((i) => i.parentId === parentId).map((i) => i.title);
const lastEvent = () => (rt.db.prepare("SELECT type FROM events WHERE type LIKE 'roadmap.%' ORDER BY id DESC LIMIT 1").get() as { type: string }).type;

describe('Roadmap undo', () => {
  it('undoes an add', () => {
    const part = rt.roadmap.createItem({ projectId, parentId: null, title: 'Ügyfelek', committed: true }, 'gabor');
    expect(typeof part.eventId).toBe('number');
    const result = rt.roadmap.undo(projectId, part.eventId, 'gabor');
    expect(result).toEqual({ undone: 'roadmap.item_created', itemIds: [part.id] });
    expect(rt.roadmap.items(projectId)).toEqual([]);
    expect(rt.roadmap.archivedParts(projectId)).toEqual([]);
    expect(lastEvent()).toBe('roadmap.undone');
  });

  it('undoes a move back to its place', () => {
    const a = rt.roadmap.createItem({ projectId, parentId: null, title: 'A' }, 'g');
    rt.roadmap.createItem({ projectId, parentId: null, title: 'B' }, 'g');
    const c = rt.roadmap.createItem({ projectId, parentId: null, title: 'C' }, 'g');
    const moved = rt.roadmap.moveItem(projectId, c.id, { parentId: a.id, position: 0, expectedVersion: c.version }, 'g');
    expect(titles(a.id)).toEqual(['C']);
    rt.roadmap.undo(projectId, moved.eventId, 'g');
    expect(titles(null)).toEqual(['A', 'B', 'C']);
    expect(titles(a.id)).toEqual([]);
  });

  it('undoes an archive back to its place with its subtree', () => {
    rt.roadmap.createItem({ projectId, parentId: null, title: 'A' }, 'g');
    const b = rt.roadmap.createItem({ projectId, parentId: null, title: 'B' }, 'g');
    rt.roadmap.createItem({ projectId, parentId: b.id, title: 'B1' }, 'g');
    rt.roadmap.createItem({ projectId, parentId: null, title: 'C' }, 'g');
    const archived = rt.roadmap.archiveItem(projectId, b.id, { expectedVersion: b.version }, 'g');
    expect(titles(null)).toEqual(['A', 'C']);
    const result = rt.roadmap.undo(projectId, archived.eventId, 'g');
    expect(result.undone).toBe('roadmap.item_archived');
    expect(titles(null)).toEqual(['A', 'B', 'C']);
    expect(titles(b.id)).toEqual(['B1']);
    expect(rt.roadmap.archivedParts(projectId)).toEqual([]);
  });

  it('refuses when the part changed since', () => {
    const changed = { code: 'conflict', message: m.srv_roadmap_undo_changed() };
    // renamed after it was added
    const renamed = rt.roadmap.createItem({ projectId, parentId: null, title: 'A' }, 'g');
    rt.roadmap.updateItem(projectId, renamed.id, { title: 'A2', expectedVersion: renamed.version }, 'agent');
    expect(refusal(() => rt.roadmap.undo(projectId, renamed.eventId, 'g'))).toEqual(changed);
    // a child added under it
    const parent = rt.roadmap.createItem({ projectId, parentId: null, title: 'P' }, 'g');
    rt.roadmap.createItem({ projectId, parentId: parent.id, title: 'P1' }, 'agent');
    expect(refusal(() => rt.roadmap.undo(projectId, parent.eventId, 'g'))).toEqual(changed);
    // a note added on it
    const noted = rt.roadmap.createItem({ projectId, parentId: null, title: 'N' }, 'g');
    rt.roadmap.addNote(projectId, noted.id, 'fontos', 'agent');
    expect(refusal(() => rt.roadmap.undo(projectId, noted.eventId, 'g'))).toEqual(changed);
    // renamed after it was moved
    const moved = rt.roadmap.moveItem(projectId, noted.id, { parentId: parent.id, position: 0, expectedVersion: noted.version }, 'g');
    rt.roadmap.updateItem(projectId, noted.id, { title: 'N2', expectedVersion: moved.version }, 'agent');
    expect(refusal(() => rt.roadmap.undo(projectId, moved.eventId, 'g'))).toEqual(changed);
    // restored by hand after it was archived
    const archived = rt.roadmap.archiveItem(projectId, renamed.id, { expectedVersion: renamed.version + 1 }, 'g');
    rt.roadmap.restoreItem(projectId, renamed.id, 'g');
    expect(refusal(() => rt.roadmap.undo(projectId, archived.eventId, 'g'))).toEqual(changed);
    // the same undo twice
    const twice = rt.roadmap.createItem({ projectId, parentId: null, title: 'T' }, 'g');
    rt.roadmap.undo(projectId, twice.eventId, 'g');
    expect(refusal(() => rt.roadmap.undo(projectId, twice.eventId, 'g'))?.code).toBe('conflict');
  });

  it('refuses other changes and other projects', async () => {
    const part = rt.roadmap.createItem({ projectId, parentId: null, title: 'A' }, 'g');
    rt.roadmap.updateItem(projectId, part.id, { title: 'A2', expectedVersion: part.version }, 'g');
    const changedEvent = (rt.db.prepare("SELECT id FROM events WHERE type = 'roadmap.item_changed'").get() as { id: number }).id;
    expect(refusal(() => rt.roadmap.undo(projectId, changedEvent, 'g'))).toEqual({ code: 'validation_error', message: m.srv_roadmap_undo_unsupported() });
    const other = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 't')).id;
    expect(refusal(() => rt.roadmap.undo(other, part.eventId, 'g'))).toEqual({ code: 'not_found', message: m.srv_roadmap_undo_not_found() });
  });

  it('refuses a move back under its own descendant without changing the plan', () => {
    const changed = { code: 'conflict', message: m.srv_roadmap_undo_changed() };
    const a = rt.roadmap.createItem({ projectId, parentId: null, title: 'A' }, 'g');
    const x = rt.roadmap.createItem({ projectId, parentId: a.id, title: 'X' }, 'g');
    const toTop = rt.roadmap.moveItem(projectId, x.id, { parentId: null, position: 1, expectedVersion: x.version }, 'g');
    rt.roadmap.moveItem(projectId, a.id, { parentId: x.id, position: 0, expectedVersion: a.version }, 'agent');
    expect(refusal(() => rt.roadmap.undo(projectId, toTop.eventId, 'g'))).toEqual(changed);
    expect(rt.roadmap.items(projectId).map((i) => i.title)).toEqual(['X', 'A']);
  });

  it('refuses a move undo that would exceed four levels', () => {
    const changed = { code: 'conflict', message: m.srv_roadmap_undo_changed() };
    const b = rt.roadmap.createItem({ projectId, parentId: null, title: 'B' }, 'g');
    const c = rt.roadmap.createItem({ projectId, parentId: b.id, title: 'C' }, 'g');
    const p = rt.roadmap.createItem({ projectId, parentId: null, title: 'P' }, 'g');
    const q = rt.roadmap.createItem({ projectId, parentId: p.id, title: 'Q' }, 'g');
    rt.roadmap.createItem({ projectId, parentId: q.id, title: 'R' }, 'g');
    const qUp = rt.roadmap.moveItem(projectId, q.id, { parentId: null, position: 0, expectedVersion: q.version }, 'g');
    const pMoved = rt.roadmap.item(projectId, p.id);
    rt.roadmap.moveItem(projectId, p.id, { parentId: c.id, position: 0, expectedVersion: pMoved.version }, 'agent');
    // Q (with R) back under P, now at level 3, would put R at level 5.
    expect(refusal(() => rt.roadmap.undo(projectId, qUp.eventId, 'g'))).toEqual(changed);
  });

  it('refuses an archive undo that would go deeper than four levels', () => {
    const a = rt.roadmap.createItem({ projectId, parentId: null, title: 'A' }, 'g');
    const b = rt.roadmap.createItem({ projectId, parentId: a.id, title: 'B' }, 'g');
    rt.roadmap.createItem({ projectId, parentId: b.id, title: 'B1' }, 'g');
    const archived = rt.roadmap.archiveItem(projectId, b.id, { expectedVersion: b.version }, 'g');
    const c = rt.roadmap.createItem({ projectId, parentId: null, title: 'C' }, 'g');
    const d = rt.roadmap.createItem({ projectId, parentId: c.id, title: 'D' }, 'g');
    rt.roadmap.moveItem(projectId, a.id, { parentId: d.id, position: 0, expectedVersion: rt.roadmap.item(projectId, a.id).version }, 'agent');
    // B under A (now level 3) with B1 would reach level 5.
    expect(refusal(() => rt.roadmap.undo(projectId, archived.eventId, 'g'))?.code).toBe('conflict');
  });

  it('a restore that would go deeper than four levels lands at the top', () => {
    const a = rt.roadmap.createItem({ projectId, parentId: null, title: 'A' }, 'g');
    const b = rt.roadmap.createItem({ projectId, parentId: a.id, title: 'B' }, 'g');
    rt.roadmap.createItem({ projectId, parentId: b.id, title: 'B1' }, 'g');
    rt.roadmap.archiveItem(projectId, b.id, { expectedVersion: b.version }, 'g');
    const c = rt.roadmap.createItem({ projectId, parentId: null, title: 'C' }, 'g');
    const d = rt.roadmap.createItem({ projectId, parentId: c.id, title: 'D' }, 'g');
    rt.roadmap.moveItem(projectId, a.id, { parentId: d.id, position: 0, expectedVersion: rt.roadmap.item(projectId, a.id).version }, 'g');
    rt.roadmap.restoreItem(projectId, b.id, 'g');
    expect(rt.roadmap.item(projectId, b.id).parentId).toBeNull();
  });
});
