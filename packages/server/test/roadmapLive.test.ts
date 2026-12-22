/**
 * What a Roadmap row says about the work on it (Roadmap design §5.2, §9, C17, C28): who is working on
 * it, what waits for the person (the person comes first), done work that is not merged, and an open bug
 * that takes the proof back.
 */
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

/** A work item linked to `itemId` in `state` (set as the board would have it). */
function work(itemId: string, state: string, over: { type?: 'task' | 'bug'; lead?: string } = {}): string {
  const item = rt.workItems.create({ projectId, type: over.type ?? 'task', title: `Work ${state}`, ...(over.lead ? { preferredLeadAgentId: over.lead } : {}) }, 't');
  rt.db.prepare('UPDATE work_items SET state = ? WHERE id = ?').run(state, item.id);
  rt.roadmap.link(projectId, itemId, item.id, 't');
  return item.id;
}

describe('live states', () => {
  it('running work says who works on it, up to the group', () => {
    const leo = rt.agents.create({ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, 't');
    const group = rt.roadmap.createItem({ projectId, parentId: null, title: 'Ügyfelek', committed: true, kind: 'group' }, 't');
    const page = rt.roadmap.createItem({ projectId, parentId: group.id, title: 'Adatlap', committed: true }, 't');
    work(page.id, 'running', { lead: leo.id });
    const live = roadmapSnapshot(rt, projectId).live;
    expect(live[page.id]).toEqual({ working: 'Leo', waiting: null, workTitle: 'Work running' });
    expect(live[group.id]!.working).toBe('Leo');
  });

  it('the person comes first: blocked work on a part makes it wait, even while other work runs', () => {
    const page = rt.roadmap.createItem({ projectId, parentId: null, title: 'Adatlap', committed: true }, 't');
    work(page.id, 'running');
    work(page.id, 'blocked');
    expect(roadmapSnapshot(rt, projectId).live[page.id]).toEqual(expect.objectContaining({ waiting: 'blocked', workTitle: 'Work blocked' }));
  });

  it('done work in a worktree that was never merged waits for the person (C28)', () => {
    const page = rt.roadmap.createItem({ projectId, parentId: null, title: 'Adatlap', committed: true }, 't');
    const id = work(page.id, 'done');
    rt.db.prepare("INSERT INTO worktrees (id, project_id, work_item_id, path, branch, base_ref, base_sha, status, created_at, updated_at) VALUES ('wt1', ?, ?, '/tmp/wt1', 'cai/x', 'main', 'abc', 'active', '', '')").run(projectId, id);
    expect(roadmapSnapshot(rt, projectId).live[page.id]!.waiting).toBe('unmerged');
    rt.db.prepare("INSERT INTO integrations (id, project_id, work_item_id, state, target_branch, base_sha, branch_sha, merge_sha, details, created_at) VALUES ('in1', ?, ?, 'completed', 'main', 'a', 'b', 'c', '{}', '')").run(projectId, id);
    // Merged: nothing waits, and nothing runs, so the row says nothing of the work.
    expect(roadmapSnapshot(rt, projectId).live[page.id]).toBeUndefined();
  });

  it('a Hub task waiting for the person makes the part wait', () => {
    const page = rt.roadmap.createItem({ projectId, parentId: null, title: 'Adatlap', committed: true }, 't');
    const id = work(page.id, 'ready');
    rt.db.prepare("INSERT INTO chat_conversations (id, project_id, title, created_by, created_at, updated_at) VALUES ('c1', ?, 'x', 't', '', '')").run(projectId);
    rt.db.prepare("INSERT INTO chat_tasks (id, conversation_id, project_id, title, summary, consult, autonomy, status, settings, work_item_ids, created_at, updated_at) VALUES ('t1', 'c1', ?, 'x', '', '[]', 'auto', 'awaiting_start', '{}', ?, '', '')").run(projectId, JSON.stringify([id]));
    expect(roadmapSnapshot(rt, projectId).live[page.id]!.waiting).toBe('hub');
  });

  it('an open bug takes the proof back; once it is done, proof from before it needs a new pass (C17)', async () => {
    const page = rt.roadmap.createItem({ projectId, parentId: null, title: 'Adatlap', committed: true }, 't');
    const c = rt.roadmap.addCriterion(projectId, page.id, 'A jegyzet megmarad', 't');
    rt.roadmapEvidence.confirm(projectId, page.id, rt.roadmap.plan(projectId).version, 'gabor');
    const bug = work(page.id, 'ready', { type: 'bug' });
    const snap = roadmapSnapshot(rt, projectId);
    expect(snap.progress.criteria[c.id]!.state).toBe('bug');
    expect(snap.progress.items[page.id]!.percent).toBe(0);
    expect(snap.progress.lost).toEqual([{ reason: 'bug', count: 1 }]);
    rt.db.prepare("UPDATE work_items SET state = 'done' WHERE id = ?").run(bug);
    expect(roadmapSnapshot(rt, projectId).progress.criteria[c.id]!.state).toBe('open');
    await new Promise((r) => setTimeout(r, 5));
    rt.roadmapEvidence.confirm(projectId, page.id, rt.roadmap.plan(projectId).version, 'gabor');
    expect(roadmapSnapshot(rt, projectId).progress.criteria[c.id]!.state).toBe('confirmed');
  });
});

describe('the work item side', () => {
  it("a work item's Roadmap parts, as paths", () => {
    const group = rt.roadmap.createItem({ projectId, parentId: null, title: 'Ügyfelek', committed: true, kind: 'group' }, 't');
    const page = rt.roadmap.createItem({ projectId, parentId: group.id, title: 'Adatlap', committed: true }, 't');
    const id = work(page.id, 'ready');
    expect(rt.roadmap.partsOfWorkItem(id)).toEqual([{ itemId: page.id, path: ['Ügyfelek', 'Adatlap'] }]);
  });
});
