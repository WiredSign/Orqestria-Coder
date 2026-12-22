import { describe, expect, it } from 'vitest';
import type { GitDevelopmentSummary, GitLogCommit, GitWorkingChanges } from '../src/client/api';
import { bottomEdge, DEVELOPMENT_ROW_HEIGHT, graphCell, headsRight, headsX, laneX, loopColumn, loopPath, segmentPath, type EdgeLane } from '../app/gitGraphSvg';
import { layoutGraph, type LayoutRow, type Segment } from '../app/gitLayout';
import { buildRows } from '../app/gitRows';

const seg = (kind: Segment['kind'], from: number, to: number, half: Segment['half'], color = 'c'): Segment => ({ kind, from, to, half, color });

const commit = (sha: string, parents: string[], workItemId: string | null = null): GitLogCommit => ({
  sha, parents, refs: [], author: 'Gábor', authorEmail: 'g@example.com', date: '2026-10-19T10:00:00Z',
  subject: workItemId && parents.length > 1 ? `Integrate: ${workItemId}` : `Commit ${sha}`, workItemId, actor: null, coAuthors: [],
});
const development = (workItemId: string): GitDevelopmentSummary => ({
  workItemId, known: true, title: workItemId, parentTitle: null, type: 'task', state: 'done', agents: [],
  tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, runs: 0, reported: 0, inputReported: 0, outputReported: 0, cacheReadReported: 0, cacheWriteReported: 0, costReported: 0 },
  chatConversationId: null, branch: `cai/${workItemId}`, tip: null, integrated: true,
});
const wip = (scope: string, head: string, workItemId: string | null): GitWorkingChanges => ({
  scope, workItemId, branch: null, head, files: [{ status: ' M', path: 'a.ts' }], activity: null, forgotten: false, mergeInProgress: false, incomplete: false,
});

/** The lanes entering a row at its top edge (the reader's side of the layout's contract). */
const topEdge = (row: LayoutRow): EdgeLane[] => {
  const lanes = new Map<number, string>();
  for (const s of row.segments) if ((s.kind === 'continue' && s.half !== 'bottom') || s.kind === 'end') lanes.set(s.from, s.color);
  return [...lanes].sort(([a], [b]) => a - b).map(([column, color]) => ({ column, color }));
};

const paths = (cell: HTMLElement) => [...cell.querySelectorAll('path')].map((p) => [p.getAttribute('d'), p.getAttribute('style')]);

describe('Git graph drawing', () => {
  it('draws each kind of segment in the row\'s 34 px box, lanes 16 px apart', () => {
    expect([laneX(0), laneX(1), laneX(2)]).toEqual([8, 24, 40]);
    expect(segmentPath(seg('continue', 1, 1, 'top'))).toBe('M24 0V17');
    expect(segmentPath(seg('continue', 1, 1, 'bottom'))).toBe('M24 17V34');
    expect(segmentPath(seg('continue', 1, 1, 'full'))).toBe('M24 0V34');
    // From the top edge in its own column to the dot, leaving and arriving vertically.
    expect(segmentPath(seg('end', 2, 0, 'top'))).toBe('M40 0C40 10 8 7 8 17');
    // From the dot to the bottom edge in the other column.
    expect(segmentPath(seg('start', 0, 1, 'bottom'))).toBe('M8 17C8 27 24 24 24 34');
    expect(segmentPath(seg('merge', 1, 0, 'bottom'))).toBe('M24 17C24 27 8 24 8 34');
  });

  it('reads the lanes at a row\'s bottom edge by column, the lane a merge joins only once', () => {
    const row: LayoutRow = {
      id: 'M', column: 1, color: 'own', segments: [
        seg('continue', 0, 0, 'full', 'passing'),
        seg('continue', 1, 1, 'top', 'arriving'),
        seg('continue', 1, 1, 'bottom', 'own'),
        seg('merge', 1, 0, 'bottom', 'passing'),
        seg('start', 1, 2, 'bottom', 'opened'),
      ],
    };
    expect(bottomEdge(row)).toEqual([{ column: 0, color: 'passing' }, { column: 1, color: 'own' }, { column: 2, color: 'opened' }]);
  });

  it('draws the dot of each kind of row: filled, hollow, or larger with a ring', () => {
    const row = (column: number): LayoutRow => ({ id: 'x', column, color: '#0f766e', segments: [] });
    const dot = (cell: HTMLElement) => cell.querySelector('circle')!;
    const commitDot = dot(graphCell({ row: row(1), dot: 'commit' }, 2));
    expect([commitDot.getAttribute('cx'), commitDot.getAttribute('cy'), commitDot.getAttribute('r'), commitDot.getAttribute('style')]).toEqual(['24', '17', '4', 'fill: #0f766e']);
    expect(dot(graphCell({ row: row(0), dot: 'merge' }, 2)).getAttribute('style')).toBe('stroke: #0f766e');
    expect(dot(graphCell({ row: row(0), dot: 'wip' }, 2)).getAttribute('class')).toBe('git-graph__dot git-graph__dot--wip');
    expect(dot(graphCell({ row: row(0), dot: 'development' }, 2)).getAttribute('r')).toBe('6');
    const box = graphCell({ row: row(0), dot: 'commit' }, 3).querySelector('svg')!;
    expect([box.getAttribute('width'), box.getAttribute('height'), box.getAttribute('aria-hidden')]).toEqual(['48', '34', 'true']);
  });

  it('draws a development row taller, 44 px, with the same segment geometry about its middle', () => {
    expect(DEVELOPMENT_ROW_HEIGHT).toBe(44);
    expect(segmentPath(seg('continue', 1, 1, 'top'), 44)).toBe('M24 0V22');
    expect(segmentPath(seg('continue', 1, 1, 'bottom'), 44)).toBe('M24 22V44');
    expect(segmentPath(seg('continue', 1, 1, 'full'), 44)).toBe('M24 0V44');
    expect(segmentPath(seg('end', 2, 0, 'top'), 44)).toBe('M40 0C40 10 8 12 8 22');
    expect(segmentPath(seg('start', 0, 1, 'bottom'), 44)).toBe('M8 22C8 32 24 34 24 44');
    const row: LayoutRow = { id: 'dev:x', column: 1, color: '#0f766e', segments: [seg('continue', 1, 1, 'full')] };
    const box = graphCell({ row, dot: 'development' }, 2, { height: 44 }).querySelector('svg')!;
    expect([box.getAttribute('height'), box.getAttribute('viewBox')]).toEqual(['44', '0 0 32 44']);
    expect(box.querySelector('circle')!.getAttribute('cy')).toBe('22');
    expect(paths(graphCell({ passing: [{ column: 0, color: 'a' }] }, 1, { height: 44 }))).toEqual([['M8 0V44', 'stroke: a']]);
  });

  it('puts a loop in the first column right of the default lane that no segment of the row occupies', () => {
    const row = (...segments: Segment[]): LayoutRow => ({ id: 'dev:x', column: 0, color: 'c', segments });
    expect(loopColumn(row(seg('continue', 0, 0, 'top'), seg('continue', 0, 0, 'bottom')))).toBe(1);
    expect(loopColumn(row(seg('continue', 1, 1, 'full'), seg('continue', 0, 0, 'bottom'), seg('continue', 3, 3, 'full')))).toBe(2);
    // A lane that joins the dot crosses every column between.
    expect(loopColumn(row(seg('end', 2, 0, 'top'), seg('continue', 0, 0, 'bottom')))).toBe(3);
    // Out of column 0 at the bottom edge, up the loop column (its outer side, 12 px straight), back into column 0 at the merge point.
    expect(loopPath(1)).toBe('M8 44C8 38 24 40 24 34V22C24 16 8 18 8 12');
    expect(loopPath(2)).toBe('M8 44C8 38 40 40 40 34V22C40 16 8 18 8 12');
  });

  it('draws a loop with the merge point on the default lane and the heads against its outer side, leaving the loop in view', () => {
    const agents = ['Leo', 'Maya', 'Nova', 'Ada', 'Bo'].map((name, i) => ({ id: `a${i}`, name, avatarUrl: null, provider: 'codex' }));
    const toggle = document.createElement('button');
    const row: LayoutRow = { id: 'dev:x', column: 0, color: '#0f766e', segments: [seg('continue', 1, 1, 'full', 'other'), seg('continue', 0, 0, 'top', 'accent'), seg('continue', 0, 0, 'bottom', 'accent')] };
    const cell = graphCell({ row, loop: true }, 3, { height: 44, marks: { agents, toggle } });
    expect(paths(cell)).toEqual([['M24 0V44', 'stroke: other'], ['M8 0V22', 'stroke: accent'], ['M8 22V44', 'stroke: accent'], [loopPath(2), 'stroke: #0f766e']]);
    // No dot: the merge point is the page's button, centred on column 0 in the row's upper part.
    expect(cell.querySelector('circle')).toBeNull();
    expect(toggle.parentElement).toBe(cell);
    expect(toggle.getAttribute('style')).toBe('left: 8px; top: 12px');
    const heads = cell.querySelector<HTMLElement>('.git-line-heads')!;
    // The first head's centre: a head's half and a gap right of the loop's outer side (x 40), level with its middle.
    expect(headsX(2, true)).toBe(40 + 3 + 9);
    expect(heads.getAttribute('style')).toBe('left: 52px; top: 28px');
    expect([...heads.querySelectorAll('.avatar')].map((a) => a.getAttribute('aria-label'))).toEqual(['Leo', 'Maya', 'Nova']);
    expect([...heads.querySelectorAll('.avatar')].every((a) => a.getAttribute('title') === a.getAttribute('aria-label'))).toBe(true);
    const more = heads.querySelector<HTMLElement>('.git-line-heads__more')!;
    expect([more.textContent, more.title]).toEqual(['+2', 'Ada, Bo']);
    // How far right the heads reach, for the width of the graph column: three heads 12 px apart and the "+n".
    expect(headsRight(52, 5)).toBe(52 + 9 + 2 * 12 + 4 + 22);
    expect(headsRight(24, 1)).toBe(24 + 9);
  });

  it('starts the default lane at the merge point of a loop that holds the default branch\'s tip', () => {
    const row: LayoutRow = { id: 'dev:x', column: 0, color: '#0f766e', segments: [seg('continue', 0, 0, 'bottom', 'accent')] };
    expect(paths(graphCell({ row, loop: true }, 2, { height: 44, marks: { agents: [], toggle: null } }))).toEqual([
      ['M8 22V44', 'stroke: accent'], ['M8 12V22', 'stroke: accent'], [loopPath(1), 'stroke: #0f766e'],
    ]);
  });

  it('puts the heads of a development on its own lane in place of its dot, its toggle just above them', () => {
    const toggle = document.createElement('button');
    const row: LayoutRow = { id: 'dev:x', column: 1, color: '#0f766e', segments: [seg('continue', 0, 0, 'full', 'accent'), seg('continue', 1, 1, 'bottom')] };
    const cell = graphCell({ row, dot: 'development' }, 2, { height: 44, marks: { agents: [{ id: 'a', name: 'Leo', avatarUrl: null, provider: 'codex' }], toggle } });
    expect(cell.querySelector('circle')).toBeNull();
    expect(headsX(1, false)).toBe(24);
    expect(toggle.getAttribute('style')).toBe('left: 24px; top: 12px');
    expect(cell.querySelector('.git-line-heads')!.getAttribute('style')).toBe('left: 24px; top: 28px');
    expect(cell.querySelector('.git-line-heads__more')).toBeNull();
    // Without heads (a development of another Orqestria) the toggle takes the dot's place.
    const bare = document.createElement('button');
    const plain = graphCell({ row, dot: 'development' }, 2, { height: 44, marks: { agents: [], toggle: bare } });
    expect(plain.querySelector('circle')).toBeNull();
    expect(bare.getAttribute('style')).toBe('left: 24px; top: 22px');
    expect(plain.querySelector('.git-line-heads')).toBeNull();
  });

  it('draws an expanded development\'s toggle on the lane its topmost commit continues, over the lanes passing through', () => {
    const toggle = document.createElement('button');
    const cell = graphCell({ passing: [{ column: 0, color: 'accent' }, { column: 1, color: 'x' }], toggleColumn: 1 }, 2, { height: 44, marks: { agents: [], toggle } });
    expect(paths(cell)).toEqual([['M8 0V44', 'stroke: accent'], ['M24 0V44', 'stroke: x']]);
    expect(toggle.getAttribute('style')).toBe('left: 24px; top: 22px');
  });

  it('runs every lane between the rows around an expanded development\'s header straight through it', () => {
    // wi-3 is a task branch on top of wi-1's merge; wi-2 was integrated after it; a manual branch and two
    // worktrees with uncommitted changes keep several lanes open across the headers.
    const commits = [
      commit('x1', ['a3']),
      commit('c2', ['c1'], 'wi-3'),
      commit('c1', ['m1'], 'wi-3'),
      commit('m2', ['a3', 'b2'], 'wi-2'),
      commit('b2', ['b1'], 'wi-2'),
      commit('b1', ['m1'], 'wi-2'),
      commit('a3', ['m1']),
      commit('m1', ['a2', 'f2'], 'wi-1'),
      commit('f2', ['f1'], 'wi-1'),
      commit('f1', ['a2'], 'wi-1'),
      commit('a2', ['a1']),
      commit('a1', []),
    ];
    const developments = { 'wi-1': development('wi-1'), 'wi-2': development('wi-2'), 'wi-3': development('wi-3') };
    const rows = buildRows({ commits, developments, defaultTip: 'm2' }, [wip('checkout', 'm2', null), wip('wt-3', 'c2', 'wi-3')], new Set(Object.keys(developments)), true);
    const laid = layoutGraph(rows.filter((r) => r.node).map((r) => ({ id: r.id, parents: r.parents, color: `lane-of-${r.id}` })));
    const byId = new Map(laid.rows.map((r) => [r.id, r]));

    let headers = 0;
    rows.forEach((row, index) => {
      if (row.node) return;
      headers += 1;
      const above = rows.slice(0, index).reverse().find((r) => r.node);
      const below = rows.slice(index + 1).find((r) => r.node);
      const passing = above ? bottomEdge(byId.get(above.id)!) : [];
      // What leaves the row above is what enters the row below, so the header may draw it straight.
      expect(passing, row.id).toEqual(topEdge(byId.get(below!.id)!));
      expect(paths(graphCell({ passing }, laid.width)), row.id).toEqual(passing.map((lane) => [`M${laneX(lane.column)} 0V34`, `stroke: ${lane.color}`]));
      if (above) expect(passing.length, `${row.id} has lanes crossing it`).toBeGreaterThan(1);
    });
    expect(headers).toBe(3);
  });
});
