import { describe, expect, it, vi } from 'vitest';
import { shellTexts } from '../src/texts.ts';
import { trayMenu } from '../src/trayMenu.ts';

const t = shellTexts('en');
const actions = () => ({ open: vi.fn(), toggleOpenAtLogin: vi.fn(), showLog: vi.fn(), download: vi.fn(), quit: vi.fn() });

describe('the menu bar menu', () => {
  it('opens, switches Open at Login, shows its version and log, and quits', () => {
    const a = actions();
    const menu = trayMenu(t, { attachedToOther: false, openAtLogin: true, version: '0.5.760', update: null }, a);
    expect(menu.map((item) => item.type === 'separator' ? '—' : item.label)).toEqual(['Open Orqestria', '—', 'Open at Login', '—', 'Version 0.5.760', 'Show Log', '—', 'Quit Orqestria']);
    expect(menu[2]).toMatchObject({ type: 'checkbox', checked: true });
    expect(menu[4]).toMatchObject({ enabled: false });
    (menu[0]!.click as () => void)();
    (menu[2]!.click as () => void)();
    (menu[5]!.click as () => void)();
    (menu[7]!.click as () => void)();
    expect(a.open).toHaveBeenCalledOnce();
    expect(a.toggleOpenAtLogin).toHaveBeenCalledOnce();
    expect(a.showLog).toHaveBeenCalledOnce();
    expect(a.quit).toHaveBeenCalledOnce();
  });

  it('offers a newer version below its own', () => {
    const a = actions();
    const menu = trayMenu(t, { attachedToOther: true, openAtLogin: false, version: '0.5.772', update: '0.5.790' }, a);
    expect(menu.map((item) => item.type === 'separator' ? '—' : item.label)).toEqual(['Open Orqestria', '—', 'Open at Login', 'Using the Orqestria already running on this Mac', '—', 'Version 0.5.772', 'Download Orqestria 0.5.790…', 'Show Log', '—', 'Quit Orqestria']);
    (menu[6]!.click as () => void)();
    expect(a.download).toHaveBeenCalledOnce();
  });

  it('says when it shows an Orqestria that was already running', () => {
    const menu = trayMenu(t, { attachedToOther: true, openAtLogin: false, version: '0.5.760', update: null }, actions());
    expect(menu.map((item) => item.type === 'separator' ? '—' : item.label)).toEqual(['Open Orqestria', '—', 'Open at Login', 'Using the Orqestria already running on this Mac', '—', 'Version 0.5.760', 'Show Log', '—', 'Quit Orqestria']);
    expect(menu[3]).toMatchObject({ enabled: false });
    expect(menu[2]).toMatchObject({ checked: false });
  });

  it('offers renewal instead of the download for a version past the licence support', () => {
    const a = actions();
    const menu = trayMenu(t, { attachedToOther: false, openAtLogin: false, version: '0.5.772', update: '0.5.790', renew: true }, a);
    expect(menu.map((item) => item.label)).toContain(t.menu.renewUpdates);
    expect(menu.map((item) => item.label)).not.toContain('Download Orqestria 0.5.790…');
  });
});

describe('the menu bar menu where the system has no start at login for apps', () => {
  it('leaves Open at Login out', () => {
    const menu = trayMenu(t, { attachedToOther: false, openAtLogin: null, version: '0.5.760', update: null }, actions());
    expect(menu.map((item) => item.type === 'separator' ? '—' : item.label)).toEqual(['Open Orqestria', '—', 'Version 0.5.760', 'Show Log', '—', 'Quit Orqestria']);
  });
});

describe('reporting a problem from the menu bar', () => {
  it('offers Report a Problem… under Show Log when the app can send one', () => {
    const a = { ...actions(), reportProblem: vi.fn() };
    const menu = trayMenu(t, { attachedToOther: false, openAtLogin: false, version: '0.5.760', update: null }, a);
    const labels = menu.map((item) => item.type === 'separator' ? '—' : item.label);
    expect(labels.slice(4, 7)).toEqual(['Version 0.5.760', 'Show Log', 'Report a Problem…']);
    (menu[6]!.click as () => void)();
    expect(a.reportProblem).toHaveBeenCalledOnce();
  });
});
