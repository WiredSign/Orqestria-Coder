import { h } from '../src/dom';

/** One changed passage of a text: `before.slice(start, end)` becomes `insert`. */
export interface EditHunk { start: number; end: number; insert: string }

/** The passages that differ, found line by line and then trimmed to the characters that changed. */
export function editHunks(before: string, after: string): EditHunk[] {
  if (before === after) return [];
  const a = before.split(/(?<=\n)/), b = after.split(/(?<=\n)/);
  // Longest common subsequence of whole lines; plans are short, so the plain table is enough.
  const width = b.length + 1, table = new Int32Array((a.length + 1) * width);
  const lcs = (i: number, j: number) => table[i * width + j]!;
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) table[i * width + j] = a[i] === b[j] ? lcs(i + 1, j + 1) + 1 : Math.max(lcs(i + 1, j), lcs(i, j + 1));
  const hunks: EditHunk[] = [];
  const same = (i: number, j: number) => i < a.length && j < b.length && a[i] === b[j];
  let i = 0, j = 0, offset = 0;
  while (i < a.length || j < b.length) {
    if (same(i, j)) { offset += a[i]!.length; i++; j++; continue; }
    const start = offset; let removed = '', inserted = '';
    while ((i < a.length || j < b.length) && !same(i, j)) {
      if (j >= b.length || (i < a.length && lcs(i + 1, j) >= lcs(i, j + 1))) { removed += a[i]!; offset += a[i]!.length; i++; }
      else { inserted += b[j]!; j++; }
    }
    let head = 0; while (head < removed.length && head < inserted.length && removed[head] === inserted[head]) head++;
    let tail = 0; while (tail < removed.length - head && tail < inserted.length - head && removed[removed.length - 1 - tail] === inserted[inserted.length - 1 - tail]) tail++;
    hunks.push({ start: start + head, end: start + removed.length - tail, insert: inserted.slice(head, inserted.length - tail) });
  }
  return hunks;
}

function pointerArrow(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg'); svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path'); path.setAttribute('d', 'M4 2.5 19.5 13l-7 1.2 4.2 7.3-3 1.6-4.1-7.3L4.5 20.5z');
  svg.append(path); return svg;
}

/**
 * A page that writes itself: given a new text, a pointer moves to each changed passage, clicks,
 * selects and deletes what goes, and types what comes, then rests on exactly the new text.
 */
export function createLiveDocument(text: HTMLElement = h('pre', {}), face?: HTMLElement) {
  // Whoever writes may bring their own cursor face (an agent's arrow and name); a plain arrow otherwise.
  const pointer = h('span', { class: 'live-doc__pointer', 'aria-hidden': 'true' });
  pointer.append(face ?? pointerArrow());
  const element = h('div', { class: 'live-doc', 'data-writing': 'no' }, text, pointer);
  let current = text.textContent ?? '', goal = current;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queue: Array<[number, () => void]> = [];

  function draw(caret?: number, selectTo?: number): void {
    if (caret === undefined) { text.textContent = current; return; }
    const end = selectTo ?? caret;
    const nodes: Node[] = [document.createTextNode(current.slice(0, caret))];
    if (end > caret) nodes.push(h('mark', { class: 'live-doc__selection' }, current.slice(caret, end)));
    nodes.push(h('span', { class: 'live-doc__caret' }), document.createTextNode(current.slice(end)));
    text.replaceChildren(...nodes);
  }
  function caretRect(): { x: number; y: number } | null {
    const caret = text.querySelector('.live-doc__caret'); if (!caret) return null;
    const c = caret.getBoundingClientRect(), e = element.getBoundingClientRect();
    return { x: c.left - e.left, y: c.top - e.top + c.height * .55 };
  }
  function movePointer(): void {
    const at = caretRect(); if (!at) return;
    pointer.style.transform = `translate(${Math.round(at.x)}px, ${Math.round(at.y)}px)`;
    element.dataset.pointer = 'on';
  }
  function click(): void { pointer.classList.remove('is-click'); void pointer.offsetWidth; pointer.classList.add('is-click'); }
  function follow(): void { text.querySelector('.live-doc__caret')?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }); }
  function run(): void {
    const step = queue.shift();
    if (!step) { timer = undefined; return; }
    timer = setTimeout(() => { step[1](); run(); }, step[0]);
  }
  function stop(): void { clearTimeout(timer); timer = undefined; queue = []; pointer.classList.remove('is-click'); }
  function rest(): void { current = goal; draw(); element.dataset.writing = 'no'; element.dataset.pointer = 'off'; }

  function set(next: string, animate: boolean): void {
    if (next === goal && (timer || current === next)) return;
    stop(); goal = next;
    const hunks = editHunks(current, next);
    if (!animate || !hunks.length) { rest(); return; }
    element.dataset.writing = 'yes';
    // However long the change, the typing takes a few seconds: longer passages go in larger bites.
    const typed = hunks.reduce((n, hunk) => n + hunk.insert.length, 0);
    const bite = Math.max(1, Math.ceil(typed / 120));
    let shift = 0;
    for (const hunk of hunks) {
      const at = hunk.start + shift, removeTo = hunk.end + shift;
      shift += hunk.insert.length - (hunk.end - hunk.start);
      queue.push([0, () => { draw(at); follow(); movePointer(); }], [560, click]);
      if (removeTo > at) {
        const steps = Math.min(8, removeTo - at);
        for (let s = 1; s <= steps; s++) queue.push([45, () => draw(at, at + Math.round((removeTo - at) * s / steps))]);
        queue.push([260, () => { current = current.slice(0, at) + current.slice(removeTo); draw(at); }]);
      }
      for (let done = 0; done < hunk.insert.length; done += bite) {
        const piece = hunk.insert.slice(done, done + bite), pos = at + done;
        queue.push([done === 0 ? 220 : 24 + (done / bite % 3) * 9, () => {
          current = current.slice(0, pos) + piece + current.slice(pos); draw(pos + piece.length);
          if ((done / bite) % 12 === 0) follow();
        }]);
      }
      queue.push([320, () => undefined]);
    }
    queue.push([700, rest]);
    run();
  }
  return { element, text, set };
}
