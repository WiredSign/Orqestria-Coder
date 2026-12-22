import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderCommitForm, type CommitFormControls, type CommitRequest } from '../app/gitCommitForm';
import { ApiError, type GitFilePatch, type GitWorkingChanges } from '../src/client/api';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const text = (el: Element) => el.textContent?.replace(/\s+/g, ' ').trim() ?? '';

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

/** What an agent left in a task worktree nobody works on any more. */
const forgotten = (extra: Partial<GitWorkingChanges> = {}): GitWorkingChanges => ({
  scope: 'wt-1',
  workItemId: 'wi-1',
  branch: 'cai/wi-1',
  head: 'F3',
  files: [{ status: ' M', path: 'src/a.ts' }, { status: '??', path: 'notes.md' }],
  activity: { runState: null, agent: null },
  forgotten: true,
  mergeInProgress: false,
  incomplete: false,
  ...extra,
});
const leo = { id: 'a1', name: 'Leo', avatarUrl: null, provider: 'claude-code' };

function setup(changes = forgotten()) {
  const deps = {
    loadDiff: vi.fn(async (path: string): Promise<GitFilePatch> => ({ patch: `@@ -0,0 +1 @@\n+${path}`, truncated: false })),
    commit: vi.fn(async (_request: CommitRequest) => ({ sha: '0123456789abcdef0123456789abcdef01234567' })),
    onCommitted: vi.fn(),
  };
  let controls!: CommitFormControls;
  const el = renderCommitForm(changes, { ...deps, onControls: (given) => { controls = given; } });
  document.body.appendChild(el);
  const boxes = () => [...el.querySelectorAll<HTMLInputElement>('.git-commit__file input[type="checkbox"]')];
  /** The checkbox named after a file: its label is the file's button. */
  const box = (path: string) => boxes().find((b) => text(document.getElementById(b.getAttribute('aria-labelledby')!)!).endsWith(path))!;
  const all = () => el.querySelector<HTMLInputElement>('.git-commit__all input[type="checkbox"]')!;
  const message = () => el.querySelector<HTMLTextAreaElement>('textarea')!;
  const submit = () => el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const type = (value: string) => {
    message().value = value;
    message().dispatchEvent(new Event('input', { bubbles: true }));
  };
  const alert = () => el.querySelector<HTMLElement>('.git-commit__error[role="alert"]')!;
  const lock = () => el.querySelector<HTMLElement>('.git-commit__lock')!;
  const news = () => el.querySelector<HTMLElement>('.git-commit__news[role="status"]')!;
  /** The files marked new, by path. */
  const marked = () => boxes().filter((b) => !b.parentElement!.querySelector<HTMLElement>('.git-commit__mark')!.hidden)
    .map((b) => b.parentElement!.querySelector('.git-file__path')!.textContent);
  const enter = (target: Element) => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  };
  return { el, deps, controls: () => controls, boxes, box, all, message, submit, type, alert, lock, news, marked, enter };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('commit form', () => {
  it('lists the files checked, each checkbox named after its file, with a labelled message box', () => {
    const { el, boxes, box, all, message, submit } = setup();
    expect(boxes()).toHaveLength(2);
    expect(boxes().every((b) => b.checked && !b.disabled)).toBe(true);
    expect(text(document.getElementById(box('src/a.ts').getAttribute('aria-labelledby')!)!)).toContain('Modified');
    expect(all().checked).toBe(true);
    expect(text(all().closest('label')!)).toBe('Select all');
    const label = el.querySelector<HTMLLabelElement>(`label[for="${message().id}"]`)!;
    expect(text(label)).toBe('Commit message');
    expect(text(submit())).toBe('Commit 2 files');
  });

  it('keeps Commit disabled until a message is typed', () => {
    const { submit, type } = setup();
    expect(submit().disabled).toBe(true);
    type('   ');
    expect(submit().disabled).toBe(true);
    type('Keep the notes of the login work');
    expect(submit().disabled).toBe(false);
  });

  it('disables Commit when every file is unchecked, and Select all checks them again', () => {
    const { box, all, submit, type, boxes } = setup();
    type('Keep the notes');
    box('src/a.ts').click();
    expect(text(submit())).toBe('Commit 1 file');
    expect(all().checked).toBe(false);
    expect(all().indeterminate).toBe(true);
    box('notes.md').click();
    expect(submit().disabled).toBe(true);
    expect(all().indeterminate).toBe(false);
    all().click();
    expect(boxes().every((b) => b.checked)).toBe(true);
    expect(submit().disabled).toBe(false);
    all().click();
    expect(boxes().some((b) => b.checked)).toBe(false);
    expect(submit().disabled).toBe(true);
  });

  it('commits only the checked files with the message, then hands the new commit on', async () => {
    const { deps, box, submit, type, message } = setup();
    type('Keep the notes of the login work');
    box('src/a.ts').click();
    submit().click();
    expect(deps.commit).toHaveBeenCalledExactlyOnceWith({ paths: ['notes.md'], seen: [{ status: '??', path: 'notes.md' }], message: 'Keep the notes of the login work' });
    await tick();
    expect(deps.onCommitted).toHaveBeenCalledExactlyOnceWith('0123456789abcdef0123456789abcdef01234567');
    // The message is used: Commit cannot send it twice.
    expect(message().value).toBe('');
    expect(submit().disabled).toBe(true);
  });

  it('sends one commit while it is on its way', async () => {
    const { deps, submit, type } = setup();
    const answer = deferred<{ sha: string }>();
    deps.commit.mockImplementationOnce(() => answer.promise);
    type('Keep the notes');
    submit().click();
    expect(submit().disabled).toBe(true);
    expect(text(submit())).toBe('Committing…');
    submit().click();
    submit().closest('form')!.requestSubmit();
    expect(deps.commit).toHaveBeenCalledTimes(1);
    answer.resolve({ sha: 'abc' });
    await tick();
    expect(deps.onCommitted).toHaveBeenCalledTimes(1);
  });

  it('shows why the server refused in an alert, and lets the person try again', async () => {
    const { deps, submit, type, alert, message } = setup();
    deps.commit.mockRejectedValueOnce(new ApiError(409, 'conflict', 'Leo is working on this task. Cancel its run to commit these changes yourself.', null));
    type('Keep the notes');
    submit().click();
    await tick();
    expect(alert().textContent).toBe('Leo is working on this task. Cancel its run to commit these changes yourself.');
    expect(deps.onCommitted).not.toHaveBeenCalled();
    expect(message().value).toBe('Keep the notes');
    expect(submit().disabled).toBe(false);
    submit().click();
    // A new attempt clears the old refusal.
    expect(alert().textContent).toBe('');
    await tick();
    expect(deps.onCommitted).toHaveBeenCalledTimes(1);
  });

  it('is read-only while the task is being worked on, saying what is happening and how to take over', async () => {
    const { el, deps, boxes, all, message, submit, type } = setup(forgotten({ forgotten: false, activity: { runState: 'paused', agent: leo } }));
    const lock = el.querySelector<HTMLElement>('.git-commit__lock')!;
    expect(text(lock)).toBe('Paused. Cancel the task\'s run to commit these changes yourself.');
    expect(boxes().every((b) => b.disabled)).toBe(true);
    expect(all().disabled).toBe(true);
    expect(message().readOnly).toBe(true);
    expect(message().getAttribute('aria-describedby')).toBe(lock.id);
    type('Keep the notes');
    expect(submit().disabled).toBe(true);
    submit().closest('form')!.requestSubmit();
    expect(deps.commit).not.toHaveBeenCalled();
    // The files and their diffs can still be read.
    const said = lock.lastChild;
    el.querySelector<HTMLButtonElement>('.git-file')!.click();
    await tick();
    expect(deps.loadDiff).toHaveBeenCalledWith('src/a.ts');
    expect(el.querySelector('pre.diff .diff__add')?.textContent).toBe('+src/a.ts\n');
    // The reason is a live region: it is not written again (and said again) while it stays the same.
    expect(lock.getAttribute('role')).toBe('status');
    expect(lock.lastChild).toBe(said);
  });

  it('names the agent at work', () => {
    const { el } = setup(forgotten({ forgotten: false, activity: { runState: 'active', agent: leo } }));
    expect(text(el.querySelector('.git-commit__lock')!)).toBe('Leo is working. Cancel the task\'s run to commit these changes yourself.');
  });

  it('is read-only while a merge is in progress: the agents resolve one in a task worktree, the person in the project folder', () => {
    const worktree = setup(forgotten({ mergeInProgress: true, files: [{ status: 'UU', path: 'src/a.ts' }] }));
    expect(text(worktree.el.querySelector('.git-commit__lock')!)).toBe('A merge is in progress here; the agents resolve it.');
    expect(worktree.message().readOnly).toBe(true);
    expect(worktree.boxes()[0]!.disabled).toBe(true);
    const checkout = setup(forgotten({ scope: 'checkout', workItemId: null, activity: null, forgotten: false, mergeInProgress: true }));
    expect(text(checkout.el.querySelector('.git-commit__lock')!)).toBe('A merge is in progress in the project folder. Commit once it is finished.');
    expect(checkout.submit().disabled).toBe(true);
  });

  it('unchecks and marks a rename deleted from the folder since: committing it would remove the file', () => {
    const { controls, box, marked } = setup(forgotten({ files: [{ status: 'R ', path: 'src/new.ts', from: 'src/old.ts' }] }));
    expect(box('src/new.ts').checked).toBe(true);
    controls().update(forgotten({ files: [{ status: 'RD', path: 'src/new.ts', from: 'src/old.ts' }] }));
    expect(box('src/new.ts').checked).toBe(false);
    expect(marked()).toEqual(['src/old.ts → src/new.ts']);
  });

  it('says when more files are checked than one commit takes, and keeps Commit disabled until fewer are', () => {
    const files = Array.from({ length: 501 }, (_, i) => ({ status: '??', path: `gen/file-${i}.ts` }));
    const { el, box, submit, type } = setup(forgotten({ files }));
    type('Add the generated files');
    const limit = el.querySelector<HTMLElement>('.git-commit__limit[role="status"]')!;
    expect(text(limit)).toBe('At most 500 files can be committed at once here. Select fewer, or commit from a terminal.');
    expect(submit().disabled).toBe(true);
    expect(submit().getAttribute('aria-describedby')).toBe(limit.id);
    box('gen/file-500.ts').click();
    expect(text(limit)).toBe('');
    expect(submit().disabled).toBe(false);
    expect(submit().hasAttribute('aria-describedby')).toBe(false);
  });

  it('is read-only when the list of changes was cut short, and says to commit from a terminal', () => {
    const { lock, boxes, all, message, submit, type } = setup(forgotten({ incomplete: true }));
    expect(text(lock())).toBe('The list of changes is too long to show completely; commit from a terminal.');
    expect(boxes().every((b) => b.disabled)).toBe(true);
    expect(all().disabled).toBe(true);
    expect(message().readOnly).toBe(true);
    type('Keep the notes');
    expect(submit().disabled).toBe(true);
  });

  it('says nothing about a lock when a person may commit', () => {
    const { el, message } = setup();
    expect(text(el.querySelector('.git-commit__lock')!)).toBe('');
    expect(message().readOnly).toBe(false);
    expect(message().hasAttribute('aria-describedby')).toBe(false);
  });

  it('keeps what the person typed and checked across a status read; a file that comes later is unchecked, marked new and announced', () => {
    const { controls, box, boxes, message, submit, type, news, marked } = setup();
    type('Keep the notes');
    box('src/a.ts').click();
    const typed = message();
    typed.focus();
    const notes = box('notes.md');
    expect(news().textContent).toBe('');
    controls().update(forgotten({ files: [{ status: ' M', path: 'src/a.ts' }, { status: '??', path: 'notes.md' }, { status: '??', path: 'todo.md' }, { status: '??', path: 'zz.md' }] }));
    expect(message()).toBe(typed);
    expect(document.activeElement).toBe(typed);
    expect(typed.value).toBe('Keep the notes');
    // The file that did not change keeps its checkbox.
    expect(box('notes.md')).toBe(notes);
    expect(boxes().map((b) => b.checked)).toEqual([false, true, false, false]);
    expect(marked()).toEqual(['todo.md', 'zz.md']);
    expect(news().textContent).toBe('2 new files appeared — not selected');
    expect(text(submit())).toBe('Commit 1 file');
    // Deciding on a new file takes it out of the news.
    box('todo.md').click();
    expect(box('todo.md').checked).toBe(true);
    expect(marked()).toEqual(['zz.md']);
    expect(news().textContent).toBe('1 new file appeared — not selected');
    box('zz.md').click();
    box('zz.md').click();
    expect(news().textContent).toBe('');
    expect(text(submit())).toBe('Commit 2 files');
  });

  it('forgets a file that is gone, and a checked file that comes back is new again, unchecked', async () => {
    const { deps, controls, box, boxes, submit, type, news } = setup();
    type('Keep the notes');
    // notes.md was committed elsewhere: it is no longer part of the selection.
    controls().update(forgotten({ files: [{ status: ' M', path: 'src/a.ts' }] }));
    expect(boxes()).toHaveLength(1);
    expect(text(submit())).toBe('Commit 1 file');
    submit().click();
    expect(deps.commit).toHaveBeenLastCalledWith({ paths: ['src/a.ts'], seen: [{ status: ' M', path: 'src/a.ts' }], message: 'Keep the notes' });
    await tick();
    controls().update(forgotten());
    expect(box('notes.md').checked).toBe(false);
    expect(news().textContent).toBe('1 new file appeared — not selected');
  });

  it('keeps a file\'s row, its check and its focus when only its status changes, and sends the status shown', () => {
    const { deps, controls, box, boxes, el, submit, type } = setup();
    box('notes.md').click();
    const a = box('src/a.ts');
    a.focus();
    controls().update(forgotten({ files: [{ status: 'M ', path: 'src/a.ts' }, { status: 'A ', path: 'notes.md' }] }));
    expect(box('src/a.ts')).toBe(a);
    expect(document.activeElement).toBe(a);
    expect(boxes().map((b) => b.checked)).toEqual([true, false]);
    // The buttons say the new status.
    expect([...el.querySelectorAll('.git-file__status')].map((s) => s.textContent)).toEqual(['M', 'A']);
    type('Stage the change');
    submit().click();
    expect(deps.commit).toHaveBeenCalledWith({ paths: ['src/a.ts'], seen: [{ status: 'M ', path: 'src/a.ts' }], message: 'Stage the change' });
  });

  it('unchecks and announces a file whose change turns into another kind, so a deletion left out never comes along', () => {
    const { deps, controls, box, boxes, submit, type, news, el } = setup(forgotten({ files: [{ status: ' D', path: 'old.ts' }, { status: '??', path: 'new.ts' }] }));
    // The person leaves the deletion out and commits the new file.
    box('old.ts').click();
    type('Add the new module');
    const kept = box('new.ts');
    // A tool stages everything: the two are now one rename, which would carry the deletion along.
    controls().update(forgotten({ files: [{ status: 'R ', path: 'new.ts', from: 'old.ts' }] }));
    expect(boxes()).toEqual([kept]);
    expect(kept.checked).toBe(false);
    const badge = el.querySelector<HTMLElement>('.git-commit__mark')!;
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe('changed');
    expect(news().textContent).toBe('1 file changed since you looked — not selected');
    expect(submit().disabled).toBe(true);
    submit().closest('form')!.requestSubmit();
    expect(deps.commit).not.toHaveBeenCalled();
    // Checked again, it is sent as the rename the person now sees.
    kept.click();
    expect(news().textContent).toBe('');
    submit().click();
    expect(deps.commit).toHaveBeenCalledExactlyOnceWith({ paths: ['new.ts'], seen: [{ status: 'R ', path: 'new.ts', from: 'old.ts' }], message: 'Add the new module' });
  });

  it('keeps a file checked when its status changes but not the kind of change', () => {
    for (const [before, after] of [['??', 'A '], ['A ', '??'], [' M', 'M '], [' M', 'MM'], ['MM', ' M'], [' D', 'D ']] as const) {
      const { controls, box, news, el } = setup(forgotten({ files: [{ status: before, path: 'notes.md' }] }));
      controls().update(forgotten({ files: [{ status: after, path: 'notes.md' }] }));
      expect(box('notes.md').checked, `${before} → ${after}`).toBe(true);
      expect(el.querySelector<HTMLElement>('.git-commit__mark')!.hidden, `${before} → ${after}`).toBe(true);
      expect(news().textContent).toBe('');
      document.body.replaceChildren();
    }
  });

  it('unchecks a modified file that is deleted now, and a rename whose old path changed', () => {
    const { controls, box, news } = setup(forgotten({ files: [{ status: ' M', path: 'src/a.ts' }, { status: 'R ', path: 'src/b.ts', from: 'src/old-b.ts' }] }));
    controls().update(forgotten({ files: [{ status: ' D', path: 'src/a.ts' }, { status: 'R ', path: 'src/b.ts', from: 'src/other-b.ts' }] }));
    expect(box('src/a.ts').checked).toBe(false);
    expect(box('src/b.ts').checked).toBe(false);
    expect(news().textContent).toBe('2 files changed since you looked — not selected');
    // New and changed files together.
    controls().update(forgotten({ files: [{ status: ' D', path: 'src/a.ts' }, { status: 'R ', path: 'src/b.ts', from: 'src/other-b.ts' }, { status: '??', path: 'todo.md' }] }));
    expect(news().textContent).toBe('1 new file appeared — not selected · 2 files changed since you looked — not selected');
  });

  it('makes a file\'s "new" or "changed" mark part of its checkbox\'s description', () => {
    const { controls, box } = setup();
    expect(box('notes.md').hasAttribute('aria-describedby')).toBe(false);
    controls().update(forgotten({ files: [...forgotten().files, { status: '??', path: 'todo.md' }] }));
    const described = box('todo.md').getAttribute('aria-describedby')!;
    expect(document.getElementById(described)?.textContent).toBe('new');
    expect(box('notes.md').hasAttribute('aria-describedby')).toBe(false);
    box('todo.md').click();
    expect(box('todo.md').hasAttribute('aria-describedby')).toBe(false);
  });

  it('sends a rename by its path, with the old path it saw', () => {
    const { deps, submit, type, boxes } = setup(forgotten({ files: [{ status: 'R ', path: 'src/new.ts', from: 'src/old.ts' }] }));
    expect(boxes()).toHaveLength(1);
    type('Rename the module');
    submit().click();
    expect(deps.commit).toHaveBeenCalledWith({ paths: ['src/new.ts'], seen: [{ status: 'R ', path: 'src/new.ts', from: 'src/old.ts' }], message: 'Rename the module' });
  });

  it('never commits on Enter in a checkbox or Select all; Enter in the message box is a new line', () => {
    const { deps, box, all, message, type, enter } = setup();
    type('Keep the notes');
    for (const target of [box('notes.md'), all()]) {
      expect(enter(target).defaultPrevented).toBe(true);
    }
    expect(box('notes.md').checked).toBe(true);
    expect(enter(message()).defaultPrevented).toBe(false);
    expect(deps.commit).not.toHaveBeenCalled();
  });

  it('gives the focus back to Commit after a refusal, or to the message box when Commit stays disabled', async () => {
    const { deps, controls, submit, type, message } = setup();
    deps.commit.mockRejectedValueOnce(new ApiError(400, 'validation_error', 'Only files with uncommitted changes here can be committed', null));
    type('Keep the notes');
    submit().focus();
    const focus = vi.spyOn(submit(), 'focus');
    submit().click();
    await tick();
    expect(focus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(submit());
    // Its files were committed elsewhere while the request was on its way: Commit stays disabled, the
    // message box takes the focus.
    const answer = deferred<{ sha: string }>();
    deps.commit.mockImplementationOnce(() => answer.promise);
    submit().click();
    controls().update(forgotten({ files: [{ status: '??', path: 'todo.md' }] }));
    answer.reject(new ApiError(400, 'validation_error', 'Only files with uncommitted changes here can be committed', null));
    await tick();
    expect(submit().disabled).toBe(true);
    expect(document.activeElement).toBe(message());
  });

  it('lets a lock that came while the commit was on its way say why, instead of the refusal', async () => {
    const { deps, controls, submit, type, alert, lock } = setup();
    const answer = deferred<{ sha: string }>();
    deps.commit.mockImplementationOnce(() => answer.promise);
    type('Keep the notes');
    submit().focus();
    submit().click();
    controls().update(forgotten({ forgotten: false, activity: { runState: 'active', agent: leo } }));
    answer.reject(new ApiError(409, 'conflict', 'Leo is working on this task. Cancel its run to commit these changes yourself.', null));
    await tick();
    expect(alert().textContent).toBe('');
    expect(text(lock())).toBe('Leo is working. Cancel the task\'s run to commit these changes yourself.');
    expect(document.activeElement).toBe(lock());
  });

  it('leaves the focus where the person put it while the commit was on its way', async () => {
    const { deps, submit, type, message } = setup();
    const answer = deferred<{ sha: string }>();
    deps.commit.mockImplementationOnce(() => answer.promise);
    type('Keep the notes');
    submit().click();
    message().focus();
    answer.reject(new ApiError(400, 'validation_error', 'No', null));
    await tick();
    expect(document.activeElement).toBe(message());
  });

  it('hands the focus of a control the lock disables to the reason', () => {
    const { controls, box, lock } = setup();
    box('notes.md').focus();
    controls().update(forgotten({ forgotten: false, activity: { runState: 'waiting_approval', agent: null } }));
    expect(box('notes.md').disabled).toBe(true);
    expect(document.activeElement).toBe(lock());
    expect(lock().tabIndex).toBe(-1);
  });

  it('is read-only for any open run, also one whose state it has no words for', () => {
    const { lock, submit, type } = setup(forgotten({ forgotten: false, activity: { runState: 'queued', agent: null } as unknown as GitWorkingChanges['activity'] }));
    type('Keep the notes');
    expect(text(lock())).toBe('In progress. Cancel the task\'s run to commit these changes yourself.');
    expect(submit().disabled).toBe(true);
  });

  it('turns read-only when a status read finds the task worked on, keeping the message; the reason replaces the refusal', async () => {
    const { deps, controls, submit, type, alert, message, el } = setup();
    deps.commit.mockRejectedValueOnce(new ApiError(409, 'conflict', 'Leo is working on this task. Cancel its run to commit these changes yourself.', null));
    type('Keep the notes');
    submit().click();
    await tick();
    expect(alert().textContent).not.toBe('');
    controls().update(forgotten({ forgotten: false, activity: { runState: 'active', agent: leo } }));
    expect(alert().textContent).toBe('');
    expect(text(el.querySelector('.git-commit__lock')!)).toBe('Leo is working. Cancel the task\'s run to commit these changes yourself.');
    expect(message().value).toBe('Keep the notes');
    expect(submit().disabled).toBe(true);
    // The run is cancelled: the person can commit what they wrote.
    controls().update(forgotten());
    expect(message().readOnly).toBe(false);
    expect(submit().disabled).toBe(false);
  });

  it('reads the chosen file\'s diff again on request and when the status changes, and forgets it when the file is gone', async () => {
    const { el, deps, controls } = setup();
    const [a] = [...el.querySelectorAll<HTMLButtonElement>('.git-file')];
    a!.click();
    expect(a!.getAttribute('aria-current')).toBe('true');
    await tick();
    const shown = el.querySelector('pre.diff');
    controls().reread();
    await tick();
    expect(deps.loadDiff).toHaveBeenCalledTimes(2);
    expect(el.querySelector('pre.diff')).toBe(shown);
    controls().update(forgotten({ files: [...forgotten().files, { status: '??', path: 'todo.md' }] }));
    await tick();
    expect(deps.loadDiff).toHaveBeenCalledTimes(3);
    expect(el.querySelector('.git-file[aria-current="true"]')).toBe(a);
    controls().update(forgotten({ files: [{ status: '??', path: 'notes.md' }] }));
    expect(text(el.querySelector('.git-files__diff')!)).toBe('Choose a file to see its changes.');
    controls().reread();
    expect(deps.loadDiff).toHaveBeenCalledTimes(3);
  });

  it('moves the focus to the message box on request, also while it is read-only', () => {
    const { controls, message } = setup(forgotten({ forgotten: false, activity: { runState: 'blocked', agent: null } }));
    controls().focusMessage();
    expect(document.activeElement).toBe(message());
  });
});

describe('discarding leftovers', () => {
  const discardButton = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('.git-commit__discard');

  it('offers Discard in a task folder, asks first, and puts away exactly the files shown', async () => {
    const discard = vi.fn(async () => ({ ref: 'refs/orqestria/discarded/wi-1', files: 2 }));
    const onDiscarded = vi.fn();
    const el = renderCommitForm(forgotten(), { loadDiff: vi.fn(), commit: vi.fn(), onCommitted: vi.fn(), discard, onDiscarded });
    document.body.appendChild(el);
    discardButton(el)!.click();
    await tick();
    expect(discard).not.toHaveBeenCalled();
    expect(document.querySelector('dialog')!.textContent).toContain('2 files');
    document.querySelector<HTMLButtonElement>('.dc-btn-delete')!.click();
    await tick();
    expect(discard).toHaveBeenCalledWith([{ status: ' M', path: 'src/a.ts' }, { status: '??', path: 'notes.md' }]);
    await vi.waitFor(() => expect(onDiscarded).toHaveBeenCalled());
  });

  it('has no Discard in the project folder or while the task is worked on', () => {
    const deps = { loadDiff: vi.fn(), commit: vi.fn(), onCommitted: vi.fn(), discard: vi.fn(), onDiscarded: vi.fn() };
    expect(discardButton(renderCommitForm(forgotten({ scope: 'checkout', workItemId: null, activity: null, forgotten: false }), deps))).toBeNull();
    expect(discardButton(renderCommitForm(forgotten({ forgotten: false, activity: { runState: 'active', agent: leo } }), deps))!.disabled).toBe(true);
  });
});
