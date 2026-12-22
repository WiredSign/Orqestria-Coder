import { describe, expect, it } from 'vitest';
import { allowPermission, isAllowedDownload, isOwnPage, isReleaseNotes, navigationAction, windowOpenAction } from '../src/guards.ts';

describe('what the window may do', () => {
  it('knows its own page by address and port', () => {
    expect(isOwnPage('http://127.0.0.1:4317/', 4317)).toBe(true);
    expect(isOwnPage('http://127.0.0.1:4317/app/#/hub', 4317)).toBe(true);
    expect(isOwnPage('http://127.0.0.1:4318/', 4317)).toBe(false);
    expect(isOwnPage('http://localhost:4317/', 4317)).toBe(false);
    expect(isOwnPage('https://127.0.0.1:4317/', 4317)).toBe(false);
    expect(isOwnPage('about:blank', 4317)).toBe(false);
    expect(isOwnPage('not a url', 4317)).toBe(false);
    expect(isOwnPage(undefined, 4317)).toBe(false);
  });

  it('downloads a test build only from orqestria.com', () => {
    expect(isAllowedDownload('https://orqestria.com/download/0.5.720/Orqestria-0.5.720-test.dmg')).toBe(true);
    expect(isAllowedDownload('http://orqestria.com/download/0.5.720/Orqestria-0.5.720-test.dmg')).toBe(false);
    expect(isAllowedDownload('https://orqestria.com.evil.io/download/0.5.720/Orqestria.dmg')).toBe(false);
    expect(isAllowedDownload('https://evil.io/download/Orqestria.dmg')).toBe(false);
    expect(isAllowedDownload('https://orqestria.com/notes/Orqestria.dmg')).toBe(false);
    expect(isAllowedDownload('https://orqestria.com/download/0.5.720/notes/en.html')).toBe(false);
    expect(isAllowedDownload('https://user:pw@orqestria.com/download/Orqestria.dmg')).toBe(false);
    expect(isAllowedDownload(42)).toBe(false);

    // Target-aware Windows installer downloads (x64 vs arm64)
    expect(isAllowedDownload('https://orqestria.com/download/0.5.720/Orqestria-Setup-0.5.720-x64.exe', { platform: 'win32', arch: 'x64' })).toBe(true);
    expect(isAllowedDownload('https://orqestria.com/download/0.5.720/Orqestria-Setup-0.5.720-arm64.exe', { platform: 'win32', arch: 'x64' })).toBe(false);
    expect(isAllowedDownload('https://orqestria.com/download/0.5.720/Orqestria-Setup-0.5.720-arm64.exe', { platform: 'win32', arch: 'arm64' })).toBe(true);
    expect(isAllowedDownload('https://orqestria.com/download/0.5.720/Orqestria-Setup-0.5.720-x64.exe', { platform: 'win32', arch: 'arm64' })).toBe(false);
    expect(isAllowedDownload('https://orqestria.com/download/0.5.720/Orqestria-0.5.720-test.dmg', { platform: 'win32', arch: 'x64' })).toBe(false);

    // Linux: the AppImage for this computer's processor, nothing else
    expect(isAllowedDownload('https://orqestria.com/download/0.5.720/Orqestria-0.5.720-x64.AppImage', { platform: 'linux', arch: 'x64' })).toBe(true);
    expect(isAllowedDownload('https://orqestria.com/download/0.5.720/Orqestria-0.5.720-arm64.AppImage', { platform: 'linux', arch: 'arm64' })).toBe(true);
    expect(isAllowedDownload('https://orqestria.com/download/0.5.720/Orqestria-0.5.720-arm64.AppImage', { platform: 'linux', arch: 'x64' })).toBe(false);
    expect(isAllowedDownload('https://orqestria.com/download/0.5.720/Orqestria-0.5.720-test.dmg', { platform: 'linux', arch: 'x64' })).toBe(false);
    expect(isAllowedDownload('https://orqestria.com/download/0.5.720/Orqestria-0.5.720-x64.AppImage', { platform: 'darwin' })).toBe(false);
    expect(isAllowedDownload('http://orqestria.com/download/0.5.720/Orqestria-0.5.720-x64.AppImage', { platform: 'linux', arch: 'x64' })).toBe(false);
  });

  it('opens release notes only from orqestria.com', () => {
    expect(isReleaseNotes('https://orqestria.com/download/0.5.815/notes/hu.html')).toBe(true);
    expect(isReleaseNotes('https://orqestria.com/download/notes-none/de.html')).toBe(true);
    expect(isReleaseNotes('http://orqestria.com/download/0.5.815/notes/hu.html')).toBe(false);
    expect(isReleaseNotes('https://evil.io/download/0.5.815/notes/hu.html')).toBe(false);
    expect(isReleaseNotes('https://orqestria.com/download/0.5.815/Orqestria.dmg')).toBe(false);
    expect(isReleaseNotes('file:///etc/passwd')).toBe(false);
  });

  it('opens links in the browser, keeps the "Open project" tab hidden and refuses the rest', () => {
    expect(windowOpenAction('https://orqestria.com/download/0.5.720/notes/hu.html')).toBe('external');
    expect(windowOpenAction('http://localhost:5173/')).toBe('external');
    expect(windowOpenAction('mailto:info@orqestria.com')).toBe('external');
    expect(windowOpenAction('about:blank')).toBe('pending');
    expect(windowOpenAction('file:///etc/passwd')).toBe('deny');
    expect(windowOpenAction('javascript:alert(1)')).toBe('deny');
    expect(windowOpenAction('x-apple.systempreferences:com.apple.Notifications-Settings.extension')).toBe('deny');
  });

  it('keeps the window on Orqestria and sends other addresses to the browser', () => {
    expect(navigationAction('http://127.0.0.1:4317/app/', 4317)).toBe('allow');
    expect(navigationAction('https://github.com/login', 4317)).toBe('external');
    expect(navigationAction('mailto:info@orqestria.com', 4317)).toBe('external');
    expect(navigationAction('http://127.0.0.1:9999/', 4317)).toBe('external');
    expect(navigationAction('file:///Users/a/secret.txt', 4317)).toBe('deny');
  });

  it('grants its own page the clipboard and full screen, nothing else and nobody else', () => {
    const own = 'http://127.0.0.1:4317/';
    expect(allowPermission('clipboard-sanitized-write', own, 4317)).toBe(true);
    expect(allowPermission('fullscreen', own, 4317)).toBe(true);
    expect(allowPermission('media', own, 4317)).toBe(false);
    expect(allowPermission('geolocation', own, 4317)).toBe(false);
    expect(allowPermission('notifications', own, 4317)).toBe(false);
    expect(allowPermission('clipboard-sanitized-write', 'https://evil.io/', 4317)).toBe(false);
  });
});

it('permits main-window audio capture on the runtime origin', async () => {
  const { allowVoicePermission } = await import('../src/guards.ts');
  const input = { ownWindow: true, mainFrame: true, permission: 'media', url: 'http://127.0.0.1:4317/', port: 4317, mediaTypes: ['audio'] };
  expect(allowVoicePermission(input)).toBe(true);
  for (const override of [{ ownWindow: false }, { mainFrame: false }, { mediaTypes: ['audio', 'video'] }, { mediaTypes: ['video'] }, { mediaTypes: [] }, { url: 'https://evil.test' }, { permission: 'display-capture' }]) {
    expect(allowVoicePermission({ ...input, ...override })).toBe(false);
  }
});
