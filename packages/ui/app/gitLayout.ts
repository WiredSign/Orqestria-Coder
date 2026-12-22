/**
 * Lane layout for the Git page's commit graph: which column each commit's dot sits in and which
 * line pieces cross its row. Pure (no DOM); the page draws one small SVG per row from the result.
 *
 * The idea of "open lanes" is the one SourceGit and lazygit (both MIT) use: one pass over the
 * commits in child-before-parent order (git `--topo-order`) over a list of lanes, each waiting for
 * a parent id. This is an own implementation of that idea, written from its description.
 *
 * Because the pass only looks at the lanes left open by the commits before it, a page of commits
 * can be appended with the `state` the previous page returned and gives the same rows as laying
 * out both pages at once. Uncommitted changes are nodes too (`id: 'wip:<scope>'`, `parents: [head]`).
 *
 * Geometry of a row, for the renderer: the dot sits at the middle of the row in column `column`;
 * `top` runs from the row's top edge to the dot, `bottom` from the dot to the bottom edge and
 * `full` from edge to edge. A `continue` segment is vertical in its column (`from === to`).
 * `end` runs from the top edge in column `from` to the dot in column `to`; `start` and `merge`
 * run from the dot in column `from` to the bottom edge in column `to`. What leaves a row at its
 * bottom edge (column and colour) is exactly what enters the next row at its top edge.
 *
 * The segments of a row come in a fixed order: the lanes passing through (`continue`, `full`, by
 * column), then the lanes arriving at the dot (the node's own `continue` `top` and the `end`
 * segments, by column), then the node's own `continue` `bottom`, then `start` / `merge` in parent
 * order. Draw them in that order.
 *
 * Width: `width` is the number of columns the rows of one call need. When pages are appended, the
 * width of the whole graph is the largest `width` over the pages; take that maximum before sizing
 * the SVGs, so every row has the same width.
 *
 * Column 0 and the default branch: the layout itself gives column 0 to whichever node comes first.
 * To keep the default branch in the leftmost lane the caller reserves column 0 for the first node
 * on the default branch's chain (see `LayoutState.reserved` and `layoutGraph`).
 */

export interface GraphNode {
  id: string;
  parents: string[];
  /** Colours the dot, and the lanes the node continues or opens to its parents unless `laneColors` says otherwise. */
  color: string;
  /**
   * Aligned to `parents`: the colour of the lane the node continues to that parent (the first) or
   * opens for it (the others). A missing entry is `color`. A parent listed twice keeps its first
   * entry; a parent that another lane already waits for joins that lane in that lane's colour.
   */
  laneColors?: string[];
}

export interface Segment {
  from: number;
  to: number;
  /**
   * continue: a lane running straight through, into or out of the dot.
   * end: a lane that also waited for this commit joins its dot.
   * start: a further parent opens a new lane.
   * merge: a further parent joins a lane that already waits for it.
   */
  kind: 'continue' | 'start' | 'end' | 'merge';
  color: string;
  half: 'top' | 'bottom' | 'full';
}

export interface LayoutRow {
  id: string;
  column: number;
  color: string;
  segments: Segment[];
}

/**
 * The lanes still open after the last laid out row; pass it to lay out the next page.
 *
 * `reserved` holds column 0 for the node whose id it awaits. While it is set, column 0 draws
 * nothing and no other node or lane takes it. That node then takes column 0 with no line above its
 * dot and `reserved` becomes null; from then on column 0 is a lane like any other. The colour is
 * not drawn (nothing is drawn in a reserved column and the node's own colour takes over), it only
 * gives a reservation the shape of a lane. Start without a reservation with `reserved: null`.
 */
export interface LayoutState {
  lanes: Array<{ awaiting: string; color: string } | null>;
  reserved: { awaiting: string; color: string } | null;
}

type Lane = NonNullable<LayoutState['lanes'][number]>;

/** The first free slot at or after `from`; a slot past the end is free. */
const firstFreeSlot = (lanes: Array<Lane | null>, from: number): number => {
  let slot = from;
  while (lanes[slot]) slot += 1;
  return slot;
};

/**
 * Colours: a lane keeps the colour it was opened in (by a branch tip, or by a merge for its further
 * parents) until a node takes it over; that node then decides the colour of the lane it continues
 * to its first parent (`laneColors[0]`, else its `color`). A line that joins an existing lane has
 * that lane's colour.
 */
function placeNode(node: GraphNode, lanes: Array<Lane | null>, reserved: Lane | null): LayoutRow {
  const segments: Segment[] = [];
  const takesReserved = reserved?.awaiting === node.id;
  // Column 0 stays out of reach of every other node while it is reserved (its slot is null, so no lane waits there).
  const firstOpenColumn = reserved && !takesReserved ? 1 : 0;
  const waiting = lanes.flatMap((lane, index) => (lane?.awaiting === node.id ? [{ index, lane }] : []));
  const column = takesReserved ? 0 : waiting[0]?.index ?? firstFreeSlot(lanes, firstOpenColumn);

  lanes.forEach((lane, index) => {
    if (lane && lane.awaiting !== node.id) segments.push({ from: index, to: index, kind: 'continue', color: lane.color, half: 'full' });
  });
  for (const { index, lane } of waiting) {
    if (index === column) {
      segments.push({ from: column, to: column, kind: 'continue', color: lane.color, half: 'top' });
    } else {
      segments.push({ from: index, to: column, kind: 'end', color: lane.color, half: 'top' });
      lanes[index] = null;
    }
  }

  // Each parent once, with the lane colour of its first listing.
  const parents = node.parents
    .map((parent, index) => ({ parent, color: node.laneColors?.[index] ?? node.color }))
    .filter((entry, index, all) => all.findIndex((other) => other.parent === entry.parent) === index);
  const [first, ...further] = parents;
  if (first === undefined) {
    lanes[column] = null;
  } else {
    lanes[column] = { awaiting: first.parent, color: first.color };
    segments.push({ from: column, to: column, kind: 'continue', color: first.color, half: 'bottom' });
  }
  for (const { parent, color } of further) {
    const joined = lanes.findIndex((lane) => lane?.awaiting === parent);
    const existing = joined === -1 ? null : lanes[joined];
    if (existing) {
      segments.push({ from: column, to: joined, kind: 'merge', color: existing.color, half: 'bottom' });
    } else {
      const slot = firstFreeSlot(lanes, firstOpenColumn);
      lanes[slot] = { awaiting: parent, color };
      segments.push({ from: column, to: slot, kind: 'start', color, half: 'bottom' });
    }
  }

  while (lanes.length > firstOpenColumn && lanes[lanes.length - 1] === null) lanes.pop();
  return { id: node.id, column, color: node.color, segments };
}

/**
 * Lays out `nodes` (child before parent). `state` is the previous page's returned state, or a
 * fresh `{ lanes: [], reserved }`; it is not changed.
 *
 * To keep the default branch leftmost, reserve column 0 for the first node on its chain: the
 * default checkout's WIP row (`wip:checkout`, say) when the checkout is on the default branch and
 * has changes, otherwise the default branch's tip. Rows before that node, such as WIP rows of task
 * worktrees, start at column 1 and draw nothing in column 0. Reserve only a node that is in the
 * list (this page or a later one): a reserved column whose node never comes stays empty.
 */
export function layoutGraph(nodes: GraphNode[], state?: LayoutState): { rows: LayoutRow[]; state: LayoutState; width: number } {
  const lanes: Array<Lane | null> = state ? [...state.lanes] : [];
  let reserved = state?.reserved ?? null;
  if (reserved && lanes.length === 0) lanes.push(null);

  const rows = nodes.map((node) => {
    const row = placeNode(node, lanes, reserved);
    if (reserved?.awaiting === node.id) reserved = null;
    return row;
  });

  let width = 0;
  for (const row of rows) {
    width = Math.max(width, row.column + 1);
    for (const { from, to } of row.segments) width = Math.max(width, from + 1, to + 1);
  }
  return { rows, state: { lanes, reserved }, width };
}
