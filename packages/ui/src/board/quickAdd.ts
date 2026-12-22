/**
 * Inline quick-add behaviour — ported from ContentTrail resources/views/ads/task-board/index.blade.php
 * (hover debounce, activateQuickAdd, deactivateQuickAdd, handleQuickAddKey, submitQuickAdd, 5333-5445).
 *
 * Differences from ContentTrail: the column header and an empty column's placeholder belong to the
 * hover zone (ContentTrail only reacted to the collapsed 3px trigger itself), keyboard focus
 * reveals it, and a failed save keeps the typed title with an error instead of only logging. The
 * new card is not inserted here: it arrives through the event stream like every other card.
 *
 * Listeners are delegated on the board element, so they survive re-renders of its columns.
 */
import type { MoveResult } from '../types';

/** ContentTrail's leave debounce that stops the trigger flickering. */
const LEAVE_DELAY_MS = 200;
const ZONE = '.kanban-column-header, .kanban-quick-add, .kanban-empty';

export interface QuickAddOptions {
  onSubmit: (columnId: string, title: string) => Promise<MoveResult>;
  onAdded: (columnId: string, title: string) => void;
  onFailed: (columnId: string, message: string) => void;
  failedText: (reason?: string) => string;
}

export function bindQuickAdd(board: HTMLElement, options: QuickAddOptions): () => void {
  const timers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();

  const parts = (trigger: HTMLElement) => ({
    button: trigger.querySelector<HTMLButtonElement>('.quick-add-placeholder')!,
    input: trigger.querySelector<HTMLInputElement>('.quick-add-input')!,
    error: trigger.querySelector<HTMLElement>('.quick-add-error')!,
    retry: trigger.querySelector<HTMLButtonElement>('.quick-add-retry')!,
    columnId: trigger.closest<HTMLElement>('.kanban-column')?.dataset.columnId ?? '',
  });

  /** The trigger of the column whose hover zone (header or quick-add) contains `node`. */
  const triggerFor = (node: EventTarget | null): HTMLElement | null => {
    if (!(node instanceof Element) || !board.contains(node)) return null;
    return node.closest(ZONE)?.closest('.kanban-column')?.querySelector<HTMLElement>('.quick-add-trigger') ?? null;
  };

  const hovered = (trigger: HTMLElement): boolean => {
    const column = trigger.closest('.kanban-column');
    try {
      return !!column && Array.from(column.querySelectorAll(ZONE)).some((zone) => zone.matches(':hover'));
    } catch {
      return false;
    }
  };

  const reveal = (trigger: HTMLElement) => {
    clearTimeout(timers.get(trigger));
    trigger.classList.add('active');
  };

  const conceal = (trigger: HTMLElement) => {
    clearTimeout(timers.get(trigger));
    timers.set(trigger, setTimeout(() => {
      timers.delete(trigger);
      if (trigger.classList.contains('editing') || trigger.contains(document.activeElement) || hovered(trigger)) return;
      trigger.classList.remove('active');
    }, LEAVE_DELAY_MS));
  };

  const open = (trigger: HTMLElement) => {
    const { input, error, retry } = parts(trigger);
    reveal(trigger);
    trigger.classList.remove('has-error');
    trigger.classList.add('editing');
    error.textContent = '';
    retry.hidden = true;
    input.value = '';
    input.focus();
  };

  const close = (trigger: HTMLElement) => {
    const { input, error, retry } = parts(trigger);
    trigger.classList.remove('editing', 'has-error');
    error.textContent = '';
    retry.hidden = true;
    input.value = '';
    conceal(trigger);
  };

  const submit = async (trigger: HTMLElement, title: string, fromKeyboard: boolean) => {
    if (trigger.classList.contains('is-saving')) return;
    const { input, button, error, retry, columnId } = parts(trigger);
    trigger.classList.add('is-saving');
    retry.disabled = true;
    // readOnly, not disabled: disabling the focused input would blur it and re-enter this path.
    input.readOnly = true;
    let result: MoveResult;
    try {
      result = await options.onSubmit(columnId, title);
    } catch (err) {
      result = { ok: false, ...(err instanceof Error ? { reason: err.message } : {}) };
    }
    trigger.classList.remove('is-saving');
    retry.disabled = false;
    input.readOnly = false;
    if (!trigger.isConnected) return;
    if (result.ok) {
      const stillHere = document.activeElement === input;
      options.onAdded(columnId, title);
      close(trigger);
      // Keyboard users stay where they were; the focused button keeps the trigger open for the next one.
      if (fromKeyboard && stillHere) button.focus();
      return;
    }
    // A lost response does not prove that creation failed; the task may arrive on the event stream.
    const message = result.outcomeUnknown && result.reason ? result.reason : options.failedText(result.reason);
    trigger.classList.add('editing', 'has-error');
    error.textContent = message;
    retry.hidden = false;
    options.onFailed(columnId, message);
    if (fromKeyboard) input.focus();
  };

  const onOver = (ev: MouseEvent) => {
    const trigger = triggerFor(ev.target);
    if (trigger) reveal(trigger);
  };

  const onOut = (ev: MouseEvent) => {
    const trigger = triggerFor(ev.target);
    if (trigger && triggerFor(ev.relatedTarget) !== trigger) conceal(trigger);
  };

  const onClick = (ev: MouseEvent) => {
    const trigger = (ev.target as Element).closest<HTMLElement>('.quick-add-trigger');
    if (!trigger) return;
    if ((ev.target as Element).closest('.quick-add-retry')) {
      const { input } = parts(trigger);
      input.focus();
      const title = input.value.trim();
      if (title) void submit(trigger, title, true);
      return;
    }
    if (trigger.classList.contains('editing')) parts(trigger).input.focus();
    else open(trigger);
  };

  const onFocusIn = (ev: FocusEvent) => {
    const target = ev.target as Element;
    if (target.classList.contains('quick-add-placeholder')) reveal(target.closest<HTMLElement>('.quick-add-trigger')!);
  };

  const onFocusOut = (ev: FocusEvent) => {
    const target = ev.target as HTMLElement;
    const trigger = target.closest<HTMLElement>('.quick-add-trigger');
    if (!trigger) return;
    if (target.classList.contains('quick-add-placeholder')) {
      conceal(trigger);
      return;
    }
    if (!(target instanceof HTMLInputElement) || trigger.classList.contains('is-saving')) return;
    // Inspecting the board after a lost response must never create another task on blur.
    // A failed save keeps its draft until an explicit retry or cancellation.
    if (trigger.classList.contains('has-error')) return;
    // Leaving the field saves what was typed (deactivateQuickAdd); an empty field just closes.
    const title = target.value.trim();
    if (title) void submit(trigger, title, false);
    else close(trigger);
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    const input = ev.target as HTMLElement;
    if (!input.classList.contains('quick-add-input')) return;
    const trigger = input.closest<HTMLElement>('.quick-add-trigger')!;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      close(trigger);
      parts(trigger).button.focus();
    } else if (ev.key === 'Enter' && !ev.isComposing) {
      ev.preventDefault();
      const title = (input as HTMLInputElement).value.trim();
      if (title) void submit(trigger, title, true);
    }
  };

  board.addEventListener('mouseover', onOver);
  board.addEventListener('mouseout', onOut);
  board.addEventListener('click', onClick);
  board.addEventListener('focusin', onFocusIn);
  board.addEventListener('focusout', onFocusOut);
  board.addEventListener('keydown', onKeyDown);
  return () => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    board.removeEventListener('mouseover', onOver);
    board.removeEventListener('mouseout', onOut);
    board.removeEventListener('click', onClick);
    board.removeEventListener('focusin', onFocusIn);
    board.removeEventListener('focusout', onFocusOut);
    board.removeEventListener('keydown', onKeyDown);
  };
}
