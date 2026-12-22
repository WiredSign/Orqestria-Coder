import { describe, expect, it } from 'vitest';
import { layoutGraph, type GraphNode, type LayoutRow, type LayoutState, type Segment } from '../app/gitLayout';

const node = (id: string, parents: string[], color = 'main'): GraphNode => ({ id, parents, color });
const seg = (kind: Segment['kind'], from: number, to: number, half: Segment['half'], color: string): Segment => ({ from, to, kind, color, half });
const columns = (rows: LayoutRow[]) => rows.map((row) => row.column);

describe('Git graph lane layout', () => {
  it('keeps a linear history in column 0', () => {
    const { rows, state, width } = layoutGraph([node('c3', ['c2']), node('c2', ['c1']), node('c1', [])]);
    expect(columns(rows)).toEqual([0, 0, 0]);
    expect(width).toBe(1);
    expect(state.lanes).toEqual([]);
    // The tip has only a line down, the middle commit a line in and out, the root only a line in.
    expect(rows[0]?.segments).toEqual([seg('continue', 0, 0, 'bottom', 'main')]);
    expect(rows[1]?.segments).toEqual([seg('continue', 0, 0, 'top', 'main'), seg('continue', 0, 0, 'bottom', 'main')]);
    expect(rows[2]?.segments).toEqual([seg('continue', 0, 0, 'top', 'main')]);
  });

  it('draws a lone root as a dot without lines', () => {
    const { rows, state, width } = layoutGraph([node('only', [])]);
    expect(rows).toEqual([{ id: 'only', column: 0, color: 'main', segments: [] }]);
    expect(width).toBe(1);
    expect(state.lanes).toEqual([]);
  });

  it('puts a --no-ff merge\'s second parent chain in column 1 and closes it at the fork point', () => {
    const { rows, state, width } = layoutGraph([
      node('M', ['A2', 'F2'], 'main'),
      node('F2', ['F1'], 'feat'),
      node('A2', ['A1'], 'main'),
      node('F1', ['A1'], 'feat'),
      node('A1', [], 'main'),
    ]);
    expect(columns(rows)).toEqual([0, 1, 0, 1, 0]);
    expect(width).toBe(2);
    expect(state.lanes).toEqual([]);
    // The merge opens column 1 with a line down to it, in its own colour.
    expect(rows[0]?.segments).toEqual([seg('continue', 0, 0, 'bottom', 'main'), seg('start', 0, 1, 'bottom', 'main')]);
    // The fork point takes column 0 and the feature lane ends into it.
    expect(rows[4]?.segments).toEqual([seg('continue', 0, 0, 'top', 'main'), seg('end', 1, 0, 'top', 'feat')]);
  });

  it('gives two WIP rows whose parents are two different branch heads two columns', () => {
    const nodes = [
      node('wip:one', ['headA'], 'wip-one'),
      node('wip:two', ['headB'], 'wip-two'),
      node('headA', [], 'a'),
      node('headB', [], 'b'),
    ];
    const { rows, state, width } = layoutGraph(nodes);
    expect(columns(rows)).toEqual([0, 1, 0, 1]);
    expect(width).toBe(2);
    expect(state.lanes).toEqual([]);
    // The second WIP row passes the first one's lane on its way.
    expect(rows[1]?.segments).toEqual([seg('continue', 0, 0, 'full', 'wip-one'), seg('continue', 1, 1, 'bottom', 'wip-two')]);
    // The finished lane leaves a gap that is kept until trailing gaps can be dropped.
    expect(layoutGraph(nodes.slice(0, 3)).state.lanes).toEqual([null, { awaiting: 'headB', color: 'wip-two' }]);
  });

  it('opens a lane for each parent of an octopus merge with three parents', () => {
    const { rows, state, width } = layoutGraph([
      node('O', ['A', 'B', 'C'], 'main'),
      node('A', ['Z'], 'main'),
      node('B', ['Z'], 'b'),
      node('C', ['Z'], 'c'),
      node('Z', [], 'main'),
    ]);
    expect(columns(rows)).toEqual([0, 0, 1, 2, 0]);
    expect(width).toBe(3);
    expect(rows[0]?.segments).toEqual([
      seg('continue', 0, 0, 'bottom', 'main'),
      seg('start', 0, 1, 'bottom', 'main'),
      seg('start', 0, 2, 'bottom', 'main'),
    ]);
    // Both extra lanes are still there until the base commit closes them into column 0.
    expect(rows[3]?.segments).toEqual([
      seg('continue', 0, 0, 'full', 'main'),
      seg('continue', 1, 1, 'full', 'b'),
      seg('continue', 2, 2, 'top', 'main'),
      seg('continue', 2, 2, 'bottom', 'c'),
    ]);
    expect(rows[4]?.segments).toEqual([
      seg('continue', 0, 0, 'top', 'main'),
      seg('end', 1, 0, 'top', 'b'),
      seg('end', 2, 0, 'top', 'c'),
    ]);
    expect(state.lanes).toEqual([]);
  });

  it('joins an octopus parent that another lane already waits for instead of opening a second lane', () => {
    const { rows, state } = layoutGraph([
      node('X', ['B'], 'other'),
      node('O', ['A', 'B', 'C'], 'main'),
      node('A', [], 'main'),
      node('B', [], 'other'),
      node('C', [], 'main'),
    ]);
    // X waits for B in column 0, so the octopus gets column 1; its B parent merges into column 0 and C opens column 2.
    expect(columns(rows)).toEqual([0, 1, 1, 0, 2]);
    expect(rows[1]?.segments).toEqual([
      seg('continue', 0, 0, 'full', 'other'),
      seg('continue', 1, 1, 'bottom', 'main'),
      seg('merge', 1, 0, 'bottom', 'other'),
      seg('start', 1, 2, 'bottom', 'main'),
    ]);
    expect(state.lanes).toEqual([]);
  });

  it('ends the second lane into the first when two children share a parent', () => {
    const { rows, state, width } = layoutGraph([node('C1', ['P'], 'one'), node('C2', ['P'], 'two'), node('P', [], 'main')]);
    expect(columns(rows)).toEqual([0, 1, 0]);
    expect(width).toBe(2);
    expect(rows[2]?.segments).toEqual([seg('continue', 0, 0, 'top', 'one'), seg('end', 1, 0, 'top', 'two')]);
    expect(state.lanes).toEqual([]);
  });

  it('keeps a lane\'s colour from the node that opened it and lets each node colour the lane it continues', () => {
    const { rows } = layoutGraph([
      node('T', ['U'], 'red'),
      node('U', ['V'], 'blue'),
      node('V', [], 'green'),
    ]);
    expect(rows[1]?.segments).toEqual([seg('continue', 0, 0, 'top', 'red'), seg('continue', 0, 0, 'bottom', 'blue')]);
    expect(rows[2]?.segments).toEqual([seg('continue', 0, 0, 'top', 'blue')]);

    // A merge opens the second parent's lane in the merge's colour; the parent that takes it over recolours what follows.
    const merged = layoutGraph([node('M', ['A', 'F'], 'gold'), node('F', ['B'], 'teal'), node('A', ['B'], 'gold'), node('B', [], 'gold')]).rows;
    expect(merged[1]?.segments).toEqual([
      seg('continue', 0, 0, 'full', 'gold'),
      seg('continue', 1, 1, 'top', 'gold'),
      seg('continue', 1, 1, 'bottom', 'teal'),
    ]);
    expect(merged[2]?.segments).toEqual([
      seg('continue', 1, 1, 'full', 'teal'),
      seg('continue', 0, 0, 'top', 'gold'),
      seg('continue', 0, 0, 'bottom', 'gold'),
    ]);
    expect(merged[3]?.segments).toEqual([seg('continue', 0, 0, 'top', 'gold'), seg('end', 1, 0, 'top', 'teal')]);
  });

  describe('lane colours per parent', () => {
    it('colours the lane to each parent as given while the dot keeps the node\'s colour', () => {
      // A folded development on the default chain: its first parent stays on the default lane, its loop takes its own colour.
      const { rows, state } = layoutGraph([
        { id: 'dev:x', parents: ['A2', 'A1'], color: 'dev', laneColors: ['accent', 'dev'] },
        node('A2', ['A1'], 'accent'),
        node('A1', [], 'accent'),
      ]);
      expect(rows[0]).toEqual({ id: 'dev:x', column: 0, color: 'dev', segments: [seg('continue', 0, 0, 'bottom', 'accent'), seg('start', 0, 1, 'bottom', 'dev')] });
      expect(rows[1]?.segments).toEqual([seg('continue', 1, 1, 'full', 'dev'), seg('continue', 0, 0, 'top', 'accent'), seg('continue', 0, 0, 'bottom', 'accent')]);
      expect(rows[2]?.segments).toEqual([seg('continue', 0, 0, 'top', 'accent'), seg('end', 1, 0, 'top', 'dev')]);
      expect(state.lanes).toEqual([]);
    });

    it('falls back to the node\'s colour for a parent without one, and keeps the first listing of a parent named twice', () => {
      const short = layoutGraph([{ id: 'M', parents: ['A', 'B', 'C'], color: 'node', laneColors: ['accent'] }]).rows[0];
      expect(short?.segments).toEqual([seg('continue', 0, 0, 'bottom', 'accent'), seg('start', 0, 1, 'bottom', 'node'), seg('start', 0, 2, 'bottom', 'node')]);
      const twice = layoutGraph([{ id: 'M', parents: ['A', 'B', 'A'], color: 'node', laneColors: ['first', 'second', 'third'] }]).rows[0];
      expect(twice?.segments).toEqual([seg('continue', 0, 0, 'bottom', 'first'), seg('start', 0, 1, 'bottom', 'second')]);
    });

    it('still joins a lane that already waits for a parent in that lane\'s colour', () => {
      const { rows } = layoutGraph([node('X', ['B'], 'other'), { id: 'M', parents: ['A', 'B'], color: 'node', laneColors: ['accent', 'loop'] }]);
      expect(rows[1]?.segments).toEqual([seg('continue', 0, 0, 'full', 'other'), seg('continue', 1, 1, 'bottom', 'accent'), seg('merge', 1, 0, 'bottom', 'other')]);
    });
  });

  it('ignores a parent that is listed twice', () => {
    const { rows, state } = layoutGraph([node('A', ['P', 'Q', 'P']), node('P', []), node('Q', [])]);
    expect(rows[0]?.segments).toEqual([seg('continue', 0, 0, 'bottom', 'main'), seg('start', 0, 1, 'bottom', 'main')]);
    expect(layoutGraph([node('B', ['P', 'P'])]).rows[0]?.segments).toEqual([seg('continue', 0, 0, 'bottom', 'main')]);
    expect(state.lanes).toEqual([]);
  });

  it('does not change the state it is given', () => {
    const given: LayoutState = {
      lanes: [null, { awaiting: 'a', color: 'x' }, null, { awaiting: 'b', color: 'y' }],
      reserved: { awaiting: 'r', color: 'z' },
    };
    const copy = structuredClone(given);
    layoutGraph([node('a', ['c']), node('r', ['d']), node('b', [])], given);
    expect(given).toEqual(copy);
  });

  describe('a reserved column 0 for the default branch', () => {
    const reserve = (awaiting: string): LayoutState => ({ lanes: [], reserved: { awaiting, color: 'accent' } });

    it('puts the default checkout\'s WIP row on column 0 while a task\'s WIP row starts at column 1', () => {
      const { rows, state, width } = layoutGraph(
        [
          node('wip:task', ['T'], 'task'),
          node('wip:checkout', ['M'], 'accent'),
          node('T', ['B'], 'task'),
          node('M', ['B'], 'accent'),
          node('B', [], 'accent'),
        ],
        reserve('wip:checkout'),
      );
      expect(columns(rows)).toEqual([1, 0, 1, 0, 0]);
      expect(width).toBe(2);
      // Nothing is drawn in column 0 above the WIP row, and the WIP row has no line above its dot.
      expect(rows[0]?.segments).toEqual([seg('continue', 1, 1, 'bottom', 'task')]);
      expect(rows[1]?.segments).toEqual([seg('continue', 1, 1, 'full', 'task'), seg('continue', 0, 0, 'bottom', 'accent')]);
      expect(rows[2]?.segments).toEqual([
        seg('continue', 0, 0, 'full', 'accent'),
        seg('continue', 1, 1, 'top', 'task'),
        seg('continue', 1, 1, 'bottom', 'task'),
      ]);
      expect(rows[3]?.segments).toEqual([
        seg('continue', 1, 1, 'full', 'task'),
        seg('continue', 0, 0, 'top', 'accent'),
        seg('continue', 0, 0, 'bottom', 'accent'),
      ]);
      expect(rows[4]?.segments).toEqual([seg('continue', 0, 0, 'top', 'accent'), seg('end', 1, 0, 'top', 'task')]);
      expect(state).toEqual({ lanes: [], reserved: null });
    });

    it('starts column 0 at the default tip when the tip is the first row, with no stub above it', () => {
      const { rows, state } = layoutGraph([node('M', ['B'], 'accent'), node('T', ['B'], 'task'), node('B', [], 'accent')], reserve('M'));
      expect(columns(rows)).toEqual([0, 1, 0]);
      expect(rows[0]?.segments).toEqual([seg('continue', 0, 0, 'bottom', 'accent')]);
      expect(rows[1]?.segments).toEqual([seg('continue', 0, 0, 'full', 'accent'), seg('continue', 1, 1, 'bottom', 'task')]);
      expect(rows[2]?.segments).toEqual([seg('continue', 0, 0, 'top', 'accent'), seg('end', 1, 0, 'top', 'task')]);
      expect(state).toEqual({ lanes: [], reserved: null });
    });

    it('leaves column 0 empty until the default tip comes, with the rows before it starting at column 1', () => {
      const nodes = [node('wip:task', ['T'], 'task'), node('T', ['B'], 'task'), node('M', ['B'], 'accent'), node('B', [], 'accent')];
      const { rows, state, width } = layoutGraph(nodes, reserve('M'));
      expect(columns(rows)).toEqual([1, 1, 0, 0]);
      expect(width).toBe(2);
      expect(rows[0]?.segments).toEqual([seg('continue', 1, 1, 'bottom', 'task')]);
      expect(rows[1]?.segments).toEqual([seg('continue', 1, 1, 'top', 'task'), seg('continue', 1, 1, 'bottom', 'task')]);
      expect(rows[2]?.segments).toEqual([seg('continue', 1, 1, 'full', 'task'), seg('continue', 0, 0, 'bottom', 'accent')]);
      expect(rows[3]?.segments).toEqual([seg('continue', 0, 0, 'top', 'accent'), seg('end', 1, 0, 'top', 'task')]);
      expect(state).toEqual({ lanes: [], reserved: null });
      // Between pages the reservation is kept, with column 0 as an empty slot.
      expect(layoutGraph(nodes.slice(0, 2), reserve('M')).state).toEqual({
        lanes: [null, { awaiting: 'B', color: 'task' }],
        reserved: { awaiting: 'M', color: 'accent' },
      });
    });

    it('ends the lanes that wait for the reserved node into column 0', () => {
      const { rows } = layoutGraph([node('wip:task', ['M'], 'task'), node('M', ['B'], 'accent'), node('B', [], 'accent')], reserve('M'));
      expect(columns(rows)).toEqual([1, 0, 0]);
      expect(rows[1]?.segments).toEqual([seg('end', 1, 0, 'top', 'task'), seg('continue', 0, 0, 'bottom', 'accent')]);
    });

    it('lets a reserved root end column 0 at once', () => {
      const { rows, state } = layoutGraph([node('T', ['B'], 'task'), node('M', [], 'accent'), node('B', [], 'task')], reserve('M'));
      expect(columns(rows)).toEqual([1, 0, 1]);
      expect(rows[1]?.segments).toEqual([seg('continue', 1, 1, 'full', 'task')]);
      expect(state).toEqual({ lanes: [], reserved: null });
    });
  });

  describe('over a long history', () => {
    // A seeded pseudo-random history in child-before-parent order, with merges, octopus merges and forks;
    // with `laneColors`, every third node colours the lanes to its parents itself.
    function history(count: number, laneColors = false): GraphNode[] {
      let seed = 20261019;
      const next = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const palette = ['red', 'green', 'blue', 'gold'];
      return Array.from({ length: count }, (_, i) => {
        // Parents come from the next few nodes, so lanes overlap; the last node is a root.
        const reach = Math.min(6, count - i - 1);
        const wanted = Math.min(reach, next() < 0.15 ? 2 + Math.floor(next() * 2) : 1);
        const parents = new Set<string>();
        while (parents.size < wanted) parents.add(`n${i + 1 + Math.floor(next() * reach)}`);
        const own = node(`n${i}`, [...parents], palette[i % palette.length] ?? 'red');
        return laneColors && i % 3 === 0 ? { ...own, laneColors: own.parents.map((_, p) => `lane-${i}-${p}`) } : own;
      });
    }

    /** The lanes (column and colour) at a row's top or bottom edge, as sorted keys. */
    function edgeLanes(row: LayoutRow, edge: 'top' | 'bottom'): string[] {
      const keys = row.segments.flatMap((s) => {
        if (edge === 'top') return (s.kind === 'continue' && s.half !== 'bottom') || s.kind === 'end' ? [`${s.from}:${s.color}`] : [];
        if (s.kind === 'continue') return s.half !== 'top' ? [`${s.from}:${s.color}`] : [];
        return s.kind === 'start' || s.kind === 'merge' ? [`${s.to}:${s.color}`] : [];
      });
      return [...new Set(keys)].sort();
    }

    /** Follows every line that leaves a dot downwards through the rows' segments to the dot where it ends. */
    function tracedEdges(rows: LayoutRow[]): string[] {
      const edges: string[] = [];
      rows.forEach((row, start) => {
        const leaving = row.segments.flatMap((s) => ((s.kind === 'continue' && s.half === 'bottom') || s.kind === 'start' || s.kind === 'merge' ? [s.to] : []));
        for (const entry of leaving) {
          let column = entry;
          for (let at = start + 1; ; at += 1) {
            const next = rows[at];
            if (!next) {
              edges.push(`${row.id}>(open)`);
              break;
            }
            const hits = next.segments.filter((s) => s.from === column && ((s.kind === 'continue' && s.half !== 'bottom') || s.kind === 'end'));
            expect(hits, `a line from ${row.id} in column ${column} reaches ${next.id}`).toHaveLength(1);
            if (hits[0]?.kind === 'continue' && hits[0].half === 'full') continue;
            edges.push(`${row.id}>${next.id}`);
            break;
          }
        }
      });
      return edges.sort();
    }

    const reservedAtNine: LayoutState = { lanes: [], reserved: { awaiting: 'n9', color: 'accent' } };
    const starts: Array<[string, LayoutState | undefined]> = [
      ['no reserved column', undefined],
      ['a reserved column 0', reservedAtNine],
    ];

    describe.each(starts)('with %s', (_name, start) => {
      it('gives the same rows and state when a page is appended as when both pages are laid out at once', () => {
        const nodes = history(60);
        const whole = layoutGraph(nodes, start);
        expect(nodes.some((n) => n.parents.length > 2)).toBe(true);
        expect(whole.width).toBeGreaterThan(2);
        for (let split = 0; split <= nodes.length; split += 1) {
          const first = layoutGraph(nodes.slice(0, split), start);
          const second = layoutGraph(nodes.slice(split), first.state);
          expect([...first.rows, ...second.rows]).toEqual(whole.rows);
          expect(second.state).toEqual(whole.state);
          expect(Math.max(first.width, second.width)).toBe(whole.width);
        }
      });

      it('loses no lane: every awaited parent is reached by the end of a complete history', () => {
        expect(layoutGraph(history(200), start).state).toEqual({ lanes: [], reserved: null });
      });

      it('leaves each row at the columns and colours the next row is entered at', () => {
        const { rows } = layoutGraph(history(200), start);
        for (let i = 0; i + 1 < rows.length; i += 1) {
          const [row, next] = [rows[i], rows[i + 1]];
          if (!row || !next) throw new Error('rows ran out');
          expect({ before: next.id, lanes: edgeLanes(row, 'bottom') }).toEqual({ before: next.id, lanes: edgeLanes(next, 'top') });
        }
      });

      it('draws every edge from a commit to exactly its parent\'s dot', () => {
        const nodes = history(200);
        const { rows } = layoutGraph(nodes, start);
        const expected = nodes.flatMap((n) => [...new Set(n.parents)].map((parent) => `${n.id}>${parent}`)).sort();
        expect(tracedEdges(rows)).toEqual(expected);
      });
    });

    it('keeps lanes continuous and every edge traceable when nodes colour the lanes to their parents', () => {
      const nodes = history(200, true);
      const { rows, state } = layoutGraph(nodes, reservedAtNine);
      expect(state).toEqual({ lanes: [], reserved: null });
      for (let i = 0; i + 1 < rows.length; i += 1) {
        const [row, next] = [rows[i], rows[i + 1]];
        if (!row || !next) throw new Error('rows ran out');
        expect({ before: next.id, lanes: edgeLanes(row, 'bottom') }).toEqual({ before: next.id, lanes: edgeLanes(next, 'top') });
      }
      expect(tracedEdges(rows)).toEqual(nodes.flatMap((n) => [...new Set(n.parents)].map((parent) => `${n.id}>${parent}`)).sort());
      // The lines a node draws out of its dot carry the colours it gave, except a join into a lane that already waited.
      for (const [index, n] of nodes.entries()) {
        if (!n.laneColors) continue;
        for (const s of rows[index]?.segments ?? []) {
          if (s.kind === 'start' || (s.kind === 'continue' && s.half === 'bottom')) expect(s.color).toMatch(new RegExp(`^lane-${index}-`));
        }
      }
    });

    it('draws nothing in column 0 before the reserved node, and no line above its dot', () => {
      const { rows } = layoutGraph(history(60), reservedAtNine);
      const at = rows.findIndex((row) => row.id === 'n9');
      expect(at).toBe(9);
      for (const row of rows.slice(0, at)) {
        expect(row.column).toBeGreaterThan(0);
        expect(row.segments.every((s) => s.from > 0 && s.to > 0)).toBe(true);
      }
      expect(rows[at]?.column).toBe(0);
      expect(rows[at]?.segments.some((s) => s.kind === 'continue' && s.from === 0 && s.half !== 'bottom')).toBe(false);
    });

    it('carries the open lanes of an unfinished page into the next one', () => {
      const first = layoutGraph([node('a', ['b']), node('x', ['y'])]);
      expect(first.state.lanes).toEqual([{ awaiting: 'b', color: 'main' }, { awaiting: 'y', color: 'main' }]);
      const second = layoutGraph([node('b', []), node('y', [])], first.state);
      expect(columns(second.rows)).toEqual([0, 1]);
      expect(second.rows[0]?.segments).toEqual([seg('continue', 1, 1, 'full', 'main'), seg('continue', 0, 0, 'top', 'main')]);
      expect(second.width).toBe(2);
    });
  });
});
