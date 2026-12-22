/**
 * Drawing of the Git page's graph column: one small SVG per row from its `LayoutRow`
 * (geometry in gitLayout.ts). Commit and uncommitted rows are 34 px high, development rows 44 px,
 * and lanes 16 px apart; a row's segments keep their geometry about the row's middle whatever its
 * height. git.css styles the lines and dots, the colours come with the segments.
 *
 * A collapsed development (GIT-VIEW-DESIGN.md "Compact mode") puts the heads of its agents on its
 * line, as HTML over the SVG: a development that came back into the default branch is a loop out
 * of the default lane and back into it at its merge point, the heads against its outer side; one
 * still on its own lane has the heads in place of its dot. The page's toggle (the merge point, or a
 * small circle above the heads) is placed on the line the same way.
 */
import type { GitAgentHead } from '../src/client/api';
import { h } from '../src/dom';
import { renderAvatar } from '../src/render/card';
import type { LayoutRow, Segment } from './gitLayout';

export const ROW_HEIGHT = 34;
export const DEVELOPMENT_ROW_HEIGHT = 44;
export const LANE_WIDTH = 16;
/** Heads drawn on a development's line; the others are counted ("+2"). */
export const LINE_HEADS = 3;

/** How a row's dot looks: merges and uncommitted changes are hollow, a development's dot is larger with a white ring. */
export type DotKind = 'commit' | 'merge' | 'wip' | 'development';

/** A lane at a row's edge. */
export interface EdgeLane {
  column: number;
  color: string;
}

/** What sits on a development's line: the heads of its agents and the page's toggle. */
export interface LineMarks {
  agents: GitAgentHead[];
  toggle: HTMLElement | null;
}

const SVG = 'http://www.w3.org/2000/svg';
/** How far a curve's control points reach into its half of the row, in whole pixels. */
const BEND = 10;
/** Where a development row's toggle (a loop's merge point) and its heads sit, from the row's top. */
const TOGGLE_Y = 12;
const HEADS_Y = 28;
/** How far a loop's bends reach from the bottom edge and from the merge point to its straight outer side. */
const LOOP_BEND = 10;
/** Between a loop's outer side and the first head. */
const LOOP_GAP = 3;
/** A head's size, how far the next one starts to its right, and the "+n" after them (git.css sizes them). */
const HEAD_SIZE = 18;
const HEAD_STEP = 12;
const MORE_GAP = 4;
const MORE_WIDTH = 22;

/** The x of a lane's centre. */
export const laneX = (column: number) => LANE_WIDTH / 2 + column * LANE_WIDTH;

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  return el;
}

/** A segment's path in the box of a row `height` high. */
export function segmentPath(segment: Segment, height = ROW_HEIGHT): string {
  const mid = height / 2;
  const [from, to] = [laneX(segment.from), laneX(segment.to)];
  if (segment.kind === 'continue') {
    const [top, bottom] = segment.half === 'top' ? [0, mid] : segment.half === 'bottom' ? [mid, height] : [0, height];
    return `M${from} ${top}V${bottom}`;
  }
  // Curves that leave and arrive vertically, so they meet the straight lanes without a kink.
  if (segment.kind === 'end') return `M${from} 0C${from} ${BEND} ${to} ${mid - BEND} ${to} ${mid}`;
  return `M${from} ${mid}C${from} ${mid + BEND} ${to} ${height - BEND} ${to} ${height}`;
}

/** The lanes leaving a row at its bottom edge, by column: what crosses a row without a dot just below it. */
export function bottomEdge(row: LayoutRow): EdgeLane[] {
  const lanes = new Map<number, string>();
  for (const segment of row.segments) {
    // A merge joins a lane that already runs through the row.
    if ((segment.kind === 'continue' && segment.half !== 'top') || segment.kind === 'start') lanes.set(segment.to, segment.color);
  }
  return [...lanes].sort(([a], [b]) => a - b).map(([column, color]) => ({ column, color }));
}

/**
 * The column of a loop: the first right of column 0 that no segment of the row occupies, so its
 * outer side never runs over a lane passing through (a curve occupies every column it crosses).
 */
export function loopColumn(row: LayoutRow): number {
  const taken = new Set<number>();
  for (const { from, to } of row.segments) for (let column = Math.min(from, to); column <= Math.max(from, to); column++) taken.add(column);
  let column = 1;
  while (taken.has(column)) column += 1;
  return column;
}

/**
 * A loop out of column 0 at the bottom edge, bending out to `column`, straight up its outer side
 * (level with the heads), and bending back into column 0 at the merge point. Each bend leaves and
 * arrives vertically, like the lanes' curves.
 */
export function loopPath(column: number, height = DEVELOPMENT_ROW_HEIGHT): string {
  const [x0, x] = [laneX(0), laneX(column)];
  const [low, high] = [height - LOOP_BEND, TOGGLE_Y + LOOP_BEND];
  return `M${x0} ${height}C${x0} ${height - 6} ${x} ${low + 6} ${x} ${low}V${high}C${x} ${high - 6} ${x0} ${TOGGLE_Y + 6} ${x0} ${TOGGLE_Y}`;
}

/**
 * The x of the first head's centre: beside a loop's outer side in `column` (the loop stays in view),
 * or on a development's own lane, in place of its dot.
 */
export const headsX = (column: number, loop: boolean): number => laneX(column) + (loop ? LOOP_GAP + HEAD_SIZE / 2 : 0);

/** How far right, in pixels, the heads of `count` agents reach when the first one's centre is at `x`. */
export function headsRight(x: number, count: number): number {
  const shown = Math.min(count, LINE_HEADS);
  return x + HEAD_SIZE / 2 + Math.max(0, shown - 1) * HEAD_STEP + (count > LINE_HEADS ? MORE_GAP + MORE_WIDTH : 0);
}

/** An element placed on the line at (x, y) of the cell; git.css centres it there (the heads: their first head). */
function place(el: HTMLElement, x: number, y: number): HTMLElement {
  el.setAttribute('style', `left: ${x}px; top: ${y}px`); // i18n-ignore: CSS
  return el;
}

/** Up to three overlapping heads, each named, then "+n" naming the others. */
function lineHeads(agents: GitAgentHead[]): HTMLElement {
  const shown = agents.slice(0, LINE_HEADS).map((agent) => {
    const avatar = renderAvatar(agent, agent.name);
    avatar.setAttribute('role', 'img');
    avatar.setAttribute('aria-label', agent.name);
    return avatar;
  });
  const rest = agents.slice(LINE_HEADS);
  return h('span', { class: 'git-line-heads' }, ...shown,
    rest.length ? h('span', { class: 'git-line-heads__more', title: rest.map((agent) => agent.name).join(', ') }, `+${rest.length}`) : null);
}

export type CellLayout =
  /** A row of the layout with its dot. */
  | { row: LayoutRow; dot: DotKind }
  /** A collapsed development that came back into the default branch (`GitRow.loop`): no dot, a loop. */
  | { row: LayoutRow; loop: true }
  /** A row without a dot (an expanded development's header): the lanes passing straight through, and where its toggle goes. */
  | { passing: EdgeLane[]; toggleColumn?: number };

/**
 * The graph cell of a row `width` lanes wide and `height` high: its segments and dot, a loop, or
 * the lanes passing a header. With `marks` (a development row) the heads and the toggle go on the
 * line: on a loop, the toggle is its merge point on column 0 in the row's upper part and the heads
 * sit against its outer side, the loop in full view; on a development's own lane the heads replace its dot, the toggle
 * just above them (no heads: the toggle takes the dot's place); on a header, the toggle sits in the
 * middle of `toggleColumn`.
 */
export function graphCell(layout: CellLayout, width: number, options: { height?: number; marks?: LineMarks } = {}): HTMLElement {
  const height = options.height ?? ROW_HEIGHT;
  const mid = height / 2;
  const marks = options.marks ?? null;
  const box = svg('svg', { class: 'git-graph', width: width * LANE_WIDTH, height, viewBox: `0 0 ${width * LANE_WIDTH} ${height}`, 'aria-hidden': 'true', focusable: 'false' });
  const cell = h('div', { class: 'git-cell git-cell--graph' }, box);
  const line = (d: string, color: string) => box.appendChild(svg('path', { d, class: 'git-graph__line', style: `stroke: ${color}` })); // i18n-ignore: CSS
  const heads = (x: number, y: number) => {
    if (marks?.agents.length) cell.appendChild(place(lineHeads(marks.agents), x, y));
  };
  const toggle = (column: number, y: number) => {
    if (marks?.toggle) cell.appendChild(place(marks.toggle, laneX(column), y));
  };

  if ('passing' in layout) {
    for (const lane of layout.passing) line(`M${laneX(lane.column)} 0V${height}`, lane.color);
    if (layout.toggleColumn !== undefined) toggle(layout.toggleColumn, mid);
    return cell;
  }
  const { row } = layout;
  for (const segment of row.segments) line(segmentPath(segment, height), segment.color);
  if ('loop' in layout) {
    // Holding the default branch's tip, the row has no lane above its middle: the branch starts at the merge point.
    const below = row.segments.find((s) => s.kind === 'continue' && s.half === 'bottom' && s.from === 0);
    if (below && !row.segments.some((s) => s.from === 0 && s.to === 0 && s.half !== 'bottom')) line(`M${laneX(0)} ${TOGGLE_Y}V${mid}`, below.color);
    const column = loopColumn(row);
    line(loopPath(column, height), row.color);
    heads(headsX(column, true), HEADS_Y);
    toggle(0, TOGGLE_Y);
    return cell;
  }
  const { dot } = layout;
  if (dot === 'development' && marks) {
    if (marks.agents.length) {
      heads(headsX(row.column, false), HEADS_Y);
      toggle(row.column, TOGGLE_Y);
    } else {
      toggle(row.column, mid);
    }
    return cell;
  }
  // The dot's own colour fills it, or rings it when it is hollow; git.css paints the rest.
  const paint = dot === 'merge' || dot === 'wip' ? 'stroke' : 'fill';
  box.appendChild(svg('circle', {
    class: `git-graph__dot git-graph__dot--${dot}`,
    cx: laneX(row.column),
    cy: mid,
    r: dot === 'development' ? 6 : 4,
    style: `${paint}: ${row.color}`,
  }));
  return cell;
}
