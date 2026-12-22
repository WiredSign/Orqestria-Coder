import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachHoverCard, closeHoverCards, focusQuietly } from '../app/gitHoverCard';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function row() {
  const el = document.createElement('div');
  el.tabIndex = 0;
  document.body.appendChild(el);
  return el;
}
const content = () => {
  const el = document.createElement('div');
  el.textContent = 'Login form · Leo';
  return el;
};
const tooltip = () => document.querySelector<HTMLElement>('[role="tooltip"]');

afterEach(() => {
  closeHoverCards();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('hover card', () => {
  it('returns a closer for just its own card when a floating component goes away', async () => {
    const first = row(), second = row();
    const closeFirst = attachHoverCard(first, async () => content());
    attachHoverCard(second, async () => content());
    first.focus();
    await tick();
    expect(typeof closeFirst).toBe('function');
    closeFirst();
    expect(tooltip()).toBeNull();
    second.focus();
    await tick();
    closeFirst();
    expect(tooltip()).not.toBeNull();
  });

  it('opens at once on keyboard focus, linked by aria-describedby, and closes on Escape', async () => {
    const el = row();
    const load = vi.fn(async () => content());
    attachHoverCard(el, load);
    el.focus();
    await tick();
    expect(load).toHaveBeenCalledTimes(1);
    expect(tooltip()?.textContent).toBe('Login form · Leo');
    expect(el.getAttribute('aria-describedby')).toBe(tooltip()!.id);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(tooltip()).toBeNull();
    expect(el.hasAttribute('aria-describedby')).toBe(false);
  });

  it('closes when the focus leaves', async () => {
    const el = row();
    attachHoverCard(el, async () => content());
    el.focus();
    await tick();
    el.blur();
    expect(tooltip()).toBeNull();
  });

  it('stays open while the row keeps the keyboard focus, whatever the pointer does', async () => {
    vi.useFakeTimers();
    const el = row();
    attachHoverCard(el, async () => content());
    el.focus();
    await vi.advanceTimersByTimeAsync(0);
    el.dispatchEvent(new MouseEvent('mouseenter'));
    el.dispatchEvent(new MouseEvent('mouseleave'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(tooltip()).not.toBeNull();
    el.blur();
    expect(tooltip()).toBeNull();
    // Opened by hovering a focused row: the pointer leaving closes it.
    el.focus();
    await vi.advanceTimersByTimeAsync(0);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    el.dispatchEvent(new MouseEvent('mouseenter'));
    await vi.advanceTimersByTimeAsync(400);
    expect(tooltip()).not.toBeNull();
    el.dispatchEvent(new MouseEvent('mouseleave'));
    await vi.advanceTimersByTimeAsync(200);
    expect(tooltip()).toBeNull();
  });

  it('opens after 400 ms of hovering and closes when the pointer leaves', async () => {
    vi.useFakeTimers();
    const el = row();
    const load = vi.fn(async () => content());
    attachHoverCard(el, load);
    el.dispatchEvent(new MouseEvent('mouseenter'));
    await vi.advanceTimersByTimeAsync(399);
    expect(load).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(tooltip()).not.toBeNull();
    el.dispatchEvent(new MouseEvent('mouseleave'));
    await vi.advanceTimersByTimeAsync(200);
    expect(tooltip()).toBeNull();
    // Leaving before the delay opens nothing.
    el.dispatchEvent(new MouseEvent('mouseenter'));
    await vi.advanceTimersByTimeAsync(300);
    el.dispatchEvent(new MouseEvent('mouseleave'));
    await vi.advanceTimersByTimeAsync(500);
    expect(load).toHaveBeenCalledTimes(1);
    expect(tooltip()).toBeNull();
  });

  it('stays open while the pointer moves onto the card itself', async () => {
    vi.useFakeTimers();
    const el = row();
    attachHoverCard(el, async () => content());
    el.dispatchEvent(new MouseEvent('mouseenter'));
    await vi.advanceTimersByTimeAsync(400);
    el.dispatchEvent(new MouseEvent('mouseleave'));
    tooltip()!.dispatchEvent(new MouseEvent('mouseenter'));
    await vi.advanceTimersByTimeAsync(500);
    expect(tooltip()).not.toBeNull();
    tooltip()!.dispatchEvent(new MouseEvent('mouseleave'));
    await vi.advanceTimersByTimeAsync(200);
    expect(tooltip()).toBeNull();
  });

  it('opens nothing on a press (a click focuses the row) or on a focus handed on quietly', async () => {
    const el = row();
    const load = vi.fn(async () => content());
    attachHoverCard(el, load);
    el.dispatchEvent(new Event('pointerdown'));
    el.focus();
    await tick();
    el.blur();
    focusQuietly(el);
    await tick();
    expect(document.activeElement).toBe(el);
    expect(load).not.toHaveBeenCalled();
    expect(tooltip()).toBeNull();
  });

  it('follows its row when the list scrolls, as moving through the rows by keyboard does', async () => {
    const el = row();
    let top = 100;
    el.getBoundingClientRect = () => ({ top, bottom: top + 34, left: 40, right: 800, width: 760, height: 34, x: 40, y: top, toJSON: () => ({}) });
    attachHoverCard(el, async () => content());
    el.focus();
    await tick();
    expect(tooltip()!.style.top).toBe('138px');
    top = 60;
    document.dispatchEvent(new Event('scroll'));
    expect(tooltip()!.style.top).toBe('98px');
  });

  it('closes on request, also a card still waiting for its hover delay', async () => {
    vi.useFakeTimers();
    const el = row();
    const load = vi.fn(async () => content());
    attachHoverCard(el, load);
    el.dispatchEvent(new MouseEvent('mouseenter'));
    closeHoverCards();
    await vi.advanceTimersByTimeAsync(500);
    expect(load).not.toHaveBeenCalled();
    el.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(tooltip()).not.toBeNull();
    closeHoverCards();
    expect(tooltip()).toBeNull();
  });

  it('drops a card that loads after it was closed, and shows nothing for one that cannot load', async () => {
    let resolve: (el: HTMLElement) => void = () => undefined;
    const el = row();
    attachHoverCard(el, () => new Promise<HTMLElement>((done) => { resolve = done; }));
    el.focus();
    el.blur();
    resolve(content());
    await tick();
    expect(tooltip()).toBeNull();
    expect(el.hasAttribute('aria-describedby')).toBe(false);
    const failing = row();
    attachHoverCard(failing, async () => { throw new Error('Not found'); });
    failing.focus();
    await tick();
    expect(tooltip()).toBeNull();
    expect(failing.hasAttribute('aria-describedby')).toBe(false);
  });
});
