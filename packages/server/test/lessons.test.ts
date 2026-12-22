/**
 * The lessons document of a brief's author (handoff lessons design, step 5): rules kept in provenance, applied
 * by the program within a cap, a person's edit merged by id and never overruled, and the rules reaching only
 * their author's own prompts, never another agent's through the Knowledge context.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { applyLessonOps, checkLessonOps, emptyLessons, lessonsBlock, lessonsKey, mergePersonEdit, readLessons, renderLessons, writeLessons, type LessonOp, type LessonsState } from '../src/learning/lessons.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const AT = '2026-11-06T10:00:00.000Z';
const signal = (id: string, kind: 'task_spec' | 'document' | 'finding' = 'task_spec', fromReviewer = false) => ({ id, kind, fromReviewer });
const add = (rule: string, evidence: string[], extra: Partial<Extract<LessonOp, { op: 'add' }>> = {}): LessonOp => ({ op: 'add', rule, evidence, ...extra });

function withRules(count: number, kind: 'task_spec' | 'document' = 'task_spec'): LessonsState {
  let state = emptyLessons('leo');
  const signals = Array.from({ length: count }, (_, i) => signal(`S${i}`, kind));
  ({ state } = applyLessonOps(state, signals.map((s, i) => add(`Say which rows rule ${i} covers`, [s.id])), signals, 'task-0', AT));
  return state;
}

describe('the lesson operations', () => {
  it('refuses an add past eight rules of one kind, while another kind still has room', () => {
    const full = withRules(8);
    expect(checkLessonOps(full, [add('Name the time zone of every date', ['F1'])], [signal('F1')])).toMatch(/at most 8/);
    expect(checkLessonOps(full, [add('Name the sources of every claim', ['F1'])], [signal('F1', 'document')])).toBeNull();
  });

  it('lets a merge or a drop make room, and a merge adds its evidence to the hits', () => {
    const full = withRules(8);
    const ops: LessonOp[] = [{ op: 'drop', id: 'L2', why: 'Covered by L1' }, add('Name the time zone of every date', ['F1'])];
    expect(checkLessonOps(full, ops, [signal('F1')])).toBeNull();
    const { state } = applyLessonOps(full, [{ op: 'merge', into: 'L1', evidence: ['A1', 'C1'] }], [signal('A1'), signal('C1')], 'task-1', AT);
    expect(state.rules.find((r) => r.id === 'L1')!.hits).toBe(3);
  });

  it('refuses to set aside a signal a reviewer raised with a checked quote', () => {
    const state = emptyLessons('leo');
    expect(checkLessonOps(state, [], [signal('F2', 'task_spec', true)])).toMatch(/F2 comes from a reviewer/);
    expect(checkLessonOps(state, [add('Say whether archiving deletes or moves rows', ['F2'])], [signal('F2', 'task_spec', true)])).toBeNull();
    expect(checkLessonOps(state, [], [signal('C1')])).toBeNull();
  });

  it('refuses an add whose evidence mixes kinds of brief, unknown evidence, and dropping a person’s rule', () => {
    let state = emptyLessons('leo');
    expect(checkLessonOps(state, [add('Name the deadline’s start', ['F1', 'D1'])], [signal('F1'), signal('D1', 'document')])).toMatch(/one rule per kind/);
    expect(checkLessonOps(state, [add('Name the deadline’s start', ['X9'])], [signal('F1')])).toMatch(/X9/);
    state = mergePersonEdit(state, '- Ask me before deleting anything', AT);
    expect(checkLessonOps(state, [{ op: 'drop', id: state.rules[0]!.id, why: '' }], [])).toMatch(/person wrote/);
  });

  it('never brings back a rule the person deleted, whatever its spacing or case', () => {
    let state = withRules(1);
    state = mergePersonEdit(state, '# Lessons\n', AT);
    expect(state.rules).toEqual([]);
    ({ state } = applyLessonOps(state, [add('say  which ROWS rule 0 covers', ['F1'])], [signal('F1')], 'task-2', AT));
    expect(state.rules).toEqual([]);
  });

  it('keeps one trend entry and one seen mark per task, done twice', () => {
    let state = emptyLessons('leo');
    for (let i = 0; i < 2; i++) ({ state } = applyLessonOps(state, [], [signal('C1'), signal('C2')], 'task-1', AT));
    expect(state.trend).toEqual([{ taskId: 'task-1', signals: 2 }]);
    expect(state.seen).toEqual(['C1', 'C2']);
  });
});

describe('a person’s edit', () => {
  const rendered = (state: LessonsState) => state.rules.map((r) => `- [${r.id}] ${r.text}`).join('\n');

  it('removes a deleted line, keeps a changed line as the person’s, and adds a new line of its section', () => {
    const state = withRules(3);
    const text = `## Task specifications\n- [L1] Say which rows and which years the archiving covers\n- [L3] ${state.rules[2]!.text}\n- Ask me before deleting anything\n## Review findings\n- Quote the clause you mean`;
    const merged = mergePersonEdit(state, text, AT);
    expect(merged.rules.map((r) => [r.id, r.kind, r.byPerson ?? false])).toEqual([['L1', 'task_spec', true], ['L3', 'task_spec', false], ['L4', 'task_spec', true], ['L5', 'finding', true]]);
    expect(merged.rules[0]!.text).toBe('Say which rows and which years the archiving covers');
    expect(merged.removedByPerson).toEqual(['say which rows rule 1 covers']);
    expect(mergePersonEdit(merged, rendered(merged), AT).rules).toHaveLength(4);
  });

  it('keeps a changed example as the person’s and drops a deleted one', () => {
    const signals = [signal('S1'), signal('S2')];
    const { state } = applyLessonOps(emptyLessons('leo'), [add('Say from which event every deadline runs', ['S1'], { example: 'from delivery' }), add('Name the time zone of every date', ['S2'], { example: 'CET' })], signals, 'task-0', AT);
    const merged = mergePersonEdit(state, renderLessons(state, 'Leo').replace('Example: from delivery', 'Example: from the signed order').replace('\n  Example: CET', ''), AT);
    expect(merged.rules.map((r) => [r.example ?? null, r.byPerson ?? false])).toEqual([['from the signed order', true], [null, true]]);
  });
});

describe('the lessons document', () => {
  let dir: string | undefined;
  const runtimes: Runtime[] = [];
  afterEach(() => {
    for (const rt of runtimes.splice(0)) rt.close();
    if (dir) cleanup(dir);
    dir = undefined;
  });
  async function setup() {
    dir = scratchDir();
    const rt = makeRuntime(dir);
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir, 'a'), name: 'Contracts' }, 'test');
    const other = await rt.projects.register({ repoPath: await makeRepo(dir, 'b'), name: 'Shop' }, 'test');
    return { rt, project, other };
  }

  it('is written as a new version after the person edited it, not as a proposal', async () => {
    const { rt, project } = await setup();
    const first = writeLessons(rt.knowledge, { projectId: project.id, author: 'leo', authorName: 'Leo', state: withRules(1), actor: 'Leo' });
    rt.knowledge.humanEdit(first.documentId, { content: '## Task specifications\n- Ask me before deleting anything', expectedVersion: 1 }, 'gabor');
    const read = readLessons(rt.knowledge, project.id, 'leo');
    expect(read.state.rules.map((r) => r.text)).toEqual(['Ask me before deleting anything']);
    const { state } = applyLessonOps(read.state, [add('Name the time zone of every date', ['F1'])], [signal('F1')], 'task-3', AT);
    const second = writeLessons(rt.knowledge, { projectId: project.id, author: 'leo', authorName: 'Leo', state, actor: 'Leo' });
    expect(second.changed).toBe(true);
    expect(rt.knowledge.proposals(first.documentId, 'pending')).toEqual([]);
    expect(readLessons(rt.knowledge, project.id, 'leo').state.rules.map((r) => r.text)).toEqual(['Ask me before deleting anything', 'Name the time zone of every date']);
  });

  it('keeps a state change the rendering does not show', async () => {
    const { rt, project } = await setup();
    const state = withRules(1);
    writeLessons(rt.knowledge, { projectId: project.id, author: 'leo', authorName: 'Leo', state, actor: 'Leo' });
    writeLessons(rt.knowledge, { projectId: project.id, author: 'leo', authorName: 'Leo', state: { ...state, seen: [...state.seen, 'C9'] }, actor: 'Leo' });
    expect(readLessons(rt.knowledge, project.id, 'leo').state.seen).toContain('C9');
  });

  it('reaches no other agent through the Knowledge context or search', async () => {
    const { rt, project } = await setup();
    const selected: Array<{documentId: string; version: number}> = [];
    for (let i = 0; i < 5; i++) {
      const { document } = rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: `note:shared-${i}`, docType: 'note', title: `Shared ${i}`, content: `Clause numbering rule ${i}`, provenance: {}, actor: 'test' });
      selected.push({ documentId: document.id, version: document.currentVersion });
    }
    for (const author of ['leo', 'maya', 'cortex']) writeLessons(rt.knowledge, { projectId: project.id, author, authorName: author, state: { ...withRules(1), author }, actor: author });
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Number the clauses', description: 'Say which rows rule 0 covers' }, 'test');
    const keys = rt.knowledge.contextFor(project.id, item, { selected }).map((entry) => entry.ref.canonicalKey);
    expect(keys.filter((key) => key.startsWith('lessons:'))).toEqual([]);
    expect(keys.filter((key) => key.startsWith('note:shared-'))).toHaveLength(5);
    expect(rt.knowledge.search(project.id, 'rows rule covers', { forAgents: true }).map((hit) => hit.document.canonicalKey)).not.toContain(lessonsKey('leo'));
    expect(rt.knowledge.index(project.id, null).map((entry) => entry.canonicalKey).filter((key) => key.startsWith('lessons:'))).toEqual([]);
  });

  it('keeps its rules when something else writes the document', async () => {
    const { rt, project } = await setup();
    writeLessons(rt.knowledge, { projectId: project.id, author: 'leo', authorName: 'Leo', state: withRules(2), actor: 'Leo' });
    rt.knowledge.writeRevision({ projectId: project.id, canonicalKey: lessonsKey('leo'), docType: 'note', title: 'Lessons', content: 'Rewritten by a knowledge step.', provenance: { runId: 'r' }, actor: 'orchestrator' });
    expect(readLessons(rt.knowledge, project.id, 'leo').state.rules).toHaveLength(2);
  });

  it('shows the trend in words that fit any number', () => {
    let state = emptyLessons('leo');
    ({ state } = applyLessonOps(state, [], [signal('C1')], 'task-1', AT));
    expect(renderLessons(state, 'Leo')).toContain('Signals in the last task: 1.');
    for (let i = 2; i <= 12; i++) ({ state } = applyLessonOps(state, [], [], `task-${i}`, AT));
    expect(renderLessons(state, 'Leo', 'hu')).toContain('Jelzések az utolsó 10 feladatban: átlagosan 0. Előtte: 0,5.');
  });

  it('gives an author only its own rules of the kind asked for, in its own project, the person’s first', async () => {
    const { rt, project, other } = await setup();
    let state = withRules(2);
    ({ state } = applyLessonOps(state, [{ op: 'merge', into: 'L2', evidence: ['A1'] }, add('Name the sources of every claim', ['D1'])], [signal('A1'), signal('D1', 'document')], 'task-4', AT));
    state = mergePersonEdit(state, `## Task specifications\n- [L1] ${state.rules[0]!.text}\n- [L2] ${state.rules[1]!.text}\n- Ask me before deleting anything\n## Documents\n- [L3] ${state.rules[2]!.text}`, AT);
    writeLessons(rt.knowledge, { projectId: project.id, author: 'leo', authorName: 'Leo', state, actor: 'Leo' });
    const block = lessonsBlock(rt.knowledge, project.id, 'leo', 'task_spec');
    expect(block.split('\n')).toEqual([
      'Rules you wrote from your earlier specifications in this project; follow them unless this task clearly differs.',
      '- Ask me before deleting anything', '- Say which rows rule 1 covers', '- Say which rows rule 0 covers',
    ]);
    expect(lessonsBlock(rt.knowledge, project.id, 'leo', 'document')).toContain('Name the sources of every claim');
    expect(lessonsBlock(rt.knowledge, project.id, 'maya', 'task_spec')).toBe('');
    expect(lessonsBlock(rt.knowledge, other.id, 'leo', 'task_spec')).toBe('');
  });

  it('keeps the block within 1500 characters', async () => {
    const { rt, project } = await setup();
    const long = emptyLessons('leo');
    const signals = Array.from({ length: 8 }, (_, i) => signal(`S${i}`));
    const { state } = applyLessonOps(long, signals.map((s, i) => add(`${i} ${'Name every file format the work reads or writes. '.repeat(5)}`, [s.id])), signals, 'task-5', AT);
    writeLessons(rt.knowledge, { projectId: project.id, author: 'leo', authorName: 'Leo', state, actor: 'Leo' });
    const block = lessonsBlock(rt.knowledge, project.id, 'leo', 'task_spec');
    expect(block.length).toBeLessThanOrEqual(1500);
    expect(block.split('\n').length).toBeGreaterThan(2);
  });
});
