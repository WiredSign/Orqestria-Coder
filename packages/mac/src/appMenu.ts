/**
 * The menu bar while Orqestria is in front: the Mac's usual menus in the person's language, so the
 * editing shortcuts (⌘C, ⌘V, ⌘A) and ⌘W, ⌘M and ⌘Q work as in every app. Electron's own menu is
 * English and offers the developer tools; these appear only outside the packaged app. Quit goes
 * through the app's `before-quit`, which asks first while agents work. As in every Mac app, the
 * Orqestria menu opens Settings with ⌘, and looks for updates; when a newer version is out, that
 * item downloads it, or opens the renewal page for a version past the licence's updates.
 */
import type { MenuItemConstructorOptions } from 'electron';
import type { ShellTexts } from './texts.ts';

const PRODUCT = 'Orqestria';

/** `update` is the newer version this app can download, or null; `renew` when it needs renewed updates. */
export function appMenu(
  t: ShellTexts,
  o: { devTools: boolean; update: string | null; renew?: boolean; platform?: NodeJS.Platform },
  actions: { settings(): void; updates(): void; report?(): void },
): MenuItemConstructorOptions[] {
  const { menu } = t;
  const isMac = (o.platform ?? 'darwin') === 'darwin';
  return [
    {
      label: PRODUCT,
      submenu: [
        { role: 'about', label: menu.about },
        { type: 'separator' },
        { label: menu.settings, accelerator: isMac ? 'Command+,' : 'CommandOrControl+,', click: () => actions.settings() },
        { label: !o.update ? menu.checkUpdates : o.renew ? menu.renewUpdates : menu.downloadUpdate(o.update), click: () => actions.updates() },
        ...(actions.report ? [{ label: t.reportProblem, click: () => actions.report?.() }] : []),
        ...(isMac
          ? [
              { type: 'separator' as const },
              { role: 'hide' as const, label: menu.hide },
              { role: 'hideOthers' as const, label: menu.hideOthers },
              { role: 'unhide' as const, label: menu.showAll },
            ]
          : []),
        { type: 'separator' },
        { role: 'quit', label: t.quit },
      ],
    },
    {
      label: menu.edit,
      submenu: [
        { role: 'undo', label: menu.undo },
        { role: 'redo', label: menu.redo },
        { type: 'separator' },
        { role: 'cut', label: menu.cut },
        { role: 'copy', label: menu.copy },
        { role: 'paste', label: menu.paste },
        { role: 'selectAll', label: menu.selectAll },
      ],
    },
    {
      label: menu.view,
      submenu: [
        { role: 'reload', label: menu.reload },
        { type: 'separator' },
        { role: 'resetZoom', label: menu.actualSize },
        { role: 'zoomIn', label: menu.zoomIn },
        { role: 'zoomOut', label: menu.zoomOut },
        { type: 'separator' },
        { role: 'togglefullscreen', label: menu.fullScreen },
        ...(o.devTools ? [{ type: 'separator' as const }, { role: 'toggleDevTools' as const, label: menu.developerTools }] : []),
      ],
    },
    {
      label: menu.window,
      role: 'window',
      submenu: [
        { role: 'minimize', label: menu.minimize },
        { role: 'close', label: menu.close },
      ],
    },
  ];
}
