/**
 * The agents' browser on this machine: the installed Chrome, visible, with Orqestria's own profile
 * (`<home>/browser/profile`), never the person's everyday one. Playwright talks to it over a pipe,
 * so no debugging port is open for an agent's sandbox to reach. Sign-ins stay in the profile.
 */
import { m } from '@orqestria/i18n';
import { randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { saveBrowserDownload, type BrowserDownload, type SavedBrowserDownload } from './download.ts';
import { DomainError } from '../errors.ts';
import { findChrome as findInstalledChrome } from '../preview.ts';
import type { BrowserDriver, BrowserOutcome, BrowserTab, Box } from './driver.ts';
import { OVERLAY_WORLD, overlayScript, type OverlayCommand, type OverlayInit } from './overlay.ts';
import { ChromeDiagnostics, type CdpSession } from './diagnostics.ts';

/** How long an action waits for its element before it reports it cannot be used. */
const ACTION_TIMEOUT_MS = 10_000;
/** Below this width a page is laid out as a phone (touch, mobile viewport). */
const PHONE = 768;
/** Chrome refuses a picture taller than about 16,384 pixels. */
const MAX_FULL_HEIGHT = 16_000;

interface ChromeLocator {
  boundingBox(options?: { timeout?: number }): Promise<Box | null>;
  getAttribute(name: string, options?: { timeout?: number }): Promise<string | null>;
  click(options?: { timeout?: number }): Promise<void>;
  fill(text: string, options?: { timeout?: number }): Promise<void>;
  press(key: string, options?: { timeout?: number }): Promise<void>;
  selectOption(value: string, options?: { timeout?: number }): Promise<string[]>;
  scrollIntoViewIfNeeded(options?: { timeout?: number }): Promise<void>;
}

/** The part of a Playwright page the driver uses. */
export interface ChromePage {
  waitForEvent?(event: 'download', options: { timeout: number }): Promise<BrowserDownload>;
  goto(url: string): Promise<unknown>;
  goBack(): Promise<unknown>;
  url(): string;
  ariaSnapshot(options: { mode: 'ai' }): Promise<string>;
  screenshot(): Promise<Buffer>;
  getByRef(ref: string): ChromeLocator;
  keyboard: { press(key: string): Promise<void> };
  mouse: { wheel(dx: number, dy: number): Promise<void> };
  bringToFront(): Promise<void>;
  close(): Promise<void>;
  /** `close`: the tab went away; `popup`: the page opened another tab (a link to a new tab, `window.open`). */
  on(event: 'close' | 'popup', listener: (page: ChromePage) => void): void;
}

/** The part of a Playwright persistent context the driver uses. */
export interface ChromeContext {
  newPage(): Promise<ChromePage>;
  newCDPSession(page: ChromePage): Promise<CdpSession>;
  on(event: 'close', listener: () => void): void;
  close(): Promise<void>;
  /** The blank tabs Chrome started with, handed out once. */
  initialPages?(): ChromePage[];
}

export type Launch = (profileDir: string, options: ReturnType<typeof chromeLaunchOptions>) => Promise<ChromeContext>;

export function chromeLaunchOptions(executablePath: string) {
  return {
    executablePath,
    headless: false as const,
    // The window keeps the size the person gives it.
    viewport: null,
    // A window that went down with the runtime does not ask the person to restore the agents' old tabs.
    args: ['--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble'],
    // Playwright's test defaults would keep the sign-ins under a fixed, well-known key (the Keychain keeps them)
    // and turn Chrome's own sandbox off for pages that run with those sign-ins.
    ignoreDefaultArgs: ['--use-mock-keychain', '--password-store=basic', '--no-sandbox'],
  };
}

/**
 * Windows: the app started Chrome on the Windows side, and the tunnel brings its debugging endpoint
 * here. Its own profile's default context is the one sign-ins live in; disconnecting leaves it open.
 */
export function tunnelLaunch(tunnel: { endpoint(): Promise<string> }): Launch {
  return async () => {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.connectOverCDP(await tunnel.endpoint());
    const context = browser.contexts()[0] ?? await browser.newContext();
    return {
      newPage: () => context.newPage() as unknown as Promise<ChromePage>,
      newCDPSession: (page) => context.newCDPSession(page as never) as unknown as Promise<CdpSession>,
      on: (_event, listener) => void browser.on('disconnected', listener),
      close: () => browser.close(),
    };
  };
}

const playwrightLaunch: Launch = async (profileDir, options) => {
  const { chromium } = await import('playwright-core');
  const context = await chromium.launchPersistentContext(profileDir, options);
  const blank = context.pages().filter((page) => page.url() === 'about:blank');
  return Object.assign(context, { initialPages: () => blank.splice(0) }) as unknown as ChromeContext;
};

function closedError(): DomainError {
  return new DomainError('conflict', m.srv_mcp_browser_closed());
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

class ChromeTab implements BrowserTab {
  readonly id = `t_${randomBytes(4).toString('hex')}`;
  diagnostics?: ChromeDiagnostics;
  private cdp: CdpSession | null = null;
  private world: number | null = null;
  private closed = false;
  private readonly closers: (() => void)[] = [];
  /** Tabs this page opened: they belong to the run as much as this one does. */
  private readonly popups = new Set<ChromePage>();

  private readonly page: ChromePage;
  private readonly context: ChromeContext | null;

  constructor(page: ChromePage, context: ChromeContext | null = null) {
    this.page = page;
    this.context = context;
    page.on('popup', (popup) => {
      this.popups.add(popup);
      popup.on('close', () => this.popups.delete(popup));
    });
    page.on('close', () => {
      this.closed = true;
      this.diagnostics?.close();
      for (const listener of this.closers) listener();
    });
  }

  /** Puts the overlay into its own world in every document of this page, the current one too. */
  async install(context: ChromeContext, init: OverlayInit): Promise<void> {
    const cdp = await context.newCDPSession(this.page);
    const tree = (await cdp.send('Page.getFrameTree')) as { frameTree?: { frame?: { id?: string } } };
    const mainFrame = tree.frameTree?.frame?.id;
    cdp.on('Runtime.executionContextCreated', (event: { context?: { id: number; name?: string; auxData?: { frameId?: string } } }) => {
      if (event.context?.name === OVERLAY_WORLD && event.context.auxData?.frameId === mainFrame) this.world = event.context.id;
    });
    cdp.on('Runtime.executionContextsCleared', () => (this.world = null));
    // Chrome runs a new document's scripts only for a session whose Page domain is on.
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: overlayScript(init), worldName: OVERLAY_WORLD, runImmediately: true });
    this.cdp = cdp;
    this.diagnostics = new ChromeDiagnostics(cdp);
    await this.diagnostics.start();
  }

  url(): string {
    return this.page.url();
  }

  async goto(url: string): Promise<void> {
    await this.guard(() => this.page.goto(url));
  }

  async back(): Promise<void> {
    await this.guard(() => this.page.goBack());
  }

  snapshot(): Promise<string> {
    return this.guard(() => this.page.ariaSnapshot({ mode: 'ai' }));
  }

  /** The size the agent set for this tab (resize), kept until it is reset. */
  private size: { width: number; height: number } | null = null;

  async screenshot(options: { width?: number; full?: boolean } = {}): Promise<Buffer> {
    if (!options.width && !options.full && !this.size) return this.guard(() => this.page.screenshot());
    // Taken on Orqestria's own session: Playwright's picture keeps the window's size whatever the page is laid out at.
    const cdp = await this.session();
    if (!cdp) return this.guard(() => this.page.screenshot());
    if (options.width) await this.layout(cdp, { width: options.width, height: options.width < PHONE ? 812 : 900 });
    try {
      await cdp.send('Runtime.evaluate', { expression: 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))', awaitPromise: true });
      let clip: object | undefined;
      if (options.full) {
        const metrics = (await cdp.send('Page.getLayoutMetrics')) as { cssContentSize?: { width: number; height: number } };
        const content = metrics.cssContentSize;
        if (content) clip = { x: 0, y: 0, width: Math.ceil(content.width), height: Math.min(Math.ceil(content.height), MAX_FULL_HEIGHT), scale: 1 };
      }
      const shot = (await this.guard(() => cdp.send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip, captureBeyondViewport: true } : {}) }))) as { data: string };
      return Buffer.from(shot.data, 'base64');
    } finally {
      if (options.width) await this.layout(cdp, this.size).catch(() => undefined);
    }
  }

  async resize(width: number | null, height?: number): Promise<{ width: number; height: number } | null> {
    const cdp = await this.session();
    if (!cdp) return null;
    this.size = width === null ? null : { width, height: height ?? (width < PHONE ? 812 : 900) };
    await this.layout(cdp, this.size);
    return this.size;
  }

  /** Lays the page out at a size (a phone below PHONE, with touch), or back at the window's own (null). */
  private async layout(cdp: CdpSession, size: { width: number; height: number } | null): Promise<void> {
    if (!size) {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      return;
    }
    const phone = size.width < PHONE;
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 0, mobile: phone });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: phone, ...(phone ? { maxTouchPoints: 5 } : {}) });
  }

  /** The tab's own session; a tab without the overlay gets one made now. */
  private async session(): Promise<CdpSession | null> {
    if (!this.cdp && this.context) this.cdp = await this.guard(() => this.context!.newCDPSession(this.page));
    return this.cdp;
  }

  box(ref: string): Promise<Box | null> {
    return this.guard(() => this.page.getByRef(ref).boundingBox({ timeout: ACTION_TIMEOUT_MS }));
  }

  async isPassword(ref: string): Promise<boolean> {
    const type = await this.guard(() => this.page.getByRef(ref).getAttribute('type', { timeout: ACTION_TIMEOUT_MS })).catch(() => null);
    return type?.toLowerCase() === 'password';
  }

  click(ref: string): Promise<BrowserOutcome> {
    return this.act(ref, () => this.page.getByRef(ref).click({ timeout: ACTION_TIMEOUT_MS }));
  }

  async download(ref: string, directory: string, signal?: AbortSignal): Promise<SavedBrowserDownload> {
    if (!this.page.waitForEvent || signal?.aborted) throw closedError();
    // Listen before the one click. Never retry an uncertain action or fabricate a download URL.
    const pending = this.page.waitForEvent('download', { timeout: 30_000 });
    const [download, outcome] = await Promise.all([pending, this.click(ref)]);
    if (outcome !== 'done') { await download.cancel().catch(() => undefined); throw closedError(); }
    return saveBrowserDownload(download, directory, signal);
  }

  type(ref: string, text: string, submit: boolean): Promise<BrowserOutcome> {
    return this.act(ref, async () => {
      const field = this.page.getByRef(ref);
      await field.fill(text, { timeout: ACTION_TIMEOUT_MS });
      if (submit) await field.press('Enter', { timeout: ACTION_TIMEOUT_MS });
    });
  }

  press(key: string): Promise<BrowserOutcome> {
    return this.act('', () => this.page.keyboard.press(key));
  }

  select(ref: string, value: string): Promise<BrowserOutcome> {
    return this.act(ref, () => this.page.getByRef(ref).selectOption(value, { timeout: ACTION_TIMEOUT_MS }));
  }

  async scroll(target: { ref: string } | { direction: 'up' | 'down' }): Promise<void> {
    if ('ref' in target) await this.guard(() => this.page.getByRef(target.ref).scrollIntoViewIfNeeded({ timeout: ACTION_TIMEOUT_MS }));
    else await this.guard(() => this.page.mouse.wheel(0, target.direction === 'down' ? 600 : -600));
  }

  async overlay(command: OverlayCommand): Promise<void> {
    if (!this.cdp || this.world === null || this.closed) return;
    // The overlay is the agent's presence, not its work: a page that refuses it never fails a tool.
    await this.cdp
      .send('Runtime.evaluate', { expression: `globalThis.__orqOverlay?.(${JSON.stringify(command)})`, contextId: this.world, awaitPromise: true })
      .catch(() => undefined);
  }

  async front(): Promise<void> {
    await this.guard(() => this.page.bringToFront());
  }

  async close(): Promise<void> {
    await Promise.all([...this.popups].map((popup) => popup.close().catch(() => undefined)));
    if (!this.closed) await this.page.close().catch(() => undefined);
  }

  onClosed(listener: () => void): void {
    this.closers.push(listener);
  }

  private async guard<T>(work: () => Promise<T>): Promise<T> {
    if (this.closed) throw closedError();
    try {
      return await work();
    } catch (error) {
      if (this.closed || (error instanceof Error && /has been closed|Target closed/i.test(error.message))) throw closedError();
      throw error;
    }
  }

  /** An element that is not there is an error; a connection lost while acting is `uncertain`. */
  private async act(ref: string, work: () => Promise<unknown>): Promise<BrowserOutcome> {
    if (this.closed) throw closedError();
    try {
      await work();
      return 'done';
    } catch (error) {
      if (isTimeout(error)) throw new DomainError('conflict', m.srv_mcp_browser_not_actionable({ ref }));
      return 'uncertain';
    }
  }
}

export class ChromeDriver implements BrowserDriver {
  private context: Promise<ChromeContext> | null = null;
  private readonly findChrome: () => string | null;
  private readonly launch: Launch;

  private readonly home: string;
  private readonly profile: string | null;

  /** `profileDir`: where the profile is when another process launches Chrome (the Windows app). */
  constructor(o: { home: string; profileDir?: string; findChrome?: () => string | null; launch?: Launch }) {
    this.home = o.home;
    this.profile = o.profileDir ?? null;
    this.findChrome = o.findChrome ?? findInstalledChrome;
    this.launch = o.launch ?? playwrightLaunch;
  }

  available(): boolean {
    return this.findChrome() !== null;
  }

  profileDir(): string {
    return this.profile ?? join(this.home, 'browser', 'profile');
  }

  async open(url: string, init: OverlayInit | null): Promise<BrowserTab> {
    const context = await this.window();
    const tab = new ChromeTab(await context.newPage(), context);
    // Chrome's own blank start tab goes once a tab of ours keeps the window open.
    for (const blank of context.initialPages?.() ?? []) await blank.close().catch(() => undefined);
    try {
      if (init) await tab.install(context, init);
      await tab.goto(url);
      return tab;
    } catch (error) {
      await tab.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    const context = this.context;
    this.context = null;
    if (context) await (await context.catch(() => null))?.close().catch(() => undefined);
  }

  private profileLocked(): boolean {
    try {
      lstatSync(join(this.profileDir(), 'SingletonLock'));
      return true;
    } catch {
      return false;
    }
  }

  private window(): Promise<ChromeContext> {
    if (this.context) return this.context;
    const executable = this.findChrome();
    if (!executable) return Promise.reject(new DomainError('conflict', m.srv_mcp_browser_no_chrome()));
    const started = this.launch(this.profileDir(), chromeLaunchOptions(executable)).then(
      (context) => {
        // The person closed the window: the next call opens it again with the same profile.
        context.on('close', () => {
          if (this.context === started) this.context = null;
        });
        return context;
      },
      (error: unknown) => {
        this.context = null;
        // Another Chrome holds the profile: Chrome hands over to it (with a message in the Mac's language) and exits.
        if (error instanceof Error && (/ProcessSingleton|SingletonLock|profile.*in use/i.test(error.message) || this.profileLocked())) {
          throw new DomainError('conflict', m.srv_mcp_browser_profile_in_use());
        }
        throw error;
      },
    );
    this.context = started;
    return started;
  }
}
