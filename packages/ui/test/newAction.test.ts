import { afterEach, describe, expect, it, vi } from 'vitest';
import { initNewAction, isLiveVoiceAvailable } from '../app/newAction';
import indexHtml from '../app/index.html?raw';

/** The sidebar's call to action, from the shipped markup, with its actions recorded. */
function setup(onOpen?: () => void) {
  document.body.innerHTML = indexHtml.match(/<div class="cai-cta">[\s\S]*?<!-- \/cai-cta -->/)![0];
  const cta = document.querySelector<HTMLElement>('.cai-cta')!;
  const actions = { task: vi.fn(), chat: vi.fn(), voice: vi.fn(), dashboard: vi.fn(), projects: vi.fn() };
  const control = initNewAction(cta, actions, onOpen ? { onOpen } : undefined);
  const main = cta.querySelector<HTMLButtonElement>('.cai-cta__button')!;
  const more = cta.querySelector<HTMLButtonElement>('.cai-cta__more')!;
  const menu = cta.querySelector<HTMLElement>('.cai-cta__menu')!;
  const item = (action: string) => menu.querySelector<HTMLButtonElement>(`[data-new-action="${action}"]`)!;
  return { cta, actions, control, main, more, menu, item };
}

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

describe('New task / New chat / Voice conversation / Dashboard / Projects split button', () => {
  it('starts a new task by default and offers New chat, Voice conversation, Dashboard and Projects behind the chevron', () => {
    const onOpen = vi.fn();
    const { actions, main, more, menu, item } = setup(onOpen);
    expect(main.textContent?.trim()).toBe('New task');
    main.click();
    expect(actions.task).toHaveBeenCalledOnce();
    expect(menu.hidden).toBe(true);
    expect(more.getAttribute('aria-haspopup')).toBe('menu');
    expect(more.getAttribute('aria-label')).toBe('Choose what this button starts');
    more.click();
    expect(onOpen).toHaveBeenCalledOnce();
    expect(menu.hidden).toBe(false);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect(item('task').getAttribute('aria-checked')).toBe('true');
    expect(item('chat').getAttribute('aria-checked')).toBe('false');
    expect(item('voice').getAttribute('aria-checked')).toBe('false');
    expect(item('dashboard').getAttribute('aria-checked')).toBe('false');
    expect(item('projects').getAttribute('aria-checked')).toBe('false');
    expect(item('chat').textContent?.trim()).toBe('New chat');
    expect(item('voice').textContent?.trim()).toBe('Voice conversation');
    expect(item('dashboard').textContent?.trim()).toBe('Dashboard');
    expect(item('projects').textContent?.trim()).toBe('Projects');
    expect(document.activeElement).toBe(item('task'));
  });

  it('starts the picked New chat, Voice conversation, Dashboard or Projects and keeps it as the main button, also after a reload', () => {
    const first = setup();
    first.more.click();
    first.item('chat').click();
    expect(first.actions.chat).toHaveBeenCalledOnce();
    expect(first.menu.hidden).toBe(true);
    expect(first.main.textContent?.trim()).toBe('New chat');
    expect(first.main.querySelector('i')?.classList.contains('bx-message-square-add')).toBe(true);

    const again = setup();
    expect(again.main.textContent?.trim()).toBe('New chat');
    again.main.click();
    expect(again.actions.chat).toHaveBeenCalledOnce();
    expect(again.actions.task).not.toHaveBeenCalled();
    again.more.click();
    expect(again.item('chat').getAttribute('aria-checked')).toBe('true');

    // Pick Voice conversation and verify it persists too.
    again.item('voice').click();
    expect(again.actions.voice).toHaveBeenCalledOnce();
    expect(again.main.textContent?.trim()).toBe('Voice conversation');
    expect(again.main.querySelector('i')?.classList.contains('bx-microphone')).toBe(true);

    const third = setup();
    expect(third.main.textContent?.trim()).toBe('Voice conversation');
    third.main.click();
    expect(third.actions.voice).toHaveBeenCalledOnce();
    third.more.click();
    expect(third.item('voice').getAttribute('aria-checked')).toBe('true');

    // Pick Dashboard and verify it persists too.
    third.item('dashboard').click();
    expect(third.actions.dashboard).toHaveBeenCalledOnce();
    expect(third.main.textContent?.trim()).toBe('Dashboard');
    expect(third.main.querySelector('i')?.classList.contains('bx-grid-alt')).toBe(true);

    const fourth = setup();
    expect(fourth.main.textContent?.trim()).toBe('Dashboard');
    fourth.main.click();
    expect(fourth.actions.dashboard).toHaveBeenCalledOnce();
    fourth.more.click();
    expect(fourth.item('dashboard').getAttribute('aria-checked')).toBe('true');

    // Pick Projects and verify it persists too.
    fourth.item('projects').click();
    expect(fourth.actions.projects).toHaveBeenCalledOnce();
    expect(fourth.main.textContent?.trim()).toBe('Projects');
    expect(fourth.main.querySelector('i')?.classList.contains('bx-folder')).toBe(true);

    const fifth = setup();
    expect(fifth.main.textContent?.trim()).toBe('Projects');
    fifth.main.click();
    expect(fifth.actions.projects).toHaveBeenCalledOnce();
    fifth.more.click();
    expect(fifth.item('projects').getAttribute('aria-checked')).toBe('true');

    // Back to New task the same way.
    fifth.item('task').click();
    expect(fifth.actions.task).toHaveBeenCalledOnce();
    expect(setup().main.textContent?.trim()).toBe('New task');
  });

  it('keeps an unavailable action inactive, skips it with arrow keys, and falls back on the main button until re-enabled', () => {
    const { actions, control, main, more, menu, item } = setup();
    more.click();
    item('voice').click();
    expect(main.textContent?.trim()).toBe('Voice conversation');

    // Voice becomes unavailable when ChatGPT is not connected.
    control.setEnabled('voice', false, 'Connect ChatGPT');
    expect(item('voice').disabled).toBe(true);
    expect(item('voice').getAttribute('aria-disabled')).toBe('true');
    expect(item('voice').title).toBe('Connect ChatGPT');
    expect(main.textContent?.trim()).toBe('New task');
    expect(item('task').getAttribute('aria-checked')).toBe('true');
    expect(item('voice').getAttribute('aria-checked')).toBe('false');

    // Clicking the inactive item does nothing; clicking main runs the fallback.
    item('voice').click();
    expect(actions.voice).toHaveBeenCalledOnce();
    main.click();
    expect(actions.task).toHaveBeenCalledOnce();

    // Arrow navigation skips the disabled voice item.
    more.click();
    expect(document.activeElement).toBe(item('task'));
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(item('chat'));
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(item('dashboard'));
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(item('projects'));
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(item('task'));

    // Another member of the same class: gating task creation falls back to an available action.
    control.setEnabled('task', false, 'Board locked');
    expect(item('task').disabled).toBe(true);
    expect(main.textContent?.trim()).toBe('New chat');

    // Re-enabling voice restores the remembered voice selection.
    control.setEnabled('task', true);
    control.setEnabled('voice', true);
    expect(item('voice').disabled).toBe(false);
    expect(item('voice').getAttribute('aria-disabled')).toBe('false');
    expect(item('voice').hasAttribute('title')).toBe(false);
    expect(main.textContent?.trim()).toBe('Voice conversation');
  });

  it('moves between the items with the arrow keys, and closes with Escape or a click elsewhere', () => {
    const { more, menu, item } = setup();
    more.click();
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(item('chat'));
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(item('voice'));
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(item('dashboard'));
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(item('projects'));
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(item('task'));
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
    const drawer = vi.fn();
    document.body.addEventListener('keydown', drawer);
    menu.dispatchEvent(escape);
    expect(menu.hidden).toBe(true);
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(more);
    // The sidebar drawer stays open: Escape closed only the menu.
    expect(drawer).not.toHaveBeenCalled();
    more.click();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(menu.hidden).toBe(true);
  });

  it('checks whether live voice and its provider connection are both ready', async () => {
    await expect(isLiveVoiceAvailable({
      request: async () => ({ enabled: true, provider: 'codex' }) as never,
      providerHealth: async () => [{ provider: 'codex', installed: true, auth: { state: 'logged_in' } }] as never,
    })).resolves.toBe(true);

    await expect(isLiveVoiceAvailable({
      request: async () => ({ enabled: true, provider: 'codex' }) as never,
      providerHealth: async () => [{ provider: 'codex', installed: true, auth: { state: 'logged_out' } }] as never,
    })).resolves.toBe(false);

    await expect(isLiveVoiceAvailable({
      request: async () => ({ enabled: true, provider: 'codex' }) as never,
      providerHealth: async () => [
        { provider: 'codex', installed: false, auth: { state: 'logged_out' } },
        { provider: 'antigravity', installed: true, auth: { state: 'logged_in' } },
      ] as never,
    })).resolves.toBe(true);

    await expect(isLiveVoiceAvailable({
      request: async () => ({ enabled: false, provider: 'codex' }) as never,
      providerHealth: async () => [{ provider: 'codex', installed: true, auth: { state: 'logged_in' } }] as never,
    })).resolves.toBe(false);

    await expect(isLiveVoiceAvailable({
      request: async () => { throw new Error('offline'); },
      providerHealth: async () => [],
    })).resolves.toBe(false);
  });
});
