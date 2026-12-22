/**
 * Folder browser for "Register a project". The runtime lists folder names (GET /api/fs/folders);
 * Git repository roots are marked and can be chosen with one click, and folders that cannot be
 * registered (temp directories, the Orqestria data folder) say why. Opens on top of the project
 * dialog and resolves with the chosen absolute path, or null when cancelled.
 *
 * openLocationPicker is the same browser for a new project's location (where the setup assistant
 * cannot open the Mac's own dialog): any folder will do, and an empty one becomes the project folder.
 *
 * Paths come in the runtime's style: `/Users/me` or, on Windows, `C:\Users\me`. The breadcrumbs
 * start at the root (`/` or `C:\`); at a drive root, which has no parent folder, a list of the
 * machine's drives takes the place of the Up button.
 */
import { m } from '@orqestria/i18n';
import { ApiError, type OrqestriaClient, type FolderListing } from '../src/client/api';
import { h, icon } from '../src/dom';
import { isAbsolutePath, pathParts } from '../src/paths';

const LAST_KEY = 'orqestria.lastFolder';

function remembered(): string | undefined {
  try {
    return localStorage.getItem(LAST_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

function remember(path: string): void {
  try {
    localStorage.setItem(LAST_KEY, path);
  } catch {
    // storage unavailable: start at home next time
  }
}

/** "12 folders, 2 Git repositories (first 1000 shown)." under the list. */
function folderStatus(count: number, repos: number, truncated: boolean): string {
  const folders = m.shell_folder_count({ count });
  if (!repos) return truncated ? m.shell_folder_status_truncated({ folders }) : m.shell_folder_status({ folders });
  const found = m.shell_folder_repo_count({ count: repos });
  return truncated ? m.shell_folder_status_repos_truncated({ folders, repos: found }) : m.shell_folder_status_repos({ folders, repos: found });
}

export interface PickedFolder {
  path: string;
  /** Nothing in it at all, hidden files included. */
  empty: boolean;
}

export function openFolderPicker(client: OrqestriaClient, start?: string): Promise<string | null> {
  return pickFolder(client, start, 'repository').then((picked) => picked?.path ?? null);
}

export function openLocationPicker(client: OrqestriaClient, start?: string): Promise<PickedFolder | null> {
  return pickFolder(client, start, 'location');
}

/**
 * Where a new project goes: the Mac's own folder dialog (where a new folder can be made) when the
 * page runs on the Mac the runtime runs on; Orqestria's folder browser otherwise, or when the
 * dialog cannot be opened. `start` may be written with `~`.
 */
export async function chooseProjectLocation(client: OrqestriaClient, start: string | undefined, mac: boolean): Promise<PickedFolder | null> {
  const host = window.location.hostname;
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(host) || host.endsWith('.localhost'); // i18n-ignore: host names
  if (mac && local) {
    try {
      const chosen = await client.setupChooseFolder(start);
      if (chosen.opened) return chosen.path ? { path: chosen.path, empty: chosen.empty } : null;
    } catch {
      // the runtime could not open it: Orqestria's own browser below
    }
  }
  return openLocationPicker(client, start && isAbsolutePath(start) ? start : undefined);
}

function pickFolder(client: OrqestriaClient, start: string | undefined, purpose: 'repository' | 'location'): Promise<PickedFolder | null> {
  const forLocation = purpose === 'location';
  return new Promise((resolve) => {
    let listing: FolderListing | null = null;
    let showHidden = false;
    let result: PickedFolder | null = null;

    const dialog = h('dialog', { class: 'cai-dialog cai-dialog--wide folder-picker', 'aria-labelledby': 'folder-picker-title' });
    const crumbs = h('nav', { class: 'folder-picker__crumbs', 'aria-label': m.shell_folder_current() });
    const list = h('ul', { class: 'folder-picker__list', 'aria-label': m.shell_folder_list() });
    const status = h('p', { class: 'folder-picker__status', role: 'status', 'aria-live': 'polite' });
    const typed = h('input', { type: 'text', class: 'folder-picker__path', 'aria-label': m.shell_folder_path(), spellcheck: 'false', autocomplete: 'off' });
    const go = h('button', { type: 'button', class: 'cai-button' }, m.shell_folder_go());
    const home = h('button', { type: 'button', class: 'cai-button', title: m.shell_folder_home() }, icon('bx-home'), h('span', { class: 'visually-hidden' }, m.shell_folder_home()));
    const up = h('button', { type: 'button', class: 'cai-button', title: m.shell_folder_parent() }, icon('bx-up-arrow-alt'), h('span', { class: 'visually-hidden' }, m.shell_folder_parent()));
    // Windows, at a drive root: the drives take the place of Up.
    const driveList = h('select', { class: 'folder-picker__drives', 'aria-label': m.shell_folder_drive() });
    driveList.hidden = true;
    const hidden = h('input', { type: 'checkbox' });
    const cancel = h('button', { type: 'button', class: 'cai-button' }, m.common_cancel());
    // Disabled until a folder listing has loaded.
    const choose = h('button', { type: 'button', class: 'cai-button cai-button--dark', disabled: true }, icon('bx-check'), m.shell_folder_use_this());
    const hint = h('span', { class: 'folder-picker__hint' });

    const pick = (path: string, empty: boolean) => {
      result = { path, empty };
      remember(path);
      dialog.close();
    };

    const load = async (path?: string) => {
      status.textContent = m.common_loading();
      try {
        listing = await client.folders(path, showHidden);
      } catch (error) {
        // A start path that no longer exists (or a half-typed one) falls back to the home folder.
        const message = error instanceof ApiError ? error.message : String(error);
        if (!listing && path && !(error instanceof ApiError && error.code === 'runtime_unreachable')) return load(undefined);
        status.textContent = message;
        status.classList.add('is-error');
        // The folder shown has not changed: neither has the drive the list names (it holds the one just tried).
        if (listing) showDrives(listing);
        if (!listing) list.replaceChildren(h('li', { class: 'folder-picker__empty' }, message));
        return;
      }
      render();
    };

    /** The drive list names the drive of the folder shown, or is hidden where Up works. */
    const showDrives = (l: FolderListing) => {
      const atDriveRoot = l.parent === null && l.drives.length > 0;
      driveList.hidden = !atDriveRoot;
      if (!atDriveRoot) return;
      const { root } = pathParts(l.path);
      // A network share is no drive of the list; it is shown first so the list says where this is.
      const here = l.drives.find((drive) => drive.toLowerCase() === root.toLowerCase()) ?? null;
      driveList.replaceChildren(...(here ? l.drives : [root, ...l.drives]).map((drive) => h('option', { value: drive }, drive)));
      driveList.value = here ?? root;
    };

    const render = () => {
      if (!listing) return;
      status.classList.remove('is-error');
      const l = listing;
      typed.value = l.path;
      const { root: rootPath, parts } = pathParts(l.path);
      up.hidden = l.parent === null && l.drives.length > 0;
      up.disabled = l.parent === null;
      showDrives(l);

      crumbs.replaceChildren();
      const sep = rootPath.includes('\\') ? '\\' : '/';
      const top = rootPath || '/';
      const root = h('button', { type: 'button', class: 'folder-picker__crumb' }, top);
      root.addEventListener('click', () => void load(top));
      crumbs.appendChild(root);
      parts.forEach((part, i) => {
        const target = `${top}${parts.slice(0, i + 1).join(sep)}`;
        const last = i === parts.length - 1;
        const crumb = h('button', { type: 'button', class: 'folder-picker__crumb', ...(last ? { 'aria-current': 'location' } : {}) }, part);
        crumb.addEventListener('click', () => void load(target));
        if (i > 0) crumbs.appendChild(h('span', { class: 'folder-picker__sep', 'aria-hidden': 'true' }, sep));
        crumbs.appendChild(crumb);
      });

      list.replaceChildren();
      for (const entry of l.entries) {
        const open = h('button', { type: 'button', class: 'folder-picker__open', title: m.shell_folder_open({ name: entry.name }) },
          icon(entry.repository ? 'bx-git-repo-forked' : 'bx-folder', entry.repository ? 'is-repo' : ''),
          h('span', { class: 'folder-picker__name' }, entry.name));
        open.addEventListener('click', () => void load(entry.path));
        const badges = h('span', { class: 'folder-picker__badges' },
          entry.repository ? h('span', { class: 'kb-pill kb-pill--indigo' }, m.shell_folder_badge_repo()) : null,
          entry.registered ? h('span', { class: 'kb-pill kb-pill--green' }, m.shell_folder_badge_registered()) : null,
          entry.blocked ? h('span', { class: 'kb-pill kb-pill--gray', title: entry.blocked }, m.shell_folder_badge_blocked()) : null);
        const row = h('li', { class: 'folder-picker__row' }, open, badges);
        // A new project's location is chosen by opening it, so its emptiness is known.
        if (!forLocation && entry.repository && !entry.blocked && !entry.registered) {
          const use = h('button', { type: 'button', class: 'cai-button cai-button--small', 'aria-label': m.shell_folder_use_named({ name: entry.name }) }, m.shell_folder_use());
          use.addEventListener('click', () => pick(entry.path, false));
          row.appendChild(use);
        }
        list.appendChild(row);
      }
      if (!l.entries.length) list.appendChild(h('li', { class: 'folder-picker__empty' }, showHidden ? m.shell_folder_empty() : m.shell_folder_empty_hidden()));

      const repos = l.entries.filter((e) => e.repository).length;
      status.textContent = folderStatus(l.entries.length, repos, l.truncated);

      if (forLocation) {
        choose.disabled = Boolean(l.blocked);
        hint.textContent = l.blocked
          ? m.shell_folder_hint_blocked({ reason: l.blocked })
          : l.empty
            ? m.shell_folder_hint_location_empty()
            : m.shell_folder_hint_location();
        hint.className = `folder-picker__hint${l.blocked ? '' : ' is-ok'}`;
        return;
      }
      choose.disabled = Boolean(l.blocked) || l.registered;
      hint.textContent = l.blocked
        ? m.shell_folder_hint_blocked({ reason: l.blocked })
        : l.registered
          ? m.shell_folder_hint_registered()
          : l.repository
            ? m.shell_folder_hint_repo()
            : m.shell_folder_hint_not_repo();
      hint.className = `folder-picker__hint${l.repository && !l.blocked && !l.registered ? ' is-ok' : ''}`;
    };

    go.addEventListener('click', () => void load(typed.value.trim() || undefined));
    typed.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void load(typed.value.trim() || undefined);
      }
    });
    home.addEventListener('click', () => void load(listing?.home));
    up.addEventListener('click', () => {
      if (listing?.parent) void load(listing.parent);
    });
    driveList.addEventListener('change', () => void load(driveList.value));
    hidden.addEventListener('change', () => {
      showHidden = hidden.checked;
      void load(listing?.path);
    });
    cancel.addEventListener('click', () => dialog.close());
    choose.addEventListener('click', () => {
      if (listing) pick(listing.path, listing.empty);
    });
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(result);
    });

    dialog.append(
      h('h2', { id: 'folder-picker-title' }, forLocation ? m.shell_folder_title_location() : m.shell_folder_title()),
      h('div', { class: 'folder-picker__bar' }, home, up, driveList, typed, go),
      crumbs,
      list,
      status,
      h('label', { class: 'cai-check' }, hidden, ` ${m.shell_folder_show_hidden()}`),
      h('div', { class: 'folder-picker__footer' }, hint, h('div', { class: 'cai-dialog__actions' }, cancel, choose)),
    );
    document.body.appendChild(dialog);
    dialog.showModal();
    void load(start || remembered());
  });
}
