/**
 * The workflow canvas (docs/superpowers/specs/2026-10-19-workflows-design.md "The canvas"): DOM
 * cards on a dotted, gradient background, joined by SVG arrows with a slow animated flow, a + on
 * every arrow, and the overlays of the mockup (zoom bar, legend, minimap, the Automatic steps switch
 * and Tidy up). The camera is the knowledge graph's (knowledgeGraph.ts): screen = world · k +
 * (x, y), zoom around the pointer, pan by dragging the background, the wheel or the arrow keys.
 * It takes the library's drops (workflows/library.ts) and the cards' keys, and reports them to the
 * page through the `on…` hooks.
 */
import { m } from '@orqestria/i18n';
import { h, icon } from '../../src/dom';
import { dragKind, readDrag } from './library';
import type { Drop, StepKind } from './model';

export const CARD_WIDTH = 196;
export const PER_ROW = 4;
export const PITCH_X = 254;
export const PITCH_Y = 252;
/** How far below a card's top its ports sit, where the arrows leave and arrive. */
export const PORT_Y = 27;
/** The fine dot grid, in world pixels; every fourth dot is a stronger one. */
export const GRID = 16;
const MAJOR_EVERY = 4;
/** Fine dots closer than this on screen (zoomed out) would be noise: every other one is left out. */
const MIN_DOT_GAP = 10;
/** A card's height until it is measured (a hidden page, a test without layout). */
const CARD_HEIGHT = 150;
/** The space the overlays take: the title and tools above, the zoom bar, legend and minimap below. */
const INSETS = { top: 70, bottom: 124, side: 24 };
const MINIMAP = { w: 176, h: 108, pad: 12 };
/** How far an arrow key pans, in screen pixels. */
const PAN_STEP = 40;
const ZOOM_STEP = 1.2;
/** The keys a step's card takes (the canvas keydown below), as its button announces them. */
const CARD_KEYS = 'Alt+ArrowLeft Alt+ArrowRight Delete'; // i18n-ignore (key names)

export interface Box { x: number; y: number; w: number; h: number }
export interface Camera { x: number; y: number; k: number }
export type CardKind = StepKind | 'start' | 'done';

export interface CanvasCard {
  /** A step type, or `start` / `done`. */
  id: string;
  /** The card's name, for the + after it. */
  title: string;
  kind: CardKind;
  /** An automatic step: its arrows are dashed. */
  automatic: boolean;
  /**
   * Draws the card; the canvas places it and marks it selected. A control inside marked
   * `data-card-focus` (the card's named button) is what the keyboard reaches; without one the card
   * itself becomes a focusable button.
   */
  render(): HTMLElement;
}

export interface CanvasOptions {
  /** The cards in flow order, Start first and Done last. */
  cards: CanvasCard[];
  /** Saved card positions by card id; the others are laid out four per row. */
  layout: Record<string, { x: number; y: number }>;
  selected: string | null;
  showAutomatic: boolean;
  /**
   * A card was chosen (click, Enter or Space), or the empty canvas was clicked (null). Escape
   * clears the choice: null with `escape` set.
   */
  onSelect(id: string | null, escape?: boolean): void;
  /** A card was dragged to a new position, in world pixels. */
  onMove(id: string, x: number, y: number): void;
  /** The + on the arrow after card `edgeIndex` was pressed. */
  onInsertAt(edgeIndex: number, anchor: HTMLElement): void;
  /** A step type from the library was dropped on the arrow after card `edgeIndex`. */
  onDropStep?(type: string, edgeIndex: number): void;
  /** An agent, skill or knowledge source from the library was dropped on a card. */
  onDropOnStep?(id: string, drop: Drop): void;
  /** Alt+Left or Alt+Right on a card: one place earlier (-1) or later (1). */
  onMoveStep?(id: string, delta: -1 | 1): void;
  /** Delete on a card. */
  onRemoveStep?(id: string): void;
  onShowAutomatic(on: boolean): void;
  onTidy(): void;
}

export interface CanvasHandle {
  update(options: CanvasOptions): void;
  /** Fits every card into view, between the overlays. */
  fit(): void;
  destroy(): void;
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** The element of a card that takes the keyboard focus. */
const focusTarget = (card: HTMLElement): HTMLElement => card.querySelector<HTMLElement>('[data-card-focus]') ?? card;
/** The card an element belongs to. */
const cardOf = (target: EventTarget | null): HTMLElement | null => (target instanceof Element ? target.closest<HTMLElement>('[data-card]') : null);

/** Positions of `count` cards in rows of four. */
export function autoLayout(count: number): Array<{ x: number; y: number }> {
  return Array.from({ length: count }, (_, i) => ({ x: (i % PER_ROW) * PITCH_X, y: Math.floor(i / PER_ROW) * PITCH_Y }));
}

/** The ends of an arrow from `a` to `b`: out of the right port, into the left one. */
function ends(a: Box, b: Box) {
  return { x1: a.x + a.w + 5, y1: a.y + PORT_Y, x2: b.x - 8, y2: b.y + PORT_Y };
}

/** Whether the arrow runs to the next row: out to the right, along the gap above it, in from the left. */
const routed = (a: Box, b: Box, x1: number, x2: number) => x2 - x1 <= 24 && b.y > a.y + a.h + 40;

/** The SVG path of the arrow from card `a` to card `b` (the mockup's routing). */
export function edgePath(a: Box, b: Box): string {
  const { x1, y1, x2, y2 } = ends(a, b);
  if (x2 - x1 > 24) {
    const dx = Math.max(28, (x2 - x1) / 2);
    return `M${x1} ${y1} C${x1 + dx} ${y1} ${x2 - dx} ${y2} ${x2} ${y2}`;
  }
  if (routed(a, b, x1, x2)) {
    const r = 14;
    const ox = x1 + 22;
    const ix = x2 - 22;
    const ym = b.y - 34;
    return `M${x1} ${y1} H${ox - r} Q${ox} ${y1} ${ox} ${y1 + r} V${ym - r} Q${ox} ${ym} ${ox - r} ${ym} H${ix + r} Q${ix} ${ym} ${ix} ${ym + r} V${y2 - r} Q${ix} ${y2} ${ix + r} ${y2} H${x2}`;
  }
  return `M${x1} ${y1} C${x1 + 140} ${y1} ${x2 - 140} ${y2} ${x2} ${y2}`;
}

/** Where the + of an arrow sits: halfway along it (the curves are symmetric; a routed arrow's middle is on the gap). */
function edgeMiddle(a: Box, b: Box): { x: number; y: number } {
  const { x1, y1, x2, y2 } = ends(a, b);
  if (routed(a, b, x1, x2)) return { x: (x1 + 22 + x2 - 22) / 2, y: b.y - 34 };
  return { x: (x1 + x2) / 2, y: (y1 + y2) / 2 };
}

/** The area the cards cover, with room for the arrows' bends on both sides. */
function bounds(boxes: Box[]): Box {
  const minX = Math.min(...boxes.map((b) => b.x)) - 30;
  const minY = Math.min(...boxes.map((b) => b.y));
  const maxX = Math.max(...boxes.map((b) => b.x + b.w)) + 30;
  const maxY = Math.max(...boxes.map((b) => b.y + b.h));
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/** The camera that shows every box between the insets, at 40–105 %. */
export function fitCamera(boxes: Box[], width: number, height: number, insets: { top: number; bottom: number; side: number }): Camera {
  if (!boxes.length) return { x: 0, y: 0, k: 1 };
  const b = bounds(boxes);
  const room = height - insets.top - insets.bottom;
  const k = clamp(Math.min((width - 2 * insets.side) / b.w, room / b.h), 0.4, 1.05);
  return { k, x: (width - b.w * k) / 2 - b.x * k, y: insets.top + (room - b.h * k) / 2 - b.y * k };
}

/** Zooms by `factor` around the screen point (mx, my), which keeps showing the same spot; 35–180 %. */
export function zoomAt(camera: Camera, mx: number, my: number, factor: number): Camera {
  const k = clamp(camera.k * factor, 0.35, 1.8);
  return { k, x: mx - ((mx - camera.x) * k) / camera.k, y: my - ((my - camera.y) * k) / camera.k };
}

const SVG = 'http://www.w3.org/2000/svg';
function svg(tag: string, attrs: Record<string, string>): SVGElement {
  const el = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  return el;
}

/**
 * The two dot layers of the background on screen: fine dots every `minor` pixels and stronger ones
 * every `major`, both moving with the camera. Zoomed far out, the fine step doubles until the dots
 * are at least 10 px apart. The strong layer is shifted so its dots sit on fine ones.
 */
export function dotGrid(camera: Camera): { minor: number; major: number; x: number; y: number; majorX: number; majorY: number } {
  let minor = GRID * camera.k;
  while (minor < MIN_DOT_GAP) minor *= 2;
  const major = minor * MAJOR_EVERY;
  const shift = (minor - major) / 2;
  return { minor, major, x: camera.x, y: camera.y, majorX: camera.x + shift, majorY: camera.y + shift };
}

let markerCount = 0;

/** The kinds the legend explains, in the mockup's order. */
const LEGEND: Array<[string, () => string]> = [
  ['document', () => m.workflow_kind_document()],
  ['change', () => m.workflow_kind_change()],
  ['check', () => m.workflow_kind_check()],
  ['knowledge', () => m.workflow_kind_knowledge()],
  ['plan', () => m.workflow_kind_plan()],
  ['automatic', () => m.workflow_kind_automatic()],
];

/** Draws the canvas into `host` (the page's labelled section) and keeps it in step with `update`. */
export function mountCanvas(host: HTMLElement, initial: CanvasOptions): CanvasHandle {
  let options = initial;
  let camera: Camera = { x: 0, y: 0, k: 1 };
  // Until the person pans or zooms, a resize fits the drawing again.
  let adjusted = false;
  let boxes = new Map<string, Box>();
  let press: { x: number; y: number; card: HTMLElement | null; from: { x: number; y: number }; camera: Camera; moved: boolean; pointerId: number } | null = null;
  // A drag ends in a click on whatever is under the pointer; that click is not a choice.
  let swallowClick = false;
  let destroyed = false;

  const marker = `wf-arrowhead-${++markerCount}`;
  const edges = svg('svg', { class: 'wf-edges', 'aria-hidden': 'true', focusable: 'false' });
  const items = h('div', { class: 'wf-items' });
  const world = h('div', { class: 'wf-world' }, edges, items);

  const toggle = h('input', { type: 'checkbox', role: 'switch', class: 'wf-switch__input' });
  toggle.checked = options.showAutomatic;
  toggle.addEventListener('change', () => options.onShowAutomatic(toggle.checked));
  const tidy = h('button', { type: 'button', class: 'cai-button cai-button--small' }, icon('bx-grid-small'), m.workflow_tidy());
  tidy.addEventListener('click', () => options.onTidy());
  const tools = h('div', { class: 'wf-overlay wf-glass wf-tools' },
    h('label', { class: 'wf-switch' }, toggle, h('span', { class: 'wf-switch__track', 'aria-hidden': 'true' }), m.workflow_show_automatic()),
    tidy);

  const zoomButton = (name: string, label: string, run: () => void) => {
    const button = h('button', { type: 'button', 'aria-label': label, title: label }, icon(name));
    button.addEventListener('click', run);
    return button;
  };
  const zoomValue = h('span', { class: 'wf-zoom__value' });
  const centre = () => ({ x: host.clientWidth / 2, y: host.clientHeight / 2 });
  const zoomBy = (factor: number) => {
    const c = centre();
    camera = zoomAt(camera, c.x, c.y, factor);
    adjusted = true;
    applyCamera();
  };
  const zoom = h('div', { class: 'wf-overlay wf-glass wf-zoom' },
    zoomButton('bx-minus', m.workflow_zoom_out(), () => zoomBy(1 / ZOOM_STEP)),
    zoomValue,
    zoomButton('bx-plus', m.workflow_zoom_in(), () => zoomBy(ZOOM_STEP)),
    zoomButton('bx-expand', m.workflow_fit(), () => fit()));
  const legend = h('div', { class: 'wf-overlay wf-glass wf-legend' },
    ...LEGEND.map(([kind, label]) => h('span', {}, h('i', { class: `wf-legend__mark wf-kind-${kind}`, 'aria-hidden': 'true' }), label())));
  const minimap = h('div', { class: 'wf-overlay wf-glass wf-minimap', 'aria-hidden': 'true' });
  const view = h('b', { class: 'wf-minimap__view' });
  let mini = { k: 1, ox: 0, oy: 0 };

  host.classList.add('wf-canvas');
  host.tabIndex = 0;
  host.append(world, tools, zoom, legend, minimap);

  function applyCamera(): void {
    const { x, y, k } = camera;
    world.style.transform = `translate(${x}px, ${y}px) scale(${k})`;
    const grid = dotGrid(camera);
    host.style.setProperty('--wf-grid-size', `${grid.minor}px`);
    host.style.setProperty('--wf-grid-major', `${grid.major}px`);
    host.style.setProperty('--wf-grid-x', `${grid.x}px`);
    host.style.setProperty('--wf-grid-y', `${grid.y}px`);
    host.style.setProperty('--wf-grid-major-x', `${grid.majorX}px`);
    host.style.setProperty('--wf-grid-major-y', `${grid.majorY}px`);
    zoomValue.textContent = `${Math.round(k * 100)}%`;
    drawView();
  }

  function drawView(): void {
    const { x, y, k } = camera;
    view.style.left = `${mini.ox + (-x / k) * mini.k}px`;
    view.style.top = `${mini.oy + (-y / k) * mini.k}px`;
    view.style.width = `${(host.clientWidth / k) * mini.k}px`;
    view.style.height = `${(host.clientHeight / k) * mini.k}px`;
  }

  function drawMinimap(): void {
    const list = [...boxes.values()];
    if (!list.length) return;
    const b = bounds(list);
    const k = Math.min((MINIMAP.w - 2 * MINIMAP.pad) / b.w, (MINIMAP.h - 2 * MINIMAP.pad) / b.h);
    mini = { k, ox: (MINIMAP.w - b.w * k) / 2 - b.x * k, oy: (MINIMAP.h - b.h * k) / 2 - b.y * k };
    minimap.replaceChildren(...options.cards.map((card) => {
      const box = boxes.get(card.id)!;
      const kind = card.automatic ? 'automatic' : card.kind;
      return h('i', { class: `wf-minimap__card wf-kind-${kind}`, style: `left:${mini.ox + box.x * k}px;top:${mini.oy + box.y * k}px;width:${box.w * k}px;height:${box.h * k}px` });
    }), view);
    drawView();
  }

  /** The arrows between the cards, the + on each, and the minimap, from the cards' boxes. */
  function drawEdges(): void {
    const defs = svg('defs', {});
    const head = svg('marker', { id: marker, viewBox: '0 0 10 10', refX: '7', refY: '5', markerWidth: '7', markerHeight: '7', orient: 'auto' });
    head.append(svg('path', { d: 'M0 0 L10 5 L0 10 z', class: 'wf-edge__head' }));
    defs.append(head);
    const groups: SVGElement[] = [];
    const cards = options.cards;
    for (let i = 0; i < cards.length - 1; i++) {
      const a = boxes.get(cards[i]!.id)!;
      const b = boxes.get(cards[i + 1]!.id)!;
      const d = edgePath(a, b);
      const auto = cards[i]!.automatic || cards[i + 1]!.automatic;
      const group = svg('g', { class: `wf-edge${auto ? ' wf-edge--auto' : ''}`, 'data-edge': String(i) });
      group.append(svg('path', { class: 'wf-edge__base', d, 'marker-end': `url(#${marker})` }), svg('path', { class: 'wf-edge__flow', d }));
      groups.push(group);
      const plus = items.querySelector<HTMLElement>(`.wf-plus[data-edge="${i}"]`);
      if (plus) {
        const at = edgeMiddle(a, b);
        plus.style.left = `${at.x}px`;
        plus.style.top = `${at.y}px`;
      }
    }
    edges.replaceChildren(defs, ...groups);
    drawMinimap();
  }

  function render(): void {
    // A card or + that had the focus gets it back after the redraw.
    const active = document.activeElement instanceof HTMLElement && items.contains(document.activeElement) ? document.activeElement : null;
    const focusCard = cardOf(active)?.dataset.card;
    const focusEdge = active?.dataset.edge;
    // A card being dragged stays under the pointer when a check redraws the canvas meanwhile.
    const dragged = press?.card ? press.card.dataset.card : undefined;
    const draggedAt = dragged ? boxes.get(dragged) : undefined;

    const rows = autoLayout(options.cards.length);
    const placed: HTMLElement[] = [];
    items.replaceChildren();
    options.cards.forEach((card, i) => {
      const el = card.render();
      const at = (card.id === dragged ? draggedAt : undefined) ?? options.layout[card.id] ?? rows[i]!;
      el.dataset.card = card.id;
      const focus = focusTarget(el);
      if (focus === el) {
        el.tabIndex = 0;
        if (!el.hasAttribute('role')) el.setAttribute('role', 'button');
      }
      // The fixed ends and the automatic steps cannot be moved or removed.
      if (card.kind !== 'start' && card.kind !== 'done' && !card.automatic) focus.setAttribute('aria-keyshortcuts', CARD_KEYS);
      el.style.left = `${at.x}px`;
      el.style.top = `${at.y}px`;
      const selected = card.id === options.selected;
      el.classList.toggle('wf-card--selected', selected);
      if (selected) focus.setAttribute('aria-current', 'true');
      if (press && card.id === dragged) {
        press.card = el;
        el.classList.toggle('wf-card--dragging', press.moved);
      }
      items.append(el);
      placed.push(el);
      if (i < options.cards.length - 1) {
        const label = m.workflow_add_after({ step: card.title });
        const plus = h('button', { type: 'button', class: 'wf-plus', 'data-edge': String(i), 'aria-label': label, title: label }, icon('bx-plus'));
        plus.addEventListener('click', () => options.onInsertAt(i, plus));
        items.append(plus);
      }
    });
    boxes = new Map(options.cards.map((card, i) => {
      const el = placed[i]!;
      return [card.id, { x: parseFloat(el.style.left), y: parseFloat(el.style.top), w: CARD_WIDTH, h: el.offsetHeight || CARD_HEIGHT }];
    }));
    drawEdges();

    const card = focusCard !== undefined ? placed.find((el) => el.dataset.card === focusCard) : undefined;
    const again = card ? focusTarget(card) : focusEdge !== undefined ? items.querySelector<HTMLElement>(`.wf-plus[data-edge="${focusEdge}"]`) : null;
    again?.focus({ preventScroll: true });
  }

  function fit(): void {
    if (!host.clientWidth || !host.clientHeight) return;
    camera = fitCamera([...boxes.values()], host.clientWidth, host.clientHeight, INSETS);
    adjusted = false;
    applyCamera();
  }

  /** Pans just enough to show a card or + that got the keyboard focus off screen. */
  function reveal(el: HTMLElement): void {
    const id = el.dataset.card;
    const box = id ? boxes.get(id) : { x: parseFloat(el.style.left) - 11, y: parseFloat(el.style.top) - 11, w: 22, h: 22 };
    const W = host.clientWidth;
    const H = host.clientHeight;
    if (!box || !W || !H) return;
    const { k } = camera;
    const left = box.x * k + camera.x;
    const top = box.y * k + camera.y;
    let { x, y } = camera;
    if (left < INSETS.side) x += INSETS.side - left;
    else if (left + box.w * k > W - INSETS.side) x -= Math.min(left - INSETS.side, left + box.w * k - (W - INSETS.side));
    if (top < INSETS.top) y += INSETS.top - top;
    else if (top + box.h * k > H - INSETS.bottom) y -= Math.min(top - INSETS.top, top + box.h * k - (H - INSETS.bottom));
    if (x === camera.x && y === camera.y) return;
    camera = { ...camera, x, y };
    adjusted = true;
    applyCamera();
  }

  // ── Pointer: drag a card, pan the background ──
  const inOverlay = (target: EventTarget | null) => target instanceof Element && Boolean(target.closest('.wf-overlay, .wf-plus'));
  host.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || inOverlay(event.target)) return;
    const card = cardOf(event.target);
    const from = card ? boxes.get(card.dataset.card!) ?? { x: 0, y: 0 } : { x: 0, y: 0 };
    press = { x: event.clientX, y: event.clientY, card, from: { x: from.x, y: from.y }, camera, moved: false, pointerId: event.pointerId };
  });
  host.addEventListener('pointermove', (event) => {
    if (!press || press.pointerId !== event.pointerId) return;
    const dx = event.clientX - press.x;
    const dy = event.clientY - press.y;
    if (!press.moved) {
      if (Math.hypot(dx, dy) < 4) return;
      press.moved = true;
      host.setPointerCapture?.(event.pointerId);
    }
    if (press.card) {
      const id = press.card.dataset.card!;
      const x = Math.round(press.from.x + dx / camera.k);
      const y = Math.round(press.from.y + dy / camera.k);
      press.card.style.left = `${x}px`;
      press.card.style.top = `${y}px`;
      press.card.classList.add('wf-card--dragging');
      boxes.set(id, { ...boxes.get(id)!, x, y });
      drawEdges();
    } else {
      host.classList.add('wf-canvas--panning');
      camera = { ...press.camera, x: press.camera.x + dx, y: press.camera.y + dy };
      adjusted = true;
      applyCamera();
    }
  });
  const release = (event: PointerEvent, cancelled: boolean) => {
    if (!press || press.pointerId !== event.pointerId) return;
    const { card, moved } = press;
    press = null;
    host.classList.remove('wf-canvas--panning');
    if (!moved) return;
    swallowClick = true;
    setTimeout(() => { swallowClick = false; });
    if (!card) return;
    card.classList.remove('wf-card--dragging');
    const box = boxes.get(card.dataset.card!)!;
    if (!cancelled) options.onMove(card.dataset.card!, box.x, box.y);
  };
  host.addEventListener('pointerup', (event) => release(event, false));
  host.addEventListener('pointercancel', (event) => release(event, true));
  host.addEventListener('click', (event) => {
    if (swallowClick) {
      swallowClick = false;
      return;
    }
    if (inOverlay(event.target)) return;
    const card = cardOf(event.target);
    if (card) options.onSelect(card.dataset.card!);
    else if (event.target === host || world.contains(event.target as Node)) options.onSelect(null);
  });
  host.addEventListener('wheel', (event) => {
    if (inOverlay(event.target)) return;
    event.preventDefault();
    const rect = host.getBoundingClientRect();
    if (event.ctrlKey || event.metaKey) camera = zoomAt(camera, event.clientX - rect.left, event.clientY - rect.top, Math.exp(-event.deltaY * 0.01));
    else camera = { ...camera, x: camera.x - event.deltaX, y: camera.y - event.deltaY };
    adjusted = true;
    applyCamera();
  }, { passive: false });

  /*
   * ── Keyboard: on a card, Enter or Space chooses it, Alt+Left and Alt+Right move it, Delete (or
   * the Mac's Backspace) removes it; anywhere, the arrows pan, + and − zoom, 0 fits and Escape
   * clears the choice ──
   */
  host.addEventListener('keydown', (event) => {
    const target = event.target as HTMLElement;
    const card = cardOf(target);
    if (target !== host && !card) return;
    const id = card && focusTarget(card) === target ? card.dataset.card! : null;
    const plain = !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
    const onlyAlt = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
    if (id && plain && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      options.onSelect(id);
      return;
    }
    if (id && onlyAlt && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      // Also keeps Alt+Left from going back in the browser's history.
      event.preventDefault();
      options.onMoveStep?.(id, event.key === 'ArrowLeft' ? -1 : 1);
      return;
    }
    if (id && plain && (event.key === 'Delete' || event.key === 'Backspace')) {
      event.preventDefault();
      options.onRemoveStep?.(id);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const pans: Record<string, [number, number]> = { ArrowLeft: [PAN_STEP, 0], ArrowRight: [-PAN_STEP, 0], ArrowUp: [0, PAN_STEP], ArrowDown: [0, -PAN_STEP] };
    const pan = pans[event.key];
    if (pan) {
      camera = { ...camera, x: camera.x + pan[0], y: camera.y + pan[1] };
      adjusted = true;
      applyCamera();
    } else if (event.key === '+' || event.key === '=') zoomBy(ZOOM_STEP);
    else if (event.key === '-') zoomBy(1 / ZOOM_STEP);
    else if (event.key === '0') fit();
    else if (event.key === 'Escape') options.onSelect(null, true);
    else return;
    event.preventDefault();
  });

  // ── Drops from the library: a step onto the nearest arrow's +, the others onto a step's card ──
  /** The + nearest to a point on the screen. */
  function nearestPlus(clientX: number, clientY: number): HTMLElement | null {
    const rect = host.getBoundingClientRect();
    const x = (clientX - rect.left - camera.x) / camera.k;
    const y = (clientY - rect.top - camera.y) / camera.k;
    let best: HTMLElement | null = null;
    let distance = Infinity;
    for (const plus of items.querySelectorAll<HTMLElement>('.wf-plus')) {
      const d = Math.hypot(parseFloat(plus.style.left) - x, parseFloat(plus.style.top) - y);
      if (d < distance) {
        distance = d;
        best = plus;
      }
    }
    return best;
  }
  /** Where a drag over the canvas would land: an arrow's + for a step, a card (not Start or Done) for the rest. */
  function dropTarget(event: DragEvent): { plus: HTMLElement } | { card: HTMLElement } | null {
    const kind = dragKind(event.dataTransfer);
    if (kind === 'step') {
      const plus = nearestPlus(event.clientX, event.clientY);
      return plus ? { plus } : null;
    }
    const card = kind === 'attach' ? cardOf(event.target) : null;
    return card && card.dataset.card !== 'start' && card.dataset.card !== 'done' ? { card } : null;
  }
  function clearDrop(): void {
    host.classList.remove('wf-canvas--dropping');
    for (const el of host.querySelectorAll('.wf-plus--hot, .wf-card--drop, .wf-edge--hot')) el.classList.remove('wf-plus--hot', 'wf-card--drop', 'wf-edge--hot');
  }
  const dragOver = (event: DragEvent) => {
    const kind = dragKind(event.dataTransfer);
    if (!kind) return;
    clearDrop();
    // Every + shows while a step is dragged over the canvas; the nearest one lights up.
    if (kind === 'step') host.classList.add('wf-canvas--dropping');
    const at = dropTarget(event);
    // Not cancelled: the browser shows that nothing can be dropped here.
    if (!at) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    if ('plus' in at) {
      at.plus.classList.add('wf-plus--hot');
      edges.querySelector(`.wf-edge[data-edge="${at.plus.dataset.edge}"]`)?.classList.add('wf-edge--hot');
    } else at.card.classList.add('wf-card--drop');
  };
  host.addEventListener('dragenter', dragOver);
  host.addEventListener('dragover', dragOver);
  host.addEventListener('dragleave', (event) => {
    if (!host.contains(event.relatedTarget as Node | null)) clearDrop();
  });
  host.addEventListener('drop', (event) => {
    const at = dropTarget(event);
    clearDrop();
    const payload = at ? readDrag(event.dataTransfer) : null;
    if (!at || !payload) return;
    event.preventDefault();
    if ('plus' in at && payload.kind === 'step') options.onDropStep?.(payload.type, Number(at.plus.dataset.edge));
    else if ('card' in at && payload.kind !== 'step') options.onDropOnStep?.(at.card.dataset.card!, payload);
  });
  // A drag given up outside the canvas (Escape, a drop elsewhere) leaves nothing lit.
  document.addEventListener('dragend', clearDrop);
  host.addEventListener('focusin', (event) => {
    const target = event.target as HTMLElement;
    if (items.contains(target)) reveal(cardOf(target) ?? target);
  });
  // Focus moving to a card off screen scrolls an overflow-hidden box; the camera does that instead.
  host.addEventListener('scroll', () => {
    host.scrollTop = 0;
    host.scrollLeft = 0;
  });

  const observer = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
      if (!adjusted) fit();
      else drawView();
    })
    : null;
  observer?.observe(host);

  render();
  applyCamera();
  fit();
  // Card heights change once the web fonts are in: measure again, and fit while nothing was moved.
  void document.fonts?.ready.then(() => {
    if (destroyed) return;
    render();
    if (!adjusted) fit();
  });

  return {
    update(next) {
      options = next;
      toggle.checked = next.showAutomatic;
      render();
    },
    fit() {
      // Fonts and the page around may still settle: measure again first.
      render();
      fit();
    },
    destroy() {
      destroyed = true;
      observer?.disconnect();
      document.removeEventListener('dragend', clearDrop);
    },
  };
}
