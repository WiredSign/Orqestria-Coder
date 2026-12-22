/**
 * The Mac's own folder dialog, for the setup assistant's "New project" location. A web page cannot
 * learn the absolute path of a folder picked in the browser's file dialog, but the runtime runs on
 * the person's Mac, so it opens the system dialog itself, which also lets them make a new folder.
 * macOS only; elsewhere (and when the page is opened from another machine) the page uses its own
 * folder browser.
 */
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { runProcess } from '@orqestria/providers';
import type { ShellKind } from './shellNotifier.ts';

export interface ChosenFolder {
  /** False when no dialog could be opened: the page falls back to its own folder browser. */
  opened: boolean;
  /** Null when the person cancelled. */
  path: string | null;
  /** The folder has nothing in it, not even hidden files: it becomes the project folder itself. */
  empty: boolean;
}

/** Shows the dialog and resolves with the chosen folder, null when cancelled. */
export type FolderDialog = (prompt: string, start: string) => Promise<string | null>;

// JavaScript for Automation. The dialog belongs to osascript itself, so macOS asks for no
// Automation permission; activate() brings it in front of the browser.
const SCRIPT = `function run(argv) {
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  app.activate();
  try {
    return app.chooseFolder({ withPrompt: argv[0], defaultLocation: Path(argv[1]) }).toString();
  } catch (error) {
    if (error.errorNumber === -128) return '';
    throw error;
  }
}`;

// The same dialog for a program: an app bundle or a program file (launch/installedPrograms.ts).
const FILE_SCRIPT = `function run(argv) {
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  app.activate();
  try {
    return app.chooseFile({ withPrompt: argv[0], defaultLocation: Path(argv[1]), ofType: ['com.apple.application-bundle', 'public.unix-executable'] }).toString();
  } catch (error) {
    if (error.errorNumber === -128) return '';
    throw error;
  }
}`;

/** Long enough for anyone; a dialog left open is closed after this and counts as cancelled. */
const DIALOG_TIMEOUT_MS = 30 * 60_000;

export const macFolderDialog: FolderDialog = async (prompt, start) => {
  const result = await runProcess('osascript', ['-l', 'JavaScript', '-e', SCRIPT, prompt, start], { cwd: homedir(), timeoutMs: DIALOG_TIMEOUT_MS });
  if (result.timedOut) return null;
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `osascript exited with ${result.exitCode}`);
  const path = result.stdout.trim();
  return path ? path : null;
};

export const macProgramDialog: FolderDialog = async (prompt, start) => {
  const result = await runProcess('osascript', ['-l', 'JavaScript', '-e', FILE_SCRIPT, prompt, start], { cwd: homedir(), timeoutMs: DIALOG_TIMEOUT_MS });
  if (result.timedOut) return null;
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `osascript exited with ${result.exitCode}`);
  const path = result.stdout.trim();
  return path ? path : null;
};

/** The folder itself if it exists, else its nearest existing parent, else the home folder. */
async function existingFolder(path: string, home: string): Promise<string> {
  for (let p = path; ; p = dirname(p)) {
    try {
      if ((await stat(p)).isDirectory()) return p;
    } catch {
      // not there: try the parent
    }
    if (dirname(p) === p) return home;
  }
}

async function isEmpty(path: string): Promise<boolean> {
  try {
    return (await readdir(path)).length === 0;
  } catch {
    return false;
  }
}

/**
 * Opens the dialog at `start` (or the nearest folder that exists). One dialog at a time: a second
 * request while one is open waits for the same answer.
 */
export class NativeFolderChooser {
  private readonly deps: { platform: NodeJS.Platform; shell?: ShellKind | null; home: string; dialog: FolderDialog };
  private pending: Promise<ChosenFolder> | null = null;

  constructor(deps: { platform: NodeJS.Platform; shell?: ShellKind | null; home: string; dialog: FolderDialog }) {
    this.deps = deps;
  }

  choose(prompt: string, start: string | null): Promise<ChosenFolder> {
    if (this.deps.platform !== 'darwin' && this.deps.shell !== 'windows') return Promise.resolve({ opened: false, path: null, empty: false });
    this.pending ??= this.open(prompt, start).finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  private async open(prompt: string, start: string | null): Promise<ChosenFolder> {
    const from = await existingFolder(start ?? this.deps.home, this.deps.home);
    let path: string | null;
    try {
      path = await this.deps.dialog(prompt, from);
    } catch {
      return { opened: false, path: null, empty: false };
    }
    return path ? { opened: true, path, empty: await isEmpty(path) } : { opened: true, path: null, empty: false };
  }
}
