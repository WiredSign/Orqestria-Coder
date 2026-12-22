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

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof DomainError ? error.code : 'other';
  }
}

const roadmapEvents = () => (rt.db.prepare("SELECT type FROM events WHERE type LIKE 'roadmap.%' ORDER BY id").all() as Array<{ type: string }>).map((e) => e.type);

describe('roadmap plan and items', () => {
  it('creates a main part and a child in an empty plan', () => {
    const main = rt.roadmap.createItem({ projectId, parentId: null, title: 'Ügyfelek', committed: true }, 'gabor');
    const child = rt.roadmap.createItem({ projectId, parentId: main.id, title: 'Ügyféllista' }, 'gabor');
    const items = rt.roadmap.items(projectId);
    expect(items.map((i) => i.title)).toEqual(['Ügyfelek', 'Ügyféllista']);
    expect(child.parentId).toBe(main.id);
    expect(items.map((i) => i.position)).toEqual([0, 0]);
    expect(main.committed).toBe(true);
    expect(child.committed).toBe(false);
    expect(child.kind).toBe('capability');
    expect(rt.roadmap.plan(projectId).version).toBe(2);
  });

  it('refuses blank and too long titles', () => {
    expect(codeOf(() => rt.roadmap.createItem({ projectId, parentId: null, title: '   ' }, 't'))).toBe('validation_error');
    expect(codeOf(() => rt.roadmap.createItem({ projectId, parentId: null, title: 'x'.repeat(201) }, 't'))).toBe('validation_error');
    const ok = rt.roadmap.createItem({ projectId, parentId: null, title: '  Riportok  ' }, 't');
    expect(ok.title).toBe('Riportok');
    expect(codeOf(() => rt.roadmap.updateItem(projectId, ok.id, { title: ' ', expectedVersion: 1 }, 't'))).toBe('validation_error');
  });

  it('refuses a fifth level', () => {
    let parentId: string | null = null;
    for (const title of ['One', 'Two', 'Three', 'Four']) parentId = rt.roadmap.createItem({ projectId, parentId, title }, 't').id;
    expect(rt.roadmap.depth(projectId, parentId!)).toBe(4);
    expect(codeOf(() => rt.roadmap.createItem({ projectId, parentId, title: 'Five' }, 't'))).toBe('validation_error');
  });

  it('refuses a parent of another project', async () => {
    const other = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 't')).id;
    const foreign = rt.roadmap.createItem({ projectId: other, parentId: null, title: 'Foreign' }, 't');
    expect(codeOf(() => rt.roadmap.createItem({ projectId, parentId: foreign.id, title: 'Child' }, 't'))).toBe('not_found');
    expect(codeOf(() => rt.roadmap.item(projectId, foreign.id))).toBe('not_found');
  });

  it('checks the version on edit', () => {
    const item = rt.roadmap.createItem({ projectId, parentId: null, title: 'A' }, 't');
    try {
      rt.roadmap.updateItem(projectId, item.id, { title: 'B', expectedVersion: 99 }, 't');
      expect.unreachable();
    } catch (error) {
      expect((error as DomainError).code).toBe('version_conflict');
      expect((error as DomainError).details).toEqual(expect.objectContaining({ currentVersion: 1 }));
    }
    const edited = rt.roadmap.updateItem(projectId, item.id, { title: 'B', expectedVersion: 1 }, 't');
    expect(edited).toEqual(expect.objectContaining({ title: 'B', version: 2 }));
  });

  it('a leaf takes a child and keeps its content', () => {
    const leaf = rt.roadmap.createItem({ projectId, parentId: null, title: 'Ügyféladatlap', description: 'Egy ügyfél minden adata' }, 't');
    rt.roadmap.createItem({ projectId, parentId: leaf.id, title: 'Jegyzetek' }, 't');
    expect(rt.roadmap.item(projectId, leaf.id)).toEqual(expect.objectContaining({ title: 'Ügyféladatlap', description: 'Egy ügyfél minden adata', version: 1 }));
  });

  it('updates the plan with a version check', () => {
    expect(rt.roadmap.plan(projectId)).toEqual({ projectId, goal: '', audience: '', releaseGoal: '', release: 1, version: 0, updatedAt: null });
    const plan = rt.roadmap.updatePlan(projectId, { goal: 'Egyszerű ügyfélnyilvántartó.', expectedVersion: 0 }, 't');
    expect(plan).toEqual(expect.objectContaining({ goal: 'Egyszerű ügyfélnyilvántartó.', version: 1 }));
    expect(codeOf(() => rt.roadmap.updatePlan(projectId, { audience: 'Kis irodák', expectedVersion: 0 }, 't'))).toBe('version_conflict');
    expect(codeOf(() => rt.roadmap.updatePlan(projectId, { goal: 'x'.repeat(401), expectedVersion: 1 }, 't'))).toBe('validation_error');
  });

  it('appends one event per write', () => {
    rt.roadmap.updatePlan(projectId, { goal: 'Cél', expectedVersion: 0 }, 't');
    const item = rt.roadmap.createItem({ projectId, parentId: null, title: 'A' }, 't');
    rt.roadmap.updateItem(projectId, item.id, { committed: true, expectedVersion: 1 }, 't');
    expect(roadmapEvents()).toEqual(['roadmap.plan_changed', 'roadmap.item_created', 'roadmap.item_changed']);
  });

  it('orders items depth first', () => {
    const a = rt.roadmap.createItem({ projectId, parentId: null, title: 'A' }, 't');
    const b = rt.roadmap.createItem({ projectId, parentId: null, title: 'B' }, 't');
    rt.roadmap.createItem({ projectId, parentId: b.id, title: 'B1' }, 't');
    rt.roadmap.createItem({ projectId, parentId: a.id, title: 'A1' }, 't');
    rt.roadmap.createItem({ projectId, parentId: a.id, title: 'A0', position: 0 }, 't');
    expect(rt.roadmap.items(projectId).map((i) => i.title)).toEqual(['A', 'A0', 'A1', 'B', 'B1']);
  });
});

describe('roadmap notes, ideas, move and archive', () => {
  const add = (title: string, parentId: string | null = null, extra: { committed?: boolean; description?: string } = {}) =>
    rt.roadmap.createItem({ projectId, parentId, title, ...extra }, 't');

  it('moves a part with its notes, keeping its id', () => {
    const clients = add('Ügyfelek', null, { committed: true });
    const sheet = add('Ügyféladatlap', clients.id);
    const list = add('Ügyféllista', clients.id);
    const notesPart = add('Jegyzetek', sheet.id);
    const other = add('Előzmények', sheet.id);
    const note = rt.roadmap.addNote(projectId, notesPart.id, 'Rich text kellene', 'gabor');
    const moved = rt.roadmap.moveItem(projectId, notesPart.id, { parentId: list.id, position: 0, expectedVersion: 1 }, 'gabor');
    expect(moved).toEqual(expect.objectContaining({ id: notesPart.id, parentId: list.id, position: 0, version: 2 }));
    expect(rt.roadmap.notes(projectId).map((n) => [n.id, n.itemId])).toEqual([[note.id, notesPart.id]]);
    expect(rt.roadmap.item(projectId, other.id).position).toBe(0);
    const events = rt.db.prepare("SELECT payload FROM events WHERE type = 'roadmap.item_moved'").all() as Array<{ payload: string }>;
    expect(JSON.parse(events[0]!.payload)).toEqual(expect.objectContaining({ itemId: notesPart.id, from: { parentId: sheet.id, position: 0 }, to: { parentId: list.id, position: 0 } }));
  });

  it('refuses a move under itself or its descendant, or deeper than four levels', () => {
    const a = add('A');
    const b = add('B', a.id);
    const c = add('C', b.id);
    const deep1 = add('D1');
    const deep2 = add('D2', deep1.id);
    const deep3 = add('D3', deep2.id);
    expect(codeOf(() => rt.roadmap.moveItem(projectId, a.id, { parentId: a.id, position: 0, expectedVersion: 1 }, 't'))).toBe('validation_error');
    expect(codeOf(() => rt.roadmap.moveItem(projectId, a.id, { parentId: c.id, position: 0, expectedVersion: 1 }, 't'))).toBe('validation_error');
    // B has a child, so under D3 (level 3) it would reach level 5.
    expect(codeOf(() => rt.roadmap.moveItem(projectId, b.id, { parentId: deep3.id, position: 0, expectedVersion: 1 }, 't'))).toBe('validation_error');
    expect(rt.roadmap.moveItem(projectId, c.id, { parentId: deep3.id, position: 0, expectedVersion: 1 }, 't').parentId).toBe(deep3.id);
  });

  it('archives a subtree and restores exactly that group', () => {
    const parent = add('Teendők', null, { committed: true });
    add('Feladatlista', parent.id);
    add('Naptár', parent.id);
    const sibling = add('Riportok');
    expect(rt.roadmap.archiveItem(projectId, parent.id, { expectedVersion: 1 }, 't').archived).toHaveLength(3);
    rt.roadmap.archiveItem(projectId, sibling.id, { expectedVersion: 1 }, 't');
    expect(rt.roadmap.items(projectId)).toEqual([]);
    expect(rt.roadmap.archivedParts(projectId).map((p) => [p.title, p.count]).sort()).toEqual([['Riportok', 1], ['Teendők', 3]]);
    expect(rt.roadmap.restoreItem(projectId, parent.id, 't').restored).toHaveLength(3);
    expect(rt.roadmap.items(projectId).map((i) => i.title)).toEqual(['Teendők', 'Feladatlista', 'Naptár']);
    expect(rt.roadmap.archivedParts(projectId).map((p) => [p.title, p.count])).toEqual([['Riportok', 1]]);
  });

  it('restores a part whose parent is archived at the top', () => {
    const parent = add('Teendők');
    const child = add('Naptár', parent.id);
    rt.roadmap.archiveItem(projectId, child.id, { expectedVersion: 1 }, 't');
    rt.roadmap.archiveItem(projectId, parent.id, { expectedVersion: 1 }, 't');
    rt.roadmap.restoreItem(projectId, child.id, 't');
    expect(rt.roadmap.items(projectId).map((i) => [i.title, i.parentId])).toEqual([['Naptár', null]]);
  });

  it('keeps an idea as a note on its parent', () => {
    const parent = add('Ügyfelek', null, { committed: true });
    const idea = add('Excel import', parent.id, { description: 'From CSV too' });
    const note = rt.roadmap.keepAsNote(projectId, idea.id, { expectedVersion: 1 }, 't');
    expect(note).toEqual(expect.objectContaining({ itemId: parent.id, text: 'Excel import\n\nFrom CSV too' }));
    expect(rt.roadmap.items(projectId).map((i) => i.title)).toEqual(['Ügyfelek']);
    expect(rt.roadmap.archivedParts(projectId)).toEqual([]);
    const committed = add('Naptár', parent.id, { committed: true });
    expect(codeOf(() => rt.roadmap.keepAsNote(projectId, committed.id, { expectedVersion: 1 }, 't'))).toBe('validation_error');
  });

  it('restoring a parent never brings back a part that became a note in the same millisecond', () => {
    const parent = add('Ügyfelek', null, { committed: true });
    const idea = add('Excel import', parent.id);
    rt.roadmap.keepAsNote(projectId, idea.id, { expectedVersion: 1 }, 't');
    rt.roadmap.archiveItem(projectId, parent.id, { expectedVersion: 1 }, 't');
    // The two archives in one millisecond, as a fast machine makes them.
    rt.db.prepare('UPDATE roadmap_items SET archived_at = (SELECT archived_at FROM roadmap_items WHERE id = ?) WHERE id = ?').run(parent.id, idea.id);
    expect(rt.roadmap.archivedParts(projectId)).toEqual([expect.objectContaining({ id: parent.id, count: 1 })]);
    expect(rt.roadmap.restoreItem(projectId, parent.id, 't').restored).toEqual([parent.id]);
    expect(rt.roadmap.items(projectId).map((i) => i.title)).toEqual(['Ügyfelek']);
  });

  it('edits and archives notes with a version check', () => {
    const part = add('Ügyfelek');
    const note = rt.roadmap.addNote(projectId, part.id, '  Első gondolat  ', 't');
    expect(note.text).toBe('Első gondolat');
    expect(codeOf(() => rt.roadmap.addNote(projectId, part.id, '   ', 't'))).toBe('validation_error');
    expect(codeOf(() => rt.roadmap.updateNote(projectId, note.id, { text: 'Más', expectedVersion: 5 }, 't'))).toBe('version_conflict');
    expect(rt.roadmap.updateNote(projectId, note.id, { text: 'Más', expectedVersion: 1 }, 't').version).toBe(2);
    rt.roadmap.archiveNote(projectId, note.id, 't');
    expect(rt.roadmap.notes(projectId)).toEqual([]);
  });

  it('proposes ideas, accepts one as an uncommitted item, dismisses another', () => {
    const parent = add('Ügyfelek', null, { committed: true });
    const [first, second] = rt.roadmap.proposeIdeas(projectId, [
      { title: 'Excel import', anchorItemId: parent.id, reason: 'Kérted a beszélgetésben' },
      { title: 'Sötét mód', anchorItemId: null },
    ], { chatMessageId: null, actor: 'Leo' });
    expect(rt.roadmap.proposals(projectId).map((p) => p.title)).toEqual(['Excel import', 'Sötét mód']);
    const item = rt.roadmap.acceptIdea(projectId, first!.id, 'gabor');
    expect(item).toEqual(expect.objectContaining({ title: 'Excel import', parentId: parent.id, committed: false, origin: 'agent' }));
    expect(codeOf(() => rt.roadmap.acceptIdea(projectId, first!.id, 'gabor'))).toBe('conflict');
    rt.roadmap.dismissIdea(projectId, second!.id, 'gabor');
    expect(rt.roadmap.proposals(projectId)).toEqual([]);
  });

  it('anchors an idea with a foreign parent at the top', async () => {
    const other = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 't')).id;
    const foreign = rt.roadmap.createItem({ projectId: other, parentId: null, title: 'Foreign' }, 't');
    const [idea] = rt.roadmap.proposeIdeas(projectId, [{ title: 'Ötlet', anchorItemId: foreign.id }], { chatMessageId: null, actor: 'Leo' });
    expect(idea!.anchorItemId).toBeNull();
    expect(rt.roadmap.acceptIdea(projectId, idea!.id, 't').parentId).toBeNull();
  });

  it('a plan conflict says what the plan holds now', () => {
    rt.roadmap.updatePlan(projectId, { goal: 'Cél', expectedVersion: 0 }, 'g');
    rt.roadmap.createItem({ projectId, parentId: null, title: 'A' }, 'g');
    try {
      rt.roadmap.updatePlan(projectId, { goal: 'Új cél', expectedVersion: 1 }, 'g');
      expect.unreachable();
    } catch (error) {
      expect((error as DomainError).code).toBe('version_conflict');
      expect((error as DomainError).details).toEqual({ currentVersion: 2, current: { goal: 'Cél', audience: '', releaseGoal: '' } });
    }
  });
});
