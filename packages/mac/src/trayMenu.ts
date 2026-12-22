import type { ShellActivity } from './shellActivity.ts';
/**
 * The menu bar icon's menu (Mac app design, "What the person does and sees"): closing the window
 * keeps Orqestria running, and this is where the person opens it again or quits. Below the version
 * it offers a newer one when there is one, or renewed updates for a version past the licence's.
 */
import type { MenuItemConstructorOptions } from 'electron';
import type { ShellTexts } from './texts.ts';

/**
 * `update` is the newer version this app can download, or null; `renew` when it needs renewed updates.
 * `openAtLogin` is null where the system has no start at login for apps (Linux): the item is left out.
 */
export function trayMenu(t: ShellTexts, s: { attachedToOther: boolean; openAtLogin: boolean | null; version: string; update: string | null; renew?: boolean; activity?: ShellActivity | null }, actions: { open(): void; toggleOpenAtLogin(): void; showLog(): void; reportProblem?(): void; download(): void; quit(): void; task?(projectId: string, id: string): void; browser?(id: string): void; voice?(projectId: string): void; disconnectRemote?(): void }): MenuItemConstructorOptions[] {
  const label = (value: string) => value.replace(/[\r\n\t]/g, ' ').replace(/&/g, '&&').slice(0, 140);
  const remoteBlock: MenuItemConstructorOptions[] =
    s.activity && s.activity.remote && s.activity.remote.connectedClients > 0
      ? [
          { label: t.remoteConnected(s.activity.remote.connectedClients), enabled: false },
          { label: t.remoteDisconnect, click: () => actions.disconnectRemote?.() },
          { type: 'separator' },
        ]
      : [];
  const activity: MenuItemConstructorOptions[] = s.activity === undefined ? [] : s.activity === null
    ? [{ label: t.activity.unavailable, enabled: false }, { type: 'separator' }]
    : [
      ...remoteBlock,
      { label: t.activity.browser, submenu: s.activity.browsers.length ? s.activity.browsers.map(b => ({ label: label(`${b.agentName} — ${b.title}`), click: () => actions.browser?.(b.id) })) : [{ label: t.activity.empty, enabled: false }] },
      { label: t.activity.voice, submenu: s.activity.projects.length ? s.activity.projects.map(p => ({ label: label(p.name), click: () => actions.voice?.(p.id) })) : [{ label: t.activity.empty, enabled: false }] },
      { type: 'separator' },
      ...([{ title: t.activity.waiting, rows: s.activity.waiting }, { title: t.activity.running, rows: s.activity.running }].flatMap(({ title, rows }): MenuItemConstructorOptions[] => [
        { label: title, enabled: false },
        ...(rows.length ? rows.map(row => ({ label: label(`${row.projectName} — ${row.title}${row.reason ? ` — ${row.reason}` : ''}`), click: () => actions.task?.(row.projectId, row.id) })) : [{ label: t.activity.empty, enabled: false }]),
        { type: 'separator' },
      ])),
    ];
  const start: MenuItemConstructorOptions[] = [
    ...(s.openAtLogin === null ? [] : [{ label: t.openAtLogin, type: 'checkbox' as const, checked: s.openAtLogin, click: () => actions.toggleOpenAtLogin() }]),
    ...(s.attachedToOther ? [{ label: t.attached, enabled: false }] : []),
  ];
  return [
    ...activity,
    { label: t.open, click: () => actions.open() },
    { type: 'separator' },
    ...(start.length ? [...start, { type: 'separator' as const }] : []),
    // What a tester reports: which version, and the log to send.
    { label: t.version(s.version), enabled: false },
    ...(s.update ? [{ label: s.renew ? t.menu.renewUpdates : t.menu.downloadUpdate(s.update), click: () => actions.download() }] : []),
    { label: t.showLog, click: () => actions.showLog() },
    ...(actions.reportProblem ? [{ label: t.reportProblem, click: () => actions.reportProblem?.() }] : []),
    { type: 'separator' },
    { label: t.quit, click: () => actions.quit() },
  ];
}
