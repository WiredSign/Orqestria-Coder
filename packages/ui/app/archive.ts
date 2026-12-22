/**
 * Archive view — ContentTrail's "Archived items" page (resources/views/ads/task-board/archive.blade.php):
 * one card per kind of item with a row per archived item, its status badge and date, and a
 * restore button. ContentTrail had tasks, campaigns, creatives and texts; here the kinds are
 * epics and the other work items. Restoring puts the item (and the subtasks archived with it)
 * back on the board through the event stream.
 */
import { m } from '@orqestria/i18n';
import { ApiError, type ArchivedWorkItem, type OrqestriaClient } from '../src/client/api';
import { h, icon } from '../src/dom';
import type { Messages } from '../src/i18n';
import { STATUS } from './taskModal';

export interface ArchivePageOptions {
  client: OrqestriaClient;
  projectId: string | null;
  messages: Messages;
}

/** ContentTrail's date format on the archive page (Y.m.d H:i). */
function stamp(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** `notice` is announced after the page re-renders (a restore). */
export async function renderArchivePage(root: HTMLElement, options: ArchivePageOptions, notice?: string): Promise<void> {
  const { client, projectId, messages } = options;
  if (!projectId) {
    root.replaceChildren(h('div', { class: 'cai-empty-state' }, h('h2', {}, m.shell_archive_no_project_title()), h('p', {}, m.shell_archive_no_project_text())));
    return;
  }
  const items = await client.archive(projectId);
  // A re-render (a restore here, or an archive event) keeps keyboard focus in the view.
  const hadFocus = root.contains(document.activeElement);
  const status = h('p', { class: 'visually-hidden', role: 'status' });

  const row = (item: ArchivedWorkItem) => {
    const color = STATUS[item.state]?.dot ?? '#6366f1';
    const label = messages.states[item.state as keyof typeof messages.states] ?? item.state;
    const restore = h('button', { type: 'button', class: 'archive-restore', title: m.shell_archive_restore(), 'aria-label': m.shell_archive_restore_item({ title: item.title }) }, icon('bx-undo'));
    const error = h('p', { class: 'cai-error archive-row__error', role: 'alert' });
    restore.addEventListener('click', async () => {
      restore.disabled = true;
      error.textContent = '';
      try {
        await client.restoreWorkItem(item.id);
        await renderArchivePage(root, options, m.shell_archive_restored({ title: item.title }));
      } catch (err) {
        restore.disabled = false;
        error.textContent = err instanceof ApiError ? err.message : String(err);
      }
    });
    return h('li', { class: 'archive-row' },
      h('div', { class: 'archive-row__main' },
        item.parentTitle ? h('div', { class: 'archive-row__parent' }, icon('bx-subdirectory-right'), item.parentTitle) : null,
        h('h3', { class: 'archive-row__title' }, item.title || m.shell_archive_untitled()),
        h('div', { class: 'archive-row__meta' },
          h('span', { class: 'archive-badge', style: `--badge-color:${color}` }, label),
          h('span', { class: `chip chip--${item.type}` }, messages.types[item.type]),
          h('small', { class: 'archive-row__date' }, stamp(item.archivedAt))),
        error),
      restore);
  };

  const card = (title: string, iconName: string, list: ArchivedWorkItem[]) =>
    h('section', { class: 'archive-card', 'aria-label': title, tabindex: -1 },
      h('header', { class: 'archive-card__header' }, h('h2', {}, icon(iconName), title), h('span', { class: 'archive-card__count' }, String(list.length))),
      list.length
        ? h('ul', { class: 'archive-list' }, ...list.map(row))
        : h('p', { class: 'archive-empty' }, m.shell_archive_empty()));

  root.replaceChildren(
    h('div', { class: 'archive-grid' },
      card(m.shell_archive_work_items(), 'bx-task', items.filter((i) => i.type !== 'epic')),
      card(m.shell_archive_epics(), 'bx-folder', items.filter((i) => i.type === 'epic'))),
    status);
  if (hadFocus) (root.querySelector<HTMLElement>('.archive-restore') ?? root.querySelector<HTMLElement>('.archive-card'))?.focus();
  if (notice) setTimeout(() => {
    status.textContent = notice;
  }, 30);
}
