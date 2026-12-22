/**
 * "Visszavonás" (Roadmap design §5.6, C6): after an add, a move or an archive a toast offers to undo it
 * for ten seconds, longer while the pointer or the keyboard is on it. One toast per page: a newer change
 * replaces it. The runtime refuses an undo when anything it touches changed since; the toast then says
 * so in the runtime's words.
 */
import { m } from '@orqestria/i18n';
import { h } from '../../src/dom';

export const UNDO_MS = 10_000;
/** How long the toast stays after it says what became of the undo. */
const AFTER_MS = 4000;

export function showUndo(host: HTMLElement, text: string, undo: () => Promise<void>, opts: { ms?: number } = {}): void {
  host.querySelector(':scope > .rm-toast')?.remove();
  const button = h('button', { type: 'button', class: 'rm-toast__action' }, m.roadmap_undo());
  const words = h('span', { class: 'rm-toast__text' }, text);
  const toast = h('div', { class: 'rm-toast', role: 'status', 'aria-live': 'polite' }, words, button);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let hovered = false;
  let focused = false;
  const hide = () => {
    if (hovered || focused) return;
    toast.remove();
  };
  const later = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(hide, ms);
  };
  const release = () => {
    if (!hovered && !focused) later(AFTER_MS);
  };
  toast.addEventListener('pointerenter', () => { hovered = true; });
  toast.addEventListener('pointerleave', () => { hovered = false; release(); });
  toast.addEventListener('focusin', () => { focused = true; });
  toast.addEventListener('focusout', (event) => { focused = event.relatedTarget instanceof Node && toast.contains(event.relatedTarget); release(); });
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await undo();
      words.textContent = m.roadmap_undone();
    } catch (error) {
      words.textContent = error instanceof Error ? error.message : String(error);
    }
    button.remove();
    focused = false;
    later(AFTER_MS);
  });
  host.append(toast);
  later(opts.ms ?? UNDO_MS);
}
