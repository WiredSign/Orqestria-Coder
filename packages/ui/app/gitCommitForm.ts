/**
 * The commit form on the right of the Git page's bottom panel, for an uncommitted row
 * (ai-dev-spec/GIT-VIEW-DESIGN.md "Commit from the UI"): the files with checkboxes, all checked,
 * the diff of the chosen one, a message box, and Commit, disabled until there is a message and a
 * checked file, and while more files are checked than the server takes in one commit (a note says
 * so). It is how a person commits what an agent left uncommitted (a forgotten task) or what they
 * changed themselves; the server commits exactly the checked files, and only while each is still
 * what the person saw (`seen`).
 *
 * While the task is being worked on, a merge is in progress, or the server could read only part of
 * the list of changes, the form is read-only and says why. A newer status read of the same folder
 * updates it in place: what the person typed and checked, and the focus, stay. A file that appears
 * later comes unchecked, marked new and announced, so nothing joins a commit unseen; a file that is
 * gone leaves the selection.
 */
import { m } from '@orqestria/i18n';
import { GIT_COMMIT_MAX_FILES, type GitFileChange, type GitFilePatch, type GitWorkingChanges } from '../src/client/api';
import { h, icon } from '../src/dom';
import { confirmAction } from '../src/render/confirmDialog';
import { errorText } from './attachments';
import { diffPane, fileButton, setFileButton } from './gitFiles';

/** What is happening in a task worktree, from its open run (GIT-VIEW-DESIGN.md "Uncommitted changes"). */
export function activityText(activity: GitWorkingChanges['activity']): string | null {
  if (!activity) return null;
  switch (activity.runState) {
    case 'active': return activity.agent ? m.git_agent_working({ agent: activity.agent.name }) : m.git_run_in_progress();
    case 'waiting_approval': return m.git_run_waiting_approval();
    case 'paused': return m.git_run_paused();
    case 'blocked': return m.git_run_blocked();
    default: return null;
  }
}

/**
 * Why a person cannot commit here now, or null. Any open run locks it (a commit during one would
 * pass for the agent's at the next checkpoint); a merge in a task worktree is the orchestrator's
 * to resolve, one in the project folder the person's own; a list of changes the server could read
 * only part of misses files (the server refuses all three).
 */
function lockReason(changes: GitWorkingChanges): string | null {
  if (changes.activity?.runState != null) return m.git_commit_locked_run({ activity: activityText(changes.activity) ?? m.git_run_in_progress() });
  if (changes.mergeInProgress) return changes.scope === 'checkout' ? m.git_commit_locked_merge_checkout() : m.git_commit_locked_merge();
  if (changes.incomplete) return m.git_commit_locked_incomplete();
  return null;
}

/** A commit as the form asks for it: the checked paths, their entries as the person saw them, and the message. */
export interface CommitRequest {
  paths: string[];
  seen: GitFileChange[];
  message: string;
}

export interface CommitFormDeps {
  loadDiff: (path: string) => Promise<GitFilePatch>;
  commit: (request: CommitRequest) => Promise<{ sha: string }>;
  /** After a commit: the page reads the graph and the changes again and selects the new commit. */
  onCommitted: (sha: string) => void;
  /** Gets what the panel does with the form while its row stays selected. */
  onControls?: (controls: CommitFormControls) => void;
  /** Puts away every file a task folder holds, as `seen` lists them (the server keeps a copy in git). */
  discard?: (seen: GitFileChange[]) => Promise<unknown>;
  onDiscarded?: () => void;
}

/** The task of this folder was stopped or finished (the server's `taskEnded`; not in the client's type yet). */
export const taskEnded = (changes: GitWorkingChanges): boolean => (changes as GitWorkingChanges & { taskEnded?: boolean }).taskEnded === true;

export interface CommitFormControls {
  /** Brings the form up to a newer status read of the same folder. */
  update: (changes: GitWorkingChanges) => void;
  /** Reads the chosen file's diff again: an agent that edits a file it changed already leaves the status as it was. */
  reread: () => void;
  /** Moves the focus to the message box (the toolbar's Commit button). */
  focusMessage: () => void;
}

interface FileRow {
  /** The entry as the person sees it now; its status can change under the same row. */
  file: GitFileChange;
  item: HTMLLIElement;
  box: HTMLInputElement;
  button: HTMLButtonElement;
  /** "new": the file came after the form showed, and is not selected until the person says so. */
  badge: HTMLElement;
}

/**
 * What committing a file would do, by its status: add it (A), change it (M), remove it (D), or
 * rename or copy it from a path (R or C with that path). A file whose status moves to another kind,
 * such as an untracked file staged as a rename's new path, which would take the old path's deletion
 * along, is no longer what the person decided on. Staging alone (?? to A, " M" to M) keeps the kind.
 * A file deleted from the folder is removed by the commit, whatever was staged for it (RD).
 */
function changeKind(file: GitFileChange): string {
  const { status } = file;
  if (status.charAt(1) === 'D') return 'D';
  if (status.includes('R') || status.includes('C')) return `${status.includes('R') ? 'R' : 'C'}:${file.from ?? ''}`;
  if (status === '??' || status.startsWith('A')) return 'A';
  if (status.includes('D')) return 'D';
  return 'M';
}

/** The entry as the server reads it back, without anything else the object may carry. */
const entry = (file: GitFileChange): GitFileChange => ({ status: file.status, path: file.path, ...(file.from === undefined ? {} : { from: file.from }) });

/** Numbers the forms, for the ids their labels point at. */
let forms = 0;

export function renderCommitForm(changes: GitWorkingChanges, deps: CommitFormDeps): HTMLElement {
  const id = `git-commit-${++forms}`;
  let current = changes;
  /** The checked files, by path: every file the form showed first, then what the person checks. */
  const checked = new Set(changes.files.map((file) => file.path));
  /**
   * Files the person has not decided on yet, unchecked until they do: one that came after the form
   * showed (new), or one whose change turned into another kind (changed).
   */
  const fresh = new Map<string, 'new' | 'changed'>();
  /** The rows by path (and which of a path's entries, should the status list one path twice). */
  let rows = new Map<string, FileRow>();
  let fileIds = 0;
  let chosen: string | null = null;
  let busy = false;

  const pane = diffPane(deps.loadDiff);
  // Focusable, so the focus has somewhere to go when the lock disables the control that had it.
  const lock = h('p', { class: 'git-commit__lock', id: `${id}-lock`, role: 'status', tabindex: -1 });
  const news = h('p', { class: 'git-commit__news', role: 'status' });
  const toggle = h('input', { type: 'checkbox' });
  const list = h('ul', { class: 'git-files__list', 'aria-label': m.git_files_label() });
  const message = h('textarea', { id: `${id}-message`, class: 'git-commit__message', rows: 3 });
  const error = h('p', { class: 'git-commit__error', role: 'alert' });
  /** Says why Commit is disabled while more files are checked than one commit takes. */
  const limit = h('p', { class: 'git-commit__limit', id: `${id}-limit`, role: 'status' });
  const submit = h('button', { type: 'submit', class: 'cai-button cai-button--dark' });
  // A task folder's leftovers can be put away; the project folder is the person's own.
  const discard = deps.discard && changes.scope !== 'checkout'
    ? h('button', { type: 'button', class: 'cai-button git-commit__discard' }, m.git_discard_button()) : null;

  const checkedRows = () => [...rows.values()].filter((row) => checked.has(row.file.path));
  const checkedPaths = () => [...new Set(checkedRows().map((row) => row.file.path))];
  /** Writes a live region only when its text changes: a screen reader says again whatever is written into it. */
  const say = (region: HTMLElement, text: string | null, ...before: Node[]) => {
    if (region.textContent !== (text ?? '')) region.replaceChildren(...(text === null ? [] : [...before, text]));
  };

  /** Puts the state into the controls: checks, the lock, the news, the Commit button. */
  const refresh = () => {
    const reason = lockReason(current);
    const focused = document.activeElement;
    say(lock, reason, icon('bx-lock-alt'));
    const added = [...fresh.values()].filter((why) => why === 'new').length;
    const changed = fresh.size - added;
    say(news, fresh.size ? [added ? m.git_commit_new_files({ count: added }) : null, changed ? m.git_commit_changed_files({ count: changed }) : null].filter(Boolean).join(' · ') : null);
    for (const row of rows.values()) {
      row.box.checked = checked.has(row.file.path);
      row.box.disabled = reason !== null;
      // The mark says why the file is not selected, to the eye and, as its description, to a screen reader.
      const why = fresh.get(row.file.path);
      row.badge.hidden = why === undefined;
      if (why === undefined) row.box.removeAttribute('aria-describedby');
      else {
        row.badge.textContent = why === 'new' ? m.git_commit_new_badge() : m.git_commit_changed_badge();
        row.box.setAttribute('aria-describedby', row.badge.id);
      }
      if (row.file.path === chosen) row.button.setAttribute('aria-current', 'true');
      else row.button.removeAttribute('aria-current');
    }
    const count = checkedRows().length;
    toggle.checked = rows.size > 0 && count === rows.size;
    toggle.indeterminate = count > 0 && count < rows.size;
    toggle.disabled = reason !== null || rows.size === 0;
    message.readOnly = reason !== null;
    if (reason === null) message.removeAttribute('aria-describedby');
    else message.setAttribute('aria-describedby', lock.id);
    const paths = checkedPaths().length;
    // The request names each checked file's entry: the server takes at most so many.
    const tooMany = count > GIT_COMMIT_MAX_FILES;
    say(limit, tooMany ? m.git_commit_too_many({ max: GIT_COMMIT_MAX_FILES }) : null);
    if (tooMany) submit.setAttribute('aria-describedby', limit.id);
    else submit.removeAttribute('aria-describedby');
    submit.disabled = reason !== null || busy || paths === 0 || tooMany || !message.value.trim();
    submit.textContent = busy ? m.git_committing() : m.git_commit_submit({ count: paths });
    if (discard) discard.disabled = reason !== null || busy || rows.size === 0;
    // A control the lock disabled while it had the focus hands it to the reason.
    if (reason !== null && focused instanceof HTMLElement && form.contains(focused) && (focused as HTMLInputElement | HTMLButtonElement).disabled) lock.focus();
  };

  const choose = (path: string) => {
    chosen = path;
    pane.choose(path);
    refresh();
  };

  const fileRow = (file: GitFileChange): FileRow => {
    const button = fileButton(file);
    button.id = `${id}-file-${++fileIds}`;
    // The file's button names its checkbox: "Modified src/a.ts".
    const box = h('input', { type: 'checkbox', 'aria-labelledby': button.id });
    box.addEventListener('change', () => {
      if (box.checked) checked.add(file.path);
      else checked.delete(file.path);
      fresh.delete(file.path);
      refresh();
    });
    button.addEventListener('click', () => choose(file.path));
    const badge = h('span', { class: 'git-commit__mark', id: `${button.id}-mark`, hidden: true });
    return { file, box, button, badge, item: h('li', { class: 'git-commit__file' }, box, button, badge) };
  };

  /**
   * Lists `files`. A file's row stays the same element across status reads, also when its status
   * changes, and rows that stay are not moved: either would take the focus from its checkbox. A
   * file whose change turned into another kind is unchecked and marked changed.
   */
  const showFiles = (files: GitFileChange[]) => {
    const occurrences = new Map<string, number>();
    const next = new Map<string, FileRow>();
    for (const file of files) {
      const n = occurrences.get(file.path) ?? 0;
      occurrences.set(file.path, n + 1);
      const key = `${file.path}\0${n}`;
      const row = rows.get(key);
      if (row && (row.file.status !== file.status || row.file.from !== file.from)) {
        if (changeKind(row.file) !== changeKind(file)) {
          checked.delete(file.path);
          fresh.set(file.path, 'changed');
        }
        row.file = file;
        setFileButton(row.button, file);
      }
      next.set(key, row ?? fileRow(file));
    }
    for (const [key, row] of rows) if (!next.has(key)) row.item.remove();
    [...next.values()].forEach((row, index) => {
      const at = list.children[index] ?? null;
      if (at !== row.item) list.insertBefore(row.item, at);
    });
    rows = next;
  };

  toggle.addEventListener('change', () => {
    for (const row of rows.values()) {
      if (toggle.checked) checked.add(row.file.path);
      else checked.delete(row.file.path);
    }
    fresh.clear();
    refresh();
  });
  message.addEventListener('input', refresh);

  const form = h('form', { class: 'git-commit' },
    lock,
    h('fieldset', { class: 'git-commit__files' },
      h('legend', { class: 'visually-hidden' }, m.git_commit_files_legend()),
      h('label', { class: 'git-commit__all' }, toggle, m.git_commit_select_all()),
      news,
      list),
    pane.el,
    h('div', { class: 'git-commit__compose' },
      h('label', { class: 'git-commit__label', for: message.id }, m.git_commit_message_label()),
      message,
      error,
      h('div', { class: 'git-commit__actions' }, limit, discard, submit)));

  discard?.addEventListener('click', () => {
    if (busy || lockReason(current) !== null || !deps.discard) return;
    const seen = [...rows.values()].map((row) => entry(row.file));
    void confirmAction({
      tone: 'delete',
      title: m.git_discard_title(),
      body: m.git_discard_body({ count: seen.length }),
      confirmLabel: m.git_discard_button(),
      busyLabel: m.git_discarding(),
      cancelLabel: m.common_cancel(),
      action: async () => { await deps.discard!(seen); return { ok: true }; },
    }).then((done) => { if (done) deps.onDiscarded?.(); });
  });

  const send = async () => {
    const paths = checkedPaths();
    if (busy || lockReason(current) !== null || !paths.length || checkedRows().length > GIT_COMMIT_MAX_FILES || !message.value.trim()) return;
    busy = true;
    error.textContent = '';
    refresh();
    let failed = false;
    try {
      const { sha } = await deps.commit({ paths, seen: checkedRows().map((row) => entry(row.file)), message: message.value });
      message.value = '';
      deps.onCommitted(sha);
    } catch (failure) {
      // A lock that came meanwhile (a run started) already says why, and a refusal from before it is no news.
      if (lockReason(current) === null) error.textContent = errorText(failure);
      failed = true;
    }
    busy = false;
    refresh();
    // Commit was disabled while the request ran, which took the focus from it: back to it, or to the
    // message box when it stays disabled. (After a commit the page moves the focus to the new commit.)
    const active = document.activeElement;
    if (failed && (active === null || active === document.body || active === submit)) (submit.disabled ? message : submit).focus();
  };
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void send();
  });
  // Enter on a checkbox would submit the form (implicit submission): it must never commit.
  form.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault(); // i18n-ignore: a key name
  });

  showFiles(changes.files);
  refresh();
  deps.onControls?.({
    update: (next) => {
      const before = new Set([...rows.values()].map((row) => row.file.path));
      current = next;
      showFiles(next.files);
      const paths = new Set(next.files.map((file) => file.path));
      for (const path of checked) if (!paths.has(path)) checked.delete(path);
      for (const path of fresh.keys()) if (!paths.has(path)) fresh.delete(path);
      for (const path of paths) if (!before.has(path)) fresh.set(path, 'new');
      if (chosen !== null && !paths.has(chosen)) {
        chosen = null;
        pane.clear();
      } else {
        pane.reread();
      }
      // The lock says what is happening now; a refusal from before it is no longer news.
      if (lockReason(next) !== null) error.textContent = '';
      refresh();
    },
    reread: pane.reread,
    focusMessage: () => message.focus(),
  });
  return form;
}
