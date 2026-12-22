import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTooltips } from '../app/tooltips';

const bubble = () => document.querySelector<HTMLElement>('.cai-tooltip');
const over = (el: Element, from: Element = document.body) =>
  el.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, relatedTarget: from }));
const out = (el: Element, to: Element = document.body) =>
  el.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: to }));

describe('App tooltips in place of the system ones', () => {
  let uninstall: () => void;
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '<button title="Delete the branch"><i></i></button><p>elsewhere</p>';
    uninstall = installTooltips(document);
  });
  afterEach(() => {
    uninstall();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });
  const button = () => document.querySelector('button')!;

  it('shows its own bubble instead of the native title, and gives the title back on leaving', () => {
    over(button().querySelector('i')!);
    // Gone at once, so the system cannot show its own.
    expect(button().hasAttribute('title')).toBe(false);
    expect(button().getAttribute('aria-label')).toBe('Delete the branch');
    vi.advanceTimersByTime(400);
    expect(bubble()!.textContent).toBe('Delete the branch');
    expect(bubble()!.getAttribute('role')).toBe('tooltip');
    out(button());
    expect(bubble()).toBeNull();
    expect(button().title).toBe('Delete the branch');
    expect(button().hasAttribute('aria-label')).toBe(false);
  });

  it('stays while the pointer moves within the element', () => {
    over(button());
    vi.advanceTimersByTime(400);
    out(button(), button().querySelector('i')!);
    expect(bubble()).not.toBeNull();
  });

  it('follows a title that changes under the pointer and keeps it on leaving', async () => {
    over(button());
    vi.advanceTimersByTime(400);
    button().title = 'Branch deleted';
    await Promise.resolve();
    expect(bubble()!.textContent).toBe('Branch deleted');
    expect(button().hasAttribute('title')).toBe(false);
    out(button());
    expect(button().title).toBe('Branch deleted');
  });

  it('closes when its element is drawn away', async () => {
    over(button());
    vi.advanceTimersByTime(400);
    button().remove();
    await Promise.resolve();
    expect(bubble()).toBeNull();
  });

  it('hides on a press and on Escape, without letting the native one back', () => {
    over(button());
    vi.advanceTimersByTime(400);
    button().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(bubble()).toBeNull();
    expect(button().hasAttribute('title')).toBe(false);
    out(button());
    over(button());
    vi.advanceTimersByTime(400);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(bubble()).toBeNull();
  });

  it('sits inside an open dialog, above the page', () => {
    document.body.innerHTML = '<dialog open><span title="Required field">*</span></dialog>';
    over(document.querySelector('span')!);
    vi.advanceTimersByTime(400);
    expect(bubble()!.parentElement!.tagName).toBe('DIALOG');
  });
});
