/**
 * A folder macOS keeps from Orqestria (Mac app design, "Folder access prompts are accepted"). Inside
 * the app, macOS asks once before Orqestria reads a project in Documents, Desktop, Downloads, iCloud
 * Drive or on another drive; after a "Don't Allow" every read fails with "Operation not permitted".
 * The HTTP layer turns such a failure into `folder_access_denied`, and the page offers to open
 * Privacy & Security › Files and Folders, where the person allows it.
 */
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, win32 } from 'node:path';
import { m } from '@orqestria/i18n';
import { runProcess } from '@orqestria/providers';
import { DomainError } from './errors.ts';

export const PRIVACY_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders';

/** The path git names in front of the refusal: `'/Users/a/Documents/app/.git/HEAD': Operation not permitted`. */
const NAMED_PATH = /'(\/[^']+)':\s*Operation not permitted/;

/**
 * The places Files and Folders asks about: Desktop, Documents, Downloads, iCloud Drive and other
 * drives. EPERM anywhere else (another user's file, a locked file, a system path) is not a
 * question for Privacy & Security.
 */
function isAskedAbout(path: string, home: string): boolean {
  const roots = ['Desktop', 'Documents', 'Downloads', join('Library', 'Mobile Documents')].map((folder) => join(home, folder));
  return path.startsWith('/Volumes/') || roots.some((root) => path === root || path.startsWith(`${root}/`));
}

/** The error to answer with when macOS refused a folder, or null for any other failure. */
export function folderAccessError(error: unknown, platform: NodeJS.Platform = process.platform, home: string = homedir()): DomainError | null {
  if (platform !== 'darwin' || !(error instanceof Error)) return null;
  const { code, path, syscall } = error as NodeJS.ErrnoException;
  let denied: string | undefined;
  // A file call names its path; EPERM elsewhere (signalling another user's process) is not about a folder.
  if (code === 'EPERM' && typeof path === 'string' && !syscall?.startsWith('spawn')) denied = path;
  // Git says it in its own words; any other error keeps its code and details.
  else if (error instanceof DomainError && error.code === 'git_error') denied = NAMED_PATH.exec(error.message)?.[1];
  return denied !== undefined && isAskedAbout(denied, home) ? new DomainError('folder_access_denied', m.srv_core_folder_access_denied(), { path: denied }) : null;
}

/** Opens System Settings › Privacy & Security › Files and Folders. */
export async function openSystemSettings(url: string): Promise<void> {
  await runProcess('open', [url], { cwd: homedir(), timeoutMs: 15_000 }); // i18n-ignore: the command
}

export interface OpenFolderDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  run?: typeof runProcess;
  toWindowsShell?: (path: string) => void;
}

/** Opens an existing folder in Finder (macOS), File Explorer (Windows) or the desktop file manager (Linux). */
export async function openInFileManager(path: string, deps: OpenFolderDeps = {}): Promise<void> {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new DomainError('not_found', m.srv_core_folder_missing({ path }));
  }
  if (!info.isDirectory()) {
    throw new DomainError('validation_error', m.srv_core_folder_not_folder({ path }));
  }
  if (deps.toWindowsShell) {
    deps.toWindowsShell(path);
    return;
  }
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? runProcess;
  if (platform === 'win32') {
    const env = deps.env ?? process.env;
    const root = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
    // explorer.exe often exits with 1 even after opening the window; only a spawn/timeout failure is an error.
    const res = await run(win32.join(root, 'explorer.exe'), [path], { cwd: homedir(), timeoutMs: 15_000, platform: 'win32' }); // i18n-ignore: the command
    if (res.exitCode === null || res.timedOut) {
      throw new DomainError('internal_error', m.srv_core_folder_open_failed({ path }));
    }
    return;
  }
  const binary = platform === 'darwin' ? 'open' : 'xdg-open'; // i18n-ignore: the command
  const res = await run(binary, [path], { cwd: homedir(), timeoutMs: 15_000 });
  if (res.exitCode !== 0) {
    throw new DomainError('internal_error', m.srv_core_folder_open_failed({ path }));
  }
}
