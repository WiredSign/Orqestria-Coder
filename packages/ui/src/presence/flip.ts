/**
 * FLIP helper. ContentTrail moved cards with an instant prepend(); here neighbouring cards
 * glide into place with the same 250 ms / cubic-bezier(0.25,1,0.5,1) SortableJS uses when a
 * human drags, so AI moves and human moves feel alike.
 */
export function captureRects(elements: Element[]): Map<Element, DOMRect> {
  const rects = new Map<Element, DOMRect>();
  for (const el of elements) rects.set(el, el.getBoundingClientRect());
  return rects;
}

export function playFlip(first: Map<Element, DOMRect>, duration = 250, easing = 'cubic-bezier(0.25, 1, 0.5, 1)'): void {
  const moved: HTMLElement[] = [];
  for (const [el, before] of first) {
    if (!(el instanceof HTMLElement) || !el.isConnected) continue;
    const after = el.getBoundingClientRect();
    const dx = before.left - after.left;
    const dy = before.top - after.top;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
    el.style.transition = 'none';
    el.style.transform = `translate(${dx}px, ${dy}px)`;
    moved.push(el);
  }
  if (!moved.length) return;
  // Force layout so the inverted position is committed before the transition starts.
  void document.body.offsetHeight;
  requestAnimationFrame(() => {
    for (const el of moved) {
      el.style.transition = `transform ${duration}ms ${easing}`; // i18n-ignore: a CSS value
      el.style.transform = '';
      const cleanup = () => {
        el.style.transition = '';
        el.removeEventListener('transitionend', cleanup);
      };
      el.addEventListener('transitionend', cleanup);
      setTimeout(cleanup, duration + 50);
    }
  });
}
