/**
 * ContentTrail's glass confirmation for delete and archive (task-board/index.blade.php 1327-1361,
 * showDeleteConfirm / showArchiveConfirm 4655-4760; task-board-replay-safe.css). It is a modal
 * <dialog> here, so focus stays inside and Escape cancels. The action runs while the dialog shows
 * its busy state; a refusal stays in the dialog with the reason instead of an alert().
 */
import { h, icon } from '../dom';
import type { MoveResult } from '../types';

/** What a dialog's own content can do: leave the dialog (an action that leads elsewhere), or turn the confirm off (a plan that is blocked). */
export interface ConfirmControls {
  cancel(): void;
  setConfirmDisabled(disabled: boolean): void;
}

export interface ConfirmActionOptions<R extends MoveResult = MoveResult> {
  tone: 'delete' | 'archive';
  /** Boxicon in the top ring; defaults to bx-trash ('delete') or bx-archive-in ('archive'). */
  iconName?: string;
  title: string;
  body: string;
  confirmLabel: string;
  busyLabel: string;
  cancelLabel: string;
  /** Runs when the person confirms; the dialog closes once it succeeds. */
  action: () => Promise<R>;
  reducedMotion?: boolean;
  /**
   * Runs once the dialog is gone after the action succeeded: the place to put the focus when the
   * thing the dialog was opened from went away with the action (until then the page is inert).
   */
  afterClose?: () => void;
  /** More than a sentence under the body (Publish shows the plan the confirm approves); it gets the dialog's controls. */
  content?: (controls: ConfirmControls) => Node;
  /** The confirm starts off (a plan that is blocked); `content` turns it on again. */
  confirmDisabled?: boolean;
  /** A class of the dialog's own, for a wider card. */
  className?: string;
}

/** ContentTrail's close transition before the dialog is removed. */
const CLOSE_MS = 350;
let dialogCounter = 0;

/** Resolves with the action's result when it succeeded, or null when the person cancelled. */
export function confirmAction<R extends MoveResult = MoveResult>(options: ConfirmActionOptions<R>): Promise<R | null> {
  for (const stale of document.querySelectorAll('dialog.delete-confirm-overlay[data-closing]')) stale.remove();
  const n = ++dialogCounter;
  const ring = h('div', { class: 'dc-icon-ring', 'aria-hidden': 'true' }, icon(options.iconName ?? (options.tone === 'delete' ? 'bx-trash' : 'bx-archive-in')));
  const error = h('p', { class: 'dc-error', role: 'alert' });
  const cancel = h('button', { type: 'button', class: 'dc-btn dc-btn-cancel' }, options.cancelLabel);
  const confirm = h('button', { type: 'button', class: 'dc-btn dc-btn-delete' }, options.confirmLabel);
  const backdrop = h('div', { class: 'delete-confirm-backdrop' });
  const extra = h('div', { class: 'dc-content' });
  const dialog = h('dialog', {
    class: `delete-confirm-overlay delete-confirm-overlay--${options.tone}${options.className ? ` ${options.className}` : ''}`,
    role: 'alertdialog',
    'aria-labelledby': `dc-title-${n}`,
    'aria-describedby': `dc-body-${n}`,
  },
  backdrop,
  h('div', { class: 'delete-confirm-card' },
    ring,
    h('h2', { class: 'dc-title', id: `dc-title-${n}` }, options.title),
    h('p', { class: 'dc-body', id: `dc-body-${n}` }, options.body),
    options.content ? extra : null,
    error,
    h('div', { class: 'dc-actions' }, cancel, confirm)));

  return new Promise((resolve) => {
    let busy = false;
    let settled = false;
    let blocked = options.confirmDisabled === true;
    const finish = (result: R | null) => {
      if (settled) return;
      settled = true;
      dialog.dataset.closing = '';
      dialog.classList.remove('visible');
      const remove = () => {
        if (dialog.open) dialog.close();
        dialog.remove();
        if (result) options.afterClose?.();
      };
      if (options.reducedMotion) remove();
      else setTimeout(remove, CLOSE_MS);
      resolve(result);
    };
    const setBusy = (on: boolean) => {
      busy = on;
      ring.classList.toggle('deleting', on);
      confirm.classList.toggle('loading', on);
      confirm.disabled = on || blocked;
      cancel.disabled = on;
      confirm.textContent = on ? options.busyLabel : options.confirmLabel;
    };

    cancel.addEventListener('click', () => finish(null));
    backdrop.addEventListener('click', () => {
      if (!busy) finish(null);
    });
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      if (!busy) finish(null);
    });
    confirm.addEventListener('click', async () => {
      if (busy || blocked) return;
      error.textContent = '';
      setBusy(true);
      let result: R | { ok: false; reason?: string };
      try {
        result = await options.action();
      } catch (err) {
        result = { ok: false, ...(err instanceof Error ? { reason: err.message } : {}) };
      }
      setBusy(false);
      if (result.ok) finish(result);
      else {
        error.textContent = result.reason ?? '';
        confirm.focus();
      }
    });

    if (options.content) {
      extra.append(options.content({
        cancel: () => {
          if (!busy) finish(null);
        },
        setConfirmDisabled: (disabled) => {
          blocked = disabled;
          if (!busy) confirm.disabled = disabled;
        },
      }));
    }
    confirm.disabled = blocked;

    document.body.appendChild(dialog);
    dialog.showModal();
    // The safe choice has the focus, as a destructive confirmation should.
    cancel.focus();
    if (options.reducedMotion) dialog.classList.add('visible');
    else requestAnimationFrame(() => dialog.classList.add('visible'));
  });
}
