/**
 * Knowledge graph view and thumbnail — ContentTrail's knowledge map (resources/views/ads/
 * knowledge-bases/graph.blade.php: dark canvas, glowing nodes, particles flowing along the links,
 * drag, hover tooltip, legend and stats; index.blade.php 533–640: the mini graph thumbnail) drawn
 * from the project's graph (server knowledgeGraph.ts). Beyond ContentTrail: one deterministic,
 * pre-settled layout, each document's own graph as its thumbnail, zoom and pan, the hovered or
 * focused node's neighbours highlighted, a click opens the document or work item, the page's
 * search and type filter dim what does not match, and reduced motion stops the particles.
 */
import { m } from '@orqestria/i18n';
import type { KnowledgeGraph, KnowledgeGraphEdge, KnowledgeGraphNode } from '../src/client/api';
import { h, icon, normalizeText } from '../src/dom';
import { relativeTime } from './dashboard';

const PROJECT_COLOR = '#6366f1';
const TOPIC_COLOR = '#818cf8';
const WORK_ITEM_COLOR = '#38bdf8';
const STALE_COLOR = '#f43f5e';
const TYPE_COLORS: Record<string, string> = {
  spec: '#06b6d4',
  architecture: '#3b82f6',
  adr: '#a78bfa',
  ux: '#f472b6',
  impl_plan: '#34d399',
  impl_note: '#2dd4bf',
  bug: '#fb7185',
  spike: '#fbbf24',
  plan: '#c084fc',
  note: '#94a3b8',
  devlog: '#5eead4',
};

export function nodeColor(node: Pick<KnowledgeGraphNode, 'kind' | 'docType'>): string {
  if (node.kind === 'project') return PROJECT_COLOR;
  if (node.kind === 'topic') return TOPIC_COLOR;
  if (node.kind === 'work_item') return WORK_ITEM_COLOR;
  return TYPE_COLORS[node.docType ?? ''] ?? TYPE_COLORS.spec!;
}

/* ── Color helpers (rgba, no hex+alpha), as in ContentTrail ── */
function hexRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function rgba(hex: string, alpha: number): string {
  const [r, g, b] = hexRgb(hex);
  return `rgba(${r},${g},${b},${alpha})`;
}
function lighten(hex: string, amount: number): string {
  const [r, g, b] = hexRgb(hex);
  return `rgb(${Math.min(255, r + amount)},${Math.min(255, g + amount)},${Math.min(255, b + amount)})`;
}

// ------------------------------------------------------------------ layout

export interface SimNode extends KnowledgeGraphNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
  color: string;
}

export interface SimEdge extends KnowledgeGraphEdge {
  a: SimNode;
  b: SimNode;
}

type GraphShape = Pick<KnowledgeGraph, 'nodes' | 'edges'>;

/** A stable number in [0, 1) per string, so the same graph always lands the same way. */
function unit(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 4294967296;
}

/** Starting positions: the project in the middle, types on a ring, every other node beside its first placed neighbour, outward. */
export function seedLayout(graph: GraphShape): { nodes: SimNode[]; edges: SimEdge[] } {
  const nodes: SimNode[] = graph.nodes.map((n) => ({ ...n, x: 0, y: 0, vx: 0, vy: 0, color: nodeColor(n) }));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges: SimEdge[] = graph.edges.flatMap((e) => {
    const a = byId.get(e.from);
    const b = byId.get(e.to);
    return a && b && a !== b ? [{ ...e, a, b }] : [];
  });
  const neighbours = new Map<SimNode, SimNode[]>();
  for (const e of edges) {
    neighbours.set(e.a, [...(neighbours.get(e.a) ?? []), e.b]);
    neighbours.set(e.b, [...(neighbours.get(e.b) ?? []), e.a]);
  }
  const placed = new Set<SimNode>(nodes.filter((n) => n.kind === 'project'));
  const types = nodes.filter((n) => n.kind === 'doc_type');
  types.forEach((n, i) => {
    const angle = (i / types.length) * Math.PI * 2 - Math.PI / 2;
    n.x = Math.cos(angle) * 150;
    n.y = Math.sin(angle) * 150;
    placed.add(n);
  });
  let frontier = [...placed];
  while (frontier.length) {
    const next: SimNode[] = [];
    for (const parent of frontier) {
      for (const n of neighbours.get(parent) ?? []) {
        if (placed.has(n)) continue;
        const outward = parent.x || parent.y ? Math.atan2(parent.y, parent.x) : unit(n.id) * Math.PI * 2;
        const angle = outward + (unit(n.id) - 0.5) * Math.PI * 1.2;
        const radius = 60 + unit(`${n.id}:r`) * 60;
        n.x = parent.x + Math.cos(angle) * radius;
        n.y = parent.y + Math.sin(angle) * radius;
        placed.add(n);
        next.push(n);
      }
    }
    frontier = next;
  }
  const rest = nodes.filter((n) => !placed.has(n));
  rest.forEach((n, i) => {
    const angle = (i / rest.length) * Math.PI * 2;
    n.x = Math.cos(angle) * 360;
    n.y = Math.sin(angle) * 360;
  });
  return { nodes, edges };
}

/**
 * One step of ContentTrail's physics (repulsion 3000/d², springs to (sizeA + sizeB) · 3.5 scaled
 * by the link's strength, a weak pull to the middle, 0.8 damping), with a speed cap so a crowded
 * start cannot explode. Returns the remaining motion.
 */
export function tick(nodes: SimNode[], edges: SimEdge[], held: SimNode | null = null): number {
  const REPULSION = 3000;
  const ATTRACTION = 0.012;
  const GRAVITY = 0.0008;
  const DAMPING = 0.8;
  const MAX_SPEED = 24;
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i]!;
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j]!;
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      if (!dx && !dy) {
        dx = unit(a.id + b.id) - 0.5;
        dy = unit(b.id + a.id) - 0.5;
      }
      const d = Math.max(1, Math.hypot(dx, dy));
      const f = REPULSION / (d * d);
      const fx = (dx / d) * f;
      const fy = (dy / d) * f;
      a.vx -= fx;
      a.vy -= fy;
      b.vx += fx;
      b.vy += fy;
    }
  }
  for (const e of edges) {
    const dx = e.b.x - e.a.x;
    const dy = e.b.y - e.a.y;
    const d = Math.hypot(dx, dy) || 1;
    const f = (d - (e.a.size + e.b.size) * 3.5) * ATTRACTION * e.strength;
    const fx = (dx / d) * f;
    const fy = (dy / d) * f;
    e.a.vx += fx;
    e.a.vy += fy;
    e.b.vx -= fx;
    e.b.vy -= fy;
  }
  let motion = 0;
  for (const n of nodes) {
    if (n === held) {
      n.vx = 0;
      n.vy = 0;
      continue;
    }
    n.vx = (n.vx - n.x * GRAVITY) * DAMPING;
    n.vy = (n.vy - n.y * GRAVITY) * DAMPING;
    const speed = Math.hypot(n.vx, n.vy);
    if (speed > MAX_SPEED) {
      n.vx *= MAX_SPEED / speed;
      n.vy *= MAX_SPEED / speed;
    }
    n.x += n.vx;
    n.y += n.vy;
    motion += Math.abs(n.vx) + Math.abs(n.vy);
  }
  return motion;
}

/** Runs the physics until the graph is almost still (or the step budget is spent). */
export function settle(nodes: SimNode[], edges: SimEdge[], steps = 360): void {
  for (let i = 0; i < steps; i++) {
    if (tick(nodes, edges) < 0.02 * nodes.length && i > 40) break;
  }
}

export function bounds(nodes: SimNode[]): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x - n.size);
    minY = Math.min(minY, n.y - n.size);
    maxX = Math.max(maxX, n.x + n.size);
    maxY = Math.max(maxY, n.y + n.size);
  }
  return nodes.length ? { minX, minY, maxX, maxY } : { minX: 0, minY: 0, maxX: 0, maxY: 0 };
}

// ------------------------------------------------------------------ document thumbnail

/** A node with its direct neighbours and the links among them: one document's own graph. */
export function neighbourhood(graph: GraphShape, nodeId: string): GraphShape {
  if (!graph.nodes.some((n) => n.id === nodeId)) return { nodes: [], edges: [] };
  const ids = new Set([nodeId]);
  for (const e of graph.edges) {
    if (e.from === nodeId) ids.add(e.to);
    if (e.to === nodeId) ids.add(e.from);
  }
  return { nodes: graph.nodes.filter((n) => ids.has(n.id)), edges: graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to)) };
}

/**
 * Draws one document's own graph (it and its neighbours, the document ringed) into the canvas,
 * sized in device pixels. False when the document has no neighbours or the canvas cannot draw.
 */
export function drawDocumentThumbnail(canvas: HTMLCanvasElement, graph: GraphShape, documentId: string): boolean {
  const focus = `doc:${documentId}`;
  const own = neighbourhood(graph, focus);
  const ctx = own.nodes.length > 1 ? canvas.getContext?.('2d') : null;
  if (!ctx) return false;
  const { nodes, edges } = seedLayout(own);
  settle(nodes, edges, 240);
  const W = canvas.width;
  const H = canvas.height;
  const bg = ctx.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, W * 0.8);
  bg.addColorStop(0, '#12123a');
  bg.addColorStop(1, '#0a0a1a');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  const b = bounds(nodes);
  const pad = Math.min(W, H) * 0.14;
  const scale = Math.min((W - pad * 2) / (b.maxX - b.minX || 1), (H - pad * 2) / (b.maxY - b.minY || 1), 1);
  const offX = W / 2 - ((b.minX + b.maxX) / 2) * scale;
  const offY = H / 2 - ((b.minY + b.maxY) / 2) * scale;
  const at = (n: SimNode) => ({ x: n.x * scale + offX, y: n.y * scale + offY, r: Math.max(1.5, Math.min(n.size * scale, (W * n.size) / 200)) });

  ctx.lineWidth = Math.max(0.8, W / 200);
  for (const e of edges) {
    const a = at(e.a);
    const z = at(e.b);
    ctx.beginPath();
    ctx.strokeStyle = e.stale ? rgba(STALE_COLOR, 0.5) : rgba(e.a.color, 0.45);
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(z.x, z.y);
    ctx.stroke();
  }
  for (const n of nodes) {
    const { x, y, r } = at(n);
    const glow = ctx.createRadialGradient(x, y, 0, x, y, r * 3);
    glow.addColorStop(0, rgba(n.color, 0.4));
    glow.addColorStop(1, rgba(n.color, 0));
    ctx.beginPath();
    ctx.fillStyle = glow;
    ctx.arc(x, y, r * 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.fillStyle = n.color;
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    if (n.id === focus) {
      ctx.beginPath();
      ctx.strokeStyle = 'rgba(255,255,255,0.75)';
      ctx.lineWidth = Math.max(1, W / 96);
      ctx.arc(x, y, r + Math.max(2, W / 32), 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  return true;
}

// ------------------------------------------------------------------ view

export interface KnowledgeGraphViewOptions {
  typeLabel: (docType: string) => string;
  onOpenDocument: (documentId: string) => void;
  onOpenWorkItem: (workItemId: string) => void;
  /** A document type node: show that type's documents. */
  onShowType: (docType: string) => void;
  /** A topic node: search the documents for it. */
  onSearchTopic: (topic: string) => void;
}

export interface KnowledgeGraphView {
  element: HTMLElement;
  /** Dims every node the page's search text and type filter do not match. */
  filter: (query: string, docType: string) => void;
  /** Centres and zooms on a node and keeps it and its neighbours lit until the background is clicked. */
  focus: (nodeId: string) => void;
  destroy: () => void;
}

interface Particle {
  edge: SimEdge;
  t: number;
  speed: number;
  size: number;
  alpha: number;
}

/** A link as a sentence for the text alternative: "{from} has documents of type {to}". */
const RELATION_TEXT: Record<KnowledgeGraphEdge['relation'], (inputs: { from: string; to: string }) => string> = {
  has_type: m.knowledge_graph_rel_has_type,
  contains: m.knowledge_graph_rel_contains,
  mentions: m.knowledge_graph_rel_mentions,
  written_for: m.knowledge_graph_rel_written_for,
  read_by: m.knowledge_graph_rel_read_by,
  pinned_by: m.knowledge_graph_rel_pinned_by,
  built_on: m.knowledge_graph_rel_built_on,
  parent: m.knowledge_graph_rel_parent,
  source_of: m.knowledge_graph_rel_source,
  supersedes: m.knowledge_graph_rel_supersedes,
};
const clipLabel = (text: string, max = 28) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
let viewCount = 0;

export function mountKnowledgeGraph(graph: KnowledgeGraph, options: KnowledgeGraphViewOptions): KnowledgeGraphView {
  const reducedMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const { nodes, edges } = seedLayout(graph);
  settle(nodes, edges);
  const neighbours = new Map<SimNode, Set<SimNode>>(nodes.map((n) => [n, new Set<SimNode>()]));
  for (const e of edges) {
    neighbours.get(e.a)!.add(e.b);
    neighbours.get(e.b)!.add(e.a);
  }
  const particles: Particle[] = edges.flatMap((edge) => Array.from({ length: Math.ceil(edge.strength * 4) }, (_, i) => {
    const seed = `${edge.from}>${edge.to}#${i}`;
    return { edge, t: unit(seed), speed: 0.001 + unit(`${seed}s`) * 0.003, size: 1.5 + unit(`${seed}z`) * 2, alpha: 0.35 + unit(`${seed}a`) * 0.45 };
  }));
  const label = (n: SimNode) => (n.kind === 'doc_type' ? options.typeLabel(n.docType ?? n.label) : n.label);

  // ── DOM ──
  const listId = `kg-relations-${++viewCount}`;
  const canvas = h('canvas', {
    class: 'kg-canvas',
    tabindex: 0,
    role: 'img',
    'aria-label': m.knowledge_graph_canvas_label({ nodes: m.knowledge_graph_nodes({ count: nodes.length }), links: m.knowledge_graph_links({ count: edges.length }) }),
    'aria-describedby': listId,
  });
  const tooltipKind = h('div', { class: 'kg-tooltip__kind' });
  const tooltipLabel = h('div', { class: 'kg-tooltip__label' });
  const tooltipMeta = h('div', { class: 'kg-tooltip__meta' });
  const tooltipHint = h('div', { class: 'kg-tooltip__hint' });
  const tooltip = h('div', { class: 'kg-tooltip', hidden: true, 'aria-hidden': 'true' }, tooltipKind, tooltipLabel, tooltipMeta, tooltipHint);
  const zoomButton = (iconName: string, text: string, run: () => void) => {
    const b = h('button', { type: 'button', class: 'kg-control', 'aria-label': text, title: text }, icon(iconName));
    b.addEventListener('click', run);
    return b;
  };
  const docTypes = [...new Set(nodes.flatMap((n) => (n.kind === 'doc_type' && n.docType ? [n.docType] : [])))];
  const legendItem = (color: string, text: string, swatchClass = 'kg-legend__dot') => h('li', {}, h('span', { class: swatchClass, style: `--kg-color:${color}` }), text);
  const legend = h('ul', { class: 'kg-legend', 'aria-label': m.knowledge_graph_legend() },
    legendItem(PROJECT_COLOR, m.knowledge_graph_project()),
    ...docTypes.map((t) => legendItem(nodeColor({ kind: 'doc_type', docType: t }), options.typeLabel(t))),
    nodes.some((n) => n.kind === 'topic') ? legendItem(TOPIC_COLOR, m.knowledge_graph_topic()) : null,
    nodes.some((n) => n.kind === 'work_item') ? legendItem(WORK_ITEM_COLOR, m.knowledge_graph_work_item()) : null,
    edges.some((e) => e.stale) ? legendItem(STALE_COLOR, m.knowledge_graph_stale_legend(), 'kg-legend__line') : null);
  const stat = (value: number, text: string) => h('div', { class: 'kg-stats__row' }, h('b', {}, String(value)), text);
  const status = h('p', { class: 'visually-hidden', role: 'status' });
  const relations = h('ul', { class: 'visually-hidden', id: listId },
    ...edges.slice(0, 400).map((e) => h('li', {}, (e.relation === 'read_by' && e.stale ? m.knowledge_graph_rel_read_by_stale : RELATION_TEXT[e.relation])({ from: label(e.a), to: label(e.b) }))));
  const element = h('section', { class: 'kg-stage', 'aria-label': m.knowledge_graph_label() },
    h('div', { class: 'kg-header' },
      h('h3', {}, icon('bx-brain'), m.knowledge_graph_title()),
      h('p', {}, m.knowledge_graph_help())),
    canvas,
    tooltip,
    h('div', { class: 'kg-controls' },
      zoomButton('bx-plus', m.knowledge_graph_zoom_in(), () => zoomAt(W / 2, H / 2, 1.25)),
      zoomButton('bx-minus', m.knowledge_graph_zoom_out(), () => zoomAt(W / 2, H / 2, 0.8)),
      zoomButton('bx-expand-alt', m.knowledge_graph_fit(), () => fit())),
    legend,
    h('div', { class: 'kg-stats' }, stat(nodes.length, m.knowledge_graph_stat_nodes()), stat(edges.length, m.knowledge_graph_stat_links()), stat(graph.documents, m.knowledge_graph_stat_documents())),
    status,
    relations);

  // ── Camera: screen = world · scale + (tx, ty) ──
  const ctx = canvas.getContext?.('2d') ?? null;
  let W = 0;
  let H = 0;
  let dpr = 1;
  let scale = 1;
  let tx = 0;
  let ty = 0;
  // Until the person zooms, pans or drags, a resize fits the graph again.
  let adjusted = false;

  function resize(): void {
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    // Keep the point in the middle where it was.
    const cx = W ? (W / 2 - tx) / scale : 0;
    const cy = H ? (H / 2 - ty) / scale : 0;
    dpr = window.devicePixelRatio || 1;
    W = rect.width;
    H = rect.height;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    if (!adjusted) {
      fit();
      if (pendingFocus) centerOn(pendingFocus);
    } else {
      tx = W / 2 - cx * scale;
      ty = H / 2 - cy * scale;
    }
  }

  function fit(): void {
    if (!W) return;
    const b = bounds(nodes);
    const top = 84;
    const bottom = 64;
    const side = 48;
    scale = Math.max(0.2, Math.min((W - side * 2) / (b.maxX - b.minX + 120 || 1), (H - top - bottom) / (b.maxY - b.minY + 60 || 1), 1.6));
    tx = W / 2 - ((b.minX + b.maxX) / 2) * scale;
    ty = top + (H - top - bottom) / 2 - ((b.minY + b.maxY) / 2) * scale;
    adjusted = false;
    requestDraw();
  }

  function zoomAt(sx: number, sy: number, factor: number): void {
    const next = Math.max(0.2, Math.min(4, scale * factor));
    tx = sx - ((sx - tx) / scale) * next;
    ty = sy - ((sy - ty) / scale) * next;
    scale = next;
    adjusted = true;
    requestDraw();
  }

  // ── Interaction ──
  let hovered: SimNode | null = null;
  // The focused node lights up like a hovered one while nothing is hovered.
  let selected: SimNode | null = null;
  let pendingFocus: SimNode | null = null;
  let held: SimNode | null = null;
  let press: { x: number; y: number; node: SimNode | null; tx: number; ty: number; moved: boolean; pointerId: number } | null = null;
  let matches: Set<SimNode> | null = null;

  const point = (event: MouseEvent) => {
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  function nodeAt(sx: number, sy: number): SimNode | null {
    const wx = (sx - tx) / scale;
    const wy = (sy - ty) / scale;
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i]!;
      if (Math.hypot(wx - n.x, wy - n.y) < n.size + 8 / scale) return n;
    }
    return null;
  }

  function describe(n: SimNode): { kind: string; meta: string; hint: string } {
    const meta = n.meta;
    const count = Number(meta.documents ?? 0);
    switch (n.kind) {
      case 'project':
        return { kind: m.knowledge_graph_project(), meta: m.knowledge_graph_documents({ count }), hint: m.knowledge_graph_hint_fit() };
      case 'doc_type':
        return { kind: m.knowledge_graph_doc_type(), meta: m.knowledge_graph_documents({ count }), hint: m.knowledge_graph_hint_list_type() };
      case 'topic':
        return { kind: m.knowledge_graph_topic(), meta: m.knowledge_graph_in_documents({ count }), hint: m.knowledge_graph_hint_search_topic() };
      case 'work_item':
        return {
          kind: m.knowledge_graph_work_item_kind({ type: String(meta.type ?? 'task') }),
          meta: `${String(meta.state ?? '').replace(/_/g, ' ')}${meta.archived ? ` · ${m.knowledge_graph_archived()}` : ''}`,
          hint: m.knowledge_graph_hint_open_work_item(),
        };
      default: {
        const flags = [
          `v${String(meta.version ?? 1)}`,
          meta.lifecycle === 'current' ? m.knowledge_decision_current() : meta.lifecycle === 'proposed' ? m.knowledge_decision_proposed() : meta.lifecycle === 'superseded' ? m.knowledge_decision_superseded() : meta.lifecycle === 'withdrawn' ? m.knowledge_decision_withdrawn() : '',
          typeof meta.updatedAt === 'string' ? m.knowledge_graph_updated({ time: relativeTime(meta.updatedAt) }) : '',
          meta.humanProtected ? m.knowledge_graph_human() : '',
          Number(meta.pendingProposals) ? m.knowledge_badge_proposals({ count: Number(meta.pendingProposals) }) : '',
          Number(meta.staleWorkItems) ? m.knowledge_badge_stale({ count: Number(meta.staleWorkItems) }) : '',
        ].filter(Boolean);
        return { kind: options.typeLabel(n.docType ?? ''), meta: flags.join(' · '), hint: m.knowledge_graph_hint_open_document() };
      }
    }
  }

  function showTooltip(n: SimNode | null, sx: number, sy: number): void {
    if (!n) {
      tooltip.hidden = true;
      return;
    }
    const d = describe(n);
    tooltipKind.textContent = d.kind;
    tooltipKind.style.color = lighten(n.color, 30);
    tooltipLabel.textContent = label(n);
    tooltipMeta.textContent = d.meta;
    tooltipHint.textContent = d.hint;
    tooltip.hidden = false;
    tooltip.style.left = `${Math.max(8, Math.min(sx + 16, W - tooltip.offsetWidth - 8))}px`;
    tooltip.style.top = `${Math.max(8, Math.min(sy - 20, H - tooltip.offsetHeight - 8))}px`;
  }

  function activate(n: SimNode): void {
    if ((n.kind === 'document' || n.kind === 'decision') && n.ref) options.onOpenDocument(n.ref);
    else if (n.kind === 'work_item' && n.ref) options.onOpenWorkItem(n.ref);
    else if (n.kind === 'doc_type' && n.docType) options.onShowType(n.docType);
    else if (n.kind === 'topic') options.onSearchTopic(n.label);
    else fit();
  }

  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const p = point(event);
    press = { ...p, node: nodeAt(p.x, p.y), tx, ty, moved: false, pointerId: event.pointerId };
    canvas.setPointerCapture?.(event.pointerId);
  });
  canvas.addEventListener('pointermove', (event) => {
    const p = point(event);
    if (press) {
      if (!press.moved && Math.hypot(p.x - press.x, p.y - press.y) > 5) press.moved = true;
      if (!press.moved) return;
      adjusted = true;
      if (press.node) {
        held = press.node;
        held.x = (p.x - tx) / scale;
        held.y = (p.y - ty) / scale;
        canvas.style.cursor = 'grabbing';
        showTooltip(null, 0, 0);
      } else {
        tx = press.tx + (p.x - press.x);
        ty = press.ty + (p.y - press.y);
        canvas.style.cursor = 'move';
      }
      requestDraw();
      return;
    }
    const next = nodeAt(p.x, p.y);
    if (next !== hovered) requestDraw();
    hovered = next;
    canvas.style.cursor = hovered ? 'pointer' : 'grab';
    showTooltip(hovered, p.x, p.y);
  });
  const release = (event: PointerEvent, cancelled: boolean) => {
    if (!press || press.pointerId !== event.pointerId) return;
    const { node, moved } = press;
    press = null;
    held = null;
    canvas.style.cursor = hovered ? 'pointer' : 'grab';
    if (!cancelled && !moved && node) activate(node);
    else if (!cancelled && !moved) selected = null;
    requestDraw();
  };
  canvas.addEventListener('pointerup', (event) => release(event, false));
  canvas.addEventListener('pointercancel', (event) => release(event, true));
  canvas.addEventListener('pointerleave', () => {
    if (press) return;
    hovered = null;
    showTooltip(null, 0, 0);
    requestDraw();
  });
  canvas.addEventListener('dblclick', (event) => {
    const p = point(event);
    if (!nodeAt(p.x, p.y)) fit();
  });
  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    const p = point(event);
    zoomAt(p.x, p.y, Math.exp(-event.deltaY * 0.0015));
  }, { passive: false });
  canvas.addEventListener('keydown', (event) => {
    const pan = 60;
    const keys: Record<string, () => void> = {
      '+': () => zoomAt(W / 2, H / 2, 1.25),
      '=': () => zoomAt(W / 2, H / 2, 1.25),
      '-': () => zoomAt(W / 2, H / 2, 0.8),
      '0': () => fit(),
      ArrowLeft: () => { tx += pan; },
      ArrowRight: () => { tx -= pan; },
      ArrowUp: () => { ty += pan; },
      ArrowDown: () => { ty -= pan; },
    };
    const run = keys[event.key];
    if (!run) return;
    event.preventDefault();
    if (event.key !== '0') adjusted = true;
    run();
    requestDraw();
  });

  // ── Drawing ──
  const spotlit = () => hovered ?? selected;
  const visible = (n: SimNode) => {
    const spot = spotlit();
    return (!matches || matches.has(n)) && (!spot || spot === n || neighbours.get(spot)!.has(n));
  };

  function drawGrid(): void {
    const step = 40 * scale;
    if (step < 12 || !ctx) return;
    ctx.strokeStyle = 'rgba(99,102,241,0.05)';
    ctx.lineWidth = 0.5;
    for (let x = ((tx % step) + step) % step; x < W; x += step) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, H);
      ctx.stroke();
    }
    for (let y = ((ty % step) + step) % step; y < H; y += step) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(W, y);
      ctx.stroke();
    }
  }

  function draw(time: number, frames: number): void {
    if (!ctx) return;
    const spot = spotlit();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const bg = ctx.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, Math.max(W, H) * 0.7);
    bg.addColorStop(0, '#0f0f2e');
    bg.addColorStop(1, '#0a0a1a');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    drawGrid();
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * tx, dpr * ty);

    for (const e of edges) {
      const lit = !!spot && (spot === e.a || spot === e.b);
      const shown = visible(e.a) && visible(e.b);
      const alpha = lit ? 0.6 : shown ? 0.16 : 0.04;
      ctx.beginPath();
      if (e.stale) {
        ctx.strokeStyle = rgba(STALE_COLOR, lit ? 0.85 : shown ? 0.45 : 0.08);
        ctx.setLineDash([6 / scale, 4 / scale]);
      } else {
        const g = ctx.createLinearGradient(e.a.x, e.a.y, e.b.x, e.b.y);
        g.addColorStop(0, rgba(e.a.color, alpha));
        g.addColorStop(1, rgba(e.b.color, alpha));
        ctx.strokeStyle = g;
      }
      ctx.lineWidth = (lit ? 2.5 : 1.2) / scale;
      ctx.moveTo(e.a.x, e.a.y);
      ctx.lineTo(e.b.x, e.b.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    for (const p of particles) {
      if (!reducedMotion) p.t = (p.t + p.speed * frames) % 1;
      const { a, b } = p.edge;
      const shown = visible(a) && visible(b);
      if (!shown) continue;
      const lit = !!spot && (spot === a || spot === b);
      const color = p.edge.stale ? STALE_COLOR : a.color;
      const x = a.x + (b.x - a.x) * p.t;
      const y = a.y + (b.y - a.y) * p.t;
      const alpha = lit ? Math.min(1, p.alpha * 1.8) : p.alpha;
      const size = lit ? p.size * 1.5 : p.size;
      const glow = ctx.createRadialGradient(x, y, 0, x, y, size * 4);
      glow.addColorStop(0, rgba(color, alpha * 0.6));
      glow.addColorStop(1, rgba(color, 0));
      ctx.beginPath();
      ctx.fillStyle = glow;
      ctx.arc(x, y, size * 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.fillStyle = rgba(color, alpha);
      ctx.arc(x, y, size, 0, Math.PI * 2);
      ctx.fill();
    }

    for (const n of nodes) {
      const lit = spot === n;
      const shown = visible(n);
      const isProject = n.kind === 'project';
      const pulse = isProject && !reducedMotion ? Math.sin(time * 0.002) * 0.12 + 1 : 1;
      const r = n.size * pulse;
      ctx.globalAlpha = shown ? 1 : 0.18;

      const glowR = lit ? r * 3.5 : r * 2;
      const glow = ctx.createRadialGradient(n.x, n.y, r * 0.3, n.x, n.y, glowR);
      glow.addColorStop(0, rgba(n.color, lit ? 0.35 : 0.15));
      glow.addColorStop(1, rgba(n.color, 0));
      ctx.beginPath();
      ctx.fillStyle = glow;
      ctx.arc(n.x, n.y, glowR, 0, Math.PI * 2);
      ctx.fill();

      const body = ctx.createRadialGradient(n.x - r * 0.25, n.y - r * 0.25, 0, n.x, n.y, r);
      body.addColorStop(0, lighten(n.color, 45));
      body.addColorStop(1, n.color);
      ctx.beginPath();
      ctx.fillStyle = body;
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      ctx.fill();

      if (isProject || lit || (matches && shown)) {
        ctx.beginPath();
        ctx.strokeStyle = rgba(n.color, 0.5);
        ctx.lineWidth = 2 / scale;
        ctx.arc(n.x, n.y, r + 5, 0, Math.PI * 2);
        ctx.stroke();
        if (isProject) {
          ctx.beginPath();
          ctx.strokeStyle = rgba(n.color, 0.15);
          ctx.lineWidth = 1 / scale;
          ctx.arc(n.x, n.y, r + 12 + (reducedMotion ? 0 : Math.sin(time * 0.003) * 4), 0, Math.PI * 2);
          ctx.stroke();
        }
      }

      // In a large graph topics and work items are labelled once zoomed in, or when hovered, a neighbour of the hovered node or a search match.
      const minor = nodes.length > 40 && (n.kind === 'topic' || n.kind === 'work_item');
      const near = !!spot && (lit || neighbours.get(spot)!.has(n));
      if (!minor || scale >= 1 || near || (matches?.has(n) ?? false)) {
        const size = Math.max(6, 4 + Math.log2(n.size) * 2);
        const px = Math.min(16, Math.max(9, size * scale)) / scale;
        ctx.font = `${lit ? 700 : 600} ${px}px "IBM Plex Sans", Inter, system-ui, sans-serif`; // i18n-ignore (CSS font)
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        const text = lit ? label(n) : clipLabel(label(n));
        const y = n.y + r + 8 / scale;
        ctx.fillStyle = 'rgba(0,0,0,0.8)';
        ctx.fillText(text, n.x + 1 / scale, y + 1 / scale);
        ctx.fillStyle = lit ? '#ffffff' : '#c7d2fe';
        ctx.fillText(text, n.x, y);
      }
      ctx.globalAlpha = 1;
    }
  }

  // ── Loop: physics and particles run while the graph is on screen; reduced motion draws on demand ──
  let raf = 0;
  let mounted = false;
  let destroyed = false;
  let motion = 0;
  let waited = 0;
  let lastTime = 0;

  function frame(time: number): void {
    raf = 0;
    if (destroyed) return;
    if (!element.isConnected) {
      // Not inserted yet: wait up to ~10 s of frames; once it was on the page, leaving it ends the view.
      if (mounted || ++waited > 600) destroy();
      else raf = requestAnimationFrame(frame);
      return;
    }
    mounted = true;
    if (!W) resize();
    if (!W) return; // hidden; the resize observer restarts the loop when it shows again
    if (held || !reducedMotion || motion > 0.05 * nodes.length) motion = tick(nodes, edges, held);
    // Particles move per 60 Hz frame, as in ContentTrail, whatever the display's refresh rate.
    const frames = lastTime ? Math.min(4, (time - lastTime) / (1000 / 60)) : 1;
    lastTime = time;
    draw(time, frames);
    // A fit() during this frame may already have asked for the next one.
    if (!raf && (!reducedMotion || held || motion > 0.05 * nodes.length)) raf = requestAnimationFrame(frame);
    if (!raf) lastTime = 0;
  }

  function requestDraw(): void {
    if (!raf && !destroyed && typeof requestAnimationFrame === 'function') raf = requestAnimationFrame(frame);
  }

  const observer = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
      if (mounted && !element.isConnected) {
        destroy();
        return;
      }
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) {
        W = 0;
        return;
      }
      resize();
      requestDraw();
    })
    : null;
  observer?.observe(element);

  function destroy(): void {
    destroyed = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    observer?.disconnect();
  }

  function filter(query: string, docType: string): void {
    const q = normalizeText(query);
    if (!q && !docType) {
      matches = null;
    } else {
      const textMatch = (n: SimNode) => !q || normalizeText(label(n)).includes(q);
      matches = new Set(nodes.filter((n) => (docType ? n.docType === docType : true) && textMatch(n)));
      if (docType) {
        // The type's topics and work items stay lit with its documents (when they match the text too).
        for (const n of [...matches]) {
          if (n.kind !== 'document') continue;
          for (const other of neighbours.get(n)!) if (!other.docType && other.kind !== 'project' && textMatch(other)) matches.add(other);
        }
      }
    }
    requestDraw();
  }

  requestDraw();
  function centerOn(n: SimNode): void {
    fit();
    scale = Math.min(2, Math.max(1.2, scale));
    tx = W / 2 - n.x * scale;
    ty = H / 2 + 20 - n.y * scale;
    adjusted = true;
    pendingFocus = null;
    requestDraw();
  }

  function focus(nodeId: string): void {
    const n = nodes.find((node) => node.id === nodeId);
    if (!n) return;
    selected = n;
    pendingFocus = n;
    status.textContent = m.knowledge_graph_centred({ label: label(n), count: neighbours.get(n)!.size });
    if (W) centerOn(n);
    requestDraw();
  }

  return { element, filter, focus, destroy };
}
