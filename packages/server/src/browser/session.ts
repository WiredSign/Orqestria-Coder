/**
 * The tabs one run opened. A run reaches only these: a tab id from another run is unknown here.
 */
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import type { BrowserDriver, BrowserTab } from './driver.ts';
import type { OverlayInit } from './overlay.ts';

export class BrowserSession {
  private readonly tabs = new Map<string, BrowserTab>();
  private activeId: string | null = null;
  private openingCount = 0;
  private readonly driver: BrowserDriver;
  private readonly init: OverlayInit | Promise<OverlayInit>;

  private readonly closed: (tabId: string) => void;
  /** Stored passwords this run typed: they are taken out of everything it reads afterwards. */
  private readonly typed = new Set<string>();

  /** `onTabClosed`: a tab of the run was closed (by the person, or with the window). */
  constructor(o: { driver: BrowserDriver; init: OverlayInit | Promise<OverlayInit>; onTabClosed?: (tabId: string) => void }) {
    this.driver = o.driver;
    this.init = o.init;
    this.closed = o.onTabClosed ?? (() => undefined);
  }

  /** Marks that a tab is being opened (including any local server start before Chrome navigates). */
  beginOpen(): () => void {
    this.openingCount++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.openingCount = Math.max(0, this.openingCount - 1);
    };
  }

  active(): boolean {
    return this.openingCount > 0 || this.tabs.size > 0;
  }

  isOpening(): boolean {
    return this.openingCount > 0 && this.tabs.size === 0;
  }

  async open(url: string): Promise<BrowserTab> {
    const finish = this.beginOpen();
    try {
      const tab = await this.driver.open(url, await this.init);
      this.tabs.set(tab.id, tab);
      this.activeId = tab.id;
      tab.onClosed(() => {
        this.tabs.delete(tab.id);
        this.closed(tab.id);
      });
      return tab;
    } finally {
      finish();
    }
  }

  rememberSecret(value: string): void {
    if (value) this.typed.add(value);
  }

  /** `text` with every stored password this run typed replaced. */
  scrub(text: string): string {
    let out = text;
    for (const value of this.typed) out = out.split(value).join('••••••');
    return out;
  }

  tab(id: string): BrowserTab {
    const tab = this.tabs.get(id);
    if (!tab) throw new DomainError('not_found', m.srv_mcp_browser_no_tab({ tab: id }));
    this.activeId = id;
    return tab;
  }

  /** The tab the agent last used, or a remaining tab if that one was closed. */
  activeTab(): BrowserTab | null {
    return (this.activeId ? this.tabs.get(this.activeId) : null) ?? [...this.tabs.values()].at(-1) ?? null;
  }

  list(): { tab: string; url: string }[] {
    return [...this.tabs.values()].map((tab) => ({ tab: tab.id, url: tab.url() }));
  }

  /** Closes one of the run's tabs; the remaining ones are listed. */
  async close(id: string): Promise<{ tab: string; url: string }[]> {
    await this.tab(id).close();
    this.tabs.delete(id);
    return this.list();
  }

  /** Closes the run's tabs, except those `keep` holds on to. */
  async closeAll(keep: (tab: BrowserTab) => boolean = () => false): Promise<void> {
    await Promise.all([...this.tabs.values()].filter((tab) => !keep(tab)).map((tab) => tab.close()));
  }
}
