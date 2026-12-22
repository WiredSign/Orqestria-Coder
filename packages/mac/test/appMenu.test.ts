import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { appMenu } from '../src/appMenu.ts';
import { shellTexts } from '../src/texts.ts';

function items(menu: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return menu.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? items(item.submenu) : [])]);
}
const actions = () => ({ settings: vi.fn(), updates: vi.fn() });
const appItems = (menu: MenuItemConstructorOptions[]) => (menu[0]!.submenu as MenuItemConstructorOptions[]).map((item) => item.type === 'separator' ? '—' : item.label);

describe('the menu bar', () => {
  it('names every item in the person’s language', () => {
    const menu = appMenu(shellTexts('hu'), { devTools: false, update: null }, actions());
    expect(menu.map((item) => item.label)).toEqual(['Orqestria', 'Szerkesztés', 'Nézet', 'Ablak']);
    for (const item of items(menu)) if (item.type !== 'separator') expect(item.label, JSON.stringify(item.role)).toBeTruthy();
    expect(items(menu).find((item) => item.role === 'copy')?.label).toBe('Másolás');
    expect(items(menu).find((item) => item.role === 'quit')?.label).toBe('Kilépés az Orqestriából');
  });

  it('keeps the Mac’s editing shortcuts and window commands', () => {
    const roles = items(appMenu(shellTexts('en'), { devTools: false, update: null }, actions())).map((item) => item.role);
    for (const role of ['about', 'hide', 'quit', 'undo', 'redo', 'cut', 'copy', 'paste', 'selectAll', 'reload', 'zoomIn', 'zoomOut', 'resetZoom', 'togglefullscreen', 'minimize', 'close'] as const) {
      expect(roles).toContain(role);
    }
  });

  it('offers the developer tools only outside the packaged app', () => {
    const roles = (devTools: boolean) => items(appMenu(shellTexts('de'), { devTools, update: null }, actions())).map((item) => item.role);
    expect(roles(false)).not.toContain('toggleDevTools');
    expect(roles(true)).toContain('toggleDevTools');
  });

  it('opens Settings with ⌘, and looks for updates, as every Mac app does', () => {
    const a = actions();
    const menu = appMenu(shellTexts('hu'), { devTools: false, update: null }, a);
    expect(appItems(menu)).toEqual(['Az Orqestria névjegye', '—', 'Beállítások…', 'Frissítések keresése…', '—', 'Orqestria elrejtése', 'Többi elrejtése', 'Az összes megjelenítése', '—', 'Kilépés az Orqestriából']);
    const app = menu[0]!.submenu as MenuItemConstructorOptions[];
    expect(app[2]).toMatchObject({ accelerator: 'Command+,' });
    (app[2]!.click as () => void)();
    (app[3]!.click as () => void)();
    expect(a.settings).toHaveBeenCalledOnce();
    expect(a.updates).toHaveBeenCalledOnce();
  });

  it('turns into the download when a newer version is out', () => {
    const a = actions();
    const menu = appMenu(shellTexts('en'), { devTools: false, update: '0.5.790' }, a);
    expect(appItems(menu)[3]).toBe('Download Orqestria 0.5.790…');
    ((menu[0]!.submenu as MenuItemConstructorOptions[])[3]!.click as () => void)();
    expect(a.updates).toHaveBeenCalledOnce();
  });

  it('offers renewal instead of the download for a version past the licence support', () => {
    const a = actions();
    const menu = appMenu(shellTexts('en'), { devTools: false, update: '0.5.790', renew: true }, a);
    expect(appItems(menu)[3]).toBe(shellTexts('en').menu.renewUpdates);
    expect(shellTexts('hu').menu.renewUpdates).not.toBe(shellTexts('en').menu.renewUpdates);
  });

  it('uses Windows accelerators and omits macOS-only hide items on win32', () => {
    const a = actions();
    const menu = appMenu(shellTexts('en'), { devTools: false, update: null, platform: 'win32' }, a);
    const app = menu[0]!.submenu as MenuItemConstructorOptions[];
    const roles = items(menu).map((item) => item.role);
    expect(roles).not.toContain('hide');
    expect(roles).not.toContain('hideOthers');
    expect(roles).not.toContain('unhide');
    expect(roles).toContain('quit');
    expect(app.find((item) => item.label === shellTexts('en').menu.settings)).toMatchObject({
      accelerator: 'CommandOrControl+,',
    });
  });
});

describe('reporting a problem from the Orqestria menu', () => {
  it('has Report a Problem… after the updates item, and it calls the action', () => {
    const report = vi.fn();
    const menu = appMenu(shellTexts('hu'), { devTools: false, update: null }, { settings: vi.fn(), updates: vi.fn(), report });
    const first = (menu[0]!.submenu as Array<{ label?: string; click?: () => void }>);
    const index = first.findIndex((item) => item.label === 'Hiba bejelentése…');
    expect(first[index - 1]?.label).toBe('Frissítések keresése…');
    first[index]!.click!();
    expect(report).toHaveBeenCalledOnce();
  });
});
