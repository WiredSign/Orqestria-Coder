import { afterEach, describe, expect, it, vi } from 'vitest';
import { openFolderPicker, openLocationPicker } from '../app/folderPicker';
import type { OrqestriaClient, FolderListing } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));
const listing = (path: string, entries: FolderListing['entries'], extra: Partial<FolderListing> = {}): FolderListing => ({
  path, parent: path === '/' ? null : path.split('/').slice(0, -1).join('/') || '/', drives: [], home: '/Users/me', repository: false, registered: false, blocked: null, empty: false, entries, truncated: false, ...extra,
});
const tree: Record<string, FolderListing> = {
  '/Users/me': listing('/Users/me', [
    { name: 'code', path: '/Users/me/code', repository: false, registered: false, blocked: null },
    { name: 'notes', path: '/Users/me/notes', repository: false, registered: false, blocked: null },
  ]),
  '/Users/me/code': listing('/Users/me/code', [
    { name: 'api', path: '/Users/me/code/api', repository: true, registered: false, blocked: null },
    { name: 'web', path: '/Users/me/code/web', repository: true, registered: true, blocked: null },
  ]),
  '/Users/me/notes': listing('/Users/me/notes', [], { empty: true }),
};

function client(): { client: OrqestriaClient; calls: Array<[string | undefined, boolean]> } {
  const calls: Array<[string | undefined, boolean]> = [];
  return {
    calls,
    client: {
      folders: async (path?: string, hidden = false) => {
        calls.push([path, hidden]);
        const l = tree[path ?? '/Users/me'];
        if (!l) throw new Error('No such folder');
        return l;
      },
    } as unknown as OrqestriaClient,
  };
}

afterEach(() => {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  localStorage.clear();
});

describe('Folder picker', () => {
  it('browses into folders, marks repositories and picks one with Use', async () => {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
    const { client: c } = client();
    const chosen = openFolderPicker(c);
    await tick();
    const dialog = document.querySelector('dialog.folder-picker')!;
    expect([...dialog.querySelectorAll('.folder-picker__name')].map((n) => n.textContent)).toEqual(['code', 'notes']);
    (dialog.querySelector('.folder-picker__open') as HTMLButtonElement).click();
    await tick();
    const rows = [...dialog.querySelectorAll('.folder-picker__row')];
    expect(rows[0]!.textContent).toContain('Git repository');
    expect(rows[1]!.textContent).toContain('Registered');
    expect(rows[1]!.querySelector('button[aria-label^="Use"]')).toBeNull();
    expect([...dialog.querySelectorAll('.folder-picker__crumb')].map((b) => b.textContent)).toEqual(['/', 'Users', 'me', 'code']);
    (rows[0]!.querySelector('button[aria-label="Use api"]') as HTMLButtonElement).click();
    expect(await chosen).toBe('/Users/me/code/api');
    expect(localStorage.getItem('orqestria.lastFolder')).toBe('/Users/me/code/api');
  });

  it('falls back to home for a missing start folder and resolves null on cancel', async () => {
    const { client: c, calls } = client();
    const chosen = openFolderPicker(c, '/Users/me/typo');
    await tick();
    await tick();
    expect(calls.map((x) => x[0])).toEqual(['/Users/me/typo', undefined]);
    const dialog = document.querySelector('dialog.folder-picker')!;
    expect(dialog.querySelector('.folder-picker__hint')!.textContent).toContain('not a Git repository root');
    [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!.click();
    expect(await chosen).toBeNull();
  });

  it('asks the runtime again with hidden folders when the box is ticked', async () => {
    const { client: c, calls } = client();
    void openFolderPicker(c);
    await tick();
    const box = document.querySelector('dialog.folder-picker input[type="checkbox"]') as HTMLInputElement;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    await tick();
    expect(calls.at(-1)).toEqual(['/Users/me', true]);
    vi.restoreAllMocks();
  });
});

describe('Location picker for a new project', () => {
  it('offers no repository shortcuts and says an empty folder becomes the project folder', async () => {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
    const { client: c } = client();
    const chosen = openLocationPicker(c, '/Users/me/code');
    await tick();
    const dialog = document.querySelector('dialog.folder-picker')!;
    expect(dialog.querySelector('h2')!.textContent).toBe('Choose where the new project goes');
    expect(dialog.querySelector('button[aria-label="Use api"]')).toBeNull();
    expect(dialog.querySelector('.folder-picker__hint')!.textContent).toBe('The new project gets its own folder in here.');
    const home = [...dialog.querySelectorAll('button')].find((b) => b.title === 'Home folder')!;
    home.click();
    await tick();
    const notes = [...dialog.querySelectorAll('.folder-picker__open')].find((b) => b.textContent === 'notes') as HTMLButtonElement;
    notes.click();
    await tick();
    expect(dialog.querySelector('.folder-picker__hint')!.textContent).toBe('This folder is empty: it becomes the project folder.');
    ([...dialog.querySelectorAll('button')].find((b) => b.textContent?.includes('Use this folder')) as HTMLButtonElement).click();
    expect(await chosen).toEqual({ path: '/Users/me/notes', empty: true });
  });
});

describe('Folder picker without a runtime', () => {
  it('says the runtime is not running and keeps "Use this folder" disabled', async () => {
    const { ApiError, RUNTIME_UNREACHABLE } = await import('../src/client/api');
    const c = { folders: async () => { throw new ApiError(502, 'runtime_unreachable', RUNTIME_UNREACHABLE, null); } } as unknown as OrqestriaClient;
    void openFolderPicker(c, '/Users/me');
    await tick();
    await tick();
    const dialog = document.querySelector('dialog.folder-picker')!;
    expect(dialog.querySelector('.folder-picker__status')!.textContent).toContain(RUNTIME_UNREACHABLE);
    expect(dialog.querySelector('.folder-picker__list')!.textContent).toContain(RUNTIME_UNREACHABLE);
    expect(([...dialog.querySelectorAll('button')].find((b) => b.textContent?.includes('Use this folder')) as HTMLButtonElement).disabled).toBe(true);
  });
});

// ---------------------------------------------------------------- Windows

const drives = ['C:\\', 'D:\\'];
const windowsListing = (path: string, entries: FolderListing['entries'] = []): FolderListing => {
  const root = /^[A-Za-z]:\\$/.test(path);
  const cut = path.lastIndexOf('\\');
  return listing(path, entries, { parent: root ? null : cut <= 2 ? path.slice(0, 3) : path.slice(0, cut), drives: root ? drives : [], home: 'C:\\Users\\me' });
};
const folderOf = (path: string, repository = false) => ({ name: path.slice(path.lastIndexOf('\\') + 1), path, repository, registered: false, blocked: null });
/** The folders of a Windows machine; each test gets its own, so one can take a drive away or add a share. */
const windowsTree = (): Record<string, FolderListing> => ({
  'C:\\Users\\me': windowsListing('C:\\Users\\me', [folderOf('C:\\Users\\me\\code')]),
  'C:\\Users\\me\\code': windowsListing('C:\\Users\\me\\code', [folderOf('C:\\Users\\me\\code\\api', true)]),
  'C:\\Users': windowsListing('C:\\Users', [folderOf('C:\\Users\\me')]),
  'C:\\': windowsListing('C:\\', [folderOf('C:\\Users')]),
  'D:\\': windowsListing('D:\\', [folderOf('D:\\Work')]),
});

function windowsClient(tree = windowsTree()): { client: OrqestriaClient; calls: Array<string | undefined> } {
  const calls: Array<string | undefined> = [];
  return {
    calls,
    client: {
      folders: async (path?: string) => {
        calls.push(path);
        const l = tree[path ?? 'C:\\Users\\me'];
        if (!l) throw new Error('No such folder');
        return l;
      },
    } as unknown as OrqestriaClient,
  };
}

const crumbs = (dialog: Element) => [...dialog.querySelectorAll('.folder-picker__crumb')].map((b) => b.textContent);
const upButton = (dialog: Element) => dialog.querySelector<HTMLButtonElement>('button[title="Parent folder"]')!;
const driveList = (dialog: Element) => dialog.querySelector<HTMLSelectElement>('select[aria-label="Drive"]')!;

describe('Folder picker on Windows', () => {
  it('breadcrumbs for C:\\Users\\me\\code', async () => {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
    const { client: c, calls } = windowsClient();
    void openFolderPicker(c, 'C:\\Users\\me\\code');
    await tick();
    const dialog = document.querySelector('dialog.folder-picker')!;
    expect(crumbs(dialog)).toEqual(['C:\\', 'Users', 'me', 'code']);
    expect(dialog.querySelectorAll('.folder-picker__sep')).toHaveLength(2);
    expect([...dialog.querySelectorAll('.folder-picker__sep')].map((s) => s.textContent)).toEqual(['\\', '\\']);
    expect((dialog.querySelector('.folder-picker__path') as HTMLInputElement).value).toBe('C:\\Users\\me\\code');

    [...dialog.querySelectorAll<HTMLButtonElement>('.folder-picker__crumb')].find((b) => b.textContent === 'me')!.click();
    await tick();
    expect(calls.at(-1)).toBe('C:\\Users\\me');
    expect(crumbs(dialog)).toEqual(['C:\\', 'Users', 'me']);
    dialog.querySelector<HTMLButtonElement>('.folder-picker__crumb')!.click();
    await tick();
    expect(calls.at(-1)).toBe('C:\\');
    expect(crumbs(dialog)).toEqual(['C:\\']);
  });

  it('opens a folder with its Windows path and picks a repository by it', async () => {
    const { client: c } = windowsClient();
    const chosen = openFolderPicker(c, 'C:\\Users\\me\\code');
    await tick();
    const dialog = document.querySelector('dialog.folder-picker')!;
    (dialog.querySelector('button[aria-label="Use api"]') as HTMLButtonElement).click();
    expect(await chosen).toBe('C:\\Users\\me\\code\\api');
    expect(localStorage.getItem('orqestria.lastFolder')).toBe('C:\\Users\\me\\code\\api');
  });

  it('keeps Up below the drive root and goes up to it', async () => {
    const { client: c, calls } = windowsClient();
    void openFolderPicker(c, 'C:\\Users');
    await tick();
    const dialog = document.querySelector('dialog.folder-picker')!;
    expect(upButton(dialog).hidden).toBe(false);
    expect(upButton(dialog).disabled).toBe(false);
    expect(driveList(dialog).hidden).toBe(true);
    upButton(dialog).click();
    await tick();
    expect(calls.at(-1)).toBe('C:\\');
  });

  it('drive list at a drive root', async () => {
    const { client: c, calls } = windowsClient();
    void openFolderPicker(c, 'C:\\');
    await tick();
    const dialog = document.querySelector('dialog.folder-picker')!;
    expect(upButton(dialog).hidden).toBe(true);
    const select = driveList(dialog);
    expect(select.hidden).toBe(false);
    expect([...select.options].map((o) => o.value)).toEqual(['C:\\', 'D:\\']);
    expect(select.value).toBe('C:\\');

    select.value = 'D:\\';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    expect(calls.at(-1)).toBe('D:\\');
    expect(crumbs(dialog)).toEqual(['D:\\']);
    expect(driveList(dialog).value).toBe('D:\\');
    expect(dialog.querySelector('.folder-picker__list')!.textContent).toContain('Work');
  });

  it('shows a network share, which no drive letter names, as the place the drive list is at', async () => {
    const share = '\\\\server\\share\\';
    const tree = windowsTree();
    tree[share] = listing(share, [], { parent: null, drives, home: 'C:\\Users\\me' });
    const { client: c } = windowsClient(tree);
    void openFolderPicker(c, share);
    await tick();
    const dialog = document.querySelector('dialog.folder-picker')!;
    expect(crumbs(dialog)).toEqual([share]);
    expect([...driveList(dialog).options].map((o) => o.value)).toEqual([share, 'C:\\', 'D:\\']);
    expect(driveList(dialog).value).toBe(share);
  });

  it('puts the drive list back on the drive that is shown when another drive cannot be opened', async () => {
    const tree = windowsTree();
    delete tree['D:\\'];
    const { client: c, calls } = windowsClient(tree);
    void openFolderPicker(c, 'C:\\');
    await tick();
    const dialog = document.querySelector('dialog.folder-picker')!;
    const select = driveList(dialog);
    select.value = 'D:\\';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    expect(calls.at(-1)).toBe('D:\\');
    // The error is said, the folder shown is still C:\, and so is the drive the list names.
    expect(dialog.querySelector('.folder-picker__status')!.textContent).toContain('No such folder');
    expect(crumbs(dialog)).toEqual(['C:\\']);
    expect(dialog.querySelector('.folder-picker__list')!.textContent).toContain('Users');
    expect(driveList(dialog).value).toBe('C:\\');
    expect(upButton(dialog).hidden).toBe(true);
  });

  it('has no drive list on a POSIX root, where Up is simply off', async () => {
    const root = listing('/', [], { home: '/Users/me' });
    const c = { folders: async () => root } as unknown as OrqestriaClient;
    void openFolderPicker(c, '/');
    await tick();
    const dialog = document.querySelector('dialog.folder-picker')!;
    expect(driveList(dialog).hidden).toBe(true);
    expect(upButton(dialog).hidden).toBe(false);
    expect(upButton(dialog).disabled).toBe(true);
    expect(crumbs(dialog)).toEqual(['/']);
  });
});
