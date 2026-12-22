/**
 * The notification center: a bell at the right end of the topbar with the number of unread notices,
 * a list of the latest ones that drops down from it, and the page that collects all of them
 * (#/notifications). The toast (noticeToast.ts) is the instant signal; this is the history. Every
 * project's notices are here (the topbar stands above every project); the runtime keeps them and
 * their read state (packages/server/src/noticeInbox.ts).
 */
import { getLocale, m } from '@orqestria/i18n';
import type { InboxNotice, OrqestriaClient, ServerAgentRef } from '../src/client/api';
import { h, icon } from '../src/dom';
import { renderAvatar } from '../src/render/card';
import { timeAgo } from './dashboard';
import { noticeActionLabel, noticeTarget, noticeText } from './noticeToast';

/** Notices in the dropdown, and a page of the collector page. */
const LATEST = 10;
const PAGE = 30;
/** Above this the badge says "99+". */
const MAX_BADGE = 99;

export interface NoticeCenterOptions {
  client: Pick<OrqestriaClient, 'notices' | 'readNotice' | 'readAllNotices' | 'agents'>;
  /** Sends the person's answer to a known limit (src/client/notices.ts). */
  answerLimit: (projectId: string, limitId: string, answer: 'fixed' | 'keep') => Promise<{ answered: boolean }>;
  /** Opens what the notice is about: its task, chat or page, in its own project. */
  open: (item: InboxNotice) => void;
  /** The project's name when it is worth showing (the person has several), else null. */
  projectName?: (projectId: string) => string | null;
}

interface PageState {
  list: HTMLElement;
  readAll: HTMLButtonElement;
  items: InboxNotice[];
  next: number | null;
}

export class NoticeCenter {
  /** The bell and its dropdown, for the topbar. */
  readonly bell: HTMLElement;
  private readonly d: NoticeCenterOptions;
  private readonly button: HTMLButtonElement;
  private readonly badge: HTMLElement;
  private readonly menu: HTMLElement;
  private readonly list: HTMLElement;
  private readonly readAllButton: HTMLButtonElement;
  private latest: InboxNotice[] = [];
  private unread = 0;
  private failed = false;
  private roster: ServerAgentRef[] = [];
  /** Answers to older requests are dropped: a posted notice or a newer refresh came after them. */
  private requests = 0;
  private page: PageState | null = null;
  private readonly onOutsideClick = (event: Event): void => {
    if (!event.composedPath().includes(this.bell)) this.close(false);
  };

  constructor(options: NoticeCenterOptions) {
    this.d = options;
    this.badge = h('span', { class: 'notice-bell__badge', 'aria-hidden': 'true', hidden: true });
    this.button = h('button', { type: 'button', class: 'notice-bell__button', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', title: m.shell_notices_title() }, icon('bx-bell'), this.badge);
    this.list = h('div', { class: 'notice-menu__list' });
    this.readAllButton = h('button', { type: 'button', class: 'notice-menu__read-all' }, icon('bx-check-double'), m.shell_notices_read_all());
    const all = h('a', { class: 'notice-menu__all', href: '#/notifications' }, m.shell_notices_show_all(), icon('bx-right-arrow-alt'));
    this.menu = h('div', { class: 'notice-menu', role: 'dialog', 'aria-label': m.shell_notices_title(), hidden: true },
      h('div', { class: 'notice-menu__head' }, h('h2', {}, m.shell_notices_title())),
      this.list,
      h('div', { class: 'notice-menu__foot' }, this.readAllButton, all));
    this.bell = h('div', { class: 'notice-bell' }, this.button, this.menu);

    this.button.addEventListener('click', () => (this.menu.hidden ? void this.openMenu() : this.close(false)));
    this.readAllButton.addEventListener('click', () => void this.readAll());
    all.addEventListener('click', () => this.close(false));
    this.bell.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || this.menu.hidden) return;
      event.preventDefault();
      this.close(true);
    });
    this.render();
  }

  /** Asks the runtime for the latest notices and the unread count (on start, every minute, on focus). Never rejects. */
  async refresh(): Promise<void> {
    const request = ++this.requests;
    try {
      const page = await this.d.client.notices({ limit: LATEST });
      if (request !== this.requests) return;
      this.latest = page.notices;
      this.unread = page.unread;
      this.failed = false;
    } catch {
      if (request !== this.requests) return;
      // The last answer stays; with none, the dropdown says so.
      this.failed = this.latest.length === 0;
    }
    this.render();
  }

  /** A notice the project's event stream just brought: on top of the list, in the badge and on the page. */
  posted(item: InboxNotice): void {
    if (this.latest.some((n) => n.id === item.id)) return;
    this.requests++;
    this.latest = [item, ...this.latest].slice(0, LATEST);
    if (item.readAt === null) this.unread++;
    if (this.page && !this.page.items.some((n) => n.id === item.id)) this.page.items = [item, ...this.page.items];
    this.render();
  }

  /** Marks a notice read (a click on its row or its toast); the runtime's answer sets the count. Never rejects. */
  async read(id: number): Promise<void> {
    const known = [...this.latest, ...(this.page?.items ?? [])].find((n) => n.id === id);
    if (known?.readAt === null) this.unread = Math.max(this.unread - 1, 0);
    this.markLocally((n) => n.id === id);
    this.render();
    try {
      this.unread = (await this.d.client.readNotice(id)).unread;
      this.render();
    } catch {
      void this.refresh();
    }
  }

  /** Shows the collector page in `root`: every notice, newest first, older ones on request. */
  async showPage(root: HTMLElement): Promise<void> {
    const readAll = h('button', { type: 'button', class: 'cai-button notice-page__read-all', hidden: true }, icon('bx-check-double'), m.shell_notices_read_all());
    readAll.addEventListener('click', () => void this.readAll());
    const state: PageState = { list: h('div', { class: 'notice-page__list' }), readAll, items: [], next: null };
    this.page = state;
    root.replaceChildren(h('div', { class: 'notice-page' }, h('div', { class: 'notice-page__bar' }, readAll), state.list));
    try {
      const [page] = await Promise.all([this.d.client.notices({ limit: PAGE }), this.loadRoster()]);
      if (this.page !== state) return;
      state.items = page.notices;
      state.next = page.next;
      this.unread = page.unread;
      this.render();
    } catch {
      if (this.page === state) state.list.replaceChildren(h('p', { class: 'cai-error' }, m.shell_notices_failed()));
    }
  }

  hidePage(): void {
    this.page = null;
  }

  private async openMenu(): Promise<void> {
    this.menu.hidden = false;
    this.button.setAttribute('aria-expanded', 'true');
    document.addEventListener('click', this.onOutsideClick, true);
    this.render();
    await Promise.all([this.refresh(), this.loadRoster()]);
    this.render();
  }

  private close(focusBell: boolean): void {
    this.menu.hidden = true;
    this.button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', this.onOutsideClick, true);
    if (focusBell) this.button.focus();
  }

  /** The AI team, for the portraits. Never rejects: without it a notice shows its agent's initial. */
  private async loadRoster(): Promise<void> {
    this.roster = await this.d.client.agents().catch(() => this.roster);
  }

  private async readAll(): Promise<void> {
    const ids = [...this.latest, ...(this.page?.items ?? [])].map((n) => n.id);
    const through = ids.length ? Math.max(...ids) : undefined;
    this.unread = 0;
    this.markLocally(() => true);
    this.render();
    try {
      this.unread = (await this.d.client.readAllNotices(through)).unread;
      this.render();
    } catch {
      void this.refresh();
    }
  }

  private choose(item: InboxNotice): void {
    this.close(false);
    if (item.readAt === null) void this.read(item.id);
    this.d.open(item);
  }

  /** Marks the matching notices read here; the objects are replaced, never changed. */
  private markLocally(which: (n: InboxNotice) => boolean): void {
    const readAt = new Date().toISOString();
    const mark = (items: InboxNotice[]) => items.map((n) => (n.readAt === null && which(n) ? { ...n, readAt } : n));
    this.latest = mark(this.latest);
    if (this.page) this.page.items = mark(this.page.items);
  }

  private render(): void {
    const count = this.unread > MAX_BADGE ? `${this.format(MAX_BADGE)}+` : this.format(this.unread); // i18n-ignore: a number and a plus sign
    this.badge.textContent = count;
    this.badge.hidden = this.unread === 0;
    this.button.setAttribute('aria-label', this.unread ? m.shell_notices_bell_unread({ count }) : m.shell_notices_title());
    this.readAllButton.hidden = this.unread === 0;
    if (!this.menu.hidden) {
      this.list.replaceChildren(...(this.latest.length ? this.latest.map((n) => this.row(n))
        : [h('p', { class: 'notice-menu__empty' }, this.failed ? m.shell_notices_failed() : m.shell_notices_empty())]));
    }
    if (this.page) this.renderPage(this.page);
  }

  private renderPage(state: PageState): void {
    state.readAll.hidden = this.unread === 0;
    const rows = state.items.length ? state.items.map((n) => this.row(n)) : [h('p', { class: 'notice-page__empty' }, m.shell_notices_empty())];
    if (state.next !== null) {
      const more = h('button', { type: 'button', class: 'cai-button notice-page__more' }, m.shell_notices_load_more());
      more.addEventListener('click', () => void this.loadMore(state, more));
      rows.push(more);
    }
    state.list.replaceChildren(...rows);
  }

  private async loadMore(state: PageState, button: HTMLButtonElement): Promise<void> {
    if (state.next === null) return;
    button.disabled = true;
    try {
      const page = await this.d.client.notices({ limit: PAGE, before: state.next });
      if (this.page !== state) return;
      const known = new Set(state.items.map((n) => n.id));
      state.items = [...state.items, ...page.notices.filter((n) => !known.has(n.id))];
      state.next = page.next;
      this.unread = page.unread;
      this.render();
    } catch {
      button.disabled = false;
    }
  }

  /** One notice: its agent's portrait (or a bell), what happened, when, where, and the link. */
  private row(item: InboxNotice): HTMLElement {
    const { notice } = item;
    const name = 'agent' in notice ? notice.agent : null;
    const agent = name ? this.roster.find((a) => a.name.toLowerCase() === name.toLowerCase()) ?? { id: name, name, avatarUrl: null } : null;
    const face = agent ? renderAvatar(agent, agent.name, 'notice-row__avatar') : h('span', { class: 'notice-row__icon' }, icon('bx-bell'));
    const target = noticeTarget(notice);
    // A notice of no project (an agent CLI's) names none.
    const project = item.projectId === null ? null : this.d.projectName?.(item.projectId) ?? null;
    const unread = item.readAt === null;
    const meta = h('span', { class: 'notice-row__meta' },
      timeAgo(item.createdAt),
      project ? h('span', { class: 'notice-row__project' }, project) : null,
      target ? h('span', { class: 'notice-row__action' }, noticeActionLabel(target)) : null);
    const row = h('button', { type: 'button', class: `notice-row${unread ? ' notice-row--unread' : ''}` },
      face,
      h('span', { class: 'notice-row__words' }, h('span', { class: 'notice-row__text' }, noticeText(notice)), meta),
      unread ? h('span', { class: 'notice-row__dot' }, h('span', { class: 'visually-hidden' }, m.shell_notices_unread())) : null);
    row.addEventListener('click', () => this.choose(item));
    if (notice.type !== 'known_limit' || !unread) return row;
    // The person's two answers to a limit of the project's environment, offered until the notice is read.
    const failed = h('p', { class: 'cai-error notice-row__answers-error', role: 'alert', hidden: true }, m.shell_notice_limit_failed());
    const buttons: HTMLButtonElement[] = [];
    const offer = (answer: 'fixed' | 'keep', label: string): HTMLButtonElement => {
      const button = h('button', { type: 'button', class: 'cai-button cai-button--small notice-row__answer' }, label);
      button.addEventListener('click', () => void this.answerLimit(item.id, notice.subject, answer, buttons, failed));
      return button;
    };
    buttons.push(offer('fixed', m.shell_notice_limit_fixed()), offer('keep', m.shell_notice_limit_keep()));
    return h('div', { class: 'notice-item' }, row, h('div', { class: 'notice-row__answers' }, ...buttons), failed);
  }

  /** Sends the person's answer to a known limit; the notice is read once it is saved, and the answers stay when it is not. */
  private async answerLimit(id: number, subject: { projectId: string; limitId: string }, answer: 'fixed' | 'keep', buttons: HTMLButtonElement[], failed: HTMLElement): Promise<void> {
    for (const button of buttons) button.disabled = true;
    failed.hidden = true;
    try {
      await this.d.answerLimit(subject.projectId, subject.limitId, answer);
    } catch {
      for (const button of buttons) button.disabled = false;
      failed.hidden = false;
      return;
    }
    await this.read(id);
  }

  private format(n: number): string {
    return new Intl.NumberFormat(getLocale()).format(n);
  }
}
