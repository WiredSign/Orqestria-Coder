/**
 * Programs installed as apps rather than on PATH: a game engine, a 3D tool, an editor the person
 * installed from its maker (Epic's launcher, Unity Hub, a disk image). A recipe names such a
 * program by its executable's name; when it is not on PATH, "Open project" looks for an app bundle
 * that carries it and puts that folder on PATH. Several copies (two engine versions) are offered
 * to the person, who may also show the program once; that choice stays on this computer.
 */
import { accessSync, constants, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';

const SETTING_KEY = 'launch:program-locations';
/** Deep enough for an engine under its launcher's folder (`Epic Games/UE_5.4/Engine/Binaries/Mac/…app`). */
const DEPTH = 6;

export interface InstalledPrograms {
  /** Puts each of `names` on PATH that the person showed, or that exactly one app carries; gives the names several apps carry, with their programs. */
  locate(names: string[]): Promise<Record<string, string[]>>;
  /** Saves the person's choice for `name`: the app at `path` must carry it, or `path` is the program file itself. Gives the program file. */
  choose(name: string, path: string): string;
  /** Apps of chosen or found programs inside the home folder, which the sandbox otherwise hides. */
  readable(): string[];
}

function executable(path: string): boolean {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
}

/** The program file `name` inside the app bundles under `roots`, each once; never inside another app's bundle. */
export async function appsCarrying(name: string, roots: string[], depth = DEPTH): Promise<string[]> {
  const found: string[] = [];
  const walk = async (folder: string, left: number): Promise<void> => {
    let entries;
    try { entries = await readdir(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      // Hidden folders hold an updater's old copies, never the app the person uses.
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const path = join(folder, entry.name);
      if (entry.name.endsWith('.app')) {
        const program = join(path, 'Contents', 'MacOS', name);
        // The exact name: a Mac's disk ignores case, so `electron` would otherwise match another product's `Electron`.
        if (executable(program) && (await readdir(dirname(program)).catch(() => [] as string[])).includes(name)) found.push(program);
      } else if (left > 1) {
        await walk(path, left - 1);
      }
    }
  };
  for (const root of roots) await walk(root, depth);
  return found;
}

/** The folders apps are installed in; elsewhere than a Mac, only programs on PATH count. */
export function appRoots(home: string, platform: NodeJS.Platform = process.platform): string[] {
  // shortcut: Linux and Windows have no app bundles to search, the person puts such programs on PATH; add their install folders when someone needs them.
  return platform === 'darwin' ? ['/Applications', join(home, 'Applications'), '/Users/Shared'] : [];
}

export function createInstalledPrograms(d: { db: DatabaseSync; home: string; roots?: string[]; env?: NodeJS.ProcessEnv }): InstalledPrograms {
  const env = d.env ?? process.env;
  const roots = d.roots ?? appRoots(d.home);
  const used = new Set<string>();
  const saved = (): Record<string, string> => {
    const row = d.db.prepare('SELECT value FROM settings WHERE key = ?').get(SETTING_KEY) as { value: string } | undefined;
    try { return row ? JSON.parse(row.value) as Record<string, string> : {}; } catch { return {}; }
  };
  const onPath = (program: string): void => {
    used.add(program);
    const folder = dirname(program);
    const folders = (env.PATH ?? '').split(delimiter).filter(Boolean);
    if (!folders.includes(folder)) env.PATH = [...folders, folder].join(delimiter);
  };
  return {
    async locate(names) {
      const shown = saved();
      const choices: Record<string, string[]> = {};
      for (const name of names) {
        const chosen = shown[name];
        if (chosen && executable(chosen)) { onPath(chosen); continue; }
        const found = await appsCarrying(name, roots);
        if (found.length === 1) onPath(found[0]!);
        else if (found.length > 1) choices[name] = found;
      }
      return choices;
    },
    choose(name, path) {
      const target = resolve(path);
      const program = target.endsWith('.app') ? join(target, 'Contents', 'MacOS', name) : target;
      if (basename(program) !== name || !executable(program)) throw new DomainError('validation_error', m.srv_launch_program_not_carried({ path: target, name }));
      d.db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
        .run(SETTING_KEY, JSON.stringify({ ...saved(), [name]: program }), new Date().toISOString());
      onPath(program);
      return program;
    },
    readable() {
      return [...used].filter((program) => !relative(d.home, program).startsWith('..')).map((program) => {
        // The outermost app holds what the program reads beside itself.
        const parts = relative(d.home, program).split(sep);
        const app = parts.findIndex((part) => part.endsWith('.app'));
        return app >= 0 ? join(d.home, ...parts.slice(0, app + 1)) : dirname(program);
      });
    },
  };
}

/** Opens the computer's own dialog to pick an app or program file; null when the person cancels. */
export type ProgramDialog = (prompt: string, start: string) => Promise<string | null>;

/** The person shows where `name` is: a copy from the plan's list (`path`), or one picked in the Mac dialog. Null when cancelled. */
export async function showProgram(programs: Pick<InstalledPrograms, 'choose'>, name: string, path: string | undefined, o: { platform: NodeJS.Platform; dialog: ProgramDialog }): Promise<string | null> {
  if (path) return programs.choose(name, path);
  if (o.platform !== 'darwin') throw new DomainError('validation_error', m.srv_launch_program_no_dialog({ name }));
  const picked = await o.dialog(m.srv_launch_program_dialog_prompt({ name }), '/Applications');
  return picked ? programs.choose(name, picked) : null;
}
