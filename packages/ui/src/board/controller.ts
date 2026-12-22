/**
 * Applies orchestrator board events to the DOM, drives the AI presence animations and turns
 * human drag and drop into move requests.
 *
 * Ported from ContentTrail resources/views/ads/task-board/index.blade.php: the realtime handlers
 * (handleLiveStatus, handleLiveWorkState, handleLiveComment, handleTaskCreated, handleTaskRemoved,
 * handleAgentProgress, 6000-6385) and the SortableJS setup (4870-5005).
 *
 * Rules from the PRD: backend events are authoritative and animations only decorate them. Each
 * event carries a durable sequence number; replays and duplicates are ignored, and events for
 * one card are applied in order. A human drop is only a request: the card waits in its new place
 * until the host answers, and slides back if the move is refused (ContentTrail reloaded the page).
 */
import Sortable from 'sortablejs';
import { h } from '../dom';
import type { Messages } from '../i18n';
import { AiPresence } from '../presence/ai-presence';
import { captureRects, playFlip } from '../presence/flip';
import {
  bumpCommentCount,
  renderCard,
  setCardProgress,
  setCardWorking,
  type RenderContext,
} from '../render/card';
import { renderBoard, updateColumnCounts } from '../render/column';
import { confirmAction } from '../render/confirmDialog';
import { PointerDragClone } from '../render/dragClone';
import { DropZones, type DropZone } from './dropZones';
import { bindQuickAdd } from './quickAdd';
import type {
  AgentRef,
  ArchiveColumnResult,
  BoardCard,
  BoardColumn,
  BoardEvent,
  MoveRequest,
  MoveResult,
  WorkItemState,
} from '../types';

export interface BoardControllerOptions {
  root: HTMLElement;
  columns: BoardColumn[];
  cards: BoardCard[];
  messages: Messages;
  reducedMotion?: () => boolean;
  onOpenCard?: (cardId: string, section?: 'knowledge') => void;
  /** Enables drag and drop and keyboard moves. Resolve `{ ok: false }` to refuse a move. */
  onMoveRequest?: (request: MoveRequest) => Promise<MoveResult>;
  /** Client-side guard for column changes; the host still has the final word. */
  canMove?: (card: BoardCard, toColumn: BoardColumn) => boolean;
  /**
   * Enables the inline quick-add on columns with `quickAdd`. Create the work item and resolve;
   * the card itself arrives as a `task.created` event. Resolve `{ ok: false }` to show an error.
   */
  onQuickAdd?: (columnId: string, title: string) => Promise<MoveResult>;
  /**
   * Enable ContentTrail's archive and delete drop zones under the board while dragging. Each asks
   * for confirmation first; the card leaves when the runtime's event arrives.
   */
  onArchiveRequest?: (cardId: string) => Promise<MoveResult>;
  onDeleteRequest?: (cardId: string) => Promise<MoveResult>;
  /**
   * Enables ContentTrail's "archive all items" button on columns with `archiveAll`. It asks for
   * confirmation first; the cards leave when the runtime's events arrive.
   */
  onArchiveColumn?: (columnId: string) => Promise<ArchiveColumnResult>;
  /** Enables the Continue button on the cards of a stopped Agent Hub task. */
  onContinueTask?: (taskId: string) => Promise<void>;
}

/** Pause between the flight onto a card and picking it up (handleLiveStatus → animateAiDragTask). */
const PICKUP_DELAY_MS = 300;
/** SortableJS options from ContentTrail (index.blade.php 4871-4882). */
const SORTABLE_ANIMATION_MS = 250;
const SORTABLE_EASING = 'cubic-bezier(0.25, 1, 0.5, 1)';
const MOVE_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];

let hintCounter = 0;

interface Origin {
  list: HTMLElement;
  index: number;
}

export class BoardController {
  board: HTMLElement;
  readonly presence: AiPresence;
  private readonly root: HTMLElement;
  private columns: BoardColumn[];
  private readonly cards = new Map<string, BoardCard>();
  private readonly announcer: HTMLElement;
  private readonly moveHint: HTMLElement;
  private readonly seenComments = new Set<string>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly locks = new Map<string, { promise: Promise<void>; release: () => void }>();
  private readonly pendingMoves = new Set<string>();
  private readonly pending = new Map<string, number>();
  private readonly latestStatus = new Map<string, number>();
  private readonly animatingAgents = new Map<string, AgentRef>();
  private readonly reducedMotionFn: () => boolean;
  private readonly onOpenCard: ((cardId: string, section?: 'knowledge') => void) | undefined;
  private readonly onMoveRequest: ((request: MoveRequest) => Promise<MoveResult>) | undefined;
  private readonly canMove: ((card: BoardCard, toColumn: BoardColumn) => boolean) | undefined;
  private readonly onQuickAdd: ((columnId: string, title: string) => Promise<MoveResult>) | undefined;
  private unbindQuickAdd: (() => void) | undefined;
  private readonly dragClone: PointerDragClone;
  private readonly dropZones: DropZones | null;
  private readonly onArchiveRequest: ((cardId: string) => Promise<MoveResult>) | undefined;
  private readonly onDeleteRequest: ((cardId: string) => Promise<MoveResult>) | undefined;
  private readonly onArchiveColumn: ((columnId: string) => Promise<ArchiveColumnResult>) | undefined;
  private readonly onContinueTask: ((taskId: string) => Promise<void>) | undefined;
  private sortables: Sortable[] = [];
  private dragOrigin: Origin | null = null;
  private messages: Messages;
  private lastSequence = 0;
  private cardFilter: ((card: BoardCard) => boolean) | null = null;

  constructor(options: BoardControllerOptions) {
    this.root = options.root;
    this.columns = options.columns;
    this.messages = options.messages;
    this.onOpenCard = options.onOpenCard;
    this.onMoveRequest = options.onMoveRequest;
    this.canMove = options.canMove;
    this.onQuickAdd = options.onQuickAdd;
    this.onArchiveRequest = options.onArchiveRequest;
    this.onDeleteRequest = options.onDeleteRequest;
    this.onArchiveColumn = options.onArchiveColumn;
    this.onContinueTask = options.onContinueTask;
    this.reducedMotionFn = options.reducedMotion
      ?? (() => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    this.dragClone = new PointerDragClone(() => this.reducedMotionFn());
    for (const card of options.cards) this.cards.set(card.id, { ...card });

    this.board = renderBoard(this.columns, [...this.cards.values()], this.ctx());
    this.root.appendChild(this.board);
    this.announcer = h('div', { class: 'visually-hidden', role: 'status', 'aria-live': 'polite' });
    this.moveHint = h('p', { class: 'visually-hidden', id: `board-move-hint-${++hintCounter}` }, this.messages.move.hint);
    this.root.append(this.announcer, this.moveHint);
    this.dropZones = this.onArchiveRequest || this.onDeleteRequest
      ? new DropZones(() => this.messages, { trash: Boolean(this.onDeleteRequest), archive: Boolean(this.onArchiveRequest) })
      : null;
    // On body, where ContentTrail's markup has it, outside anything the board renders.
    if (this.dropZones) document.body.appendChild(this.dropZones.el);

    this.presence = new AiPresence({
      board: this.board,
      reducedMotion: () => this.reducedMotionFn(),
      dragLabel: (_agent, title) => title,
    });
    this.bindBoardEvents();
    this.bindQuickAdd();
    this.decorateCards();
    this.setupSortables();
    this.syncMotionClass();
    for (const card of this.cards.values()) {
      if (card.workingAgent) this.presence.startWorking(card.workingAgent, card.id);
    }
  }

  get lastAppliedSequence(): number {
    return this.lastSequence;
  }

  getCard(id: string): BoardCard | undefined {
    const card = this.cards.get(id);
    return card ? { ...card } : undefined;
  }

  /** Filters the view while retaining every card for authoritative events and restored views. */
  setCardFilter(predicate: ((card: BoardCard) => boolean) | null): void {
    this.cardFilter = predicate;
    this.board.toggleAttribute('data-card-filter-active', predicate !== null);
    this.applyCardFilter();
  }

  /** Applies one event. Resolves once the DOM reflects it and any animation for it has ended. */
  apply(event: BoardEvent): Promise<void> {
    if (event.sequence <= this.lastSequence) return Promise.resolve();
    this.lastSequence = event.sequence;
    const key = 'card' in event ? event.card.id : event.cardId;
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
    if (event.type === 'status.changed') this.latestStatus.set(key, event.sequence);
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous
      // A card the user is dragging, or whose move awaits an answer, receives events afterwards.
      .then(() => this.locks.get(key)?.promise)
      .then(async () => {
        // Startup metadata and work-state events must not swallow the agent's drag.
        // Skip only superseded status animations; other effects still catch up in a burst.
        const instant = event.type === 'status.changed'
          ? this.latestStatus.get(key) !== event.sequence
          : (this.pending.get(key) ?? 1) > 1;
        this.cardEl(key)?.classList.add('is-locked');
        if ('agent' in event && event.agent) this.animatingAgents.set(key, event.agent);
        try {
          await this.handle(event, instant);
        } finally {
          if (this.latestStatus.get(key) === event.sequence) this.latestStatus.delete(key);
          this.animatingAgents.delete(key);
          this.applyCardFilter();
          this.cardEl(key)?.classList.remove('is-locked');
          const left = (this.pending.get(key) ?? 1) - 1;
          if (left > 0) this.pending.set(key, left);
          else this.pending.delete(key);
        }
      })
      .catch((err: unknown) => {
        console.error('Board event failed', event, err);
      });
    this.queues.set(key, next);
    void next.then(() => {
      if (this.queues.get(key) === next) this.queues.delete(key);
    });
    return next;
  }

  /**
   * Human move of a card: shows it in the new place, asks the host and keeps or reverts it.
   * Used by drag and drop (card already moved by SortableJS) and by the keyboard shortcuts.
   */
  async requestMove(
    cardId: string,
    toColumnId: string,
    toIndex: number,
    opts: { alreadyMoved?: boolean; origin?: Origin | null } = {},
  ): Promise<MoveResult> {
    const card = this.cards.get(cardId);
    const el = this.cardEl(cardId);
    const fromColumn = card ? this.columnFor(card.state) : undefined;
    const toColumn = this.columns.find((c) => c.id === toColumnId);
    const toList = this.listFor(toColumnId);
    if (!card || !el || el.hidden || !fromColumn || !toColumn || !toList || !this.onMoveRequest) {
      this.unlock(cardId);
      return { ok: false };
    }
    const hadFocus = document.activeElement === el;
    const origin = opts.origin ?? { list: el.parentElement as HTMLElement, index: this.indexInList(el) };
    const restore = (flash: boolean) => {
      this.placeAt(el, origin.list, origin.index, !this.reducedMotionFn());
      if (hadFocus) el.focus();
      updateColumnCounts(this.board);
      if (flash) {
        el.classList.add('is-rejected');
        setTimeout(() => el.classList.remove('is-rejected'), 1200);
      }
    };

    if (toColumn.id !== fromColumn.id && this.canMove && !this.canMove({ ...card }, toColumn)) {
      if (opts.alreadyMoved) restore(false);
      this.announce(this.messages.move.notAllowed(card.title, toColumn.title));
      this.unlock(cardId);
      return { ok: false, reason: 'not_allowed' };
    }

    this.pendingMoves.add(cardId);
    this.lock(cardId);
    if (!opts.alreadyMoved) {
      this.placeAt(el, toList, toIndex, !this.reducedMotionFn());
      if (hadFocus) el.focus();
    }
    el.classList.add('is-pending');
    el.setAttribute('aria-busy', 'true');
    updateColumnCounts(this.board);

    const request: MoveRequest = {
      cardId,
      fromColumnId: fromColumn.id,
      toColumnId,
      toIndex,
      fromState: card.state,
      targetState: toColumn.id === fromColumn.id ? card.state : (toColumn.states[0] ?? card.state),
    };
    let result: MoveResult;
    try {
      result = await this.onMoveRequest(request);
    } catch (err) {
      result = { ok: false, reason: err instanceof Error ? err.message : undefined };
    }

    el.classList.remove('is-pending');
    el.removeAttribute('aria-busy');
    if (result.ok) {
      card.state = request.targetState;
      this.refreshCard(cardId);
      this.syncParentSubtask(card);
      updateColumnCounts(this.board);
      const visibleCards = Array.from(toList.querySelectorAll<HTMLElement>(':scope > .kanban-card:not([hidden])'));
      const position = visibleCards.findIndex((candidate) => candidate.dataset.taskId === cardId) + 1;
      if (position > 0) this.announce(this.messages.move.moved(card.title, toColumn.title, position, visibleCards.length));
    } else {
      restore(true);
      this.announce(this.messages.move.rejected(card.title, result.reason));
    }
    this.pendingMoves.delete(cardId);
    this.unlock(cardId);
    return result;
  }

  /** Re-renders the board in another language without losing state. */
  setMessages(messages: Messages, columns?: BoardColumn[]): void {
    this.messages = messages;
    if (columns) this.columns = columns;
    const fresh = renderBoard(this.columns, [...this.cards.values()], this.ctx());
    this.board.replaceChildren(...Array.from(fresh.childNodes));
    this.moveHint.textContent = messages.move.hint;
    this.dropZones?.refreshTexts();
    this.decorateCards();
    this.setupSortables();
    this.applyCardFilter();
  }

  /** Call after the motion preference changes (the demo has a toggle). */
  syncMotionClass(): void {
    const reduced = this.reducedMotionFn();
    this.root.classList.toggle('cai-reduced-motion', reduced);
    for (const sortable of this.sortables) sortable.option('animation', reduced ? 0 : SORTABLE_ANIMATION_MS);
  }

  destroy(): void {
    this.unbindQuickAdd?.();
    this.dragClone.end();
    this.dropZones?.hide();
    this.dropZones?.el.remove();
    for (const sortable of this.sortables) sortable.destroy();
    this.sortables = [];
    for (const lock of this.locks.values()) lock.release();
    this.locks.clear();
    this.presence.destroy();
    this.board.remove();
    this.announcer.remove();
    this.moveHint.remove();
  }

  // ---- event handlers ----

  private async handle(event: BoardEvent, instant = false): Promise<void> {
    switch (event.type) {
      case 'status.changed':
        return this.onStatusChanged(event.cardId, event.state, event.agent, instant);
      case 'work.state':
        return this.onWorkState(event.cardId, event.working, event.agent, instant);
      case 'comment.posted':
        return this.onComment(event.cardId, event.commentId, event.isAgent, event.agent, instant);
      case 'task.created':
        return this.onCreated(event.card, event.agent, event.parentId, instant);
      case 'task.updated':
        return this.onUpdated(event.card);
      case 'task.removed':
        return this.onRemoved(event.cardId, event.agent, instant);
      case 'agent.progress': {
        const el = this.cardEl(event.cardId);
        if (el) {
          setCardProgress(el, {
            progress: event.progress,
            status: event.status,
            message: event.message,
            agentName: event.agent?.name,
          }, this.messages);
        }
        return;
      }
    }
  }

  private async onStatusChanged(cardId: string, state: WorkItemState, agent?: AgentRef, instant = false): Promise<void> {
    const card = this.cards.get(cardId);
    const el = this.cardEl(cardId);
    if (!card || !el) return;
    card.state = state;
    this.syncCardVisibility(card, el);
    const column = this.columnFor(state);
    if (!column) {
      await this.onRemoved(cardId, agent, instant);
      return;
    }
    const list = this.listFor(column.id);
    if (list && el.parentElement !== list) {
      if (agent && !el.hidden && !instant && !this.reducedMotionFn()) {
        await this.presence.moveToCard(agent, el);
        await wait(PICKUP_DELAY_MS);
        if (!el.hidden) await this.presence.dragCardTo(agent, el, list);
        else this.placeAt(el, list, 0, false);
      } else {
        this.placeAt(el, list, 0, !el.hidden && !this.reducedMotionFn());
      }
    }
    this.refreshCard(cardId);
    this.syncParentSubtask(card);
    updateColumnCounts(this.board);
    if (agent) this.announce(this.messages.announce.moved(agent.name, card.title, column.title));
  }

  private async onWorkState(cardId: string, working: boolean, agent: AgentRef, instant = false): Promise<void> {
    const card = this.cards.get(cardId);
    const el = this.cardEl(cardId);
    const previousAgent = card?.workingAgent;
    const currentAgent = working ? agent : previousAgent?.id === agent.id ? null : previousAgent;
    if (card) card.workingAgent = currentAgent ?? null;
    if (previousAgent && previousAgent.id !== currentAgent?.id) this.presence.stopWorking(previousAgent.id, cardId);
    if (el) setCardWorking(el, currentAgent ?? null, this.messages);
    if (card && el) this.syncCardVisibility(card, el);
    if (working) {
      if (el && !el.hidden) this.presence.startWorking(agent, cardId);
      if (card) this.announce(this.messages.announce.started(agent.name, card.title));
      if (el && !el.hidden && !instant) await this.presence.moveToCard(agent, el);
    } else {
      this.presence.stopWorking(agent.id, cardId);
      this.presence.hide(agent.id);
      if (card) this.announce(this.messages.announce.finished(agent.name, card.title));
    }
  }

  private async onComment(cardId: string, commentId: string, isAgent: boolean, agent?: AgentRef, instant = false): Promise<void> {
    if (this.seenComments.has(commentId)) return;
    this.seenComments.add(commentId);
    const card = this.cards.get(cardId);
    const el = this.cardEl(cardId);
    if (card) card.commentCount = (card.commentCount ?? 0) + 1;
    if (el) bumpCommentCount(el, this.messages);
    if (isAgent && agent && el) {
      if (card) this.announce(this.messages.announce.commented(agent.name, card.title));
      if (!el.hidden && !instant) await this.presence.circleCard(agent, el, 2);
    }
  }

  private async onCreated(card: BoardCard, agent?: AgentRef, parentId?: string, instant = false): Promise<void> {
    if (this.cards.has(card.id)) return this.onUpdated(card);
    this.cards.set(card.id, { ...card });
    const column = this.columnFor(card.state);
    const list = column ? this.listFor(column.id) : null;
    if (!list) return;
    const el = this.renderCardEl(card);
    list.insertBefore(el, list.querySelector(':scope > .kanban-card'));
    updateColumnCounts(this.board);

    const parent = parentId ?? card.parent?.id;
    if (parent) {
      const parentCard = this.cards.get(parent);
      if (parentCard && !parentCard.subtasks?.some((s) => s.id === card.id)) {
        parentCard.subtasks = [...(parentCard.subtasks ?? []), { id: card.id, title: card.title, state: card.state }];
        this.refreshCard(parent);
      }
    }
    if (agent) {
      this.announce(this.messages.announce.created(agent.name, card.title));
      const parentEl = parent ? this.cardEl(parent) : null;
      if (!el.hidden && !instant) await this.presence.revealCard(agent, parentEl?.hidden ? null : parentEl, el);
    }
    if (card.workingAgent && !el.hidden) this.presence.startWorking(card.workingAgent, card.id);
  }

  private async onUpdated(card: BoardCard): Promise<void> {
    const previous = this.cards.get(card.id);
    if (!previous) return this.onCreated(card);
    if (previous.workingAgent && previous.workingAgent.id !== card.workingAgent?.id) {
      this.presence.stopWorking(previous.workingAgent.id, card.id);
    }
    this.cards.set(card.id, { ...card });
    const el = this.cardEl(card.id);
    if (!el) return;
    const column = this.columnFor(card.state);
    const list = column ? this.listFor(column.id) : null;
    if (list && el.parentElement !== list) this.placeAt(el, list, 0, false);
    this.refreshCard(card.id);
    if (previous?.state !== card.state) this.syncParentSubtask(card);
    updateColumnCounts(this.board);
  }

  private async onRemoved(cardId: string, agent?: AgentRef, instant = false): Promise<void> {
    const card = this.cards.get(cardId);
    const el = this.cardEl(cardId);
    if (card?.workingAgent) this.presence.stopWorking(card.workingAgent.id, cardId);
    if (el) {
      if (agent && !el.hidden && !instant) await this.presence.removeCard(agent, el);
      else if (!el.hidden && !instant && !this.reducedMotionFn() && !document.hidden) {
        // A person's archive or delete: the card shrinks and fades (archiveCardDirectly, 300 ms).
        el.classList.add('kanban-card--leaving');
        await wait(300);
        el.remove();
      } else el.remove();
    }
    this.cards.delete(cardId);
    updateColumnCounts(this.board);
    if (agent && card) this.announce(this.messages.announce.removed(agent.name, card.title));
  }

  // ---- drag and drop ----

  private setupSortables(): void {
    for (const sortable of this.sortables) sortable.destroy();
    this.sortables = [];
    if (!this.onMoveRequest) return;
    const reduced = this.reducedMotionFn();
    this.board.querySelectorAll<HTMLElement>('.kanban-cards').forEach((list) => {
      this.sortables.push(Sortable.create(list, {
        group: {
          name: 'kanban',
          pull: true,
          put: (to, _from, dragEl) => this.canDropInto(dragEl, to.el),
        },
        draggable: '.kanban-card:not([hidden])',
        filter: '.is-locked, .is-pending, [hidden], a, button, .chip-documents', // i18n-ignore: CSS selector
        preventOnFilter: false,
        animation: reduced ? 0 : SORTABLE_ANIMATION_MS,
        easing: SORTABLE_EASING,
        ghostClass: 'kanban-ghost',
        dragClass: 'kanban-drag',
        fallbackClass: 'kanban-drag',
        forceFallback: true,
        fallbackOnBody: true,
        delay: 150,
        delayOnTouchOnly: true,
        onChoose: (evt) => {
          this.dragOrigin = { list: evt.from, index: this.indexInList(evt.item) };
          const id = evt.item.dataset.taskId;
          if (id) {
            this.lock(id);
            const releaseOnUp = () => {
              setTimeout(() => {
                if (!this.pendingMoves.has(id) && !document.body.classList.contains('cai-dragging')) this.unlock(id);
              }, 0);
            };
            window.addEventListener('pointerup', releaseOnUp, { once: true });
            window.addEventListener('mouseup', releaseOnUp, { once: true });
          }
          // Copied now, before Sortable turns the card into the dashed placeholder.
          this.dragClone.prepare(evt.item, originalEvent(evt));
        },
        onStart: (evt) => {
          document.body.classList.add('cai-dragging');
          this.dragClone.start(originalEvent(evt));
          this.dropZones?.show();
        },
        onUnchoose: (evt) => {
          document.body.classList.remove('cai-dragging');
          this.dragClone.end();
          const id = evt.item.dataset.taskId;
          // onEnd runs right after onUnchoose; release only if no move request was started.
          if (id) setTimeout(() => {
            if (!this.pendingMoves.has(id)) this.unlock(id);
          }, 0);
        },
        onEnd: (evt) => {
          document.body.classList.remove('cai-dragging');
          this.dragClone.end();
          const id = evt.item.dataset.taskId;
          const zone = this.dropZones?.release(originalEvent(evt)) ?? null;
          if (id && zone) {
            // Dropped on a zone: the card goes back to where it was while the person confirms.
            const origin = this.dragOrigin;
            this.dragOrigin = null;
            if (origin && (evt.item.parentElement !== origin.list || this.indexInList(evt.item) !== origin.index)) {
              this.placeAt(evt.item, origin.list, origin.index, false);
              updateColumnCounts(this.board);
            }
            this.pendingMoves.add(id);
            void this.confirmRemoval(id, zone);
            return;
          }
          const toColumnId = (evt.to as HTMLElement).dataset.columnId;
          if (!id || !toColumnId) return;
          if (evt.from === evt.to && evt.oldIndex === evt.newIndex) return;
          void this.requestMove(id, toColumnId, this.indexInList(evt.item), {
            alreadyMoved: true,
            origin: this.dragOrigin,
          });
          this.dragOrigin = null;
        },
      }));
    });
  }

  private canDropInto(dragEl: HTMLElement, list: HTMLElement): boolean {
    const card = dragEl.dataset.taskId ? this.cards.get(dragEl.dataset.taskId) : undefined;
    const toColumn = this.columns.find((c) => c.id === list.dataset.columnId);
    if (!card || !toColumn) return false;
    if (this.columnFor(card.state)?.id === toColumn.id) return true;
    return this.canMove ? this.canMove({ ...card }, toColumn) : true;
  }

  /** Alt+Arrow keys: the keyboard alternative to dragging (new; ContentTrail had none). */
  private keyboardMove(cardId: string, key: string): void {
    const card = this.cards.get(cardId);
    const el = this.cardEl(cardId);
    const column = card ? this.columnFor(card.state) : undefined;
    if (!card || !el || el.hidden || !column || this.pendingMoves.has(cardId)) return;
    const columnIndex = this.columns.indexOf(column);
    const visible = Array.from(el.parentElement?.querySelectorAll<HTMLElement>(':scope > .kanban-card:not([hidden])') ?? []);
    const index = visible.indexOf(el);
    if (key === 'ArrowUp' || key === 'ArrowDown') {
      const target = key === 'ArrowUp' ? index - 1 : index + 1;
      const neighbour = visible[target];
      if (!neighbour) return;
      void this.requestMove(cardId, column.id, this.indexInList(neighbour));
      return;
    }
    const toColumn = this.columns[key === 'ArrowLeft' ? columnIndex - 1 : columnIndex + 1];
    if (!toColumn) return;
    const targetCards = Array.from(this.listFor(toColumn.id)?.querySelectorAll<HTMLElement>(':scope > .kanban-card:not([hidden])') ?? []);
    const target = targetCards[index];
    const targetIndex = target ? this.indexInList(target) : (this.listFor(toColumn.id)?.querySelectorAll(':scope > .kanban-card').length ?? 0);
    void this.requestMove(cardId, toColumn.id, targetIndex);
  }

  private lock(cardId: string): void {
    if (this.locks.has(cardId)) return;
    let release = () => {};
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.locks.set(cardId, { promise, release });
  }

  private unlock(cardId: string): void {
    this.locks.get(cardId)?.release();
    this.locks.delete(cardId);
  }

  // ---- helpers ----

  private ctx(): RenderContext {
    return {
      messages: this.messages,
      stateColor: (state) => this.columnFor(state)?.color ?? '#94a3b8',
      quickAdd: !!this.onQuickAdd,
      archiveAll: !!this.onArchiveColumn,
    };
  }

  private columnFor(state: WorkItemState): BoardColumn | undefined {
    return this.columns.find((c) => c.states.includes(state));
  }

  private listFor(columnId: string): HTMLElement | null {
    return this.board.querySelector<HTMLElement>(`.kanban-cards[data-column-id="${CSS.escape(columnId)}"]`);
  }

  private cardEl(cardId: string): HTMLElement | null {
    return this.board.querySelector<HTMLElement>(`.kanban-cards > .kanban-card[data-task-id="${CSS.escape(cardId)}"]`);
  }

  private indexInList(el: HTMLElement): number {
    const list = el.parentElement;
    return list ? Array.from(list.querySelectorAll(':scope > .kanban-card')).indexOf(el) : -1;
  }

  /** Puts a card at a position among the cards of a list; neighbours glide when animated. */
  private placeAt(el: HTMLElement, list: HTMLElement, index: number, animate: boolean): void {
    const source = el.parentElement;
    const neighbours = [source, list]
      .flatMap((l) => (l ? Array.from(l.querySelectorAll<HTMLElement>(':scope > .kanban-card:not([hidden])')) : []));
    const first = animate && !el.hidden ? captureRects(neighbours) : null;
    const others = Array.from(list.querySelectorAll(':scope > .kanban-card')).filter((c) => c !== el);
    list.insertBefore(el, others[index] ?? null);
    if (first) playFlip(first, SORTABLE_ANIMATION_MS, SORTABLE_EASING);
  }

  private renderCardEl(card: BoardCard): HTMLElement {
    const el = renderCard(card, this.ctx());
    el.setAttribute('role', 'listitem');
    this.decorateCard(el);
    this.syncCardVisibility(card, el);
    return el;
  }

  private applyCardFilter(): void {
    for (const card of this.cards.values()) {
      const el = this.cardEl(card.id);
      if (el) this.syncCardVisibility(card, el);
    }
    updateColumnCounts(this.board);
  }

  private syncCardVisibility(card: BoardCard, el: HTMLElement): void {
    el.hidden = this.cardFilter !== null && !this.cardFilter(card);
    if (el.hidden) {
      const animatingAgent = this.animatingAgents.get(card.id);
      if (animatingAgent) this.presence.hide(animatingAgent.id);
      if (card.workingAgent) {
        this.presence.stopWorking(card.workingAgent.id, card.id);
        this.presence.hide(card.workingAgent.id);
      }
    } else if (card.workingAgent) this.presence.startWorking(card.workingAgent, card.id);
  }

  private decorateCards(): void {
    this.board.querySelectorAll<HTMLElement>('.kanban-cards > .kanban-card').forEach((el) => this.decorateCard(el));
  }

  private decorateCard(el: HTMLElement): void {
    if (!this.onMoveRequest) return;
    el.setAttribute('aria-describedby', this.moveHint.id);
    el.setAttribute('aria-keyshortcuts', 'Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown');
  }

  /** Re-renders a card from the model, keeping a live progress strip if there is one. */
  private refreshCard(cardId: string): void {
    const card = this.cards.get(cardId);
    const el = this.cardEl(cardId);
    if (!card || !el) return;
    const fresh = this.renderCardEl(card);
    const progress = el.querySelector<HTMLElement>('.agent-progress');
    const terminalProgress = progress?.classList.contains('agent-progress--completed') || progress?.classList.contains('agent-progress--failed');
    if (progress && (terminalProgress || (card.workingAgent && (!progress.dataset.agentName || progress.dataset.agentName === card.workingAgent.name)))) {
      fresh.insertBefore(progress, fresh.querySelector('.kanban-card__edge-bottom'));
    }
    for (const cls of ['is-locked', 'is-pending', 'is-rejected']) {
      if (el.classList.contains(cls)) fresh.classList.add(cls);
    }
    const hadFocus = document.activeElement === el;
    const documents = el.querySelector<HTMLDetailsElement>('.chip-documents');
    const freshDocuments = fresh.querySelector<HTMLDetailsElement>('.chip-documents');
    if (documents && freshDocuments) freshDocuments.open = documents.open;
    const active = document.activeElement;
    const documentFocus = documents?.contains(active) ? active : null;
    const focusedHref = documentFocus instanceof HTMLAnchorElement ? documentFocus.getAttribute('href') : null;
    el.replaceWith(fresh);
    if (!this.pendingMoves.has(cardId) && !document.body.classList.contains('cai-dragging')) {
      this.unlock(cardId);
    }
    if (hadFocus && !fresh.hidden) fresh.focus();
    if (documentFocus && !fresh.hidden) {
      const target = focusedHref
        ? Array.from(fresh.querySelectorAll<HTMLAnchorElement>('a')).find(link => link.getAttribute('href') === focusedHref)
        : freshDocuments?.querySelector<HTMLElement>('summary');
      (target ?? fresh).focus();
    }
  }

  private syncParentSubtask(card: BoardCard): void {
    const parentId = card.parent?.id;
    if (!parentId) return;
    const parent = this.cards.get(parentId);
    const entry = parent?.subtasks?.find((s) => s.id === card.id);
    if (!parent || !entry) return;
    entry.state = card.state;
    this.refreshCard(parentId);
  }

  /** Delegated listeners on the board element; they survive re-renders of its children. */
  private bindBoardEvents(): void {
    this.board.addEventListener('click', (ev) => {
      const target = ev.target as HTMLElement;
      const archiveAll = target.closest<HTMLButtonElement>('.kanban-column-archive');
      if (archiveAll?.dataset.archiveColumn) {
        void this.confirmArchiveColumn(archiveAll.dataset.archiveColumn, archiveAll);
        return;
      }
      const resume = target.closest<HTMLButtonElement>('[data-continue-task]');
      if (resume?.dataset.continueTask && this.onContinueTask) {
        ev.stopPropagation();
        resume.disabled = true;
        void this.onContinueTask(resume.dataset.continueTask).finally(() => { resume.disabled = false; });
        return;
      }
      if (!this.onOpenCard) return;
      const source = target.closest<HTMLElement>('[data-task-section="knowledge"]');
      if (source?.dataset.workItemId) {
        ev.preventDefault();
        this.onOpenCard(source.dataset.workItemId, 'knowledge');
        return;
      }
      const taskLink = target.closest<HTMLAnchorElement>('a[data-subtask-id], a[data-parent-id], a[data-dependency-id]');
      const linkedId = taskLink?.dataset.subtaskId ?? taskLink?.dataset.parentId ?? taskLink?.dataset.dependencyId;
      if (linkedId) {
        ev.preventDefault();
        this.onOpenCard(linkedId);
        return;
      }
      if (target.closest('a, .chip-documents')) return;
      const el = target.closest<HTMLElement>('.kanban-card');
      if (el?.dataset.taskId && !el.hidden) this.onOpenCard(el.dataset.taskId);
    });
    this.board.addEventListener('keydown', (ev) => {
      const target = ev.target as HTMLElement;
      if (!target.classList.contains('kanban-card') || !target.dataset.taskId || target.hidden) return;
      if (ev.altKey && MOVE_KEYS.includes(ev.key) && this.onMoveRequest) {
        ev.preventDefault();
        this.keyboardMove(target.dataset.taskId, ev.key);
      } else if ((ev.key === 'Enter' || ev.key === ' ') && this.onOpenCard) {
        ev.preventDefault();
        this.onOpenCard(target.dataset.taskId);
      }
    });
  }

  /** Asks before archiving or deleting a card dropped on a zone; the event stream then removes it. */
  private async confirmRemoval(cardId: string, zone: DropZone): Promise<void> {
    const card = this.cards.get(cardId);
    const request = zone === 'trash' ? this.onDeleteRequest : this.onArchiveRequest;
    if (!card || !request) {
      this.pendingMoves.delete(cardId);
      this.unlock(cardId);
      return;
    }
    this.lock(cardId);
    const m = this.messages.removal;
    const del = zone === 'trash';
    const result = await confirmAction({
      tone: del ? 'delete' : 'archive',
      title: del ? m.deleteTitle : m.archiveTitle,
      body: del ? m.deleteBody(card.title) : m.archiveBody(card.title),
      confirmLabel: del ? m.deleteYes : m.archiveYes,
      busyLabel: del ? m.deleting : m.archiving,
      cancelLabel: m.cancel,
      action: () => request(cardId),
      reducedMotion: this.reducedMotionFn(),
    });
    if (result?.ok) this.announce(del ? m.deleted(card.title) : m.archived(card.title));
    this.pendingMoves.delete(cardId);
    this.unlock(cardId);
    const el = this.cardEl(cardId);
    if (!result && el) el.focus();
  }

  /** Asks before archiving every card of a column; the event stream then removes them. */
  private async confirmArchiveColumn(columnId: string, button: HTMLButtonElement): Promise<void> {
    const column = this.columns.find((c) => c.id === columnId);
    const request = this.onArchiveColumn;
    const count = this.listFor(columnId)?.querySelectorAll(':scope > .kanban-card:not(.kanban-card--leaving)').length ?? 0;
    if (!column || !request || count === 0 || this.cardFilter !== null) return;
    const m = this.messages.removal;
    const result = await confirmAction<ArchiveColumnResult>({
      tone: 'archive',
      title: m.archiveAllTitle(column.title),
      body: m.archiveAllBody(count),
      confirmLabel: m.archiveAllYes,
      busyLabel: m.archiving,
      cancelLabel: m.cancel,
      // Filtering can change while a previously opened confirmation is still on screen.
      action: () => this.cardFilter !== null ? Promise.resolve({ ok: false }) : request(columnId),
      reducedMotion: this.reducedMotionFn(),
    });
    if (result?.ok) this.announce(m.archivedAll(result.archived, result.kept));
    else if (!result && button.isConnected) button.focus();
  }

  private bindQuickAdd(): void {
    const onQuickAdd = this.onQuickAdd;
    if (!onQuickAdd) return;
    const columnTitle = (columnId: string) => this.columns.find((c) => c.id === columnId)?.title ?? columnId;
    this.unbindQuickAdd = bindQuickAdd(this.board, {
      onSubmit: onQuickAdd,
      onAdded: (columnId, title) => this.announce(this.messages.quickAdd.added(title, columnTitle(columnId))),
      onFailed: (_columnId, message) => this.announce(message),
      failedText: (reason) => this.messages.quickAdd.failed(reason),
    });
  }

  private announce(text: string): void {
    this.announcer.textContent = '';
    setTimeout(() => {
      this.announcer.textContent = text;
    }, 30);
  }
}

/** Sortable passes the pointer event along, though its typings leave it out. */
function originalEvent(evt: Sortable.SortableEvent): Event | undefined {
  return (evt as Sortable.SortableEvent & { originalEvent?: Event }).originalEvent;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
