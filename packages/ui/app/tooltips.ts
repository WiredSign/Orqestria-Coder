/**
 * The app's own tooltip for every `title`, in place of the system's grey one. One listener on the
 * document covers what is there now and what is drawn later, so a component only sets `title`.
 */
import { h } from '../src/dom';

/** The hover cards' delay (gitHoverCard.ts). */
const DELAY_MS = 400;
const GAP = 6;
const MARGIN = 8;

interface Held {
  anchor: Element;
  text: string;
  /** The element had no other name, so the title stands in as its label while it is taken away. */
  named: boolean;
  bubble: HTMLElement | null;
  timer: ReturnType<typeof setTimeout> | undefined;
  observer: MutationObserver;
}

function place(bubble: HTMLElement, anchor: Element): void {
  const rect = anchor.getBoundingClientRect();
  const below = rect.bottom + GAP + bubble.offsetHeight <= window.innerHeight - MARGIN;
  bubble.style.top = `${below ? rect.bottom + GAP : Math.max(MARGIN, rect.top - GAP - bubble.offsetHeight)}px`;
  const left = rect.left + (rect.width - bubble.offsetWidth) / 2;
  bubble.style.left = `${Math.max(MARGIN, Math.min(left, window.innerWidth - bubble.offsetWidth - MARGIN))}px`;
}

/** Returns a function that removes the listeners again. */
export function installTooltips(doc: Document): () => void {
  let held: Held | null = null;

  const hide = () => {
    if (!held) return;
    clearTimeout(held.timer);
    held.bubble?.remove();
    held.bubble = null;
  };

  /** Lets go of the element: its title is its own again. */
  const release = () => {
    if (!held) return;
    hide();
    const { anchor, text, named, observer } = held;
    observer.disconnect();
    held = null;
    if (named) anchor.removeAttribute('aria-label');
    if (!anchor.hasAttribute('title')) anchor.setAttribute('title', text);
  };

  const show = () => {
    if (!held || !held.anchor.isConnected || !held.text) return;
    const bubble = h('div', { class: 'cai-tooltip', role: 'tooltip', popover: 'manual' }, held.text);
    held.bubble = bubble;
    // An open dialog is above the page, so its tooltips live inside it.
    (held.anchor.closest('dialog[open]') ?? doc.body).appendChild(bubble);
    bubble.showPopover?.();
    place(bubble, held.anchor);
  };

  /** Takes the title off the element at once, or the system would show its own. */
  const take = () => {
    if (!held) return;
    const title = held.anchor.getAttribute('title');
    if (title === null) return;
    held.text = title;
    held.anchor.removeAttribute('title');
    if (held.named) held.anchor.setAttribute('aria-label', title);
    if (held.bubble) {
      held.bubble.textContent = title;
      if (title) place(held.bubble, held.anchor);
      else hide();
    }
  };

  const hold = (anchor: Element) => {
    const named = !anchor.hasAttribute('aria-label') && !anchor.hasAttribute('aria-labelledby') && !anchor.textContent?.trim();
    const observer = new MutationObserver(() => {
      if (!held) return;
      if (!held.anchor.isConnected) release();
      else take();
    });
    held = { anchor, text: '', named, bubble: null, timer: undefined, observer };
    take();
    observer.observe(anchor, { attributes: true, attributeFilter: ['title'] });
    observer.observe(doc.body, { childList: true, subtree: true });
    held.timer = setTimeout(show, DELAY_MS);
  };

  const onOver = (event: PointerEvent) => {
    if (event.pointerType === 'touch' || !(event.target instanceof Element)) return;
    // Within the held element its title is gone, so only one set on a child is found here.
    const found = event.target.closest('[title]');
    // Still inside the held element, and on no child with a title of its own.
    if (held && held.anchor.contains(event.target) && !(found && held.anchor.contains(found))) return;
    release();
    if (found) hold(found);
  };
  const onOut = (event: PointerEvent) => {
    if (held && !(event.relatedTarget instanceof Node && held.anchor.contains(event.relatedTarget))) release();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') hide();
  };

  doc.addEventListener('pointerover', onOver);
  doc.addEventListener('pointerout', onOut);
  doc.addEventListener('pointerdown', hide, true);
  doc.addEventListener('keydown', onKey, true);
  doc.addEventListener('scroll', hide, true);
  return () => {
    release();
    doc.removeEventListener('pointerover', onOver);
    doc.removeEventListener('pointerout', onOut);
    doc.removeEventListener('pointerdown', hide, true);
    doc.removeEventListener('keydown', onKey, true);
    doc.removeEventListener('scroll', hide, true);
  };
}
