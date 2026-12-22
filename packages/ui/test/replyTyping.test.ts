import { afterEach, describe, expect, it, vi } from 'vitest';
import { breathAt, ReplyTyping, Reveal, type TypingClock } from '../app/replyTyping';

function manualClock(step = 16) {
  let time = 0;
  let pending: Array<() => void> = [];
  const clock: TypingClock = { now: () => time, frame: (run) => void pending.push(run) };
  /** Runs frames 16 ms apart until nothing asks for another one (or the limit). */
  const run = (limit = 2000) => {
    let frames = 0;
    while (pending.length && frames < limit) {
      time += step;
      const due = pending;
      pending = [];
      for (const f of due) f();
      frames++;
    }
    return frames;
  };
  const frames = (n: number) => run(n);
  return { clock, run, frames, at: () => time };
}

function body(html: string): HTMLElement {
  const el = document.createElement('div');
  el.innerHTML = html;
  document.body.appendChild(el);
  return el;
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('reply typing', () => {
  it('shows a prefix of rendered markdown in place, hiding the blocks not reached yet', () => {
    const root = body('<p>Hello <strong>there</strong>.</p>\n<ul>\n<li>One</li>\n</ul>');
    const caret = document.createElement('span');
    const reveal = new Reveal(root, caret);
    expect(reveal.text).toBe('Hello there.\n\nOne\n');
    reveal.show(8);
    expect(root.querySelector('p')!.textContent).toBe('Hello th');
    expect(root.querySelector('strong')!.contains(caret)).toBe(true);
    expect(root.querySelector('ul')!.classList.contains('hub-type-hidden')).toBe(true);
    reveal.show(15);
    expect(root.querySelector('ul')!.classList.contains('hub-type-hidden')).toBe(false);
    expect(root.querySelector('li')!.textContent).toBe('O');
    reveal.show(reveal.length);
    expect(root.textContent).toBe('Hello there.\n\nOne\n');
    expect(root.contains(caret)).toBe(false);
    expect(root.querySelectorAll('.hub-type-hidden')).toHaveLength(0);
  });

  it('takes a breath at the end of a sentence or a line, not inside a number', () => {
    expect(breathAt('Done. Next', 0, 10)).toBe(4);
    expect(breathAt('v1.2 works', 0, 10)).toBe(-1);
    expect(breathAt('one\ntwo', 0, 7)).toBe(3);
    expect(breathAt('Done. Next', 5, 10)).toBe(-1);
  });

  it('types a short reply in about a second, then renders it whole', () => {
    const { clock, run, at } = manualClock();
    let done = 0;
    const typing = new ReplyTyping({ onDone: () => done++, follow: (apply) => apply(), clock });
    const root = body('<p>The login fails on Safari because the cookie is SameSite=None without Secure.</p>');
    typing.add('r1');
    typing.attach('r1', root);
    expect(root.textContent).toBe('');
    run(5);
    const partly = root.querySelector('p')!.textContent!.length;
    expect(partly).toBeGreaterThan(0);
    expect(partly).toBeLessThan(80);
    run();
    expect(done).toBe(1);
    expect(typing.has('r1')).toBe(false);
    expect(at()).toBeGreaterThan(400);
    expect(at()).toBeLessThan(2500);
  });

  it('types a long reply with many sentences and paragraphs in about three seconds, breaths included', () => {
    const { clock, run, at } = manualClock();
    const typing = new ReplyTyping({ onDone: () => {}, follow: (apply) => apply(), clock });
    const paragraphs = Array.from({ length: 30 }, (_, i) => `<p>Step ${i + 1}. Check the cookie. Then the header!</p>`).join('\n');
    typing.add('r1');
    typing.attach('r1', body(paragraphs));
    run();
    expect(typing.has('r1')).toBe(false);
    expect(at()).toBeGreaterThan(2000);
    expect(at()).toBeLessThan(4200);

    // Just as long when the frames come far apart (a covered window gets few of them).
    const sparse = manualClock(150);
    const slow = new ReplyTyping({ onDone: () => {}, follow: (apply) => apply(), clock: sparse.clock });
    slow.add('r1');
    slow.attach('r1', body(paragraphs));
    sparse.run();
    expect(sparse.at()).toBeLessThan(4500);
  });

  it.each([
    { random: 0, step: 16 },
    { random: 1, step: 16 },
    { random: 0, step: 150 },
    { random: 1, step: 150 },
  ])('finishes a long reply within its duration at random=$random with $step ms frames', ({ random, step }) => {
    vi.spyOn(Math, 'random').mockReturnValue(random);
    const { clock, frames, run, at } = manualClock(step);
    const done = vi.fn();
    const typing = new ReplyTyping({ onDone: done, follow: (apply) => apply(), clock });
    const root = body(`<p>${'Check the cookie. Then the header! '.repeat(40)}</p>`);
    const whole = root.textContent;
    typing.add('r1');
    typing.attach('r1', root);
    frames(1);
    expect(root.textContent!.length).toBeGreaterThan(0);
    expect(root.textContent!.length).toBeLessThan(whole!.length);
    run();
    expect(at()).toBeLessThanOrEqual(3000 + step);
    expect(typing.has('r1')).toBe(false);
    expect(root.textContent).toBe(whole);
    expect(root.querySelector('.hub-caret')).toBeNull();
    expect(done).toHaveBeenCalledTimes(1);
    run();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('keeps the original duration when a reply is rendered again', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { clock, frames, run, at } = manualClock();
    const done = vi.fn();
    const typing = new ReplyTyping({ onDone: done, follow: (apply) => apply(), clock });
    const text = 'Check the cookie. Then the header! '.repeat(40);
    const original = body(`<p>${text}</p>`);
    typing.add('r1');
    typing.attach('r1', original);
    frames(100);
    const shown = original.textContent;
    const replacement = body(`<p>${text}</p>`);
    original.remove();
    typing.attach('r1', replacement);
    expect(replacement.textContent).toBe(shown);
    run();
    expect(at()).toBeLessThanOrEqual(3016);
    expect(replacement.textContent).toBe(text);
    expect(typing.has('r1')).toBe(false);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('hurries when another reply waits, then types that one', () => {
    const long = `<p>${'Plenty of words to type here and more. '.repeat(25)}</p>`;
    const alone = manualClock();
    const solo = new ReplyTyping({ onDone: () => {}, follow: (apply) => apply(), clock: alone.clock });
    solo.add('r1');
    solo.attach('r1', body(long));
    alone.run();

    const { clock, run, frames, at } = manualClock();
    const typing = new ReplyTyping({ onDone: () => {}, follow: (apply) => apply(), clock });
    typing.add('r1');
    typing.attach('r1', body(long));
    frames(10);
    typing.add('r2');
    expect(typing.waiting('r2')).toBe(true);
    run();
    expect(typing.has('r1')).toBe(false);
    expect(typing.waiting('r2')).toBe(false);
    expect(at()).toBeLessThan(alone.at() / 2);
  });

  it('shows a reply whole on skip, and stops typing into a page that was left', () => {
    const { clock, run } = manualClock();
    let done = 0;
    const typing = new ReplyTyping({ onDone: () => done++, follow: (apply) => apply(), clock });
    const root = body('<p>Some text that types in.</p>');
    typing.add('r1');
    typing.attach('r1', root);
    typing.skip('r1');
    expect(done).toBe(1);
    expect(typing.has('r1')).toBe(false);

    typing.add('r2');
    typing.attach('r2', root);
    root.remove();
    expect(run()).toBe(1);
    expect(typing.has('r2')).toBe(true);
  });
});
