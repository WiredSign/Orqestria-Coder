import { afterEach, describe, expect, it, vi } from 'vitest';
import { m } from '@orqestria/i18n';
import type { GitStatusSummary } from '../src/client/api';
import { GitStatusButton } from '../app/gitStatusButton';

const empty: GitStatusSummary = { unmergedBranches: 0, attention: [], modifiedFiles: 0, incomplete: false };
const status: GitStatusSummary = {
  unmergedBranches: 3, modifiedFiles: 12, incomplete: false,
  attention: [{ branch: 'security', workItemId: 'security-review', scope: 'wt-security' }],
};
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
function mount(read: (id: string) => Promise<GitStatusSummary> = async () => status) {
  const nav = document.createElement('a');
  nav.href = '#/git';
  const client = { gitStatus: vi.fn(read) };
  const open = vi.fn();
  const control = new GitStatusButton({ client, nav, open });
  document.body.append(nav, control.el);
  const button = control.el.querySelector<HTMLButtonElement>('button')!;
  const menu = control.el.querySelector<HTMLElement>('[role="dialog"]')!;
  return { nav, client, open, control, button, menu };
}
afterEach(() => { document.body.replaceChildren(); vi.useRealTimers(); });

describe('project changes status', () => {
  it('shows branch and attention counts outside, keeping dirty files inside the popover only', async () => {
    const { control, button, nav, menu, open } = mount();
    await control.setProject('p1', 'Security portal');
    expect(button.querySelector('[data-tone="red"]')?.textContent).toBe('1');
    expect(button.querySelector('[data-tone="blue"]')?.textContent).toBe('3');
    expect(button.textContent).not.toContain('12');
    expect([...nav.querySelectorAll('.cai-nav__badge')].map(el => el.getAttribute('data-tone'))).toEqual(['blue', 'red']);
    expect(nav.textContent).not.toContain('12');
    button.click();
    await flush();
    expect(menu.hidden).toBe(false);
    expect(menu.textContent).toContain('12');
    expect(menu.textContent).toContain('Security portal');
    menu.querySelector<HTMLButtonElement>('[data-action="attention"]')!.click();
    expect(open).toHaveBeenCalledWith('security-review');
    expect(menu.hidden).toBe(true);
  });

  it('clears old counts immediately on project switch and ignores a late answer from the old project', async () => {
    let finish!: (value: GitStatusSummary) => void;
    const { control, button, menu, nav } = mount(id => id === 'old' ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(empty));
    const old = control.setProject('old', 'Old project');
    await control.setProject('new', 'Database project');
    finish(status);
    await old;
    expect(button.querySelector('[data-tone="blue"]')?.hasAttribute('hidden')).toBe(true);
    expect(nav.querySelector('.cai-nav__badge')).toBeNull();
    button.click();
    await flush();
    expect(menu.textContent).toContain('Database project');
    expect(menu.textContent).not.toContain('Old project');
  });

  it('removes zero badges and hides the control without an active project', async () => {
    const { control, button, nav } = mount(async () => empty);
    await control.setProject('p1', 'Project');
    expect(button.querySelectorAll('[data-tone]:not([hidden])')).toHaveLength(0);
    await control.setProject(null, '');
    expect(control.el.hidden).toBe(true);
    expect(nav.querySelector('.cai-nav__badge')).toBeNull();
  });

  it('shows a read failure instead of stale success and recovers on retry', async () => {
    let fails = false;
    const { control, button, menu, nav } = mount(async () => { if (fails) throw new Error('offline'); return status; });
    await control.setProject('p1', 'Project');
    fails = true;
    await control.refresh();
    button.click();
    await flush();
    expect(menu.textContent).toContain(m.git_status_unavailable());
    expect(nav.querySelector('.cai-nav__badge')).toBeNull();
    expect(menu.textContent).not.toContain('12');
    fails = false;
    menu.querySelector<HTMLButtonElement>('[data-action="retry"]')!.click();
    await flush();
    expect(menu.textContent).toContain('12');
  });

  it('labels incomplete data and never substitutes zero for an unknown branch count', async () => {
    const { control, button, menu, nav } = mount(async () => ({ ...empty, unmergedBranches: null, modifiedFiles: 2, incomplete: true }));
    await control.setProject('p1', 'Project');
    button.click();
    await flush();
    expect(menu.textContent).toContain(m.git_status_incomplete());
    expect(menu.textContent).not.toContain(m.git_status_no_attention());
    expect(nav.querySelector('[data-tone="blue"]')).toBeNull();
    expect(menu.querySelector('[data-count="branches"]')?.textContent).toBe('—');
  });

  it('opens by keyboard, restores focus on Escape and closes on outside click', async () => {
    const { control, button, menu } = mount();
    await control.setProject('p1', 'Project');
    button.focus();
    button.click();
    await flush();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(menu);
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(menu.hidden).toBe(true);
    expect(document.activeElement).toBe(button);
    button.click();
    document.body.click();
    expect(menu.hidden).toBe(true);
  });

  it('coalesces requests and refreshes after a relevant event during an in-flight read', async () => {
    vi.useFakeTimers();
    let finish!: (value: GitStatusSummary) => void;
    const { control, client, button } = mount(vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(empty));
    const initial = control.setProject('p1', 'Project');
    void control.refresh();
    expect(client.gitStatus).toHaveBeenCalledTimes(1);
    control.onEvent({ projectId: 'p2', type: 'git.committed' } as Parameters<typeof control.onEvent>[0]);
    await vi.advanceTimersByTimeAsync(500);
    expect(client.gitStatus).toHaveBeenCalledTimes(1);
    control.onEvent({ projectId: 'p1', type: 'git.committed' } as Parameters<typeof control.onEvent>[0]);
    await vi.advanceTimersByTimeAsync(500);
    finish(status);
    await initial;
    await vi.advanceTimersByTimeAsync(0);
    expect(client.gitStatus).toHaveBeenCalledTimes(2);
    expect(button.querySelector('[data-tone="blue"]')?.hasAttribute('hidden')).toBe(true);
  });
});
