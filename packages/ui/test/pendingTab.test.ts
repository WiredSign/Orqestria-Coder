import { overwriteGetLocale } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openPendingTab } from '../app/pendingTab';

/** What `window.open('about:blank')` hands back: a blank document the page can write into. */
function fakeTab(opener: unknown = { name: 'orqestria' }) {
  return {
    document: document.implementation.createHTMLDocument(''),
    opener,
    location: { href: 'about:blank' },
    closed: false,
    close: vi.fn(function (this: { closed: boolean }) {
      this.closed = true;
    }),
  };
}
type FakeTab = ReturnType<typeof fakeTab>;

/** A window whose `open` hands out `tab` (or nothing, as a popup blocker does). */
function fakeWindow(tab: FakeTab | null) {
  return { open: vi.fn(() => tab) } as unknown as Window & { open: ReturnType<typeof vi.fn> };
}

afterEach(() => overwriteGetLocale(() => 'en'));

describe('openPendingTab', () => {
  it('writes a starting page, then navigates with opener cleared', () => {
    const tab = fakeTab();
    const win = fakeWindow(tab);

    const pending = openPendingTab(win)!;

    expect(pending).not.toBeNull();
    expect(win.open).toHaveBeenCalledTimes(1);
    expect(win.open).toHaveBeenCalledWith('about:blank', '_blank');
    expect(tab.document.title).toBe('Starting…');
    expect(tab.document.documentElement.lang).toBe('en');
    expect(tab.document.body.querySelector('h1')!.textContent).toBe('Starting…');
    expect(tab.document.body.querySelector('p')!.textContent).toBe('Orqestria opens the app here when it is ready.');
    expect(tab.opener).not.toBeNull(); // still ours until the app is opened

    pending.navigate('http://localhost:8123/');

    expect(tab.opener).toBeNull();
    expect(tab.location.href).toBe('http://localhost:8123/');
    expect(tab.close).not.toHaveBeenCalled();
  });

  it('styles the page inline only, with no script, style element or link', () => {
    const tab = fakeTab();
    openPendingTab(fakeWindow(tab));

    expect(tab.document.body.getAttribute('style')).toBeTruthy();
    expect(tab.document.querySelectorAll('script, style, link, img, iframe')).toHaveLength(0);
  });

  it('writes the page in the language of the app', () => {
    overwriteGetLocale(() => 'hu');
    const tab = fakeTab();
    openPendingTab(fakeWindow(tab));

    expect(tab.document.title).toBe('Indítás…');
    expect(tab.document.documentElement.lang).toBe('hu');
    expect(tab.document.body.querySelector('p')!.textContent).toBe('Az Orqestria itt nyitja meg az alkalmazást, amint elkészült.');

    overwriteGetLocale(() => 'de');
    const german = fakeTab();
    openPendingTab(fakeWindow(german));
    expect(german.document.title).toBe('Wird gestartet…');
    expect(german.document.documentElement.lang).toBe('de');
  });

  it('returns null when the popup is blocked', () => {
    const win = fakeWindow(null);

    expect(openPendingTab(win)).toBeNull();
    expect(win.open).toHaveBeenCalledTimes(1);
  });

  it('returns null when opening throws', () => {
    const win = { open: vi.fn(() => { throw new Error('blocked'); }) } as unknown as Window;

    expect(openPendingTab(win)).toBeNull();
  });

  it('closes the tab it opened', () => {
    const tab = fakeTab();
    const pending = openPendingTab(fakeWindow(tab))!;

    pending.close();

    expect(tab.close).toHaveBeenCalledTimes(1);
    pending.close(); // already closed: nothing more to do
    expect(tab.close).toHaveBeenCalledTimes(1);
  });

  it('leaves a tab the person already closed alone', () => {
    const tab = fakeTab();
    const pending = openPendingTab(fakeWindow(tab))!;
    tab.closed = true;

    pending.navigate('http://localhost:8123/');

    expect(tab.location.href).toBe('about:blank');
    expect(tab.opener).not.toBeNull();
  });

  it('closes instead of navigating to an address that is not http or https', () => {
    for (const url of ['javascript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', '/relative', '']) {
      const tab = fakeTab();
      const pending = openPendingTab(fakeWindow(tab))!;

      pending.navigate(url);

      expect(tab.location.href, url).toBe('about:blank');
      expect(tab.close, url).toHaveBeenCalledTimes(1);
    }
  });
});
