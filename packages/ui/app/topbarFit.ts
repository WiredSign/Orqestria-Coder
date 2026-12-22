/**
 * The topbar stays one row whatever its actions say: while its items do not fit, the least needed
 * give way one level at a time (sidebar.css reads `data-fit`), so Open project and the bell are never
 * pushed off the edge. Its width depends on the window and on what the items say (a running
 * preview's port, Publish appearing), so the bar measures itself instead of guessing breakpoints.
 */
const LEVELS = 3;

/** Picks the lowest level at which the bar's items fit; stays at the last one when none does. */
export function fitTopbar(bar: HTMLElement): void {
  for (let level = 0; level <= LEVELS; level++) {
    bar.dataset.fit = String(level);
    if (!overflows(bar)) return;
  }
}

/**
 * Whether one of the bar's own items ends past its edge. What pokes out of an item (the bell's
 * unread count, an open menu, a focus ring) is not the row overflowing, so the bar's scroll width,
 * which counts it, would hide the chips while there is room for them.
 */
function overflows(bar: HTMLElement): boolean {
  const edge = bar.getBoundingClientRect().right;
  return [...bar.children].some((item) => item.getBoundingClientRect().right > edge + 0.5);
}

/** Refits the bar whenever it or one of its items changes size, once per frame. */
export function keepTopbarFitting(bar: HTMLElement): void {
  fitTopbar(bar);
  if (typeof ResizeObserver === 'undefined') return;
  let frame = 0;
  const observer = new ResizeObserver(() => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      fitTopbar(bar);
    });
  });
  observer.observe(bar);
  for (const item of bar.children) observer.observe(item);
}
