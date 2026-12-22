import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiGuide, guideTargets, stripReplyControlTags } from '../app/aiGuide';
import { openAllFunctions } from '../app/allFunctions';
import indexHtml from '../app/index.html?raw';

describe('guide tags', () => {
  it('removes native reply control markers but preserves ordinary prose and HTML', () => {
    expect(stripReplyControlTags('Calibration passed. <!-- GOAL_COMPLETE --> [>#nav-git]')).toBe('Calibration passed.  ');
    expect(stripReplyControlTags('Waiting. <!-- GOAL_BLOCKED -->')).toBe('Waiting. ');
    expect(stripReplyControlTags('Ready. <!-- GOAL_COMPLETE')).toBe('Ready. ');
    expect(stripReplyControlTags('GOAL_COMPLETE is a field. <b>Example</b> <!-- ordinary comment -->')).toBe('GOAL_COMPLETE is a field. <b>Example</b> <!-- ordinary comment -->');
  });
  it('reads the [>#id] tags of a reply and removes them from its text', () => {
    const reply = 'Version control is in the Project menu. [>#nav-git]\nSearch is at the top. [>#global-search]';
    expect(guideTargets(reply)).toEqual(['#nav-git', '#global-search']);
    expect(stripReplyControlTags(reply)).toBe('Version control is in the Project menu. \nSearch is at the top. ');
  });

  it('takes ids only, never another selector', () => {
    expect(guideTargets('[>.cai-nav a] [>#ok-1] [>#a b] [>body]')).toEqual(['#ok-1']);
  });
});

describe('AiGuide', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  function shell(open: boolean): void {
    document.body.innerHTML = `
      <li class="cai-nav__group"><button type="button" class="cai-nav__title" aria-expanded="${open}">Project</button>
        <ul class="cai-nav__items"><li><a href="#/git" id="nav-git">Version Control</a></li></ul></li>
      <textarea class="hub-input__text"></textarea>`;
  }

  it('opens the folded menu group, moves to the item and shows who points there', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    shell(false);
    const toggle = document.querySelector<HTMLButtonElement>('.cai-nav__title')!;
    toggle.addEventListener('click', () => toggle.setAttribute('aria-expanded', 'true'));
    const guide = new AiGuide({ fallbackAvatar: '/brand/orqestria-mark.png' });
    guide.showMeWhere('#nav-git', 'Leo', '/avatars/leo.png');
    await vi.runAllTimersAsync();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const cursor = document.querySelector<HTMLElement>('.ai-ghost-cursor')!;
    expect(cursor.querySelector('.ai-ghost-cursor__name')!.textContent).toBe('Leo');
    expect(cursor.querySelector('img')!.getAttribute('src')).toBe('/avatars/leo.png');
    // The cursor hides again once the queue is empty.
    expect(cursor.style.opacity).toBe('0');
  });

  it.each(['#nav-archive', '#nav-system'])('reaches the hidden menu item %s through All functions', async (selector) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    document.body.innerHTML = `${indexHtml.match(/<aside[\s\S]*?<\/aside>/)![0]}<textarea class="hub-input__text"></textarea>`;
    const nav = document.querySelector<HTMLElement>('.cai-nav')!;
    document.getElementById('all-functions')!.addEventListener('click', () => openAllFunctions(nav));
    const hidden = document.querySelector<HTMLElement>(selector)!;
    expect(hidden.closest('[hidden]')).not.toBeNull();
    const guide = new AiGuide({ fallbackAvatar: '/brand/orqestria-mark.png' });
    guide.showMeWhere(selector, 'Leo', null);
    // The cursor has circled the item; its highlight lasts 2.5 s.
    await vi.advanceTimersByTimeAsync(5000);
    const dialog = document.querySelector<HTMLDialogElement>('dialog.cai-functions');
    expect(dialog?.open).toBe(true);
    const link = [...dialog!.querySelectorAll('a')].find((a) => a.getAttribute('href') === hidden.getAttribute('href'))!;
    expect(link.classList.contains('ai-guide-target')).toBe(true);
    expect(hidden.classList.contains('ai-guide-target')).toBe(false);
    // The modal dialog is drawn above the page, so the cursor moves into it.
    expect(dialog!.contains(document.querySelector('.ai-ghost-cursor'))).toBe(true);
    await vi.runAllTimersAsync();
  });

  it('ignores a target that is not on the screen', async () => {
    shell(true);
    const guide = new AiGuide({ fallbackAvatar: '/brand/orqestria-mark.png' });
    guide.showMeWhere('#nav-missing', 'Cortex', null);
    expect(document.querySelector('.ai-ghost-cursor')).toBeNull();
  });
});
