import { m } from '@orqestria/i18n';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ChromeDriver, type ChromeContext, type ChromePage, type Launch } from '../src/browser/chrome.ts';
import { DomainError } from '../src/errors.ts';

const INIT = { agentName: 'Mira', portrait: null, waitingLabel: 'Waiting for you' };

class FakePage implements ChromePage {
  readonly calls: string[] = [];
  current = 'about:blank';
  private closers: (() => void)[] = [];
  private openers: ((page: ChromePage) => void)[] = [];
  failWith: Error | null = null;
  async goto(url: string) { if (this.failWith) throw this.failWith; this.current = url; this.calls.push(`goto ${url}`); return null; }
  async goBack() { this.calls.push('back'); return null; }
  url() { return this.current; }
  async ariaSnapshot() { return '- button "Save" [ref=e2]'; }
  async screenshot() { return Buffer.from('png'); }
  getByRef(ref: string) {
    const page = this;
    return {
      async boundingBox() { return ref === 'gone' ? null : { x: 10, y: 20, width: 100, height: 40 }; },
      async getAttribute(name: string) { return name === 'type' && ref === 'pw' ? 'Password' : null; },
      async click() { if (page.failWith) throw page.failWith; page.calls.push(`click ${ref}`); },
      async fill(text: string) { page.calls.push(`fill ${ref} ${text}`); },
      async press(key: string) { page.calls.push(`press ${ref} ${key}`); },
      async selectOption(value: string) { page.calls.push(`select ${ref} ${value}`); return [value]; },
      async scrollIntoViewIfNeeded() { page.calls.push(`scroll ${ref}`); },
    };
  }
  keyboard = { press: async (key: string) => { this.calls.push(`key ${key}`); } };
  mouse = { wheel: async (_x: number, dy: number) => { this.calls.push(`wheel ${dy}`); } };
  async bringToFront() { this.calls.push('front'); }
  async close() { this.calls.push('close'); for (const c of this.closers) c(); }
  on(event: 'close' | 'popup', listener: (page: ChromePage) => void) { (event === 'close' ? this.closers : this.openers).push(listener as never); }
  openPopup(popup: FakePage) { for (const o of this.openers) o(popup); }
}

class FakeContext implements ChromeContext {
  readonly pages: FakePage[] = [];
  readonly sent: { method: string; params: unknown }[] = [];
  private closers: (() => void)[] = [];
  /** The blank tab Chrome starts with. */
  readonly startPage = new FakePage();
  private starting = [this.startPage];
  initialPages() { return this.starting.splice(0); }
  async newPage() { const page = new FakePage(); this.pages.push(page); return page; }
  async newCDPSession() {
    return { send: async (method: string, params?: unknown) => { this.sent.push({ method, params }); return method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'F' } } } : {}; }, on: () => {} };
  }
  on(_event: 'close', listener: () => void) { this.closers.push(listener); }
  async close() { for (const c of this.closers) c(); }
  closeByPerson() { for (const c of this.closers) c(); }
}

function setup(o: { chrome?: string | null; fail?: Error } = {}) {
  const launches: { profileDir: string; options: Parameters<Launch>[1] }[] = [];
  const contexts: FakeContext[] = [];
  const launch: Launch = async (profileDir, options) => {
    launches.push({ profileDir, options });
    if (o.fail) throw o.fail;
    const context = new FakeContext();
    contexts.push(context);
    return context;
  };
  const driver = new ChromeDriver({ home: '/h', findChrome: () => (o.chrome === undefined ? '/Applications/Chrome' : o.chrome), launch });
  return { driver, launches, contexts };
}

describe('the Chrome driver', () => {
  it('launches visible Chrome with the Orqestria profile', async () => {
    const f = setup();
    await f.driver.open('https://example.com', INIT);
    expect(f.launches).toHaveLength(1);
    expect(f.launches[0]!.profileDir).toBe(join('/h', 'browser', 'profile'));
    expect(f.driver.profileDir()).toBe(join('/h', 'browser', 'profile'));
    const options = f.launches[0]!.options;
    expect(options.headless).toBe(false);
    expect(options.executablePath).toBe('/Applications/Chrome');
    expect(options.args).toEqual(expect.arrayContaining(['--no-first-run', '--no-default-browser-check']));
    // A window that went down with the runtime does not ask to restore its tabs.
    expect(options.args).toContain('--hide-crash-restore-bubble');
    expect(options.args.some((a) => a.startsWith('--remote-debugging-port'))).toBe(false);
    // Sign-ins are kept with the macOS Keychain, not Playwright's fixed test key.
    expect(options.ignoreDefaultArgs).toEqual(expect.arrayContaining(['--use-mock-keychain', '--password-store=basic']));
    // Pages with real sign-ins run in Chrome's own sandbox.
    expect(options.ignoreDefaultArgs).toContain('--no-sandbox');
  });

  it('launches once and reuses the window', async () => {
    const f = setup();
    await f.driver.open('https://a.test', INIT);
    await f.driver.open('https://b.test', INIT);
    expect(f.launches).toHaveLength(1);
    expect(f.contexts[0]!.pages).toHaveLength(2);
  });

  it('relaunches after the window is closed', async () => {
    const f = setup();
    await f.driver.open('https://a.test', INIT);
    f.contexts[0]!.closeByPerson();
    await f.driver.open('https://b.test', INIT);
    expect(f.launches).toHaveLength(2);
    expect(f.launches[1]!.profileDir).toBe(f.launches[0]!.profileDir);
  });

  it('a profile in use gives a clear error', async () => {
    const f = setup({ fail: new Error('Failed to create a ProcessSingleton for your profile directory') });
    await expect(f.driver.open('https://a.test', INIT)).rejects.toEqual(new DomainError('conflict', m.srv_mcp_browser_profile_in_use()));
  });

  it('no Chrome, not available', async () => {
    const f = setup({ chrome: null });
    expect(f.driver.available()).toBe(false);
    await expect(f.driver.open('https://a.test', INIT)).rejects.toEqual(new DomainError('conflict', m.srv_mcp_browser_no_chrome()));
    expect(f.launches).toEqual([]);
  });

  it('installs the overlay in its own world before the page loads', async () => {
    const f = setup();
    await f.driver.open('https://a.test', INIT);
    const add = f.contexts[0]!.sent.find((s) => s.method === 'Page.addScriptToEvaluateOnNewDocument');
    expect(add?.params).toMatchObject({ worldName: 'orqestria-overlay', runImmediately: true });
    // Chrome runs a script for a new document only for a session whose Page domain is on.
    const methods = f.contexts[0]!.sent.map((s) => s.method);
    expect(methods.indexOf('Page.enable')).toBeGreaterThanOrEqual(0);
    expect(methods.indexOf('Page.enable')).toBeLessThan(methods.indexOf('Page.addScriptToEvaluateOnNewDocument'));
    expect(f.contexts[0]!.pages[0]!.calls).toEqual(['goto https://a.test']);
  });

  it('acts on an element by its snapshot ref', async () => {
    const f = setup();
    const tab = await f.driver.open('https://a.test', INIT);
    expect(await tab.snapshot()).toContain('[ref=e2]');
    expect(await tab.box('e2')).toEqual({ x: 10, y: 20, width: 100, height: 40 });
    expect(await tab.box('gone')).toBeNull();
    expect(await tab.isPassword('pw')).toBe(true);
    expect(await tab.isPassword('e2')).toBe(false);
    expect(await tab.click('e2')).toBe('done');
    expect(await tab.type('e2', 'hi', true)).toBe('done');
    expect(f.contexts[0]!.pages[0]!.calls.slice(1)).toEqual(['click e2', 'fill e2 hi', 'press e2 Enter']);
  });

  it('a click cut off mid-way is uncertain, not repeated', async () => {
    const f = setup();
    const tab = await f.driver.open('https://a.test', INIT);
    const page = f.contexts[0]!.pages[0]!;
    page.failWith = new Error('Target page, context or browser has been closed');
    expect(await tab.click('e2')).toBe('uncertain');
    expect(page.calls.filter((c) => c.startsWith('click'))).toEqual([]);
  });

  it('a page that went away fails navigation with a clear error', async () => {
    const f = setup();
    const tab = await f.driver.open('https://a.test', INIT);
    f.contexts[0]!.pages[0]!.failWith = new Error('Target page, context or browser has been closed');
    await expect(tab.goto('https://b.test')).rejects.toEqual(new DomainError('conflict', m.srv_mcp_browser_closed()));
  });

  it('tells when its tab is closed', async () => {
    const f = setup();
    const tab = await f.driver.open('https://a.test', INIT);
    let closed = false;
    tab.onClosed(() => (closed = true));
    await f.contexts[0]!.pages[0]!.close();
    expect(closed).toBe(true);
    expect(tab.id).toMatch(/^t_[0-9a-f]{8}$/);
  });

  it('closes the blank tab Chrome starts with once a run has its own tab', async () => {
    const f = setup();
    await f.driver.open('https://a.test', INIT);
    expect(f.contexts[0]!.startPage.calls).toContain('close');
    expect(f.contexts[0]!.pages[0]!.calls).not.toContain('close');
  });

  it('a tab a page opened goes with the tab that opened it', async () => {
    const f = setup();
    const tab = await f.driver.open('https://a.test', INIT);
    const popup = new FakePage();
    f.contexts[0]!.pages[0]!.openPopup(popup);
    await tab.close();
    expect(popup.calls).toContain('close');
  });

  it('closes the newly created tab when initial navigation fails so no dead tab stays on the desktop', async () => {
    const f = setup();
    await f.driver.open('https://a.test', INIT);
    const context = f.contexts[0]!;
    const origNewPage = context.newPage.bind(context);
    context.newPage = async () => {
      const page = await origNewPage();
      page.failWith = new Error('page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:49241/');
      return page;
    };
    await expect(f.driver.open('http://127.0.0.1:49241/', INIT)).rejects.toThrow(/ERR_CONNECTION_REFUSED/);
    expect(context.pages[1]!.calls).toContain('close');
  });
});
