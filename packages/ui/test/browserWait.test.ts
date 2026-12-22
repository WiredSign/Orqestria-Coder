import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderBrowserWait } from '../app/browserWait';
import type { BrowserWait } from '../src/client/api';

const wait = (over: Partial<BrowserWait> = {}): BrowserWait => ({
  id: 'w1', projectId: 'p1', agentId: 'a1', agentName: 'Leo', owner: { type: 'work_item', workItemId: 'i1' }, runId: 'r1', attemptId: 'at1',
  tabId: 't_1', kind: 'approval', reason: 'Create a $6 droplet in Frankfurt', cost: '$6/mo', startedAt: '2026-10-29T10:00:00Z', ...over,
});
const tick = () => new Promise((r) => setTimeout(r, 0));
const texts = (root: HTMLElement) => [...root.querySelectorAll('button')].map((b) => b.textContent?.trim());

afterEach(() => document.body.replaceChildren());

function client() {
  return { answerBrowserWait: vi.fn(async () => ({})), showBrowserWait: vi.fn(async () => ({})) };
}

describe('the browser wait card', () => {
  it('an approval shows the reason and the cost, Approve before Decline', () => {
    const card = renderBrowserWait(wait(), client(), { avatarUrl: null });
    expect(card.matches('section.browser-wait')).toBe(true);
    expect(card.textContent).toContain('Create a $6 droplet in Frankfurt');
    expect(card.querySelector('.browser-wait__cost')!.textContent).toBe(m.task_browser_cost({ cost: '$6/mo' }));
    expect(card.querySelector('.browser-wait__title')!.textContent).toBe(m.task_browser_approval_title({ agent: 'Leo' }));
    expect(texts(card)).toEqual([m.task_browser_approve(), m.task_browser_decline(), m.task_browser_show_tab()]);
  });

  it('approve and decline send the answer', async () => {
    const c = client();
    const card = renderBrowserWait(wait(), c, { avatarUrl: null });
    [...card.querySelectorAll('button')][1]!.click();
    await tick();
    expect(c.answerBrowserWait).toHaveBeenCalledWith('w1', 'declined');
  });

  it('a handover has only Done, and no cost line', async () => {
    const c = client();
    const card = renderBrowserWait(wait({ kind: 'handover', cost: null, reason: 'Solve the CAPTCHA' }), c, { avatarUrl: null });
    expect(card.querySelector('.browser-wait__cost')).toBeNull();
    expect(card.querySelector('.browser-wait__title')!.textContent).toBe(m.task_browser_handover_title({ agent: 'Leo' }));
    expect(texts(card)).toEqual([m.task_browser_done(), m.task_browser_show_tab()]);
    [...card.querySelectorAll('button')][0]!.click();
    await tick();
    expect(c.answerBrowserWait).toHaveBeenCalledWith('w1', 'done');
  });

  it('a guided step says it is the person\'s turn', () => {
    const card = renderBrowserWait(wait({ kind: 'guide_step', cost: null }), client(), { avatarUrl: null });
    expect(card.querySelector('.browser-wait__title')!.textContent).toBe(m.task_browser_guide_title({ agent: 'Leo' }));
  });

  it('show tab asks for the tab', async () => {
    const c = client();
    const card = renderBrowserWait(wait(), c, { avatarUrl: null });
    [...card.querySelectorAll('button')].at(-1)!.click();
    await tick();
    expect(c.showBrowserWait).toHaveBeenCalledWith('w1');
  });

  it('a failed answer says why', async () => {
    const c = client();
    c.answerBrowserWait.mockRejectedValueOnce(new Error('This wait is already over.'));
    const card = renderBrowserWait(wait(), c, { avatarUrl: null });
    [...card.querySelectorAll('button')][0]!.click();
    await tick();
    expect(card.querySelector('[role=alert]')!.textContent).toBe('This wait is already over.');
  });

  it('no text claims the money question is enforced', () => {
    const keys = ['task_browser_approval_title', 'task_browser_approval_hint'] as const;
    for (const key of keys) expect((m[key] as (p: { agent: string }) => string)({ agent: 'Leo' })).not.toMatch(/guarantee|enforce|always|never/i);
  });
});
