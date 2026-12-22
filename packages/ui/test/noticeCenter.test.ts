import { afterEach, describe, expect, it, vi } from 'vitest';
import { m } from '@orqestria/i18n';
import type { InboxNotice, InboxPage, Notice } from '../src/client/api';
import { answerKnownLimit } from '../src/client/notices';
import { relativeTime } from '../app/dashboard';
import { NoticeCenter } from '../app/noticeCenter';
import { noticeTarget, noticeText } from '../app/noticeToast';

const subject = { kind: 'run' as const, projectId: 'p1', runId: 'r1', workItemId: 'w1', title: 'Add health check' };
const MINUTES_AGO = new Date(Date.now() - 5 * 60_000).toISOString();
const resumed = (agent = 'Leo'): Notice => ({ type: 'resumed', agent, subject });
const security: Notice = { type: 'security', advisoryId: 'CVE-1', packageName: 'pkg', subject: { kind: 'security', projectId: 'p1', findingId: 'f1', title: 'Portal' } };
const item = (id: number, readAt: string | null = null, notice: Notice = resumed()): InboxNotice => ({ id, projectId: 'p1', notice, createdAt: MINUTES_AGO, readAt });
const page = (notices: InboxNotice[], unread: number, next: number | null = null): InboxPage => ({ notices, unread, next });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function fakeClient(pages: (input: { before?: number; limit?: number }) => InboxPage) {
  return {
    answerKnownLimit: vi.fn(async (_projectId: string, _limitId: string, _answer: 'fixed' | 'keep') => ({ answered: true })),
    notices: vi.fn(async (input: { before?: number; limit?: number } = {}) => pages(input)),
    readNotice: vi.fn(async (_id: number) => ({ read: true, unread: 1 })),
    readAllNotices: vi.fn(async (_through?: number) => ({ marked: 2, unread: 0 })),
    agents: vi.fn(async () => [{ id: 'a1', name: 'Leo', avatarUrl: '/leo.png', provider: 'codex' }]),
  };
}

function mount(pages: (input: { before?: number; limit?: number }) => InboxPage, projectName?: (projectId: string) => string | null) {
  const client = fakeClient(pages);
  const open = vi.fn();
  const center = new NoticeCenter({ client, answerLimit: client.answerKnownLimit, open, ...(projectName ? { projectName } : {}) });
  document.body.appendChild(center.bell);
  const button = center.bell.querySelector<HTMLButtonElement>('.notice-bell__button')!;
  const badge = center.bell.querySelector<HTMLElement>('.notice-bell__badge')!;
  const menu = center.bell.querySelector<HTMLElement>('.notice-menu')!;
  const rows = () => [...center.bell.querySelectorAll<HTMLElement>('.notice-menu .notice-row')];
  return { client, open, center, button, badge, menu, rows };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('the notification bell', () => {
  it('shows how many notices are unread, and no badge when none is', async () => {
    let unread = 2;
    const { center, button, badge } = mount(() => page([item(3), item(2), item(1, MINUTES_AGO)], unread));
    await center.refresh();
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe('2');
    expect(button.getAttribute('aria-label')).toBe(m.shell_notices_bell_unread({ count: '2' }));

    unread = 120;
    await center.refresh();
    expect(badge.textContent).toBe('99+');

    unread = 0;
    await center.refresh();
    expect(badge.hidden).toBe(true);
    expect(button.getAttribute('aria-label')).toBe(m.shell_notices_title());
  });

  it('drops down the latest notices with the portrait, the text, the time and the link; unread ones stand out', async () => {
    const { client, button, menu, rows } = mount(() => page([item(3), item(2, null, security), item(1, MINUTES_AGO)], 2));
    expect(menu.hidden).toBe(true);
    button.click();
    await flush();
    expect(client.notices).toHaveBeenCalledWith({ limit: 10 });
    expect(menu.hidden).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    const [first, second, third] = rows();
    expect(rows()).toHaveLength(3);
    expect(first!.querySelector('img')!.getAttribute('src')).toBe('/leo.png');
    expect(first!.querySelector('.notice-row__text')!.textContent).toBe(noticeText(resumed()));
    expect(first!.querySelector('time')!.textContent).toBe(relativeTime(MINUTES_AGO));
    expect(first!.querySelector('.notice-row__action')!.textContent).toBe(m.shell_notice_open_task());
    expect(second!.querySelector('.notice-row__icon .bx-bell')).not.toBeNull();
    expect(second!.querySelector('.notice-row__action')!.textContent).toBe(m.shell_notice_open());
    expect(first!.classList.contains('notice-row--unread')).toBe(true);
    expect(third!.classList.contains('notice-row--unread')).toBe(false);
  });

  it('names the project when the person has more than one', async () => {
    const { button, rows } = mount(() => page([item(1)], 1), () => 'Portal');
    button.click();
    await flush();
    expect(rows()[0]!.querySelector('.notice-row__meta')!.textContent).toContain('Portal');
  });

  it('marks a clicked notice read, opens it and closes the list', async () => {
    const { client, open, button, badge, menu, rows } = mount(() => page([item(3), item(1, MINUTES_AGO)], 2));
    button.click();
    await flush();
    rows()[0]!.click();
    await flush();
    expect(client.readNotice).toHaveBeenCalledWith(3);
    expect(open).toHaveBeenCalledWith(item(3));
    expect(menu.hidden).toBe(true);
    expect(badge.textContent).toBe('1');

    // A notice read before opens without asking the runtime again.
    button.click();
    await flush();
    rows()[1]!.click();
    await flush();
    expect(client.readNotice).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenLastCalledWith(item(1, MINUTES_AGO));
  });

  it('marks every notice read up to the newest it shows', async () => {
    const { client, button, badge, rows, center } = mount(() => page([item(3), item(2)], 2));
    button.click();
    await flush();
    center.bell.querySelector<HTMLButtonElement>('.notice-menu__read-all')!.click();
    await flush();
    expect(client.readAllNotices).toHaveBeenCalledWith(3);
    expect(rows().some((row) => row.classList.contains('notice-row--unread'))).toBe(false);
    expect(badge.hidden).toBe(true);
  });

  it('takes a posted notice live: on top of the list and in the badge', async () => {
    const { center, button, badge, rows } = mount(() => page([item(2)], 1));
    button.click();
    await flush();
    center.posted(item(4, null, resumed('Ada')));
    expect(badge.textContent).toBe('2');
    expect(rows()).toHaveLength(2);
    expect(rows()[0]!.querySelector('.notice-row__text')!.textContent).toBe(noticeText(resumed('Ada')));
  });

  it('closes on Escape and gives the focus back to the bell', async () => {
    const { button, menu } = mount(() => page([item(1)], 1));
    button.click();
    await flush();
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(menu.hidden).toBe(true);
    expect(document.activeElement).toBe(button);
  });

  it('links to the page that collects every notice', async () => {
    const { button, center } = mount(() => page([], 0));
    button.click();
    await flush();
    expect(center.bell.querySelector<HTMLAnchorElement>('.notice-menu__all')!.getAttribute('href')).toBe('#/notifications');
    expect(center.bell.querySelector('.notice-menu__empty')!.textContent).toBe(m.shell_notices_empty());
  });
});

describe('the notifications page', () => {
  it('lists every notice and loads the older ones on request', async () => {
    const { client, center } = mount((input) => input.before ? page([item(3, MINUTES_AGO)], 2) : page([item(5), item(4)], 2, 4));
    const root = document.createElement('div');
    document.body.appendChild(root);
    await center.showPage(root);
    expect(client.notices).toHaveBeenCalledWith({ limit: 30 });
    expect(root.querySelectorAll('.notice-row')).toHaveLength(2);
    const more = root.querySelector<HTMLButtonElement>('.notice-page__more')!;
    more.click();
    await flush();
    expect(client.notices).toHaveBeenLastCalledWith({ limit: 30, before: 4 });
    expect(root.querySelectorAll('.notice-row')).toHaveLength(3);
    expect(root.querySelector('.notice-page__more')).toBeNull();
  });

  it('marks a row read in the page and in the bell alike', async () => {
    const { center, badge } = mount(() => page([item(5), item(4)], 2));
    await center.refresh();
    const root = document.createElement('div');
    document.body.appendChild(root);
    await center.showPage(root);
    root.querySelector<HTMLElement>('.notice-row')!.click();
    await flush();
    expect(root.querySelector('.notice-row')!.classList.contains('notice-row--unread')).toBe(false);
    expect(badge.textContent).toBe('1');
  });

  it('says when the notices cannot be loaded and offers nothing to mark', async () => {
    const { center } = mount(() => { throw new Error('offline'); });
    const root = document.createElement('div');
    document.body.appendChild(root);
    await center.showPage(root);
    expect(root.querySelector('.cai-error')?.textContent).toBe(m.shell_notices_failed());
    expect(root.querySelector<HTMLElement>('.notice-page__read-all')!.hidden).toBe(true);
  });
});

describe('a known limit in the notification center', () => {
  const VAULT = 'The customer’s document vault cannot be opened with the account this project has.';
  const limit = (): Notice => ({ type: 'known_limit', text: VAULT, subject: { kind: 'limit', projectId: 'p1', limitId: 'K4', documentId: 'doc 1', title: 'Portal' } });
  const answers = (row: HTMLElement) => [...row.parentElement!.querySelectorAll<HTMLButtonElement>('.notice-row__answer')];

  it('says the limit in words and opens the document that lists it', () => {
    expect(noticeText(limit())).toBe(m.srv_core_notice_limit_access_body({ project: 'Portal', text: VAULT }));
    expect(noticeTarget(limit())).toEqual({ kind: 'hash', hash: '#/knowledge/doc/doc%201' });
  });

  it('sends the answer to the known-limits route of the project', async () => {
    const request = vi.fn(async () => ({ answered: true }));
    await answerKnownLimit({ request } as never, 'p 1', 'K4', 'fixed');
    expect(request).toHaveBeenCalledWith('POST', '/api/projects/p%201/known-limits/K4/answer', { answer: 'fixed' });
  });

  it('offers the two answers while unread, sends the chosen one and marks the notice read without opening it', async () => {
    const { client, open, button, rows } = mount(() => page([item(7, null, limit())], 1));
    button.click();
    await flush();
    const [fixed, keep] = answers(rows()[0]!);
    expect(fixed!.textContent).toBe(m.shell_notice_limit_fixed());
    expect(keep!.textContent).toBe(m.shell_notice_limit_keep());
    keep!.click();
    await flush();
    expect(client.answerKnownLimit).toHaveBeenCalledWith('p1', 'K4', 'keep');
    expect(client.readNotice).toHaveBeenCalledWith(7);
    expect(open).not.toHaveBeenCalled();
    expect(answers(rows()[0]!)).toEqual([]);
  });

  it('offers no answers on a read limit, or on any other notice', async () => {
    const { button, rows } = mount(() => page([item(7, MINUTES_AGO, limit()), item(6)], 1));
    button.click();
    await flush();
    expect(rows()).toHaveLength(2);
    expect(rows().flatMap(answers)).toEqual([]);
  });

  it('keeps the answers and says so when the answer could not be saved', async () => {
    const { client, button, rows } = mount(() => page([item(7, null, limit())], 1));
    client.answerKnownLimit.mockRejectedValueOnce(new Error('offline'));
    button.click();
    await flush();
    answers(rows()[0]!)[0]!.click();
    await flush();
    expect(client.readNotice).not.toHaveBeenCalled();
    expect(answers(rows()[0]!).map((b) => b.disabled)).toEqual([false, false]);
    const failed = rows()[0]!.parentElement!.querySelector<HTMLElement>('.notice-row__answers-error')!;
    expect(failed.hidden).toBe(false);
    expect(failed.textContent).toBe(m.shell_notice_limit_failed());
  });
});
