import { afterEach, describe, expect, it, vi } from 'vitest';
import { diffPane, renderFilesAndDiff } from '../app/gitFiles';
import type { GitFilePatch } from '../src/client/api';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const text = (el: Element) => el.textContent?.replace(/\s+/g, ' ').trim() ?? '';

afterEach(() => {
  document.body.replaceChildren();
});

describe('files and diff', () => {
  const files = [
    { status: 'M', path: 'src/a.ts' },
    { status: 'R', path: 'src/new.ts', from: 'src/old.ts' },
    { status: '??', path: 'notes.md' },
  ];

  it('lists the files with their status and shows the chosen file\'s diff', async () => {
    const loadDiff = vi.fn(async (path: string): Promise<GitFilePatch> => ({ patch: `diff --git a/${path} b/${path}\n@@ -1 +1 @@\n-old\n+new`, truncated: true }));
    const el = renderFilesAndDiff(files, loadDiff);
    document.body.appendChild(el);
    const buttons = [...el.querySelectorAll<HTMLButtonElement>('.git-file')];
    // The letter is for the eye; a screen reader hears the word.
    expect(buttons.map((b) => [b.querySelector('[aria-hidden="true"]')?.textContent, text(b.querySelector('.visually-hidden')!), text(b.querySelector('.git-file__path')!)])).toEqual([
      ['M', 'Modified', 'src/a.ts'],
      ['R', 'Renamed', 'src/old.ts → src/new.ts'],
      ['??', 'New file', 'notes.md'],
    ]);
    expect(text(el)).toContain('Choose a file to see its changes.');
    buttons[0]!.click();
    expect(loadDiff).toHaveBeenCalledWith('src/a.ts');
    expect(buttons[0]!.getAttribute('aria-current')).toBe('true');
    await tick();
    const diff = el.querySelector<HTMLElement>('pre.diff')!;
    expect(diff.querySelector('.diff__del')?.textContent).toBe('-old\n');
    expect(diff.querySelector('.diff__add')?.textContent).toBe('+new\n');
    expect(text(diff)).toContain('[diff truncated]');
  });

  it('names a file renamed or changed, then deleted from the folder, as deleted', () => {
    const el = renderFilesAndDiff([
      { status: 'RD', path: 'src/new.ts', from: 'src/old.ts' },
      { status: 'MD', path: 'src/b.ts' },
      { status: 'R ', path: 'c.ts', from: 'd.ts' },
    ], vi.fn());
    expect([...el.querySelectorAll('.git-file .visually-hidden')].map(text)).toEqual(['Deleted', 'Deleted', 'Renamed']);
  });

  it('shows only the diff of the file chosen last, and says why one could not load', async () => {
    let first: (patch: GitFilePatch) => void = () => undefined;
    const loadDiff = vi.fn((path: string) => (path === 'src/a.ts'
      ? new Promise<GitFilePatch>((resolve) => { first = resolve; })
      : Promise.reject(new Error('The file is gone'))));
    const el = renderFilesAndDiff(files, loadDiff);
    const [a, renamed] = [...el.querySelectorAll<HTMLButtonElement>('.git-file')];
    a!.click();
    renamed!.click();
    await tick();
    first({ patch: '+late', truncated: false });
    await tick();
    expect(el.querySelector('pre.diff')).toBeNull();
    expect(el.querySelector('[role="alert"]')?.textContent).toBe('The file is gone');
    expect(a!.hasAttribute('aria-current')).toBe(false);
  });

  it('shows the file chosen before when the same files are drawn again', async () => {
    const loadDiff = vi.fn(async (path: string) => ({ patch: `+${path}`, truncated: false }));
    const onChoose = vi.fn();
    const el = renderFilesAndDiff(files, loadDiff, { chosen: 'notes.md', onChoose });
    expect(el.querySelector('.git-file[aria-current="true"]')?.textContent).toContain('notes.md');
    expect(onChoose).toHaveBeenCalledWith('notes.md');
    await tick();
    expect(el.querySelector('pre.diff')?.textContent).toBe('+notes.md\n');
  });

  it('says so when nothing changed or a file has no line changes', async () => {
    expect(text(renderFilesAndDiff([], vi.fn()))).toBe('No files changed.');
    const el = renderFilesAndDiff(files, async () => ({ patch: '', truncated: false }));
    el.querySelector<HTMLButtonElement>('.git-file')!.click();
    await tick();
    expect(text(el.querySelector('.git-files__diff')!)).toBe('No line changes to show in this file.');
  });
});

describe('diff pane', () => {
  it('reads the chosen file\'s diff again on request, keeping the shown one when nothing changed', async () => {
    let patch = '@@ -1 +1 @@\n-old\n+new';
    const loadDiff = vi.fn(async () => ({ patch, truncated: false }));
    const pane = diffPane(loadDiff);
    pane.reread();
    expect(loadDiff).not.toHaveBeenCalled();
    pane.choose('src/a.ts');
    await tick();
    const shown = pane.el.querySelector('pre.diff');
    pane.reread();
    await tick();
    expect(loadDiff).toHaveBeenCalledTimes(2);
    expect(pane.el.querySelector('pre.diff')).toBe(shown);
    patch = '@@ -1 +1 @@\n-old\n+newer';
    pane.reread();
    // The diff shown stays until the new one is there.
    expect(pane.el.querySelector('pre.diff')).toBe(shown);
    await tick();
    expect(pane.el.querySelector('pre.diff .diff__add')?.textContent).toBe('+newer\n');
  });

  it('drops a diff read again for a file no longer chosen', async () => {
    let late: (patch: GitFilePatch) => void = () => undefined;
    const loadDiff = vi.fn(async (path: string) => ({ patch: `+${path}`, truncated: false }));
    const pane = diffPane(loadDiff);
    pane.choose('src/a.ts');
    await tick();
    loadDiff.mockImplementationOnce(() => new Promise<GitFilePatch>((resolve) => { late = resolve; }));
    pane.reread();
    pane.choose('src/new.ts');
    await tick();
    late({ patch: '+stale', truncated: false });
    await tick();
    expect(pane.el.querySelector('pre.diff')?.textContent).toBe('+src/new.ts\n');
  });

  it('shows no diff once cleared, and drops an answer still on its way', async () => {
    let late: (patch: GitFilePatch) => void = () => undefined;
    const pane = diffPane(() => new Promise<GitFilePatch>((resolve) => { late = resolve; }));
    pane.choose('src/a.ts');
    pane.clear();
    late({ patch: '+gone', truncated: false });
    await tick();
    expect(text(pane.el)).toBe('Choose a file to see its changes.');
  });
});
