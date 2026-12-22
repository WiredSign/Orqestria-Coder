import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RoadmapClassificationService, roadmapClassificationSchema } from '../src/roadmap/classification.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRoadmapRuntime as makeRuntime, scratchDir } from './helpers.ts';

let rt: Runtime;
let dir: string;
let projectId: string;
let classification: RoadmapClassificationService;
beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  projectId = (await rt.projects.register({ repoPath: await makeRepo(dir) }, 'person')).id;
  classification = new RoadmapClassificationService(rt.db, rt.events, rt.roadmap);
});
afterEach(() => { rt?.close(); cleanup(dir); });
const work = (title = 'Add notes') => rt.workItems.create({ projectId, type: 'task', title }, 'person');
const part = (title = 'Notes') => rt.roadmap.createItem({ projectId, parentId: null, title, committed: true }, 'person');

describe('Roadmap task classification', () => {
  it('does not let an unclassified task pass the execution gate', () => {
    const task = work();
    expect(classification.decision(task.id)).toBeNull();
    expect(() => classification.requireClassified(task.id)).toThrow();
  });

  it('rejects one foreign or archived ID atomically instead of silently keeping a partial mapping', async () => {
    const task = work();
    const own = part();
    const other = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 'person')).id;
    const foreign = rt.roadmap.createItem({ projectId: other, parentId: null, title: 'Foreign' }, 'person');
    expect(() => classification.classifyWorkItem(task.id, { kind: 'existing', itemIds: [own.id, foreign.id] }, 'agent')).toThrow();
    expect(rt.roadmap.links(projectId)).toEqual([]);
    expect(classification.decision(task.id)).toBeNull();
    rt.roadmap.archiveItem(projectId, own.id, { expectedVersion: own.version }, 'person');
    expect(() => classification.classifyWorkItem(task.id, { kind: 'existing', itemIds: [own.id] }, 'agent')).toThrow();
  });

  it('creates a new capability with testable criteria once and inherits its mapping to children', () => {
    const parent = work();
    const decision = { kind: 'new' as const, title: 'Notes', description: 'Save client notes', parentId: null, acceptance: ['A saved note survives reload'] };
    const saved = classification.classifyWorkItem(parent.id, decision, 'agent');
    const again = classification.classifyWorkItem(parent.id, decision, 'agent');
    expect(again.itemIds).toEqual(saved.itemIds);
    expect(rt.roadmap.items(projectId).map((p) => [p.title, p.committed])).toEqual([['Notes', true]]);
    expect(rt.roadmap.criteria(projectId).map((c) => c.text)).toEqual(['A saved note survives reload']);
    const child = rt.workItems.create({ projectId, parentId: parent.id, type: 'subtask', title: 'Save endpoint' }, 'agent');
    classification.inherit(child.id, parent.id, 'agent');
    expect(classification.requireClassified(child.id).itemIds).toEqual(saved.itemIds);
    expect(rt.roadmap.links(projectId).map((l) => l.workItemId).sort()).toEqual([parent.id, child.id].sort());
  });

  it('requires a concrete non-product reason and keeps it durable', () => {
    expect(roadmapClassificationSchema.safeParse({ kind: 'not_product', reason: ' ' }).success).toBe(false);
    const task = work('Rotate CI fixture');
    classification.classifyWorkItem(task.id, { kind: 'not_product', reason: 'Only test infrastructure changes; no product behaviour.' }, 'agent');
    const restarted = new RoadmapClassificationService(rt.db, rt.events, rt.roadmap);
    expect(restarted.requireClassified(task.id)).toMatchObject({ decision: { kind: 'not_product', reason: 'Only test infrastructure changes; no product behaviour.' }, itemIds: [] });
  });

  it('invalidates a mapping whose part was archived and refuses cross-project inheritance', async () => {
    const parent = work();
    const node = part();
    classification.classifyWorkItem(parent.id, { kind: 'existing', itemIds: [node.id] }, 'agent');
    rt.roadmap.archiveItem(projectId, node.id, { expectedVersion: node.version }, 'person');
    expect(() => classification.requireClassified(parent.id)).toThrow();
    const other = (await rt.projects.register({ repoPath: await makeRepo(dir, 'other') }, 'person')).id;
    const foreign = rt.workItems.create({ projectId: other, type: 'task', title: 'Other' }, 'person');
    expect(() => classification.inherit(foreign.id, parent.id, 'agent')).toThrow();
  });

  it('rolls new classification and its capability back together when its link cannot be persisted', () => {
    const task = work();
    rt.db.exec("CREATE TRIGGER reject_classification_link BEFORE INSERT ON roadmap_links BEGIN SELECT RAISE(ABORT, 'cannot link'); END");
    expect(() => classification.classifyWorkItem(task.id, { kind: 'new', title: 'Notes', description: 'Save notes', parentId: null, acceptance: ['Notes persist'] }, 'agent')).toThrow('cannot link');
    expect(rt.roadmap.items(projectId)).toEqual([]);
    expect(classification.decision(task.id)).toBeNull();
  });
  it('requires a fresh classification when the task scope changes, but not for state transitions', () => {
    const task = work();
    const node = part();
    const choice = { kind: 'existing' as const, itemIds: [node.id] };
    classification.classifyWorkItem(task.id, choice, 'agent');
    rt.workItems.transition(task.id, 'ready', { actor: 'person' });
    expect(classification.requireClassified(task.id).itemIds).toEqual([node.id]);
    rt.workItems.update(task.id, { title: 'Remove notes instead' }, 'person');
    expect(() => classification.requireClassified(task.id)).toThrow();
    classification.classifyWorkItem(task.id, choice, 'agent');
    expect(classification.requireClassified(task.id).itemIds).toEqual([node.id]);
  });

  it('does not exempt a product child merely because its parent is a non-product investigation', () => {
    const parent = work('Investigate storage options');
    classification.classifyWorkItem(parent.id, { kind: 'not_product', reason: 'Read-only architecture investigation.' }, 'agent');
    const child = rt.workItems.create({ projectId, parentId: parent.id, type: 'subtask', title: 'Implement saved notes', acceptance: ['Notes persist'] }, 'agent');
    expect(classification.decision(child.id)).toBeNull();
    expect(classification.inherit(child.id, parent.id, 'agent')).toBeNull();
    expect(() => classification.requireClassified(child.id)).toThrow();
  });

});
