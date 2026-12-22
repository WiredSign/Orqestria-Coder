import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DomainError } from '../src/errors.ts';
import type { Preview } from '../src/preview.ts';
import { roadmapSnapshot } from '../src/roadmap/snapshot.ts';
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

const part = (title = 'Ügyféladatlap') => rt.roadmap.createItem({ projectId, parentId: null, title, committed: true }, 't');

describe('criteria', () => {
  it('adds, edits with a version check and archives criteria', () => {
    const item = part();
    const c = rt.roadmap.addCriterion(projectId, item.id, '  Az elérhetőségek menthetők  ', 'gabor');
    expect(c).toEqual(expect.objectContaining({ itemId: item.id, text: 'Az elérhetőségek menthetők', weight: 1, weightReason: '', position: 0, version: 1 }));
    rt.roadmap.addCriterion(projectId, item.id, 'A jegyzet újratöltés után megmarad', 'gabor');
    expect(rt.roadmap.criteria(projectId).map((x) => [x.text, x.position])).toEqual([['Az elérhetőségek menthetők', 0], ['A jegyzet újratöltés után megmarad', 1]]);
    expect(codeOf(() => rt.roadmap.updateCriterion(projectId, c.id, { text: 'Más', expectedVersion: 7 }, 't'))).toBe('version_conflict');
    expect(rt.roadmap.updateCriterion(projectId, c.id, { text: 'Az elérhetőségek menthetők és szerkeszthetők', expectedVersion: 1 }, 't').version).toBe(2);
    rt.roadmap.archiveCriterion(projectId, c.id, 't');
    expect(rt.roadmap.criteria(projectId).map((x) => x.text)).toEqual(['A jegyzet újratöltés után megmarad']);
    const types = (rt.db.prepare("SELECT type FROM events WHERE type LIKE 'roadmap.criterion%' ORDER BY id").all() as Array<{ type: string }>).map((e) => e.type);
    expect(types).toEqual(['roadmap.criterion_created', 'roadmap.criterion_created', 'roadmap.criterion_changed', 'roadmap.criterion_archived']);
  });

  it('refuses a blank criterion and the 31st on one part', () => {
    const item = part();
    expect(codeOf(() => rt.roadmap.addCriterion(projectId, item.id, '   ', 't'))).toBe('validation_error');
    for (let i = 0; i < 30; i++) rt.roadmap.addCriterion(projectId, item.id, `Feltétel ${i}`, 't');
    expect(codeOf(() => rt.roadmap.addCriterion(projectId, item.id, 'Egy túl sok', 't'))).toBe('validation_error');
  });

  it("hides another project's criteria", async () => {
    const other = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 't')).id;
    const foreign = rt.roadmap.createItem({ projectId: other, parentId: null, title: 'Idegen' }, 't');
    const c = rt.roadmap.addCriterion(other, foreign.id, 'Idegen feltétel', 't');
    expect(codeOf(() => rt.roadmap.updateCriterion(projectId, c.id, { text: 'x', expectedVersion: 1 }, 't'))).toBe('not_found');
    expect(codeOf(() => rt.roadmap.addCriterion(projectId, foreign.id, 'x', 't'))).toBe('not_found');
  });

  it('criteria of an archived part are not listed', () => {
    const item = part();
    rt.roadmap.addCriterion(projectId, item.id, 'Feltétel', 't');
    rt.roadmap.archiveItem(projectId, item.id, { expectedVersion: 1 }, 't');
    expect(rt.roadmap.criteria(projectId)).toEqual([]);
  });
});

describe('links', () => {
  it('links a work item once and unlinks it', () => {
    const item = part();
    const work = rt.workItems.create({ projectId, type: 'task', title: 'Jegyzet mentése' }, 't');
    rt.roadmap.link(projectId, item.id, work.id, 't');
    rt.roadmap.link(projectId, item.id, work.id, 't');
    expect(rt.roadmap.links(projectId)).toEqual([expect.objectContaining({ itemId: item.id, workItemId: work.id, title: 'Jegyzet mentése', state: 'backlog', type: 'task' })]);
    rt.roadmap.unlink(projectId, item.id, work.id, 't');
    expect(rt.roadmap.links(projectId)).toEqual([]);
  });

  it("refuses another project's work item and links only this project's work items", async () => {
    const item = part();
    const other = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 't')).id;
    const foreign = rt.workItems.create({ projectId: other, type: 'task', title: 'Idegen' }, 't');
    expect(codeOf(() => rt.roadmap.link(projectId, item.id, foreign.id, 't'))).toBe('not_found');
    expect(roadmapSnapshot(rt, projectId).links).toEqual([]);
  });

  it('a deleted work item drops out of the links', () => {
    const item = part();
    const work = rt.workItems.create({ projectId, type: 'task', title: 'Törlésre' }, 't');
    rt.roadmap.link(projectId, item.id, work.id, 't');
    rt.workItems.remove(work.id, 't');
    expect(rt.roadmap.links(projectId)).toEqual([]);
  });
});

describe('snapshot', () => {
  it("carries criteria, links and thumbnails from the linked work's latest preview", () => {
    const item = part();
    rt.roadmap.addCriterion(projectId, item.id, 'Feltétel', 't');
    const work = rt.workItems.create({ projectId, type: 'task', title: 'Képes munka' }, 't');
    rt.roadmap.link(projectId, item.id, work.id, 't');
    const shot = (id: string, viewport: 'desktop' | 'mobile') => ({ attachment: { id }, position: 0, title: 't', path: '/', viewport, url: '', status: 200, error: null });
    vi.spyOn(rt.previews, 'list').mockImplementation((workItemId: string) => (workItemId === work.id
      ? [
        { id: 'new', runId: 'r', workItemId, report: '', createdAt: '2', shots: [shot('a1', 'desktop'), shot('a2', 'mobile'), shot('a3', 'desktop'), shot('a4', 'desktop'), shot('a5', 'desktop')] },
        { id: 'old', runId: 'r', workItemId, report: '', createdAt: '1', shots: [shot('old', 'desktop')] },
      ] as unknown as Preview[]
      : []));
    const snap = roadmapSnapshot(rt, projectId);
    expect(snap.criteria.map((c) => c.text)).toEqual(['Feltétel']);
    expect(snap.links.map((l) => l.workItemId)).toEqual([work.id]);
    expect(snap.thumbnails).toEqual({ [item.id]: ['a1', 'a3', 'a4'] });
  });
});
