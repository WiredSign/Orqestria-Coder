/**
 * A finished reply "typing in" on the Agent Hub, as a person would type it: quick, in uneven
 * bursts, with a short breath after a sentence or a paragraph. Replies type one after another; a
 * reply waiting behind the one on screen makes it hurry to its end.
 */

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** The rendered reply's text in reading order, so a prefix of it can be shown in place. */
export class Reveal {
  readonly text: string;
  private readonly texts: Array<{ node: Text; text: string; start: number }> = [];
  private readonly elements: Array<{ el: Element; start: number }> = [];
  private shown = -1;

  constructor(readonly root: HTMLElement, private readonly caret: HTMLElement) {
    let text = '';
    const walk = (parent: Node) => {
      for (const child of [...parent.childNodes]) {
        if (child.nodeType === Node.TEXT_NODE) {
          this.texts.push({ node: child as Text, text: child.nodeValue ?? '', start: text.length });
          text += child.nodeValue ?? '';
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          this.elements.push({ el: child as Element, start: text.length });
          walk(child);
        }
      }
    };
    walk(root);
    this.text = text;
  }

  get length(): number {
    return this.text.length;
  }

  /** Shows the first `count` characters with the caret after them; what follows is hidden. */
  show(count: number): void {
    if (count === this.shown) return;
    this.shown = count;
    let last: Text | null = null;
    for (const t of this.texts) {
      const visible = clamp(count - t.start, 0, t.text.length);
      const value = visible === t.text.length ? t.text : t.text.slice(0, visible);
      if (t.node.nodeValue !== value) t.node.nodeValue = value;
      if (visible > 0) last = t.node;
    }
    // An element (a list item, a paragraph, a code block) shows once its first character does.
    for (const e of this.elements) e.el.classList.toggle('hub-type-hidden', e.start >= count);
    if (count >= this.length) this.caret.remove();
    else if (last) last.after(this.caret);
    else this.root.prepend(this.caret);
  }
}

/** Where a typed run from `from` to `to` should stop for a breath: a sentence's or a line's end. */
export function breathAt(text: string, from: number, to: number): number {
  for (let i = Math.max(from, 0); i < Math.min(to, text.length); i++) {
    const c = text[i]!;
    const next = text[i + 1];
    if (c === '\n' && text[i - 1] !== '\n' && i > 0) return i;
    if ('.!?…'.includes(c) && (next === ' ' || next === '\n')) return i;
  }
  return -1;
}

/** A breath's natural length in ms: longer at a line's end than after a sentence. */
const breathMs = (c: string) => (c === '\n' ? 140 + Math.random() * 120 : 60 + Math.random() * 90);

/** All the breaths' natural length together, to fit them into the reply's time. */
function breathsMs(text: string): number {
  let total = 0;
  for (let at = breathAt(text, 0, text.length); at >= 0; at = breathAt(text, at + 1, text.length)) total += text[at] === '\n' ? 200 : 105;
  return total;
}

export interface TypingClock {
  now(): number;
  frame(run: () => void): void;
}

/** The next frame, or a timer when frames stall (a window that is covered but not hidden), so a reply never stays empty. */
const browserClock: TypingClock = {
  now: () => performance.now(),
  frame: (run) => {
    let ran = false;
    const once = () => {
      if (ran) return;
      ran = true;
      run();
    };
    requestAnimationFrame(once);
    setTimeout(once, 50);
  },
};

export interface ReplyTypingOptions {
  /** A reply finished typing (or was skipped): render it whole, with its proposals and quick replies. */
  onDone(): void;
  /** Runs each step's DOM change; the hub keeps the chat at the bottom if it was there. */
  follow(apply: () => void): void;
  clock?: TypingClock;
}

export class ReplyTyping {
  private readonly clock: TypingClock;
  /** Message ids: the first one types, the others wait for it. */
  private readonly queue: string[] = [];
  private readonly progress = new Map<string, number>();
  private view: { id: string; reveal: Reveal } | null = null;
  /** The first reply's own speed in characters a second, set when it is first shown. */
  private speed = 0;
  /** The original finish time; random drift and re-rendering must not extend the reply's duration. */
  private finishAt = 0;
  /** How much of each natural breath it takes, so the breaths fit in a fifth of the reply's time. */
  private breath = 1;
  /** The hand's drift between slower and faster bursts. */
  private pace = 1;
  /** What is left of the current breath, in seconds. */
  private pauseLeft = 0;
  private last = 0;
  private running = false;

  constructor(private readonly o: ReplyTypingOptions) {
    this.clock = o.clock ?? browserClock;
  }

  /** Not for reduced motion, and not when the page is in the background. */
  static enabled(): boolean {
    try {
      return !document.hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      return false;
    }
  }

  add(id: string): void {
    if (!this.queue.includes(id)) this.queue.push(id);
  }

  /** Still typing, or waiting to. */
  has(id: string): boolean {
    return this.queue.includes(id);
  }

  /** Waiting behind another reply that is typing. */
  waiting(id: string): boolean {
    return this.queue.indexOf(id) > 0;
  }

  /** The typing reply's freshly rendered body: it shows as far as it got and types on from there. */
  attach(id: string, root: HTMLElement): void {
    if (this.queue[0] !== id) return;
    const caret = document.createElement('span');
    caret.className = 'hub-caret';
    caret.setAttribute('aria-hidden', 'true');
    const reveal = new Reveal(root, caret);
    this.view = { id, reveal };
    if (!this.speed) {
      // About a second for a short reply, three at most for a long one, a fifth of it for breaths.
      const seconds = clamp(0.4 + reveal.length / 400, 0.8, 3);
      this.finishAt = this.clock.now() + seconds * 1000;
      this.speed = reveal.length / (seconds * 0.8);
      this.breath = Math.min(1, (seconds * 200) / (breathsMs(reveal.text) || 1));
    }
    reveal.show(Math.floor(this.progress.get(id) ?? 0));
    this.start();
  }

  /** Shows the reply whole at once (a click on it). */
  skip(id: string): void {
    const at = this.queue.indexOf(id);
    if (at < 0) return;
    this.queue.splice(at, 1);
    this.progress.delete(id);
    if (at === 0) this.reset();
    this.o.onDone();
  }

  /** Shows every reply whole, without rendering: for a new message, another conversation or leaving the page. */
  clear(): void {
    this.queue.length = 0;
    this.progress.clear();
    this.reset();
  }

  private reset(): void {
    this.view = null;
    this.speed = 0;
    this.finishAt = 0;
    this.breath = 1;
    this.pace = 1;
    this.pauseLeft = 0;
  }

  private start(): void {
    if (this.running) return;
    this.running = true;
    this.last = this.clock.now();
    this.clock.frame(this.step);
  }

  private readonly step = (): void => {
    const now = this.clock.now();
    // Up to a second at once: a page back from sleep catches up instead of starting over.
    const dt = Math.min(1, Math.max(0, now - this.last) / 1000);
    this.last = now;
    const view = this.view;
    // Nothing on screen to type into (the page was left); the next render attaches it again.
    if (!view || view.id !== this.queue[0] || !view.reveal.root.isConnected) {
      this.running = false;
      return;
    }
    const { reveal } = view;
    const waiting = this.queue.length - 1;
    const start = this.progress.get(view.id) ?? 0;
    let shown = start;
    this.pace = clamp(this.pace + (Math.random() - 0.5) * 0.5, 0.55, 1.5);
    const speed = this.speed * this.pace;
    if (waiting) {
      // Another reply is waiting: finish this one within about half a second, without breaths.
      this.pauseLeft = 0;
      shown = Math.min(reveal.length, shown + Math.max(speed * (1 + 2 * waiting), (reveal.length - shown) / 0.6) * dt);
    } else {
      // The step's time goes to typing and to breaths alike, however far apart the frames are.
      for (let left = dt; left > 0 && shown < reveal.length;) {
        if (this.pauseLeft > 0) {
          const rest = Math.min(this.pauseLeft, left);
          this.pauseLeft -= rest;
          left -= rest;
          continue;
        }
        const next = Math.min(reveal.length, shown + speed * left);
        const stop = breathAt(reveal.text, Math.floor(shown), Math.floor(next));
        if (stop < 0) {
          shown = next;
          break;
        }
        left -= (stop + 1 - shown) / speed;
        shown = stop + 1;
        this.pauseLeft = (breathMs(reveal.text[stop]!) * this.breath) / 1000;
      }
    }
    // Preserve the natural bursts, but finish by the first frame after the original time budget.
    if (now >= this.finishAt) shown = reveal.length;
    if (shown !== start) {
      this.progress.set(view.id, shown);
      this.o.follow(() => reveal.show(Math.floor(shown)));
    }
    if (shown >= reveal.length) {
      this.queue.shift();
      this.progress.delete(view.id);
      this.reset();
      this.running = false;
      // Renders it whole and attaches the next reply, which starts typing again.
      this.o.onDone();
      return;
    }
    this.clock.frame(this.step);
  };
}
