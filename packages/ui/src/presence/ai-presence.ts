/**
 * AI cursor presence for the board — one module replacing ContentTrail's presence engine
 * (resources/views/partials/presence/engine.blade.php) and the task-board adapter
 * (resources/views/ads/task-board/partials/multiplayer-cursors.blade.php).
 *
 * What changed against the source (see CONTENTTRAIL-AUDIT.md, component 2):
 * - No Echo presence channel or whispers: the orchestrator's events drive every animation.
 * - Every animation honours prefers-reduced-motion (the source only guarded the working pulse);
 *   under reduced motion the DOM change happens instantly and no cursor is shown.
 * - Card moves use FLIP for neighbouring cards, and the carried clone "drops" into its slot.
 * - The carried clone is the same floating card a person's drag shows (render/dragClone.ts),
 *   instead of ContentTrail's full-size copy.
 * - Animations return promises and a newer animation for the same agent cancels the older one.
 * - Animations are skipped while the tab is hidden, so they never hold back authoritative state.
 */
import { h, initial } from '../dom';
import { createDragClone, DRAG_CLONE_OFFSET, showDragClone } from '../render/dragClone';
import type { AgentRef } from '../types';
import { captureRects, playFlip } from './flip';
import {
  circlePoint,
  commentCircleRadius,
  cubicBezier,
  easeInOutQuad,
  easeOutCubic,
  lerp,
  randomBetween,
  sCurveControlPoints,
  type Point,
} from './math';

export interface AiPresenceOptions {
  /** The horizontally scrolling `.kanban-board` element. */
  board: HTMLElement;
  /** Where the fixed cursor layer is mounted. Defaults to document.body. */
  container?: HTMLElement;
  /** Defaults to the prefers-reduced-motion media query. */
  reducedMotion?: () => boolean;
  /** Label shown on the cursor while it carries a card. Defaults to the card title. */
  dragLabel?: (agentName: string, cardTitle: string) => string;
}

interface CursorState {
  agent: AgentRef;
  el: HTMLElement;
  label: HTMLElement;
  mark: HTMLElement;
  pos: Point;
  visible: boolean;
  token: number;
  hideTimer: ReturnType<typeof setTimeout> | undefined;
  clone: HTMLElement | null;
}

const CURSOR_IDLE_HIDE_MS = 3000; // engine.blade.php line 388
const CLONE_OFFSET = DRAG_CLONE_OFFSET; // the carried card sits 14px below/right of the cursor tip
// About 22 dB below the already softened sample, for a subtle pickup cue.
const PICKUP_SOUND_VOLUME = 0.08;

let gradientCounter = 0;

/** The face of an agent's cursor, the same everywhere: the gradient arrow and a pill with its picture and name. */
export function renderAiCursorFace(agent: Pick<AgentRef, 'name'> & { avatarUrl?: string | null }): { inner: HTMLElement; label: HTMLElement; mark: HTMLElement } {
  const gradientId = `ai-cursor-gradient-${++gradientCounter}`;
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('class', 'ai-cursor__arrow');
  svg.setAttribute('width', '28');
  svg.setAttribute('height', '28');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  const path = document.createElementNS(svgNs, 'path');
  path.setAttribute('d', 'M4 2L20 10.5L12.5 13.5L10 22L4 2Z');
  path.setAttribute('fill', `url(#${gradientId})`);
  path.setAttribute('stroke', 'white');
  path.setAttribute('stroke-width', '1.5');
  path.setAttribute('stroke-linejoin', 'round');
  const defs = document.createElementNS(svgNs, 'defs');
  const gradient = document.createElementNS(svgNs, 'linearGradient');
  gradient.setAttribute('id', gradientId);
  gradient.setAttribute('x1', '4');
  gradient.setAttribute('y1', '2');
  gradient.setAttribute('x2', '20');
  gradient.setAttribute('y2', '22');
  gradient.setAttribute('gradientUnits', 'userSpaceOnUse');
  for (const [offset, color] of [['0', 'var(--cai-cursor-gradient-from, #3b82f6)'], ['1', 'var(--cai-cursor-gradient-to, #8b5cf6)']] as const) {
    const stop = document.createElementNS(svgNs, 'stop');
    stop.setAttribute('offset', offset);
    stop.setAttribute('stop-color', color);
    gradient.appendChild(stop);
  }
  defs.appendChild(gradient);
  svg.append(path, defs);

  const avatar = h('span', { class: 'ai-cursor__avatar' });
  if (agent.avatarUrl) avatar.appendChild(h('img', { src: agent.avatarUrl, alt: '' }));
  else avatar.appendChild(h('span', { class: 'ai-cursor__initial' }, initial(agent.name)));
  const label = h('span', { class: 'ai-cursor__label' }, agent.name);
  const mark = h('span', { class: 'ai-cursor__mark' });
  const inner = h('div', { class: 'ai-cursor__inner' }, svg, mark, h('div', { class: 'ai-cursor__pill' }, avatar, label));
  return { inner, label, mark };
}


export class AiPresence {
  private readonly board: HTMLElement;
  private readonly layer: HTMLElement;
  private readonly cursors = new Map<string, CursorState>();
  private readonly pulses = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly reducedMotionFn: () => boolean;
  private readonly dragLabel: (agentName: string, cardTitle: string) => string;
  private readonly onReposition = () => this.reposition();
  private readonly pickupSound = new Audio(new URL('./sounds/eger-valodi-halkabb.mp3', import.meta.url).href);
  private readonly onBlur = () => this.pickupSound.pause();
  private readonly onVisibility = () => { if (document.hidden) this.pickupSound.pause(); };

  constructor(options: AiPresenceOptions) {
    this.board = options.board;
    this.reducedMotionFn = options.reducedMotion
      ?? (() => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    this.dragLabel = options.dragLabel ?? ((_agent, title) => title);
    this.layer = h('div', { class: 'ai-presence-layer', 'aria-hidden': 'true' });
    (options.container ?? document.body).appendChild(this.layer);
    this.board.addEventListener('scroll', this.onReposition, { passive: true });
    window.addEventListener('scroll', this.onReposition, { passive: true });
    window.addEventListener('resize', this.onReposition);
    this.pickupSound.preload = 'auto';
    this.pickupSound.volume = PICKUP_SOUND_VOLUME;
    window.addEventListener('blur', this.onBlur);
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  get reducedMotion(): boolean {
    return this.reducedMotionFn();
  }

  /** animateAiToTask: S-curve flight onto the card centre, 1200 ms. */
  async moveToCard(agent: AgentRef, card: HTMLElement): Promise<void> {
    if (this.reducedMotion || !card.isConnected) return;
    const state = this.ensureCursor(agent);
    const token = ++state.token;
    const rect = card.getBoundingClientRect();
    const target = this.toContent(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const start = state.visible ? { ...state.pos } : this.defaultStart();
    const [cp1, cp2] = sCurveControlPoints(start, target);
    await this.tween(state, token, 1200, (p) => {
      this.moveCursor(state, cubicBezier(start, cp1, cp2, target, easeInOutQuad(p)));
    });
  }

  /**
   * animateAiDragTask: the cursor carries a tilted clone of the card while the card itself turns
   * into a dashed placeholder at the top of the target column; neighbours glide (FLIP), then the
   * clone drops into the placeholder. The DOM move always happens, even when motion is reduced.
   */
  async dragCardTo(agent: AgentRef, card: HTMLElement, targetList: HTMLElement): Promise<void> {
    const insert = () => {
      const firstCard = Array.from(targetList.children).find((c) => c !== card && c.classList.contains('kanban-card'));
      targetList.insertBefore(card, firstCard ?? null);
    };
    if (this.reducedMotion || !card.isConnected || document.hidden) {
      insert();
      return;
    }

    const state = this.ensureCursor(agent);
    const token = ++state.token;
    const sourceList = card.parentElement;
    const cardRect = card.getBoundingClientRect();
    const start = state.visible
      ? { ...state.pos }
      : this.toContent(cardRect.left - CLONE_OFFSET, cardRect.top - CLONE_OFFSET);

    this.attachClone(state, card, cardRect.width);
    this.moveCursor(state, start);
    this.playPickupSound(card);
    const neighbours = [sourceList, targetList]
      .flatMap((list) => (list ? Array.from(list.querySelectorAll<HTMLElement>(':scope > .kanban-card')) : []))
      .filter((el) => el !== card);
    const first = captureRects(neighbours);
    card.classList.add('kanban-ghost');
    insert();
    playFlip(first);

    const slot = card.getBoundingClientRect();
    const target = this.toContent(slot.left - CLONE_OFFSET, slot.top - CLONE_OFFSET);
    const completed = await this.tween(state, token, 1000, (p) => {
      this.moveCursor(state, lerp(start, target, easeInOutQuad(p)));
    });

    if (completed && state.clone) {
      state.clone.classList.add('is-dropping');
      await wait(160);
    }
    this.detachClone(state);
    card.classList.remove('kanban-ghost');
    pop(card);
    this.fadeOut(state, 1500);
  }

  /** animateAiCommentOnTask: fly to the comment badge (or card centre) and circle it. */
  async circleCard(agent: AgentRef, card: HTMLElement, loops = 2): Promise<void> {
    if (this.reducedMotion || !card.isConnected) return;
    const state = this.ensureCursor(agent);
    const token = ++state.token;
    const rect = card.getBoundingClientRect();
    const badge = card.querySelector('.card-comment-badge')?.getBoundingClientRect();
    const center = this.toContent(
      rect.left + rect.width / 2,
      badge ? badge.top + badge.height / 2 : rect.top + rect.height / 2,
    );
    const radius = commentCircleRadius(rect.width);
    const entry = { x: center.x + radius, y: center.y };
    const start = state.visible ? { ...state.pos } : this.defaultStart();

    const arrived = await this.tween(state, token, 700, (p) => {
      this.moveCursor(state, lerp(start, entry, easeInOutQuad(p)));
    });
    if (!arrived) return;
    const circled = await this.tween(state, token, 700 * Math.max(1, loops), (p) => {
      this.moveCursor(state, circlePoint(center, radius, p, loops));
    });
    if (circled) this.fadeOut(state, 1200);
  }

  /** animateAiCreateSubtask: carry the new card from its parent into its slot, then pop it in. */
  async revealCard(agent: AgentRef, fromCard: HTMLElement | null, newCard: HTMLElement): Promise<void> {
    if (this.reducedMotion || !newCard.isConnected || document.hidden) return;
    const state = this.ensureCursor(agent);
    const token = ++state.token;
    const newRect = newCard.getBoundingClientRect();
    const fromRect = fromCard?.isConnected ? fromCard.getBoundingClientRect() : null;
    const start = fromRect
      ? this.toContent(fromRect.left - CLONE_OFFSET, fromRect.top - CLONE_OFFSET)
      : state.visible ? { ...state.pos } : this.defaultStart();
    const target = this.toContent(newRect.left - CLONE_OFFSET, newRect.top - CLONE_OFFSET);

    this.attachClone(state, newCard, newRect.width);
    newCard.classList.add('kanban-ghost');
    const completed = await this.tween(state, token, 1200, (p) => {
      this.moveCursor(state, lerp(start, target, easeInOutQuad(p)));
    });
    if (completed && state.clone) {
      state.clone.classList.add('is-dropping');
      await wait(160);
    }
    this.detachClone(state);
    newCard.classList.remove('kanban-ghost');
    pop(newCard);
    this.fadeOut(state, 1500);
  }

  /**
   * animateAiTrashTask without ContentTrail's trash/archive drop zones: the cursor picks the card
   * up and carries it a short way off while the original shrinks and fades. Resolves after the
   * card has been removed from the DOM.
   */
  async removeCard(agent: AgentRef, card: HTMLElement): Promise<void> {
    const removeNow = () => card.remove();
    if (this.reducedMotion || !card.isConnected || document.hidden) {
      removeNow();
      return;
    }
    await this.moveToCard(agent, card);
    const state = this.ensureCursor(agent);
    const token = ++state.token;
    const rect = card.getBoundingClientRect();
    this.attachClone(state, card, rect.width);
    card.classList.add('kanban-card--leaving');
    const start = { ...state.pos };
    const target = { x: start.x + 90, y: start.y + 70 };
    await this.tween(state, token, 600, (p) => {
      this.moveCursor(state, lerp(start, target, easeInOutQuad(p)));
      if (state.clone) state.clone.style.opacity = String(0.7 * (1 - p));
    });
    this.detachClone(state);
    removeNow();
    this.fadeOut(state, 1500);
  }

  /** startAiWorkingPresence: small cursor "wiggles" on the card every 9-15 s while the agent works. */
  startWorking(agent: AgentRef, cardId: string): void {
    const key = `${agent.id}:${cardId}`;
    if (this.pulses.has(key)) return;
    const run = () => {
      this.pulse(agent, cardId);
      this.pulses.set(key, setTimeout(run, randomBetween(9000, 15000)));
    };
    this.pulses.set(key, setTimeout(run, randomBetween(900, 1700)));
  }

  stopWorking(agentId: string, cardId: string): void {
    const key = `${agentId}:${cardId}`;
    clearTimeout(this.pulses.get(key));
    this.pulses.delete(key);
  }

  /** Small activity mark above the cursor (engine.blade.php .multiplayer-cursor-mark). */
  setMark(agentId: string, text: string): void {
    const state = this.cursors.get(agentId);
    if (!state) return;
    state.mark.textContent = text;
    state.mark.classList.toggle('is-visible', Boolean(text));
  }

  hide(agentId: string): void {
    const state = this.cursors.get(agentId);
    if (!state) return;
    state.token++;
    this.detachClone(state);
    this.fadeOut(state, 0);
  }

  reposition(): void {
    for (const state of this.cursors.values()) this.place(state);
  }

  destroy(): void {
    for (const timer of this.pulses.values()) clearTimeout(timer);
    this.pulses.clear();
    for (const state of this.cursors.values()) clearTimeout(state.hideTimer);
    this.cursors.clear();
    this.board.removeEventListener('scroll', this.onReposition);
    window.removeEventListener('scroll', this.onReposition);
    window.removeEventListener('resize', this.onReposition);
    window.removeEventListener('blur', this.onBlur);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.pickupSound.pause();
    this.pickupSound.removeAttribute('src');
    this.pickupSound.load();
    this.layer.remove();
  }

  // ---- internals ----

  private pulse(agent: AgentRef, cardId: string): void {
    if (this.reducedMotion || document.hidden || this.board.closest('[hidden]')) return;
    const card = this.board.querySelector<HTMLElement>(`.kanban-card[data-task-id="${CSS.escape(cardId)}"]`);
    if (!card) return;
    const state = this.ensureCursor(agent);
    const token = ++state.token;
    const rect = card.getBoundingClientRect();
    const padding = 24;
    const target = this.toContent(
      rect.left + randomBetween(padding, Math.max(padding, rect.width - padding)),
      rect.top + randomBetween(padding, Math.max(padding, rect.height - padding)),
    );
    const start = state.visible ? { ...state.pos } : { x: target.x - 12, y: target.y + 8 };
    void this.tween(state, token, 420, (p) => {
      this.moveCursor(state, lerp(start, target, easeOutCubic(p)));
    }).then((completed) => {
      if (!completed) return;
      setTimeout(() => {
        if (state.token === token) this.moveCursor(state, { x: target.x + 5, y: target.y + 3 });
      }, 620);
      if (state.token === token) this.fadeOut(state, 1550);
    });
  }

  private ensureCursor(agent: AgentRef): CursorState {
    const existing = this.cursors.get(agent.id);
    if (existing) {
      existing.agent = agent;
      return existing;
    }
    const { inner, label, mark } = renderAiCursorFace(agent);
    const el = h('div', { class: 'ai-cursor', 'data-agent-id': agent.id }, inner);
    this.layer.appendChild(el);

    const state: CursorState = { agent, el, label, mark, pos: this.defaultStart(), visible: false, token: 0, hideTimer: undefined, clone: null };
    this.cursors.set(agent.id, state);
    return state;
  }

  /** Board-content coordinates (scroll-independent), as the source stored in cursor.dataset.x/y. */
  private toContent(clientX: number, clientY: number): Point {
    const rect = this.board.getBoundingClientRect();
    return { x: clientX - rect.left + this.board.scrollLeft, y: clientY - rect.top + this.board.scrollTop };
  }

  private defaultStart(): Point {
    const rect = this.board.getBoundingClientRect();
    return { x: this.board.scrollLeft + rect.width - 50, y: this.board.scrollTop + 50 };
  }

  private place(state: CursorState): void {
    const rect = this.board.getBoundingClientRect();
    const x = state.pos.x + rect.left - this.board.scrollLeft;
    const y = state.pos.y + rect.top - this.board.scrollTop;
    state.el.style.transform = `translate(${x}px, ${y}px)`;
  }

  private moveCursor(state: CursorState, point: Point): void {
    state.pos = point;
    if (!this.pickupSound.paused && !this.canPlayPickupSound()) this.pickupSound.pause();
    // A hidden board measures as 0×0 at the window's corner: the cursor would fly there.
    if (this.board.closest('[hidden]')) {
      clearTimeout(state.hideTimer);
      state.visible = false;
      state.el.classList.remove('is-visible');
      return;
    }
    this.place(state);
    state.visible = true;
    state.el.classList.add('is-visible');
    clearTimeout(state.hideTimer);
    state.hideTimer = setTimeout(() => this.fadeOut(state, 0), CURSOR_IDLE_HIDE_MS);
  }

  private fadeOut(state: CursorState, delay: number): void {
    clearTimeout(state.hideTimer);
    state.hideTimer = setTimeout(() => {
      state.visible = false;
      state.el.classList.remove('is-visible');
    }, delay);
  }

  private attachClone(state: CursorState, card: HTMLElement, width: number): void {
    this.detachClone(state);
    const clone = createDragClone(card, width);
    state.el.appendChild(clone);
    showDragClone(clone);
    state.clone = clone;
    state.el.classList.add('is-dragging');
    const title = card.querySelector('.kanban-card__title')?.textContent?.trim() ?? '';
    const short = title.length > 20 ? `${title.slice(0, 20)}…` : title;
    state.label.textContent = this.dragLabel(state.agent.name, short);
  }

  private detachClone(state: CursorState): void {
    state.clone?.remove();
    state.clone = null;
    state.el.classList.remove('is-dragging');
    state.label.textContent = state.agent.name;
  }

  private canPlayPickupSound(): boolean {
    return this.board.isConnected && this.layer.isConnected && !this.reducedMotion
      && !document.hidden && document.hasFocus() && !this.board.closest('[hidden]');
  }

  private playPickupSound(card: HTMLElement): void {
    const sound = this.pickupSound;
    // Skip unloaded or overlapping cues rather than playing them late or stacking their volume.
    if (!this.canPlayPickupSound() || card.closest('[hidden]') || !sound.paused
      || sound.readyState < HTMLMediaElement.HAVE_ENOUGH_DATA) return;
    const board = this.board.getBoundingClientRect();
    const rect = card.getBoundingClientRect();
    if (Math.max(0, board.left, rect.left) >= Math.min(window.innerWidth, board.right, rect.right)
      || Math.max(0, board.top, rect.top) >= Math.min(window.innerHeight, board.bottom, rect.bottom)) return;
    sound.currentTime = 0;
    // Browser autoplay restrictions must never delay a board update or queue a later click.
    void sound.play().catch(() => {});
  }

  /**
   * Runs a rAF tween; resolves true when finished, false when a newer animation took over.
   * A timer guarantees completion even when the page renders no frames (hidden tab, a pane that
   * is not composited): an animation must never hold back the authoritative board state.
   */
  private tween(state: CursorState, token: number, duration: number, step: (p: number) => void): Promise<boolean> {
    if (document.hidden) {
      step(1);
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (completed: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(fallback);
        resolve(completed);
      };
      const fallback = setTimeout(() => {
        if (state.token === token) step(1);
        finish(state.token === token);
      }, duration + 250);
      const start = performance.now();
      const frame = (now: number) => {
        if (settled) return;
        if (state.token !== token) {
          finish(false);
          return;
        }
        const p = Math.min((now - start) / duration, 1);
        step(p);
        if (p < 1) requestAnimationFrame(frame);
        else finish(true);
      };
      requestAnimationFrame(frame);
    });
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The small scale pop ContentTrail gave a freshly created subtask (multiplayer-cursors 713-720). */
function pop(card: HTMLElement): void {
  card.classList.add('kanban-card--pop');
  setTimeout(() => card.classList.remove('kanban-card--pop'), 150);
}
