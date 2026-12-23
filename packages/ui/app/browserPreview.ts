import { getLocale, m } from '@orqestria/i18n';
import type { BrowserActivity, OrqestriaClient } from '../src/client/api';
import { h, icon } from '../src/dom';
import { renderAvatar } from '../src/render/card';
import { attachHoverCard, focusQuietly } from './gitHoverCard';

type Client = Pick<OrqestriaClient, 'browserSessions' | 'browserSessionPreview' | 'showBrowserSession'>;
const POLL_MS = 4_000;
const titleOf = (session: BrowserActivity) => (session.kind === 'app' ? m.shell_app_preview_title() : m.shell_browser_preview_title());

/** One quiet, dismissible preview for all live browser runs, independent of the current app page. */
export class BrowserPreview {
  readonly el = h('aside', { class: 'browser-preview', hidden: true, 'aria-label': m.shell_browser_preview_title() });
  private readonly client: Client;
  private readonly onOpen: (session: BrowserActivity) => void | Promise<void>;
  private readonly closeHovers: (() => void)[] = [];
  private sessions: BrowserActivity[] = [];
  private selected: string | null = null;
  private collapsed = false;
  private disposed = false;
  private listing = false;
  private pendingRefresh = false;
  private listRequest: AbortController | null = null;
  private capture: AbortController | null = null;
  private timer?: ReturnType<typeof setInterval>;
  private readonly resize: ResizeObserver;
  private readonly wake = () => { if (!document.hidden) void this.refresh(); else this.cancelCapture(); };
  /** The picture over the whole window; it lives on the page, since the card's glass would clip it. */
  private readonly fullTitle = h('strong', {});
  private readonly fullImage = h('img', { class: 'browser-preview-full__image', alt: '' });
  private readonly fullClose = h('button', { type: 'button', class: 'browser-preview-full__close', 'aria-label': m.shell_browser_preview_full_close() }, icon('bx-x'));
  private readonly full = h('div', { class: 'browser-preview-full', role: 'dialog', 'aria-modal': 'true', hidden: true },
    h('div', { class: 'browser-preview-full__head' }, this.fullTitle, this.fullClose), this.fullImage);
  private readonly escape = (event: KeyboardEvent) => { if (event.key === 'Escape') this.closeFull(); };

  constructor(options: { client: Client; onOpen: (session: BrowserActivity) => void | Promise<void> }) {
    this.client = options.client;
    this.onOpen = options.onOpen;
    this.resize = new ResizeObserver(() => this.placeNotices());
    this.resize.observe(this.el);
    this.fullClose.addEventListener('click', () => this.closeFull());
  }

  private openFull(): void {
    const image = this.el.querySelector<HTMLImageElement>('.browser-preview__image');
    if (image?.getAttribute('src')) this.fullImage.src = image.src;
    this.fullImage.alt = image?.alt ?? '';
    if (!this.full.isConnected) document.body.append(this.full);
    this.full.hidden = false;
    document.addEventListener('keydown', this.escape);
    this.fullClose.focus();
  }

  private closeFull(): void {
    if (this.full.hidden) return;
    this.full.hidden = true;
    document.removeEventListener('keydown', this.escape);
    this.el.querySelector<HTMLElement>('.browser-preview__expand')?.focus();
  }

  start(): void {
    if (this.timer !== undefined || this.disposed) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), POLL_MS);
    window.addEventListener('focus', this.wake);
    document.addEventListener('visibilitychange', this.wake);
  }

  notify(): void {
    if (this.disposed || document.hidden) return;
    if (this.listing) {
      this.pendingRefresh = true;
      return;
    }
    void this.refresh();
  }

  async refresh(): Promise<void> {
    if (this.disposed || this.listing || document.hidden) return;
    this.listing = true;
    const request = this.listRequest = new AbortController();
    try {
      const sessions = await this.client.browserSessions(AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]));
      if (this.disposed || request.signal.aborted) return;
      const changed = this.el.hidden || JSON.stringify(sessions) !== JSON.stringify(this.sessions);
      this.sessions = sessions;
      if (!sessions.some(s => s.id === this.selected)) this.selected = sessions[0]?.id ?? null;
      if (!sessions.length) this.collapsed = false;
      if (changed) this.render();
      void this.loadImage();
    } catch {
      if (this.disposed) return;
      // An unknown runtime state must not keep claiming that a browser is active.
      this.cancelCapture();
      this.el.hidden = true;
      this.clearHovers();
      this.el.replaceChildren();
      this.placeNotices();
    } finally {
      this.listing = false;
      if (this.listRequest === request) this.listRequest = null;
      if (this.pendingRefresh && !this.disposed && !document.hidden) {
        this.pendingRefresh = false;
        void this.refresh();
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.timer);
    this.listRequest?.abort();
    this.cancelCapture();
    this.resize.disconnect();
    this.clearHovers();
    window.removeEventListener('focus', this.wake);
    document.removeEventListener('visibilitychange', this.wake);
    this.closeFull();
    this.full.remove();
    this.el.remove();
    document.documentElement.style.removeProperty('--browser-preview-height');
  }

  private placeNotices(): void {
    const height = this.el.hidden ? 0 : this.el.getBoundingClientRect().height + 12;
    document.documentElement.style.setProperty('--browser-preview-height', `${height}px`);
  }

  private cancelCapture(): void {
    this.capture?.abort();
    this.capture = null;
  }

  private clearHovers(): void {
    this.closeHovers.splice(0).forEach(close => close());
  }

  private select(id: string): void {
    if (this.selected === id) return;
    this.selected = id;
    this.cancelCapture();
    this.el.querySelectorAll<HTMLElement>('.browser-preview__agent').forEach(face => {
      face.classList.toggle('browser-preview__agent--selected', face.dataset.focus === id);
    });
    const session = this.sessions.find(s => s.id === id);
    if (session) this.renderPanel(session);
    void this.loadImage();
  }

  private render(): void {
    this.cancelCapture();
    const focused = this.el.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.focus : undefined;
    this.clearHovers();
    this.el.replaceChildren();
    this.el.classList.toggle('browser-preview--collapsed', this.collapsed);
    const session = this.sessions.find(s => s.id === this.selected);
    this.el.hidden = !session;
    if (!session || this.collapsed) this.closeFull();
    if (!session) { this.placeNotices(); return; }
    if (this.collapsed) {
      const count = new Intl.NumberFormat(getLocale()).format(this.sessions.length);
      const restore = h('button', { type: 'button', class: 'browser-preview__restore', 'aria-label': m.shell_browser_preview_restore({ count }), 'data-focus': 'restore' }, icon('bx-window-alt'), count);
      restore.addEventListener('click', () => {
        this.collapsed = false;
        this.render();
        this.el.querySelector<HTMLButtonElement>('.browser-preview__dismiss')?.focus();
        void this.loadImage();
      });
      this.el.append(restore);
    } else {
      const dismiss = h('button', { type: 'button', class: 'browser-preview__dismiss', 'aria-label': m.shell_browser_preview_hide(), 'data-focus': 'dismiss' }, icon('bx-x'));
      dismiss.addEventListener('click', () => {
        this.collapsed = true;
        this.render();
        this.el.querySelector<HTMLButtonElement>('.browser-preview__restore')?.focus();
      });
      this.el.append(h('div', { class: 'browser-preview__head' }, h('span', {}, icon('bx-window-alt'), h('span', { class: 'browser-preview__title' }, titleOf(session))), dismiss));
      const people = h('div', { class: 'avatar-stack browser-preview__agents', role: 'group', 'aria-label': m.shell_browser_preview_title() });
      this.sessions.forEach(item => {
        const agent = { id: item.agentId, name: item.agentName, avatarUrl: item.avatarUrl };
        const context = item.owner.type === 'work_item' ? m.shell_browser_preview_task({ title: item.title }) : m.shell_browser_preview_chat({ title: item.title });
        const label = item.owner.type === 'work_item' ? m.shell_browser_preview_open_task({ name: item.agentName, title: item.title }) : m.shell_browser_preview_open_chat({ name: item.agentName, title: item.title });
        const portrait = renderAvatar(agent, '');
        portrait.removeAttribute('title');
        const face = h('button', { type: 'button', class: `browser-preview__agent${item.id === session.id ? ' browser-preview__agent--selected' : ''}`, 'aria-label': label, 'data-focus': item.id }, portrait);
        face.addEventListener('mouseenter', () => this.select(item.id));
        face.addEventListener('focus', () => this.select(item.id));
        const closeHover = attachHoverCard(face, async () => h('div', { class: 'browser-preview__tooltip' },
          renderAvatar(agent, ''), h('div', {}, h('strong', {}, item.agentName), h('span', {}, context))));
        this.closeHovers.push(closeHover);
        face.addEventListener('click', async () => {
          closeHover();
          this.select(item.id);
          face.disabled = true;
          const error = this.el.querySelector<HTMLElement>('.browser-preview__error')!;
          error.hidden = true;
          try { await this.onOpen(item); }
          catch (err) {
            error.textContent = err instanceof Error ? err.message : m.shell_browser_preview_owner_failed();
            error.hidden = false;
          } finally { face.disabled = false; }
        });
        people.append(face);
      });
      this.el.append(people);
      this.renderPanel(session);
    }
    if (focused) {
      const next = [...this.el.querySelectorAll<HTMLElement>('[data-focus]')].find(node => node.dataset.focus === focused);
      if (next) focusQuietly(next);
    }
    this.placeNotices();
  }

  private renderPanel(session: BrowserActivity): void {
    const label = session.title === session.agentName ? session.agentName : `${session.agentName}: ${session.title}`;
    const image = h('img', { class: 'browser-preview__image', alt: session.kind === 'app' ? m.shell_app_preview_image({ title: label }) : m.shell_browser_preview_image({ title: label }), hidden: true });
    const heading = this.el.querySelector('.browser-preview__title');
    if (heading) heading.textContent = titleOf(session);
    const fallback = h('span', { class: 'browser-preview__fallback' }, icon('bx-window-alt'), h('span', {}, m.shell_browser_preview_loading()));
    const error = h('p', { class: 'browser-preview__error', role: 'alert', hidden: true });
    const expand = h('button', { type: 'button', class: 'browser-preview__expand', 'aria-label': m.shell_browser_preview_expand({ title: label }), 'data-focus': 'expand' },
      h('span', { class: 'browser-preview__viewport' }, image, fallback), h('span', { class: 'browser-preview__zoom', 'aria-hidden': 'true' }, icon('bx-fullscreen')));
    expand.addEventListener('click', () => this.openFull());
    const open = h('button', { type: 'button', class: 'browser-preview__open', 'aria-label': m.shell_browser_preview_open({ title: label }), 'data-focus': 'open' },
      h('span', { class: 'browser-preview__caption' }, h('span', { title: session.title }, session.title), icon('bx-link-external')));
    this.fullTitle.textContent = `${titleOf(session)} · ${label}`; // i18n-ignore: separator
    open.addEventListener('click', async () => {
      open.disabled = true;
      error.hidden = true;
      try { await this.client.showBrowserSession(session.id); }
      catch (err) {
        error.textContent = err instanceof Error ? err.message : m.shell_browser_preview_open_failed();
        error.hidden = false;
      } finally { open.disabled = false; }
    });
    const panel = h('div', { class: 'browser-preview__panel' }, expand, open, error);
    const previous = this.el.querySelector('.browser-preview__panel');
    if (previous) previous.replaceWith(panel);
    else this.el.append(panel);
  }

  private async loadImage(): Promise<void> {
    if (this.disposed || this.capture || this.collapsed || this.el.hidden || document.hidden || !this.selected) return;
    const image = this.el.querySelector<HTMLImageElement>('.browser-preview__image')!;
    const fallback = this.el.querySelector<HTMLElement>('.browser-preview__fallback')!;
    const request = this.capture = new AbortController();
    const failed = () => {
      image.hidden = true;
      image.removeAttribute('src');
      fallback.hidden = false;
      fallback.lastElementChild!.textContent = m.shell_browser_preview_unavailable();
    };
    try {
      const result = await this.client.browserSessionPreview(this.selected, AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]));
      if (request.signal.aborted || this.disposed) return;
      if (!result.image) {
        if (result.loading) {
          image.hidden = true;
          image.removeAttribute('src');
          fallback.hidden = false;
          fallback.lastElementChild!.textContent = result.starting ? m.shell_browser_preview_starting() : m.shell_browser_preview_loading();
          return;
        }
        failed();
        return;
      }
      image.onerror = failed;
      image.src = `data:image/png;base64,${result.image}`;
      image.hidden = false;
      if (!this.full.hidden) { this.fullImage.src = image.src; this.fullImage.alt = image.alt; }
      fallback.hidden = true;
    } catch {
      if (!request.signal.aborted && !this.disposed) failed();
    } finally {
      if (this.capture === request) this.capture = null;
    }
  }
}
