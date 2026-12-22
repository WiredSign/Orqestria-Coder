/**
 * A folder macOS keeps from Orqestria (packages/server/src/folderAccess.ts): the call that hit it
 * shows its own error as always, and this explains the fix once, with a button that opens System
 * Settings › Privacy & Security › Files and Folders. Several refused calls show one explanation, and
 * a folder explained once is not explained again on this page (the Git page asks every few seconds).
 */
import { m } from '@orqestria/i18n';
import type { OrqestriaClient } from '../src/client/api';
import { append, h } from '../src/dom';

let open: HTMLDialogElement | null = null;
const explained = new Set<string>();

export function showFolderAccess(client: OrqestriaClient, path: string | null): void {
  if (open?.isConnected || explained.has(path ?? '')) return;
  explained.add(path ?? '');
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const dialog = h('dialog', { class: 'cai-dialog', 'aria-labelledby': 'folder-access-title', 'aria-describedby': 'folder-access-text' });
  open = dialog;
  const finish = () => {
    if (open === dialog) open = null;
    if (dialog.open) dialog.close();
    dialog.remove();
    if (opener?.isConnected) opener.focus();
  };
  const settings = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, m.shell_folder_access_open());
  settings.addEventListener('click', () => {
    finish();
    // Nothing to say if it fails: the text above names the place.
    void client.openPrivacySettings().catch(() => undefined);
  });
  const close = h('button', { type: 'button', class: 'cai-button' }, m.common_close());
  close.addEventListener('click', finish);
  append(dialog,
    h('h2', { id: 'folder-access-title' }, m.shell_folder_access_title()),
    h('p', { id: 'folder-access-text' }, m.shell_folder_access_text()),
    path ? h('p', {}, h('code', {}, path)) : null,
    h('div', { class: 'cai-dialog__actions' }, close, settings));
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    finish();
  });
  document.body.append(dialog);
  dialog.showModal();
  settings.focus();
}
