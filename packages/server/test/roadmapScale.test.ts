import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

describe('a 500-part plan', () => {
  it('loads its snapshot quickly', () => {
    const leaves: string[] = [];
    for (let a = 0; a < 50; a++) {
      const main = rt.roadmap.createItem({ projectId, parentId: null, title: `Fő rész ${a}`, committed: true, kind: 'group' }, 't');
      for (let b = 0; b < 3; b++) {
        const page = rt.roadmap.createItem({ projectId, parentId: main.id, title: `Oldal ${a}.${b}`, committed: true, kind: 'page' }, 't');
        for (let c = 0; c < 2; c++) leaves.push(rt.roadmap.createItem({ projectId, parentId: page.id, title: `Képesség ${a}.${b}.${c}`, committed: true }, 't').id);
      }
    }
    leaves.forEach((id, i) => {
      rt.roadmap.addCriterion(projectId, id, `Feltétel ${i}`, 't');
      if (i % 3 === 0) rt.roadmap.link(projectId, id, rt.workItems.create({ projectId, type: 'task', title: `Munka ${i}` }, 't').id, 't');
    });
    const started = performance.now();
    const snapshot = roadmapSnapshot(rt, projectId);
    const took = performance.now() - started;
    console.info(`500-part snapshot in ${took.toFixed(0)} ms`); // i18n-ignore: test output
    expect(snapshot.items).toHaveLength(500);
    expect(snapshot.criteria).toHaveLength(300);
    expect(snapshot.links).toHaveLength(100);
    expect(took).toBeLessThan(1000);
  }, 120_000);
});
