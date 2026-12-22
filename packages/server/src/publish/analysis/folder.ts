/**
 * Reading the exported folder, and the one invariant the whole analysis rests on: it never reads a
 * secret. The walk lists regular files only (a symbolic link is neither followed nor listed), a file
 * whose name starts with `.env` is not listed unless it is `.env.example` or `.env.sample`, and a
 * `Folder` reads nothing the walk did not list. So no code written against a `Folder` can read a
 * `.env`, by mistake or through a link. The two example files hold names and example values; callers
 * take the few values that decide a field (a database kind, a port) and keep no value in a result.
 */
import { type Dirent, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', '.venv', 'venv', '__pycache__']);
const MAX_FILES = 20_000;
const MAX_DEPTH = 12;
const MAX_TEXT_BYTES = 1024 * 1024;
const ENV_EXAMPLES = new Set(['.env.example', '.env.sample']);

/**
 * `.env`, `.env.local`, `.env.production`, `.envrc`: anything that starts with `.env` may hold secrets, except the two example files.
 * Names are compared in lower case: on a case-insensitive file system (macOS, Windows) `.ENV` is `.env`, and `.ENV.EXAMPLE` is an example.
 */
export const isSecretFile = (name: string): boolean => {
  const lower = name.toLowerCase();
  return lower.startsWith('.env') && !ENV_EXAMPLES.has(lower);
};

/** The regular files below `root` (not links, not the secret files), as sorted paths relative to it. */
export function listFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (relative: string, depth: number): void => {
    if (depth > MAX_DEPTH || files.length >= MAX_FILES) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(join(root, relative), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const path = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path, depth + 1);
      } else if (entry.isFile() && !isSecretFile(entry.name)) {
        files.push(path);
      }
    }
  };
  walk('', 0);
  return files;
}

function readText(path: string): string | null {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.size <= MAX_TEXT_BYTES ? readFileSync(path, 'utf8') : null;
  } catch {
    return null;
  }
}

function parseJson(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** A folder of the export (the whole of it, or a package inside it), seen through the files the walk listed. */
export interface Folder {
  /** Absolute path. */
  abs: string;
  /** Paths relative to this folder. */
  files: string[];
  has(path: string): boolean;
  text(path: string): string | null;
  json(path: string): Record<string, unknown> | null;
  /** A path of this folder as the evidence line names it: relative to the whole export. */
  at(path: string): string;
  sub(directory: string): Folder;
}

export function openFolder(root: string, prefix: string, files: string[]): Folder {
  const listed = new Set(files);
  const folder: Folder = {
    abs: prefix === '' ? root : join(root, prefix),
    files,
    has: (path) => listed.has(path),
    text: (path) => (listed.has(path) ? readText(join(root, prefix, path)) : null),
    json: (path) => parseJson(folder.text(path)),
    at: (path) => (prefix === '' ? path : `${prefix}/${path}`),
    sub: (directory) => openFolder(root, prefix === '' ? directory : `${prefix}/${directory}`, files.filter((f) => f.startsWith(`${directory}/`)).map((f) => f.slice(directory.length + 1))),
  };
  return folder;
}

// --- Env example files -------------------------------------------------------------------------

export interface EnvLine { name: string; value: string; commented: boolean; file: string }

function parseEnvFile(text: string, file: string): EnvLine[] {
  const lines: EnvLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const match = /^\s*(#\s*)?(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(raw);
    if (!match) continue;
    const value = match[3]!.trim();
    const quoted = /^(["'])(.*)\1/.exec(value);
    lines.push({ name: match[2]!, value: quoted ? quoted[2]! : value.replace(/\s+#.*$/, ''), commented: match[1] !== undefined, file });
  }
  return lines;
}

/** The lines of `.env.example` and `.env.sample` in the app folder and, when it is a package, in the export's root. */
export function exampleLines(app: Folder, repo: Folder): EnvLine[] {
  const folders = app === repo ? [repo] : [app, repo];
  return folders.flatMap((folder) => [...ENV_EXAMPLES].flatMap((name) => {
    const text = folder.text(name);
    return text === null ? [] : parseEnvFile(text, folder.at(name));
  }));
}

const BUILT_IN_ENV = new Set(['MODE', 'DEV', 'PROD', 'SSR', 'BASE_URL']);

/** The env names a source or config file reads: `process.env.X`, `import.meta.env.X` and PHP's `env('X')`. */
export function envNamesInCode(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/\b(?:process\.env|import\.meta\.env)\.([A-Za-z_][A-Za-z0-9_]*)/g)) found.add(match[1]!);
  for (const match of text.matchAll(/\benv\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g)) found.add(match[1]!);
  return [...found].filter((name) => !BUILT_IN_ENV.has(name));
}

