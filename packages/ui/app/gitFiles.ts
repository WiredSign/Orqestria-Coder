/**
 * Changed files and the diff of the chosen one, on the Git page's bottom panel: a commit's files
 * (gitPanel.ts) and the files of uncommitted changes in the commit form (gitCommitForm.ts). Diffs
 * are bounded by the server (512 KiB, with a truncation notice).
 */
import { m } from '@orqestria/i18n';
import type { GitFileChange, GitFilePatch } from '../src/client/api';
import { renderUnifiedDiff } from '../src/diffView';
import { h } from '../src/dom';
import { errorText } from './attachments';

/**
 * A file's status in words: a commit's letter, or the two of an uncommitted file (staged, in the
 * folder). A file deleted from the folder is deleted, whatever was staged for it ("RD", "MD"): a
 * commit of it removes the file.
 */
function statusName(status: string): string {
  if (status === '??') return m.git_status_untracked();
  if (status.includes('U') || status === 'AA' || status === 'DD') return m.git_status_conflict();
  if (status.charAt(1) === 'D') return m.git_status_deleted();
  switch (status.trim().charAt(0)) {
    case 'A': return m.git_status_added();
    case 'D': return m.git_status_deleted();
    case 'R': return m.git_status_renamed();
    case 'C': return m.git_status_copied();
    case 'T': return m.git_status_type_changed();
    default: return m.git_status_modified();
  }
}

/** What a file's button says: the status letter for the eye, the word for a screen reader, and the path (a rename's old one too). */
function fileLabel(file: GitFileChange): HTMLElement[] {
  const name = statusName(file.status);
  return [
    h('span', { class: 'git-file__status', title: name, 'aria-hidden': 'true' }, file.status.trim() || file.status),
    h('span', { class: 'visually-hidden' }, `${name} `),
    h('span', { class: 'git-file__path' }, file.from ? `${file.from} → ${file.path}` : file.path),
  ];
}

export function fileButton(file: GitFileChange): HTMLButtonElement {
  return h('button', { type: 'button', class: 'git-file' }, ...fileLabel(file));
}

/** Shows a file's new status on its button, keeping the button (and the focus on it). */
export function setFileButton(button: HTMLButtonElement, file: GitFileChange): void {
  button.replaceChildren(...fileLabel(file));
}

const hint = (text: string) => h('p', { class: 'git-files__hint' }, text);

/** Where the chosen file's diff shows. */
export interface DiffPane {
  el: HTMLElement;
  /** Shows a file's diff. */
  choose: (path: string) => void;
  /** Reads the chosen file's diff again: an uncommitted file can change under it. */
  reread: () => void;
  /** Shows no diff any more (the chosen file is gone). */
  clear: () => void;
}

/**
 * The diff of the file chosen, read through `loadDiff`. Only the answer for the file chosen last,
 * read last, shows; reading it again keeps the diff shown until the answer is there, and leaves it
 * (and its scroll) as it is when nothing changed.
 */
export function diffPane(loadDiff: (path: string) => Promise<GitFilePatch>, empty: string = m.git_files_choose()): DiffPane {
  const el = h('div', { class: 'git-files__diff' }, hint(empty));
  let chosen: string | null = null;
  let shown: GitFilePatch | null = null;
  /** Numbers the requests, so an older answer never replaces a newer one. */
  let asked = 0;
  const read = async (path: string, again: boolean) => {
    const turn = ++asked;
    let patch: GitFilePatch;
    try {
      patch = await loadDiff(path);
    } catch (error) {
      if (turn !== asked) return;
      shown = null;
      el.replaceChildren(h('p', { class: 'git-files__error', role: 'alert' }, errorText(error)));
      return;
    }
    if (turn !== asked || (shown && shown.patch === patch.patch && shown.truncated === patch.truncated)) return;
    shown = patch;
    const scroll = el.scrollTop;
    el.replaceChildren(patch.patch ? renderUnifiedDiff(patch.patch, patch.truncated) : hint(m.git_diff_empty()));
    if (again) el.scrollTop = scroll;
  };
  return {
    el,
    choose: (path) => {
      chosen = path;
      shown = null;
      el.replaceChildren(hint(m.common_loading()));
      void read(path, false);
    },
    reread: () => {
      if (chosen !== null) void read(chosen, true);
    },
    clear: () => {
      chosen = null;
      shown = null;
      asked += 1;
      el.replaceChildren(hint(empty));
    },
  };
}

export interface FilesOptions {
  /** The file to show at once, if it is in the list (the same row drawn again). */
  chosen?: string | null;
  onChoose?: (path: string) => void;
}

/** The changed files with their status; choosing one shows its diff. */
export function renderFilesAndDiff(files: GitFileChange[], loadDiff: (path: string) => Promise<GitFilePatch>, options: FilesOptions = {}): HTMLElement {
  const pane = diffPane(loadDiff, files.length ? m.git_files_choose() : m.git_files_none());
  if (!files.length) return h('div', { class: 'git-files' }, pane.el);

  const buttons = files.map(fileButton);
  const choose = (index: number) => {
    const file = files[index]!;
    buttons.forEach((button, i) => (i === index ? button.setAttribute('aria-current', 'true') : button.removeAttribute('aria-current')));
    options.onChoose?.(file.path);
    pane.choose(file.path);
  };
  buttons.forEach((button, index) => button.addEventListener('click', () => choose(index)));
  const initial = files.findIndex((file) => file.path === options.chosen);
  if (initial >= 0) choose(initial);
  return h('div', { class: 'git-files' },
    h('ul', { class: 'git-files__list', 'aria-label': m.git_files_label() }, ...buttons.map((button) => h('li', {}, button))),
    pane.el);
}
