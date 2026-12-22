import { describe, expect, it, vi } from 'vitest';
import { presenceButtons } from '../app/presenceStrip';

const nova = { id: 'a1', name: 'Nova', avatarUrl: null };

describe('Topbar presence strip', () => {
  it('names the agent and its task, and opens the task on click', () => {
    const open = vi.fn();
    const [button] = presenceButtons([{ agent: nova, cardId: 'w1', title: 'Fix the login page' }], open);
    expect(button!.tagName).toBe('BUTTON');
    expect(button!.title).toBe('Nova is working on: Fix the login page');
    expect(button!.getAttribute('aria-label')).toBe('Nova is working on: Fix the login page');
    // An empty title on the avatar inside would hide the button's tooltip on hover.
    expect(button!.querySelector('[title]')).toBeNull();
    button!.click();
    expect(open).toHaveBeenCalledWith('w1');
  });

  it('falls back to the plain working text without a task title', () => {
    const [button] = presenceButtons([{ agent: nova, cardId: 'w1', title: null }], () => undefined);
    expect(button!.title).toBe('Nova is working');
  });
});
