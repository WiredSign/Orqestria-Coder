import { describe, expect, it } from 'vitest';
import type { GitDevelopmentSummary, GitLogCommit, GitWorkingChanges } from '../src/client/api';
import { layoutGraph } from '../app/gitLayout';
import { graphNodes, reservedRow } from '../app/gitPage';
import { buildRows, developmentColor, DEVELOPMENT_PALETTE, firstParentChain, type GitRow } from '../app/gitRows';

const commit = (sha: string, parents: string[], extra: Partial<GitLogCommit> = {}): GitLogCommit => ({
  sha,
  parents,
  refs: [],
  author: 'Gábor',
  authorEmail: 'gabor@example.com',
  date: '2026-10-19T10:00:00+02:00',
  subject: `Commit ${sha}`,
  workItemId: null,
  actor: null,
  coAuthors: [],
  ...extra,
});

/** A commit of a development (a checkpoint of its task branch). */
const work = (sha: string, parents: string[], workItemId: string) => commit(sha, parents, { workItemId, actor: 'Leo', subject: `Implement: ${sha} (attempt 1)` });
const integrate = (sha: string, parents: string[], workItemId: string) => commit(sha, parents, { workItemId, actor: 'Orqestria', subject: `Integrate: ${workItemId}` });

const development = (workItemId: string, extra: Partial<GitDevelopmentSummary> = {}): GitDevelopmentSummary => ({
  workItemId,
  known: true,
  title: `Item ${workItemId}`,
  parentTitle: null,
  type: 'task',
  state: 'done',
  agents: [],
  tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, runs: 0, reported: 0, inputReported: 0, outputReported: 0, cacheReadReported: 0, cacheWriteReported: 0, costReported: 0 },
  chatConversationId: null,
  branch: `cai/${workItemId}`,
  tip: null,
  integrated: true,
  ...extra,
});

const changes = (scope: string, workItemId: string | null = null): GitWorkingChanges => ({
  scope,
  workItemId,
  branch: null,
  head: null,
  files: [{ status: ' M', path: 'a.ts' }],
  activity: null,
  forgotten: false,
  mergeInProgress: false,
  incomplete: false,
});

/** `git log --topo-order`: wi-1's three commits were merged into main by M, after A2. */
const mergedHistory = [
  integrate('M', ['A2', 'F3'], 'wi-1'),
  work('F3', ['F2'], 'wi-1'),
  work('F2', ['F1'], 'wi-1'),
  work('F1', ['A1'], 'wi-1'),
  commit('A2', ['A1']),
  commit('A1', []),
];

/** One line per row: indent, id, kind flags, `> parents`. The sequence of lines is the whole contract with the lane layout. */
const show = (rows: GitRow[]) =>
  rows.map((row) => {
    const flags = row.kind === 'development' ? (row.expanded ? ' [open]' : ' [folded]') : '';
    const indent = row.kind === 'commit' && row.indent ? '  ' : '';
    return `${indent}${row.id}${flags}${row.node ? '' : ' (no dot)'} > ${row.parents.join(' ') || '-'}`;
  });

const developmentRow = (rows: GitRow[], index: number) => {
  const row = rows[index];
  if (row?.kind !== 'development') throw new Error(`row ${index} is not a development row`);
  return row;
};

const shas = (commits: GitLogCommit[]) => commits.map((c) => c.sha);

describe('firstParentChain', () => {
  it('follows first parents only, so a merged-in branch is off the chain', () => {
    expect([...firstParentChain(mergedHistory, 'M')]).toEqual(['M', 'A2', 'A1']);
  });

  it('is empty without a tip or when the tip is not loaded', () => {
    expect(firstParentChain(mergedHistory, null).size).toBe(0);
    expect(firstParentChain(mergedHistory, 'missing').size).toBe(0);
  });

  it('stops at a parent that is not loaded', () => {
    expect([...firstParentChain([commit('B', ['A']), commit('C', ['B'])], 'C')]).toEqual(['C', 'B']);
  });
});

describe('buildRows in compact mode', () => {
  const page = { commits: mergedHistory, developments: { 'wi-1': development('wi-1') }, defaultTip: 'M' };

  it('folds a merged task branch into one row, which continues to the merge\'s first parent and to the fork point', () => {
    const rows = buildRows(page, [], new Set(), true);
    expect(show(rows)).toEqual(['dev:wi-1 [folded] > A2 A1', 'A2 > A1', 'A1 > -']);
    const row = developmentRow(rows, 0);
    expect(shas(row.commits)).toEqual(['M', 'F3', 'F2', 'F1']);
    expect(row.merge?.sha).toBe('M');
    expect(row.development).toBe(page.developments['wi-1']);
  });

  it('lists the commits of an expanded development under a header without a dot, each in its own slot', () => {
    const rows = buildRows(page, [], new Set(['wi-1']), true);
    expect(show(rows)).toEqual([
      'dev:wi-1 [open] (no dot) > -',
      '  M > A2 F3',
      '  F3 > F2',
      '  F2 > F1',
      '  F1 > A1',
      'A2 > A1',
      'A1 > -',
    ]);
    expect(rows.slice(1, 5).map((row) => row.kind === 'commit' && row.developmentId)).toEqual(['wi-1', 'wi-1', 'wi-1', 'wi-1']);
    // The header stands for the same group as the folded row did.
    expect(shas(developmentRow(rows, 0).commits)).toEqual(['M', 'F3', 'F2', 'F1']);
  });

  it('draws a folded development as a loop when it holds an integration merge on the default branch\'s first-parent chain', () => {
    const shape = (rows: GitRow[]) => rows.flatMap((row) => (row.kind === 'development' ? [`${row.id} ${row.loop ? 'loop' : 'lane'}`] : []));
    const rows = buildRows(page, [], new Set(), true);
    expect(shape(rows)).toEqual(['dev:wi-1 loop']);
    // The order still knows every parent; the page's layout node keeps the default chain's alone (graphNodes).
    expect(show(rows)[0]).toBe('dev:wi-1 [folded] > A2 A1');
    // The chain is read from the default branch's tip: without it, or from a tip below the merge, there is none.
    expect(shape(buildRows({ ...page, defaultTip: null }, [], new Set(), true))).toEqual(['dev:wi-1 lane']);
    expect(shape(buildRows({ ...page, defaultTip: 'A2' }, [], new Set(), true))).toEqual(['dev:wi-1 lane']);
    // An expanded development's header is no loop.
    expect(shape(buildRows(page, [], new Set(['wi-1']), true))).toEqual(['dev:wi-1 lane']);
  });

  it('keeps a development on its own lane while no integration merge of it is on the default chain', () => {
    const shape = (commits: GitLogCommit[], defaultTip: string) =>
      buildRows({ commits, developments: { 'wi-1': development('wi-1') }, defaultTip }, [], new Set(), true).flatMap((row) => (row.kind === 'development' ? [row.loop] : []));
    // Still open: no merge.
    expect(shape([work('T2', ['T1'], 'wi-1'), work('T1', ['A1'], 'wi-1'), commit('A1', [])], 'A1')).toEqual([false]);
    // Fast-forwarded onto the default branch: on the chain, but no merge to come back at.
    expect(shape([work('F2', ['F1'], 'wi-1'), work('F1', ['A1'], 'wi-1'), commit('A1', [])], 'F2')).toEqual([false]);
    // Integrated into another branch, whose merge is off the default chain.
    expect(shape([commit('B2', ['A1', 'M']), integrate('M', ['X1', 'F1'], 'wi-1'), work('F1', ['X1'], 'wi-1'), commit('X1', ['A1']), commit('A1', [])], 'A1')).toEqual([false]);
    // A stale merge on the chain with newer commits on top: a loop still (it came back once).
    expect(shape([work('G1', ['F1'], 'wi-1'), integrate('M1', ['A1', 'F1'], 'wi-1'), work('F1', ['A1'], 'wi-1'), commit('A1', [])], 'M1')).toEqual([true]);
  });

  it('does not need the default branch\'s tip to fold', () => {
    expect(show(buildRows({ ...page, defaultTip: null }, [], new Set(), true))).toEqual(['dev:wi-1 [folded] > A2 A1', 'A2 > A1', 'A1 > -']);
  });

  it('keeps a development collapsed when only other developments are expanded', () => {
    expect(show(buildRows(page, [], new Set(['wi-9']), true))).toEqual(['dev:wi-1 [folded] > A2 A1', 'A2 > A1', 'A1 > -']);
  });

  it('folds a development that is not integrated and has no merge', () => {
    const commits = [work('T3', ['T2'], 'wi-2'), work('T2', ['T1'], 'wi-2'), work('T1', ['A1'], 'wi-2'), commit('A1', [])];
    const developments = { 'wi-2': development('wi-2', { integrated: false, tip: 'T3' }) };
    const folded = buildRows({ commits, developments, defaultTip: 'A1' }, [], new Set(), true);
    expect(show(folded)).toEqual(['dev:wi-2 [folded] > A1', 'A1 > -']);
    expect(shas(developmentRow(folded, 0).commits)).toEqual(['T3', 'T2', 'T1']);
    expect(developmentRow(folded, 0).merge).toBeNull();
    expect(show(buildRows({ commits, developments, defaultTip: 'A1' }, [], new Set(['wi-2']), true))).toEqual([
      'dev:wi-2 [open] (no dot) > -',
      '  T3 > T2',
      '  T2 > T1',
      '  T1 > A1',
      'A1 > -',
    ]);
  });

  it('folds the loaded commits whether or not the integration merge is loaded', () => {
    const commits = [work('F2', ['F1'], 'wi-1'), work('F1', ['A1'], 'wi-1'), commit('A1', [])];
    const rows = buildRows({ commits, developments: { 'wi-1': development('wi-1', { integrated: true }) }, defaultTip: 'A1' }, [], new Set(), true);
    expect(show(rows)).toEqual(['dev:wi-1 [folded] > A1', 'A1 > -']);
    expect(developmentRow(rows, 0).merge).toBeNull();
  });

  it('folds a re-integrated development into one row, and lists it in the page\'s own order when expanded', () => {
    const commits = [
      integrate('M2', ['M1', 'G1'], 'wi-1'),
      work('G1', ['M1'], 'wi-1'),
      integrate('M1', ['A1', 'F1'], 'wi-1'),
      work('F1', ['A1'], 'wi-1'),
      commit('A1', []),
    ];
    const reintegrated = { commits, developments: { 'wi-1': development('wi-1') }, defaultTip: 'M2' };
    const folded = buildRows(reintegrated, [], new Set(), true);
    expect(show(folded)).toEqual(['dev:wi-1 [folded] > A1', 'A1 > -']);
    expect(shas(developmentRow(folded, 0).commits)).toEqual(['M2', 'G1', 'M1', 'F1']);
    expect(developmentRow(folded, 0).merge?.sha).toBe('M2');
    // The older merge M1 is a child of F1: F1 must stay below it.
    expect(show(buildRows(reintegrated, [], new Set(['wi-1']), true))).toEqual([
      'dev:wi-1 [open] (no dot) > -',
      '  M2 > M1 G1',
      '  G1 > M1',
      '  M1 > A1 F1',
      '  F1 > A1',
      'A1 > -',
    ]);
  });

  it('folds a stale merge together with the newer unintegrated commits', () => {
    const commits = [work('G1', ['F1'], 'wi-1'), integrate('M1', ['A1', 'F1'], 'wi-1'), work('F1', ['A1'], 'wi-1'), commit('A1', [])];
    const rows = buildRows({ commits, developments: { 'wi-1': development('wi-1', { integrated: false, tip: 'G1' }) }, defaultTip: 'M1' }, [], new Set(), true);
    expect(show(rows)).toEqual(['dev:wi-1 [folded] > A1', 'A1 > -']);
    expect(shas(developmentRow(rows, 0).commits)).toEqual(['G1', 'M1', 'F1']);
    expect(developmentRow(rows, 0).merge?.sha).toBe('M1');
  });

  it('folds a merge whose task commits are beyond the page, and keeps the unloaded parent as its sha', () => {
    const commits = [integrate('M', ['A1', 'F1'], 'wi-1'), commit('A1', [])];
    const developments = { 'wi-1': development('wi-1') };
    expect(show(buildRows({ commits, developments, defaultTip: 'M' }, [], new Set(), true))).toEqual(['dev:wi-1 [folded] > A1 F1', 'A1 > -']);
    expect(show(buildRows({ commits, developments, defaultTip: 'M' }, [], new Set(['wi-1']), true))).toEqual([
      'dev:wi-1 [open] (no dot) > -',
      '  M > A1 F1',
      'A1 > -',
    ]);
  });

  it('keeps manual commits as single rows, also on top of a task branch, pointing at the development row', () => {
    const commits = [commit('X2', ['T2']), work('T2', ['T1'], 'wi-2'), work('T1', ['A1'], 'wi-2'), commit('A1', [])];
    const developments = { 'wi-2': development('wi-2', { integrated: false, tip: 'T2' }) };
    const rows = buildRows({ commits, developments, defaultTip: 'A1' }, [], new Set(), true);
    expect(show(rows)).toEqual(['X2 > dev:wi-2', 'dev:wi-2 [folded] > A1', 'A1 > -']);
    expect(rows[0]).toMatchObject({ kind: 'commit', commit: commits[0], developmentId: null, indent: false, node: true });
  });

  it('folds a development\'s commits that sit on the default branch\'s chain as well', () => {
    const commits = [work('F2', ['F1'], 'wi-1'), work('F1', ['A1'], 'wi-1'), commit('A1', [])];
    const rows = buildRows({ commits, developments: { 'wi-1': development('wi-1') }, defaultTip: 'F2' }, [], new Set(), true);
    expect(show(rows)).toEqual(['dev:wi-1 [folded] > A1', 'A1 > -']);
  });

  it('treats a commit whose work item has no development entry as an ordinary commit', () => {
    const commits = [work('E1', ['F1'], 'constructor'), work('F1', ['A1'], 'wi-lost'), commit('A1', [])];
    const rows = buildRows({ commits, developments: {}, defaultTip: 'A1' }, [], new Set(), true);
    expect(show(rows)).toEqual(['E1 > F1', 'F1 > A1', 'A1 > -']);
    expect(rows.map((row) => row.kind === 'commit' && [row.developmentId, row.indent])).toEqual([
      [null, false],
      [null, false],
      [null, false],
    ]);
  });

  it('folds several developments independently, and a row\'s parent is the row that stands for the commit', () => {
    const commits = [
      integrate('M2', ['M1', 'G1'], 'wi-2'),
      work('G1', ['M1'], 'wi-2'),
      integrate('M1', ['A1', 'F1'], 'wi-1'),
      work('F1', ['A1'], 'wi-1'),
      commit('A1', []),
    ];
    const developments = { 'wi-1': development('wi-1'), 'wi-2': development('wi-2') };
    expect(show(buildRows({ commits, developments, defaultTip: 'M2' }, [], new Set(), true))).toEqual([
      'dev:wi-2 [folded] > dev:wi-1',
      'dev:wi-1 [folded] > A1',
      'A1 > -',
    ]);
    expect(show(buildRows({ commits, developments, defaultTip: 'M2' }, [], new Set(['wi-1']), true))).toEqual([
      'dev:wi-2 [folded] > M1',
      'dev:wi-1 [open] (no dot) > -',
      '  M1 > A1 F1',
      '  F1 > A1',
      'A1 > -',
    ]);
  });

  it('shows a development expanded when another development\'s commits sit between its own', () => {
    // wi-1 was integrated (M1), wi-2 was integrated on top (M2, which also holds B1), and wi-1 was integrated again
    // (M1b, with its newer commit G1): folding either development would make it its own ancestor.
    const commits = [
      integrate('M1b', ['M2', 'G1'], 'wi-1'),
      integrate('M2', ['M1', 'B1'], 'wi-2'),
      work('G1', ['F1'], 'wi-1'),
      work('B1', ['A1'], 'wi-2'),
      integrate('M1', ['A1', 'F1'], 'wi-1'),
      work('F1', ['A1'], 'wi-1'),
      commit('A1', []),
    ];
    const developments = { 'wi-1': development('wi-1'), 'wi-2': development('wi-2') };
    const rows = buildRows({ commits, developments, defaultTip: 'M1b' }, [], new Set(), true);
    expect(show(rows)).toEqual([
      'dev:wi-1 [open] (no dot) > -',
      '  M1b > dev:wi-2 G1',
      'dev:wi-2 [folded] > M1 A1',
      '  G1 > F1',
      '  M1 > A1 F1',
      '  F1 > A1',
      'A1 > -',
    ]);
    // The one that had to open lists the group it would have folded.
    expect(shas(developmentRow(rows, 0).commits)).toEqual(['M1b', 'G1', 'M1', 'F1']);
  });

  it('marks a development held open whatever is asked, and not one that would fold', () => {
    const commits = [
      integrate('M1b', ['M2', 'G1'], 'wi-1'),
      integrate('M2', ['M1', 'B1'], 'wi-2'),
      work('G1', ['F1'], 'wi-1'),
      work('B1', ['A1'], 'wi-2'),
      integrate('M1', ['A1', 'F1'], 'wi-1'),
      work('F1', ['A1'], 'wi-1'),
      commit('A1', []),
    ];
    const developments = { 'wi-1': development('wi-1'), 'wi-2': development('wi-2') };
    const states = (open: string[]) =>
      buildRows({ commits, developments, defaultTip: 'M1b' }, [], new Set(open), true).flatMap((row) =>
        row.kind === 'development' ? [`${row.id} ${row.expanded ? (row.forced ? 'held' : 'open') : 'folded'}`] : []);
    expect(states([])).toEqual(['dev:wi-1 held', 'dev:wi-2 folded']);
    // Asked open (stored, or after Expand all), wi-1 is still held: folding it would open it again.
    expect(states(['wi-1'])).toEqual(['dev:wi-1 held', 'dev:wi-2 folded']);
    expect(states(['wi-1', 'wi-2'])).toEqual(['dev:wi-1 held', 'dev:wi-2 open']);
    expect(states(['wi-2'])).toEqual(['dev:wi-1 held', 'dev:wi-2 open']);
    // A development that folds without trouble is never held.
    expect(buildRows(page, [], new Set(['wi-1']), true).find((row) => row.kind === 'development')).toMatchObject({ expanded: true, forced: false });
    expect(buildRows(page, [], new Set(), true).find((row) => row.kind === 'development')).toMatchObject({ expanded: false, forced: false });
  });

  it('puts the uncommitted changes first, in the order given, each pointing at its head', () => {
    const rows = buildRows(page, [changes('checkout'), { ...changes('wt-1', 'wi-1'), head: 'A2' }, { ...changes('wt-2'), head: 'unloaded' }], new Set(), true);
    expect(show(rows)).toEqual([
      'wip:checkout > -',
      'wip:wt-1 > A2',
      'wip:wt-2 > unloaded',
      'dev:wi-1 [folded] > A2 A1',
      'A2 > A1',
      'A1 > -',
    ]);
    expect(rows[1]).toMatchObject({ kind: 'wip', node: true, changes: { scope: 'wt-1' } });
  });

  it('points the uncommitted changes of a folded head at the development row, which then comes below them', () => {
    const wip = [{ ...changes('wt-1', 'wi-1'), head: 'F2' }];
    expect(show(buildRows(page, wip, new Set(), true))).toEqual(['wip:wt-1 > dev:wi-1', 'dev:wi-1 [folded] > A2 A1', 'A2 > A1', 'A1 > -']);
    // Open, the head is a commit row again.
    expect(show(buildRows(page, wip, new Set(['wi-1']), true)).slice(0, 2)).toEqual(['wip:wt-1 > F2', 'dev:wi-1 [open] (no dot) > -']);
  });
});

describe('buildRows without compact mode', () => {
  const page = { commits: mergedHistory, developments: { 'wi-1': development('wi-1') }, defaultTip: 'M' };

  it('yields one commit row per commit with its own parents, whatever is expanded', () => {
    const rows = buildRows(page, [{ ...changes('checkout'), head: 'M' }], new Set(['wi-1']), false);
    expect(show(rows)).toEqual(['wip:checkout > M', 'M > A2 F3', 'F3 > F2', 'F2 > F1', 'F1 > A1', 'A2 > A1', 'A1 > -']);
    expect(rows.slice(1).map((row) => row.kind === 'commit' && [row.developmentId, row.indent])).toEqual([
      ['wi-1', false],
      ['wi-1', false],
      ['wi-1', false],
      ['wi-1', false],
      [null, false],
      [null, false],
    ]);
  });
});

describe('buildRows over random histories', () => {
  // A seeded pseudo-random page in child-before-parent order, with merges, three developments (and a work item the
  // page does not know) whose commits interleave, and integration merges among them.
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const developments = { w0: development('w0'), w1: development('w1'), w2: development('w2') };
  const developmentIds = Object.keys(developments);

  function history(seed: number, count: number, cut: number) {
    const next = random(seed);
    const all = Array.from({ length: count }, (_, i) => {
      const reach = Math.min(5, count - i - 1);
      const parents = new Set<string>();
      const wanted = Math.min(reach, next() < 0.2 ? 2 : 1);
      while (parents.size < wanted) parents.add(`c${i + 1 + Math.floor(next() * reach)}`);
      const workItemId = next() < 0.7 ? `w${Math.floor(next() * 4)}` : null;
      const subject = workItemId && next() < 0.25 ? `Integrate: ${workItemId}` : `Commit ${i}`;
      return commit(`c${i}`, [...parents], { workItemId, subject });
    });
    const commits = all.slice(0, count - cut);
    const heads = [null, ...commits.map((c) => c.sha)];
    const pick = () => heads[Math.floor(next() * heads.length)] ?? null;
    return { commits, wip: [{ ...changes('checkout'), head: pick() }, { ...changes('wt-a', 'w1'), head: pick() }] };
  }

  /** Every subset of the developments, as the sets of expanded work item ids. */
  const subsets = developmentIds.reduce<string[][]>((all, id) => [...all, ...all.map((set) => [...set, id])], [[]]);
  let folded = 0;
  let forced = 0;
  /** Developments asked open that folding would leave open anyway. */
  let held = 0;
  /** Folded developments drawn as a loop off the default lane. */
  let loops = 0;
  /** Loops whose node left lanes to their loop, and loops that kept a lane off the default chain. */
  let loopLanesDropped = 0;
  let loopLanesKept = 0;

  for (const cut of [0, 6]) {
    describe(cut === 0 ? 'with the complete history' : 'with a page that cuts the history short', () => {
      for (let seed = 1; seed <= 40; seed++) {
        it(`seed ${seed}: the rows with a dot are in child-before-parent order for every expanded set, and lay out without losing a lane`, () => {
          const { commits, wip } = history(seed, 26, cut);
          const loaded = new Set(commits.map((c) => c.sha));
          for (const open of subsets) {
            const label = `expanded ${JSON.stringify(open)}`;
            const rows = buildRows({ commits, developments, defaultTip: 'c0' }, wip, new Set(open), true);
            const at = new Map(rows.map((row, index) => [row.id, index]));
            expect(at.size, `${label}: ids are unique`).toBe(rows.length);

            // Each commit is shown once: as a row of its own or inside exactly one folded development row.
            const listed = rows.flatMap((row) => (row.kind === 'commit' ? [row.commit.sha] : row.kind === 'development' && row.node ? shas(row.commits) : []));
            expect(listed.sort(), label).toEqual([...loaded].sort());

            for (const [index, row] of rows.entries()) {
              if (row.kind === 'development' && !row.node) {
                const id = row.development.workItemId;
                expect(row.expanded, label).toBe(true);
                expect(row.parents, label).toEqual([]);
                // A header comes right before the first of its commits.
                const next = rows[index + 1];
                expect(next?.kind === 'commit' && next.developmentId, label).toBe(id);
                if (!open.includes(id)) forced += 1;
                // Held open exactly when asking to fold it leaves it open.
                const folding = buildRows({ commits, developments, defaultTip: 'c0' }, wip, new Set(open.filter((other) => other !== id)), true);
                const after = folding.find((other) => other.id === row.id);
                expect(row.forced, `${label}: ${row.id} is held open`).toBe(after?.kind === 'development' && after.expanded);
                if (open.includes(id) && row.forced) held += 1;
              }
              if (row.kind === 'development' && row.node) {
                folded += 1;
                expect(row.forced, label).toBe(false);
                expect(open, label).not.toContain(row.development.workItemId);
                // A loop comes back into the default lane: the chain goes on from its merge to a parent it points at.
                const chain = firstParentChain(commits, 'c0');
                const merges = row.commits.filter((c) => chain.has(c.sha) && c.subject.startsWith('Integrate: '));
                expect(row.loop, label).toBe(merges.length > 0);
                if (row.loop) loops += 1;
              } else if (row.kind === 'development') {
                expect(row.loop, label).toBe(false);
              }
              if (!row.node) continue;
              expect(new Set(row.parents).size, label).toBe(row.parents.length);
              for (const parent of row.parents) {
                expect(parent, `${label}: ${row.id} is not its own parent`).not.toBe(row.id);
                const parentAt = at.get(parent);
                if (parentAt === undefined) {
                  // A sha that has no row is a commit the page does not hold, never one folded into a development row.
                  expect(loaded.has(parent), `${label}: ${row.id} points at ${parent}, which is folded away`).toBe(false);
                } else {
                  expect(rows[parentAt]?.node, `${label}: ${parent} has a dot`).toBe(true);
                  expect(parentAt, `${label}: ${parent} is below its child ${row.id}`).toBeGreaterThan(index);
                }
              }
            }

            // Opening everything leaves the commits exactly in the page's order.
            if (open.length === developmentIds.length) {
              expect(rows.filter((r) => r.kind === 'commit').map((r) => r.id), label).toEqual(shas(commits));
            }

            const laid = layoutGraph(rows.filter((r) => r.node).map((r) => ({ id: r.id, parents: r.parents, color: 'x' })));
            for (const lane of laid.state.lanes) {
              if (lane) expect(at.has(lane.awaiting), `${label}: a lane still waits for ${lane.awaiting}, which has passed`).toBe(false);
            }
            if (cut === 0) expect(laid.state, `${label}: every lane reaches its parent`).toEqual({ lanes: [], reserved: null });

            // The page's nodes (graphNodes): the same parents, the default chain's first, except
            // that a loop leaves to its loop those on the default chain or not loaded, and only those.
            const graph = { commits, defaultTip: 'c0', defaultBranch: 'main' };
            const chain = firstParentChain(commits, 'c0');
            const onChain = (id: string) => {
              const parent = rows[at.get(id) ?? -1];
              if (!parent) return true;
              return parent.kind === 'commit' ? chain.has(parent.commit.sha) : parent.kind === 'development' && parent.commits.some((c) => chain.has(c.sha));
            };
            const nodes = graphNodes(rows, graph);
            expect(nodes.map((n) => n.id), label).toEqual(rows.filter((r) => r.node).map((r) => r.id));
            for (const node of nodes) {
              const row = rows[at.get(node.id)!]!;
              expect(new Set(node.parents).size, label).toBe(node.parents.length);
              for (const parent of node.parents) expect(row.parents, `${label}: ${node.id} keeps only its own parents`).toContain(parent);
              const dropped = row.parents.filter((parent) => !node.parents.includes(parent));
              if (row.kind === 'development' && row.loop) {
                for (const parent of dropped) expect(onChain(parent), `${label}: loop ${node.id} keeps its lane to ${parent}, off the default chain`).toBe(true);
                if (node.parents.length) {
                  if (dropped.length) loopLanesDropped += 1;
                  if (node.parents.length > 1) loopLanesKept += 1;
                }
              } else {
                expect(dropped, `${label}: ${node.id} keeps every parent`).toEqual([]);
              }
            }
            const reserved = reservedRow(rows, graph, wip);
            const page = layoutGraph(nodes, { lanes: [], reserved: reserved ? { awaiting: reserved, color: 'accent' } : null });
            for (const lane of page.state.lanes) {
              if (lane) expect(at.has(lane.awaiting), `${label}: a page lane still waits for ${lane.awaiting}, which has passed`).toBe(false);
            }
            if (cut === 0) expect(page.state, `${label}: every lane of the page reaches its parent`).toEqual({ lanes: [], reserved: null });
          }
        });
      }
    });
  }

  it('exercised folded rows and developments that had to stay open', () => {
    expect(folded).toBeGreaterThan(100);
    expect(forced).toBeGreaterThan(20);
    expect(held).toBeGreaterThan(5);
    expect(loops).toBeGreaterThan(20);
    expect(loopLanesDropped).toBeGreaterThan(5);
    expect(loopLanesKept).toBeGreaterThan(5);
  });
});

describe('developmentColor', () => {
  it('gives the same colour to the same work item every time', () => {
    expect(developmentColor('0b1f3c52-aaaa')).toBe(developmentColor('0b1f3c52-aaaa'));
  });

  it('picks from the palette of eight, which leaves out the default branch\'s accent', () => {
    expect(new Set(DEVELOPMENT_PALETTE).size).toBe(8);
    expect(DEVELOPMENT_PALETTE).not.toContain('#6366f1');
    for (let i = 0; i < 50; i++) expect(DEVELOPMENT_PALETTE).toContain(developmentColor(`work-item-${i}`));
  });

  it('spreads work items over the whole palette', () => {
    const used = new Set(Array.from({ length: 80 }, (_, i) => developmentColor(`work-item-${i}`)));
    expect(used.size).toBe(8);
  });

  it('has colours that carry white text and show as lines on white (WCAG contrast of at least 4.5)', () => {
    const luminance = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((at) => {
        const channel = parseInt(hex.slice(at, at + 2), 16) / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      }) as [number, number, number];
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    for (const color of DEVELOPMENT_PALETTE) {
      expect(color).toMatch(/^#[0-9a-f]{6}$/);
      expect(1.05 / (luminance(color) + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
