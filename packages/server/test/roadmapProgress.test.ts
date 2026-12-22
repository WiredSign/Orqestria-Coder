import { describe, expect, it } from 'vitest';
import { computeProgress, projectCompletion } from '../src/roadmap/progress.ts';
import type { RoadmapCheck, RoadmapCriterion, RoadmapItem, RoadmapLink, RoadmapVerification } from '../src/roadmap/types.ts';

const NOW = Date.parse('2026-10-25T12:00:00.000Z');
let n = 0;
const item = (title: string, parentId: string | null, over: Partial<RoadmapItem> = {}): RoadmapItem => ({
  id: `i${(n += 1)}`, projectId: 'p', parentId, position: 0, title, description: '', kind: 'page', route: null, committed: true,
  origin: 'person', sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null, ...over,
});
const criterion = (itemId: string, over: Partial<RoadmapCriterion> = {}): RoadmapCriterion => ({
  id: `c${(n += 1)}`, projectId: 'p', itemId, position: 0, text: 'x', weight: 1, weightReason: '', version: 1,
  createdAt: '2026-10-20T00:00:00.000Z', updatedAt: '2026-10-20T00:00:00.000Z', ...over,
});
const verification = (c: RoadmapCriterion, over: Partial<RoadmapVerification> = {}): RoadmapVerification => ({
  id: `v${(n += 1)}`, projectId: 'p', criterionId: c.id, criterionVersion: c.version, checkId: 'k', kind: 'browser', result: 'passed', stage: 'default',
  evidence: { log: [], pictures: [], failedStep: null, reason: null, commit: null, workItemId: null }, by: 'runtime', createdAt: `2026-10-24T00:00:${String(n % 60).padStart(2, '0')}.000Z`, ...over,
});
const check = (c: RoadmapCriterion, id: string, over: Partial<RoadmapCheck> = {}): RoadmapCheck => ({
  id, projectId: c.projectId, criterionId: c.id, criterionVersion: c.version,
  definition: { criterionId: c.id, kind: 'command', argv: ['compiler', id] }, writtenBy: 'author', workItemId: null,
  scope: 'default', sourceRunId: null, sourceCommit: null, createdAt: '', ...over,
});
const progress = (items: RoadmapItem[], criteria: RoadmapCriterion[], verifications: RoadmapVerification[] = [], links: RoadmapLink[] = [],
  checks = criteria.flatMap(c => [...new Set(verifications.filter(v => v.criterionId === c.id && v.checkId).map(v => v.checkId!))].map(id => check(c, id)))) =>
  computeProgress({ items, criteria, verifications, links, checks, now: NOW });

describe('progress', () => {
  it('does not present completed preparation work as a finished project before its outcomes have been assessed', () => {
    const empty = { items: () => [], criteria: () => [], links: () => [] };
    expect(projectCompletion(empty, undefined, 'p', { doneCount: 1, totalCount: 1 }))
      .toEqual({ doneCount: 1, totalCount: 1, progressPercent: null });
    expect(projectCompletion({ ...empty, items: () => [item('Proposed inventory report', null, { committed: false })] }, undefined, 'p', { doneCount: 3, totalCount: 3 }).progressPercent).toBeNull();
  });

  it('requires the complete current check batch and cannot hide a failed compiler behind a later pass', () => {
    const part = item('Compiler targets', null);
    const c = criterion(part.id);
    const checks = [check(c, 'native'), check(c, 'wasm')];
    const failed = verification(c, { checkId: 'native', result: 'failed', createdAt: '2026-10-25T10:00:00Z' });
    const passed = verification(c, { checkId: 'wasm', createdAt: '2026-10-25T10:00:01Z' });
    expect(progress([part], [c], [failed, passed], [], checks).criteria[c.id]!.state).toBe('failed');
    expect(progress([part], [c], [passed], [], checks).total.percent).toBe(0);
    const repaired = verification(c, { checkId: 'native', createdAt: '2026-10-25T10:00:02Z' });
    expect(progress([part], [c], [failed, passed, repaired], [], checks).criteria[c.id]!.state).toBe('verified');
  });

  it('never combines proof from different commits, versions or superseded check generations', () => {
    const part = item('Compiler targets', null);
    const c = criterion(part.id);
    const checks = [check(c, 'native'), check(c, 'wasm')];
    const first = verification(c, { checkId: 'native', evidence: { ...verification(c).evidence, commit: 'before' } });
    const second = verification(c, { checkId: 'wasm', evidence: { ...first.evidence, commit: 'after' } });
    expect(progress([part], [c], [first, second], [], checks).total.percent).toBe(0);
    expect(progress([part], [c], [first, { ...second, evidence: first.evidence, criterionVersion: c.version - 1 }], [], checks).total.percent).toBe(0);
    expect(progress([part], [c], [first, { ...second, evidence: first.evidence }], [], [check(c, 'replacement')]).total.percent).toBe(0);
    expect(progress([part], [c], [first, { ...second, evidence: first.evidence }], [], []).total.percent).toBe(0);
  });

  it('waits for merge only when one task has passed its whole current batch', () => {
    const part = item('Browser journeys', null);
    const c = criterion(part.id);
    const checks = [check(c, 'create', { scope: 'branch', workItemId: 'task' }), check(c, 'reopen', { scope: 'branch', workItemId: 'task' })];
    const first = verification(c, { checkId: 'create', stage: 'branch', evidence: { ...verification(c).evidence, workItemId: 'task' } });
    const second = verification(c, { checkId: 'reopen', stage: 'branch', evidence: first.evidence });
    expect(progress([part], [c], [first], [], checks).criteria[c.id]!.state).toBe('open');
    expect(progress([part], [c], [first, { ...second, result: 'failed' }], [], checks).criteria[c.id]!.state).toBe('open');
    expect(progress([part], [c], [first, second], [], checks).criteria[c.id]!.state).toBe('waiting_merge');
  });

  it('keeps a new task batch separate from that task’s previously promoted checks', () => {
    const part = item('Browser journeys', null);
    const c = criterion(part.id);
    const checks = [
      check(c, 'old-default', { workItemId: 'task', sourceRunId: 'old-run' }),
      check(c, 'new-branch', { scope: 'branch', workItemId: 'task', sourceRunId: 'new-run' }),
    ];
    const fresh = verification(c, { checkId: 'new-branch', stage: 'branch', evidence: { ...verification(c).evidence, workItemId: 'task' } });
    expect(progress([part], [c], [fresh], [], checks).criteria[c.id]!.state).toBe('waiting_merge');
  });

  it('R08: 3 of 5 proven is 60%, and a sixth criterion makes it 50%', () => {
    const page = item('Ügyféladatlap', null);
    const cs = [1, 2, 3, 4, 5].map(() => criterion(page.id));
    const vs = cs.slice(0, 3).map((c) => verification(c));
    expect(progress([page], cs, vs).items[page.id]).toEqual({ percent: 60, verified: 3, count: 5, chip: 'planned' });
    expect(progress([page], [...cs, criterion(page.id)], vs).total).toEqual(expect.objectContaining({ percent: 50, verified: 3, count: 6 }));
  });

  it('R09: a criterion counts once however many work items link the part; a group sums weights, never averages', () => {
    const group = item('Ügyfelek', null, { kind: 'group' });
    const a = item('Adatlap', group.id);
    const b = item('Lista', group.id);
    const ca = criterion(a.id);
    const cb1 = criterion(b.id);
    const cb2 = criterion(b.id, { weight: 2, weightReason: 'fontos' });
    const links: RoadmapLink[] = ['w1', 'w2', 'w3'].map((w) => ({ itemId: a.id, workItemId: w, title: w, state: 'done', type: 'task', createdAt: '' }));
    const p = progress([group, a, b], [ca, cb1, cb2], [verification(ca), verification(cb1)], links);
    expect(p.items[a.id]).toEqual(expect.objectContaining({ percent: 100, verified: 1, count: 1, chip: 'verified' }));
    // (1 + 1) of (1 + 1 + 2) by weight, not the average of 100% and 33%.
    expect(p.items[group.id]).toEqual(expect.objectContaining({ percent: 50, verified: 2, count: 3 }));
  });

  it('R10: done linked work without a verification gives 0% and waits for a check', () => {
    const page = item('Adatlap', null);
    const c = criterion(page.id);
    const p = progress([page], [c], [], [{ itemId: page.id, workItemId: 'w1', title: 'w', state: 'done', type: 'task', createdAt: '' }]);
    expect(p.items[page.id]).toEqual({ percent: 0, verified: 0, count: 1, chip: 'awaiting' });
  });

  it('R11: an unassessed committed page keeps the project under 100% and is listed', () => {
    const done = item('Kész', null);
    const bare = item('Felméretlen', null);
    const c = criterion(done.id);
    const p = progress([done, bare], [c], [verification(c)]);
    expect(p.items[bare.id]!.chip).toBe('unassessed');
    expect(p.total).toEqual({ percent: 99, verified: 1, count: 1, unassessed: [bare.id] });
  });

  it('R12: an edited criterion stops counting and says why; a newer failed run makes it failed', () => {
    const page = item('Adatlap', null);
    const before = criterion(page.id, { version: 1 });
    const passed = verification(before);
    const edited = { ...before, version: 2, updatedAt: '2026-10-24T10:00:00.000Z' };
    const p = progress([page], [edited], [passed]);
    expect(p.criteria[edited.id]!.state).toBe('changed');
    expect(p.items[page.id]!.percent).toBe(0);
    expect(p.lost).toEqual([{ reason: 'changed', count: 1 }]);

    const failed = verification(before, { result: 'failed', createdAt: '2026-10-25T00:00:00.000Z', evidence: { log: [], pictures: [], failedStep: 2, reason: 'Text "Mentve" not found', commit: null, workItemId: null } });
    const q = progress([page], [before], [passed, failed]);
    expect(q.criteria[before.id]).toEqual(expect.objectContaining({ state: 'failed' }));
    expect(q.lost).toEqual([{ reason: 'failed', count: 1 }]);
  });

  it('a pass in a task waits for the merge and counts nothing yet', () => {
    const page = item('Adatlap', null);
    const c = criterion(page.id);
    const p = progress([page], [c], [verification(c, { stage: 'branch' })]);
    expect(p.criteria[c.id]!.state).toBe('waiting_merge');
    expect(p.items[page.id]).toEqual({ percent: 0, verified: 0, count: 1, chip: 'awaiting' });
  });

  it("the person's confirmation counts at once and shows as ✓✓; mixed proof is ✓", () => {
    const page = item('Adatlap', null);
    const c1 = criterion(page.id);
    const c2 = criterion(page.id);
    const both = progress([page], [c1, c2], [verification(c1, { kind: 'person', checkId: null, by: 'gabor' }), verification(c2, { kind: 'person', checkId: null, by: 'gabor' })]);
    expect(both.items[page.id]!.chip).toBe('confirmed');
    expect(both.criteria[c1.id]).toEqual(expect.objectContaining({ state: 'confirmed', by: 'gabor' }));
    const mixed = progress([page], [c1, c2], [verification(c1, { kind: 'person', checkId: null }), verification(c2)]);
    expect(mixed.items[page.id]!.chip).toBe('verified');
  });

  it('ideas never count; rounding is down; nothing measurable gives no percentage', () => {
    const page = item('Adatlap', null);
    const idea = item('Ötlet', null, { committed: false });
    const cs = [criterion(page.id), criterion(page.id), criterion(page.id)];
    const ideaCriterion = criterion(idea.id);
    const p = progress([page, idea], [...cs, ideaCriterion], [verification(cs[0]!), verification(cs[1]!), verification(ideaCriterion)]);
    expect(p.items[page.id]!.percent).toBe(66);
    expect(p.items[idea.id]).toEqual({ percent: null, verified: 0, count: 0, chip: 'idea' });
    expect(p.total.count).toBe(3);
    expect(progress([], []).total).toEqual({ percent: null, verified: 0, count: 0, unassessed: [] });
  });

  it('a part found in the code waits for a check', () => {
    const page = item('Lista', null, { sources: [{ kind: 'code', path: 'src/list.ts' }] });
    expect(progress([page], [criterion(page.id)]).items[page.id]!.chip).toBe('awaiting');
  });

  it('an empty committed main group blocks complete project proof', () => {
    const done = item('Customers', null, { kind: 'group' });
    const bare = item('Billing', null, { kind: 'group' });
    const c = criterion(done.id);
    const p = progress([done, bare], [c], [verification(c)]);
    expect(p.total).toEqual({ percent: 99, verified: 1, count: 1, unassessed: [bare.id] });
    expect(p.items[bare.id]!.chip).toBe('unassessed');
  });

  it.each(['group', 'page'] as const)('an unassessed %s descendant prevents its parent from claiming complete proof', (kind) => {
    const parent = item('Customers', null, { kind: 'group' });
    const child = item('Details', parent.id, { kind });
    const c = criterion(parent.id);
    const p = progress([parent, child], [c], [verification(c, { kind: 'person' })]);
    expect(p.items[parent.id]).toEqual({ percent: 99, verified: 1, count: 1, chip: 'planned' });
    expect(p.total.unassessed).toEqual([child.id]);
  });

  it('committed descendants of an idea stay outside release progress and ancestor totals', () => {
    const main = item('Customers', null, { kind: 'group' });
    const idea = item('Future export', main.id, { committed: false });
    const child = item('Export CSV', idea.id);
    const bare = item('Export PDF', idea.id, { kind: 'group' });
    const c = criterion(main.id);
    const extra = criterion(child.id);
    const p = progress([main, idea, child, bare], [c, extra], [verification(c)]);
    expect(p.total).toEqual({ percent: 100, verified: 1, count: 1, unassessed: [] });
    expect(p.items[main.id]).toEqual({ percent: 100, verified: 1, count: 1, chip: 'verified' });
    expect(p.items[child.id]).toEqual({ percent: null, verified: 0, count: 0, chip: 'idea' });
  });

  it('a later failure in the same millisecond replaces earlier proof', () => {
    const page = item('Customers', null);
    const c = criterion(page.id);
    const passed = verification(c, { createdAt: '2026-10-25T10:00:00.000Z' });
    const failed = verification(c, { result: 'failed', createdAt: passed.createdAt });
    const p = progress([page], [c], [passed, failed]);
    expect(p.criteria[c.id]!.state).toBe('failed');
    expect(p.items[page.id]!.percent).toBe(0);
    expect(p.lost).toEqual([{ reason: 'failed', count: 1 }]);
    expect(progress([page], [c], [failed, passed]).criteria[c.id]!.state).toBe('verified');
  });
});
