import { expect, it, vi } from 'vitest';
import { trayMenu } from '../src/trayMenu.ts';
import { shellTexts } from '../src/texts.ts';
import { parseShellActivity } from '../src/shellActivity.ts';

it('opens real tasks, browser sessions and project voice chat from the menu', () => {
  const a = { open: vi.fn(), quit: vi.fn(), toggleOpenAtLogin: vi.fn(), showLog: vi.fn(), download: vi.fn(), task: vi.fn(), browser: vi.fn(), voice: vi.fn() };
  const activity = { projects: [{ id: 'p', name: 'Project' }], running: [{ id: 't', title: 'Task', projectId: 'p', projectName: 'Project', reason: null }], waiting: [], browsers: [{ id: 'b', projectId: 'p', agentName: 'Agent', title: 'Task' }] };
  const menu = trayMenu(shellTexts('en'), { attachedToOther: false, openAtLogin: false, version: '1', update: null, activity }, a);
  const task = menu.find(i => i.label === 'Project — Task')!;
  (task.click as () => void)();
  expect(a.task).toHaveBeenCalledWith('p', 't');
  const browser = (menu.find(i => i.label === 'Browser use')!.submenu as any[])[0];
  browser.click();
  expect(a.browser).toHaveBeenCalledWith('b');
  (menu.find(i => i.label === 'Start voice chat')!.submenu as any[])[0].click();
  expect(a.voice).toHaveBeenCalledWith('p');
});

it('rejects malformed activity instead of presenting stale work', () => {
  expect(parseShellActivity({ projects: [], running: [{}], waiting: [], browsers: [] })).toBeNull();
  expect(parseShellActivity({ projects: [], running: [], waiting: [], browsers: [] })).not.toBeNull();
});

it('shows active Remote Control sessions and dispatches one-click Disconnect from the tray', () => {
  const disconnectRemote = vi.fn();
  const a = { open: vi.fn(), quit: vi.fn(), toggleOpenAtLogin: vi.fn(), showLog: vi.fn(), download: vi.fn(), disconnectRemote };
  const activity = parseShellActivity({
    projects: [],
    running: [],
    waiting: [],
    browsers: [],
    remote: { enabled: true, connectedClients: 2, keepAwake: true },
  })!;
  const menu = trayMenu(shellTexts('en'), { attachedToOther: false, openAtLogin: false, version: '1', update: null, activity }, a);
  expect(menu.some(i => i.label === 'Remote Control: 2 connected' && i.enabled === false)).toBe(true);
  const disconnectItem = menu.find(i => i.label === 'Disconnect Remote Control')!;
  expect(disconnectItem).toBeTruthy();
  (disconnectItem.click as () => void)();
  expect(disconnectRemote).toHaveBeenCalledOnce();
});
