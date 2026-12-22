// @vitest-environment happy-dom
/**
 * A folder macOS keeps from Orqestria: whatever asked gets its error as before, and the page explains
 * the fix once, with a button that opens Privacy & Security › Files and Folders.
 */
import { m } from '@orqestria/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { showFolderAccess } from '../app/folderAccess';
import { ApiError, OrqestriaClient } from '../src/client/api';

const original = globalThis.fetch;
let urls: string[];
let answer: { status: number; body: unknown };

beforeEach(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
  urls = [];
  answer = { status: 200, body: {} };
  globalThis.fetch = (async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = original;
  document.body.replaceChildren();
});

describe('a folder macOS keeps from Orqestria', () => {
  it('reaches the page, and the caller still gets its error', async () => {
    const client = new OrqestriaClient({ token: 'tok' });
    const denied = vi.fn();
    client.onFolderAccessDenied = denied;
    answer = { status: 403, body: { error: { code: 'folder_access_denied', message: 'macOS does not let Orqestria into this folder.', details: { path: '/Users/a/Documents/shop' } } } };
    await expect(client.request('GET', '/api/projects')).rejects.toBeInstanceOf(ApiError);
    expect(denied).toHaveBeenCalledWith('/Users/a/Documents/shop');
    answer = { status: 404, body: { error: { code: 'not_found', message: 'No.' } } };
    await expect(client.request('GET', '/api/projects/x')).rejects.toBeInstanceOf(ApiError);
    expect(denied).toHaveBeenCalledTimes(1);
  });

  it('explains the fix and opens Files and Folders', async () => {
    const client = new OrqestriaClient({ token: 'tok' });
    showFolderAccess(client, '/Users/a/Documents/shop');
    const dialog = document.querySelector('dialog')!;
    expect(dialog.textContent).toContain(m.shell_folder_access_title());
    expect(dialog.textContent).toContain(m.shell_folder_access_text());
    expect(dialog.textContent).toContain('/Users/a/Documents/shop');
    const open = [...dialog.querySelectorAll('button')].find((b) => b.textContent === m.shell_folder_access_open())!;
    open.click();
    await vi.waitFor(() => expect(urls).toEqual(['/api/system/privacy-settings']));
    await vi.waitFor(() => expect(document.querySelector('dialog')).toBeNull());
  });

  it('shows one explanation however many calls were refused', () => {
    const client = new OrqestriaClient({ token: 'tok' });
    showFolderAccess(client, '/Users/a/Documents/shop');
    showFolderAccess(client, '/Users/a/Documents/shop/.git/HEAD');
    showFolderAccess(client, null);
    expect(document.querySelectorAll('dialog')).toHaveLength(1);
  });

  it('explains a folder once: closed, it stays closed for that folder', () => {
    const client = new OrqestriaClient({ token: 'tok' });
    showFolderAccess(client, '/Users/a/Documents/polled');
    (([...document.querySelectorAll('dialog button')].find((b) => b.textContent === m.common_close())) as HTMLButtonElement).click();
    showFolderAccess(client, '/Users/a/Documents/polled');
    expect(document.querySelector('dialog')).toBeNull();
    showFolderAccess(client, '/Users/a/Desktop/other');
    expect(document.querySelectorAll('dialog')).toHaveLength(1);
  });

  it('closes without opening anything', () => {
    showFolderAccess(new OrqestriaClient({ token: 'tok' }), null);
    const close = [...document.querySelectorAll('dialog button')].find((b) => b.textContent === m.common_close())!;
    (close as HTMLButtonElement).click();
    expect(document.querySelector('dialog')).toBeNull();
    expect(urls).toEqual([]);
  });
});
