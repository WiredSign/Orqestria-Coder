import { describe, expect, it, vi } from 'vitest';
import { asUpdateProgress, updateAction, type ShellBridge } from '../app/updateActions';
import type { LatestRelease, UpdateState } from '../src/client/api';

function release(over: Partial<LatestRelease> = {}): LatestRelease {
  const base = 'https://orqestria.com/download/0.5.571';
  return { version: '0.5.571', commit: 'def5678', date: '2026-11-02', notes: { en: `${base}/notes/en.html`, hu: `${base}/notes/hu.html`, de: `${base}/notes/de.html` }, download: `${base}/notes/en.html`, ...over };
}

function state(latest: LatestRelease): UpdateState {
  return { current: '0.5.558', currentLabel: '0.5.558 (abc1234)', enabled: true, checkedAt: '2026-11-02T10:00:00.000Z', failed: false, latest, available: true };
}

function shell(canInstall: boolean) {
  return { canInstallUpdates: () => canInstall, installUpdate: vi.fn<ShellBridge['installUpdate']>(), downloadUpdate: vi.fn<ShellBridge['downloadUpdate']>() };
}

describe('what the update button does', () => {
  it('opens the download page in a browser', () => {
    const open = vi.fn();
    const action = updateAction(undefined, open);
    expect(action.kind).toBe('download');
    action.run(state(release()));
    expect(open).toHaveBeenCalledWith('https://orqestria.com/download/0.5.571/notes/en.html');
  });

  it('has the Mac app install it when it can', () => {
    const s = shell(true);
    const action = updateAction(s);
    expect(action.kind).toBe('update');
    action.run(state(release()));
    expect(s.installUpdate).toHaveBeenCalledOnce();
    expect(s.downloadUpdate).not.toHaveBeenCalled();
  });

  it('has the Mac app download the dmg when it cannot install', () => {
    const s = shell(false);
    const action = updateAction(s);
    expect(action.kind).toBe('download');
    action.run(state(release({ mac: { dmg: 'https://orqestria.com/download/0.5.571/Orqestria-0.5.571-test.dmg' } })));
    expect(s.downloadUpdate).toHaveBeenCalledWith('https://orqestria.com/download/0.5.571/Orqestria-0.5.571-test.dmg');
  });

  it('falls back to the download link when there is no dmg', () => {
    const s = shell(false);
    updateAction(s).run(state(release()));
    expect(s.downloadUpdate).toHaveBeenCalledWith('https://orqestria.com/download/0.5.571/notes/en.html');
  });

  it('has the Windows app download the matching architecture installer when it cannot install in-place', () => {
    const sha = 'a'.repeat(64);
    const winRelease = release({
      windows: {
        x64: {
          installer: 'https://orqestria.com/download/0.5.571/Orqestria-Setup-0.5.571-x64.exe',
          sha256: sha,
          runtimeSha256: sha,
          rootfsSha256: sha,
        },
        arm64: {
          installer: 'https://orqestria.com/download/0.5.571/Orqestria-Setup-0.5.571-arm64.exe',
          sha256: sha,
          runtimeSha256: sha,
          rootfsSha256: sha,
        },
      },
    });

    const x64Shell: ShellBridge = { ...shell(false), desktopPlatform: 'win32', desktopArch: 'x64' };
    updateAction(x64Shell).run(state(winRelease));
    expect(x64Shell.downloadUpdate).toHaveBeenCalledWith('https://orqestria.com/download/0.5.571/Orqestria-Setup-0.5.571-x64.exe');

    const arm64Shell: ShellBridge = { ...shell(false), desktopPlatform: 'win32', desktopArch: 'arm64' };
    updateAction(arm64Shell).run(state(winRelease));
    expect(arm64Shell.downloadUpdate).toHaveBeenCalledWith('https://orqestria.com/download/0.5.571/Orqestria-Setup-0.5.571-arm64.exe');
  });

  it('has the Linux app download the AppImage for its processor, never the dmg', () => {
    const base = 'https://orqestria.com/download/0.5.571';
    const linuxRelease = release({
      mac: { dmg: `${base}/Orqestria-0.5.571.dmg` },
      linux: { x64: { appImage: `${base}/Orqestria-0.5.571-x64.AppImage`, sha256: 'a'.repeat(64) }, arm64: { appImage: `${base}/Orqestria-0.5.571-arm64.AppImage`, sha256: 'b'.repeat(64) } },
    });
    const arm64Shell: ShellBridge = { ...shell(false), desktopPlatform: 'linux', desktopArch: 'arm64' };
    updateAction(arm64Shell).run(state(linuxRelease));
    expect(arm64Shell.downloadUpdate).toHaveBeenCalledWith(`${base}/Orqestria-0.5.571-arm64.AppImage`);
    const noLinux: ShellBridge = { ...shell(false), desktopPlatform: 'linux', desktopArch: 'x64' };
    updateAction(noLinux).run(state(release({ mac: { dmg: `${base}/Orqestria-0.5.571.dmg` } })));
    expect(noLinux.downloadUpdate).toHaveBeenCalledWith(`${base}/notes/en.html`);
  });
});

describe("the Mac app's update progress", () => {
  it('passes the known phases on and keeps the percent between 0 and 100', () => {
    expect(asUpdateProgress({ phase: 'downloading', version: '0.5.2', percent: 41.6 })).toEqual({ phase: 'downloading', version: '0.5.2', percent: 42 });
    expect(asUpdateProgress({ phase: 'downloading', version: '0.5.2', percent: 250 })).toEqual({ phase: 'downloading', version: '0.5.2', percent: 100 });
    expect(asUpdateProgress({ phase: 'downloading', version: '0.5.2', percent: null })).toEqual({ phase: 'downloading', version: '0.5.2', percent: null });
    expect(asUpdateProgress({ phase: 'ready', version: '0.5.2' })).toEqual({ phase: 'ready', version: '0.5.2' });
  });
  it('ignores anything else', () => {
    expect(asUpdateProgress(null)).toBeNull();
    expect(asUpdateProgress({ phase: 'exploding', version: '1' })).toBeNull();
    expect(asUpdateProgress({ phase: 'ready' })).toBeNull();
  });
});
