/** Reveal a linked record, including enclosing groups, and put keyboard focus on it. */
export function focusLinkedRecord(target: HTMLElement | null): void {
  if (!target) return;
  for (let parent = target.parentElement; parent; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement) parent.open = true;
  }
  target.tabIndex = -1;
  target.classList.add('is-linked-target');
  target.focus({ preventScroll: true });
  target.scrollIntoView?.({ block: 'center' });
}
