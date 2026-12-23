import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { m } from '@orqestria/i18n';
import { BrowserPreview } from '../app/browserPreview';
import type { BrowserActivity } from '../src/client/api';

const browserPreviewCss = readFileSync(join(import.meta.dirname, '..', 'src', 'browserPreview.css'), 'utf8');

const first: BrowserActivity = { id: 'research', kind: 'browser', projectId: 'p1', agentId: 'ada', agentName: 'Ada', avatarUrl: '/avatars/ada.png', title: 'Compare sources', owner: { type: 'work_item', workItemId: 'task1' } };
const second: BrowserActivity = { id: 'security', kind: 'browser', projectId: 'p2', agentId: 'kai', agentName: 'Kai', avatarUrl: '/avatars/kai.png', title: 'Check access controls', owner: { type: 'chat_reply', conversationId: 'chat2', messageId: 'message2' } };
const previews: BrowserPreview[] = [];
function setup(rows = [first]) {
  const client = {
    browserSessions: vi.fn(async () => rows),
    browserSessionPreview: vi.fn(async (id: string) => ({ image: btoa(id) })),
    showBrowserSession: vi.fn(async (_id: string) => ({})),
  };
  const onOpen = vi.fn(async (_session: BrowserActivity) => {});
  const preview = new BrowserPreview({ client, onOpen });
  document.body.append(preview.el);
  previews.push(preview);
  return { preview, client, onOpen };
}
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
afterEach(() => {
  previews.splice(0).forEach(p => p.dispose());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('appears only for real sessions, previews one and opens that existing browser', async () => {
  const { preview, client } = setup([]);
  await preview.refresh();
  expect(preview.el.hidden).toBe(true);
  client.browserSessions.mockResolvedValue([first]);
  await preview.refresh();
  await settle();
  expect(preview.el.hidden).toBe(false);
  expect(preview.el.querySelector('[role="tablist"]')).toBeNull();
  expect(preview.el.textContent).toContain(first.title);
  expect(preview.el.querySelector('.browser-preview__image')?.getAttribute('src')).toBe(`data:image/png;base64,${btoa(first.id)}`);
  button('.browser-preview__open').click();
  await settle();
  expect(client.showBrowserSession).toHaveBeenCalledWith(first.id);
});

it('shows overlapping portraits and task/chat details on hover or focus, then opens their exact owner', async () => {
  vi.useFakeTimers();
  const { preview, client, onOpen } = setup([first, second]);
  await preview.refresh();
  await settle();
  const people = [...preview.el.querySelectorAll<HTMLButtonElement>('.browser-preview__agent')];
  expect(people).toHaveLength(2);
  expect(preview.el.querySelector('[role="tablist"]')).toBeNull();
  expect(preview.el.querySelector('.avatar-stack')).not.toBeNull();
  expect(people[0]!.querySelector('img')?.getAttribute('src')).toBe(first.avatarUrl);
  expect(people[1]!.querySelector('img')?.getAttribute('src')).toBe(second.avatarUrl);
  expect(people[0]!.textContent).not.toContain(first.agentName);
  people[0]!.dispatchEvent(new MouseEvent('mouseenter'));
  await vi.advanceTimersByTimeAsync(400);
  expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(first.agentName);
  expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('Task: Compare sources');
  people[0]!.click();
  await settle();
  expect(onOpen).toHaveBeenLastCalledWith(first);
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
  people[1]!.focus();
  await settle();
  expect(document.activeElement).toBe(people[1]);
  expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('Chat: Check access controls');
  expect(preview.el.querySelector('.browser-preview__image')?.getAttribute('src')).toBe(`data:image/png;base64,${btoa(second.id)}`);
  people[1]!.click();
  await settle();
  expect(onOpen).toHaveBeenLastCalledWith(second);
  expect(client.showBrowserSession).not.toHaveBeenCalled();
  button('.browser-preview__open').click();
  await settle();
  expect(client.showBrowserSession).toHaveBeenCalledWith(second.id);
  client.browserSessions.mockResolvedValue([first]);
  await preview.refresh();
  await settle();
  expect(preview.el.querySelectorAll('.browser-preview__agent')).toHaveLength(1);
  expect(preview.el.textContent).toContain(first.title);
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
});

it('cleans up its tooltip on dismissal and reports a failed task/chat navigation', async () => {
  const { preview, onOpen } = setup();
  await preview.refresh();
  button('.browser-preview__agent').focus();
  await settle();
  expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
  onOpen.mockRejectedValueOnce(new Error('Task could not be opened.'));
  button('.browser-preview__agent').click();
  await settle();
  expect(preview.el.querySelector('[role="alert"]')?.textContent).toBe('Task could not be opened.');
  button('.browser-preview__agent').blur();
  button('.browser-preview__agent').focus();
  await settle();
  button('.browser-preview__dismiss').click();
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
});

it('hides the card without stopping work, stays small during refreshes and can reopen', async () => {
  const { preview, client } = setup();
  await preview.refresh();
  await settle();
  button('.browser-preview__dismiss').click();
  expect(preview.el.querySelector('.browser-preview__open')).toBeNull();
  const captures = client.browserSessionPreview.mock.calls.length;
  client.browserSessions.mockResolvedValue([first, second]);
  await preview.refresh();
  expect(preview.el.querySelector('.browser-preview__restore')).not.toBeNull();
  expect(client.browserSessionPreview).toHaveBeenCalledTimes(captures);
  expect(client.showBrowserSession).not.toHaveBeenCalled();
  button('.browser-preview__restore').click();
  await settle();
  expect(preview.el.querySelector('.browser-preview__open')).not.toBeNull();
  client.browserSessions.mockResolvedValue([]);
  await preview.refresh();
  expect(preview.el.hidden).toBe(true);
  client.browserSessions.mockResolvedValue([second]);
  await preview.refresh();
  expect(preview.el.querySelector('.browser-preview__open')).not.toBeNull();
});

it('never displays a late image from the previous session', async () => {
  const { preview, client } = setup([first, second]);
  let finish!: (value: { image: string }) => void;
  client.browserSessionPreview.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await preview.refresh();
  preview.el.querySelectorAll<HTMLButtonElement>('.browser-preview__agent')[1]!.dispatchEvent(new MouseEvent('mouseenter'));
  await settle();
  finish({ image: btoa('old') });
  await settle();
  expect(preview.el.querySelector('.browser-preview__image')?.getAttribute('src')).toBe(`data:image/png;base64,${btoa(second.id)}`);
});

it('keeps an honest fallback when capture fails and exposes an opening failure', async () => {
  const { preview, client } = setup();
  client.browserSessionPreview.mockRejectedValue(new Error('capture unavailable'));
  client.showBrowserSession.mockRejectedValue(new Error('The browser is closed.'));
  await preview.refresh();
  await settle();
  expect(preview.el.querySelector<HTMLImageElement>('.browser-preview__image')?.hidden).toBe(true);
  expect(preview.el.textContent).toContain('Preview unavailable');
  button('.browser-preview__open').click();
  await settle();
  expect(preview.el.querySelector('[role="alert"]')?.textContent).toBe('The browser is closed.');
});

it('does not keep a stale active indicator when the session list fails', async () => {
  const { preview, client } = setup();
  await preview.refresh();
  client.browserSessions.mockRejectedValueOnce(new Error('offline'));
  await preview.refresh();
  expect(preview.el.hidden).toBe(true);
  await preview.refresh();
  expect(preview.el.hidden).toBe(false);
});

it('polls while visible, avoids overlapping requests and stops after disposal', async () => {
  vi.useFakeTimers();
  const { preview, client } = setup();
  let finish!: (value: typeof first[]) => void;
  client.browserSessions.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  preview.start();
  await vi.advanceTimersByTimeAsync(12_000);
  expect(client.browserSessions).toHaveBeenCalledTimes(1);
  finish([first]);
  await settle();
  await vi.advanceTimersByTimeAsync(4_000);
  expect(client.browserSessions).toHaveBeenCalledTimes(2);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  await vi.advanceTimersByTimeAsync(8_000);
  expect(client.browserSessions).toHaveBeenCalledTimes(2);
  hidden.mockReturnValue(false);
  preview.dispose();
  await vi.advanceTimersByTimeAsync(8_000);
  window.dispatchEvent(new Event('focus'));
  expect(client.browserSessions).toHaveBeenCalledTimes(2);
});

it('keeps loading state while the browser tab is still opening and queues an immediate refresh on notify', async () => {
  const { preview, client } = setup([first]);
  client.browserSessionPreview.mockResolvedValueOnce({ image: '', loading: true } as any);
  let finishList!: (rows: BrowserActivity[]) => void;
  client.browserSessions.mockImplementationOnce(() => new Promise(resolve => { finishList = resolve; }));
  const initial = preview.refresh();
  preview.notify();
  finishList([first]);
  await initial;
  await settle();
  expect(client.browserSessions).toHaveBeenCalledTimes(2);
  expect(preview.el.hidden).toBe(false);
  expect(preview.el.textContent).toContain('Loading preview…');
  expect(preview.el.querySelector('.browser-preview__image')?.getAttribute('src')).toBe(`data:image/png;base64,${btoa(first.id)}`);
});

it('says the app is starting while there is no page to picture yet', async () => {
  const { preview, client } = setup([first]);
  client.browserSessionPreview.mockResolvedValueOnce({ image: '', loading: true, starting: true } as any);
  await preview.refresh();
  await settle();
  const fallback = preview.el.querySelector<HTMLElement>('.browser-preview__fallback')!;
  expect(fallback.hidden).toBe(false);
  expect(fallback.textContent).toContain(m.shell_browser_preview_starting());
  await preview.refresh();
  await settle();
  expect(fallback.hidden).toBe(true);
});

it('frames the floating browser preview in discreet blurred liquid glass', () => {
  expect(browserPreviewCss).toMatch(/\.browser-preview \{[^}]*background: rgb\(255 255 255 \/ 62%\)/);
  expect(browserPreviewCss).toMatch(/\.browser-preview \{[^}]*backdrop-filter: saturate\(180%\) blur\(18px\)/);
  expect(browserPreviewCss).toMatch(/\.browser-preview \{[^}]*box-shadow: inset 0 1px 0 rgb\(255 255 255 \/ 85%\)/);
});

it('names an app the agent opened as an app, and its Open raises that app', async () => {
  const app: BrowserActivity = { ...first, id: 'app:research', kind: 'app' };
  const { preview, client } = setup([app]);
  await preview.refresh();
  await settle();
  expect(preview.el.querySelector('.browser-preview__title')?.textContent).toBe(m.shell_app_preview_title());
  expect(preview.el.querySelector('.browser-preview__image')?.getAttribute('alt')).toContain(m.shell_app_preview_image({ title: '' }).trim());
  button('.browser-preview__open').click();
  await settle();
  expect(client.showBrowserSession).toHaveBeenCalledWith('app:research');
});

it('opens the picture in the full window, keeps it fresh, and closes with Escape; only Open raises the computer window', async () => {
  const { preview, client } = setup();
  await preview.refresh();
  await settle();
  button('.browser-preview__expand').click();
  const full = document.querySelector<HTMLElement>('.browser-preview-full')!;
  expect(full.hidden).toBe(false);
  expect(full.getAttribute('role')).toBe('dialog');
  expect(full.querySelector('img')?.getAttribute('src')).toBe(`data:image/png;base64,${btoa(first.id)}`);
  expect(client.showBrowserSession).not.toHaveBeenCalled();
  client.browserSessionPreview.mockResolvedValue({ image: btoa('newer') });
  await preview.refresh();
  await settle();
  expect(full.querySelector('img')?.getAttribute('src')).toBe(`data:image/png;base64,${btoa('newer')}`);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(full.hidden).toBe(true);
  button('.browser-preview__expand').click();
  client.browserSessions.mockResolvedValue([]);
  await preview.refresh();
  expect(full.hidden).toBe(true);
});
