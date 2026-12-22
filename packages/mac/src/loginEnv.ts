/**
 * The person's login-shell environment (Mac app design, "Decisions"). An app started from Finder
 * gets a minimal PATH without Homebrew or ~/.local/bin, so the shell reads the login shell's
 * environment once, as VS Code does, and gives it to the runtime: the agent CLIs and tools installed
 * the usual ways are then found. `env -0` separates variables with NUL, so whatever the login
 * shell prints on its way (a banner, a warning from an rc file) cannot be mistaken for a variable.
 */
import { spawn } from 'node:child_process';

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function parseEnvZero(output: string): Record<string, string> {
  const env: Record<string, string> = {};
  const parts = output.split('\0');
  for (const [i, part] of parts.entries()) {
    // The first part may carry what the shell printed before env started: it begins at the first
    // line that looks like NAME=, and keeps the lines after it (a value may hold newlines).
    const entry = i === 0 ? part.slice(Math.max(0, part.search(/(^|\n)[A-Za-z_][A-Za-z0-9_]*=/))).replace(/^\n/, '') : part;
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const name = entry.slice(0, eq);
    if (NAME.test(name)) env[name] = entry.slice(eq + 1);
  }
  return env;
}

/**
 * The runtime's environment: the login shell's (or the app's own when there is none), with the
 * ORQESTRIA_ settings of the app's own environment only. The shell works out the data folder from
 * its own environment (dataFolder.ts), so an ORQESTRIA_HOME in an rc file must not send the runtime
 * to another folder than the one whose token the window uses.
 */
export function runtimeEnv(login: Record<string, string> | null, own: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(login ?? own)) if (value !== undefined && !name.startsWith('ORQESTRIA_')) env[name] = value;
  for (const [name, value] of Object.entries(own)) if (value !== undefined && name.startsWith('ORQESTRIA_')) env[name] = value;
  // With it set, an Electron app an agent starts (an editor's command-line tool) would run as plain Node.
  delete env.ELECTRON_RUN_AS_NODE;
  if (own.APPDIR) withoutAppImage(env, own.APPDIR);
  return env;
}

/** What the AppImage starter sets for the app itself (its AppRun): its variables, and the app's folder in the search paths. */
const APPIMAGE_VARIABLES = ['APPDIR', 'APPIMAGE', 'ARGV0', 'OWD'];
const SEARCH_PATHS = ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR'];

/**
 * The Linux app runs from its mounted AppImage, whose starter puts that folder first in PATH and the
 * library and data paths. The runtime and its agents must not find the app's own files there, and
 * the folder is gone after the app quits or updates.
 */
function withoutAppImage(env: Record<string, string>, appDir: string): void {
  for (const name of APPIMAGE_VARIABLES) delete env[name];
  for (const name of SEARCH_PATHS) {
    const value = env[name];
    if (value === undefined) continue;
    const kept = value.split(':').filter((entry) => entry && entry !== appDir && !entry.startsWith(`${appDir}/`)).join(':');
    if (kept) env[name] = kept;
    else delete env[name];
  }
}

type Run = (shell: string, args: string[], timeoutMs: number) => Promise<string>;

const MAX_OUTPUT = 4 * 1024 * 1024;

/**
 * Runs the login shell with nothing on its input (an rc file that reads input would wait forever)
 * and kills it outright when it does not finish in time (one that ignores a polite stop stays).
 */
export const runShell: Run = (shell, args, timeoutMs) => new Promise((resolve, reject) => {
  const child = spawn(shell, args, { stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  let done = false;
  const finish = (error: Error | null) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    if (error) reject(error);
    else resolve(out);
  };
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    finish(new Error('timeout')); // i18n-ignore: internal
  }, timeoutMs);
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    out += chunk;
    if (out.length > MAX_OUTPUT) {
      child.kill('SIGKILL');
      finish(new Error('too much output')); // i18n-ignore: internal
    }
  });
  child.on('error', finish);
  child.on('close', (code) => finish(code === 0 ? null : new Error(`exit ${code}`))); // i18n-ignore: internal
});

/** The person's login shell: theirs when named, else the system's usual one (zsh on a Mac, sh on Linux). */
export function loginShell(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  return env.SHELL || (platform === 'darwin' ? '/bin/zsh' : '/bin/sh');
}

/** The login shell's environment, or null when it did not answer in time or failed. */
export async function readLoginEnv(o: { shell?: string; run?: Run; timeoutMs?: number } = {}): Promise<Record<string, string> | null> {
  const shell = o.shell ?? loginShell(process.env, process.platform);
  const timeoutMs = o.timeoutMs ?? 10_000;
  const run = o.run ?? runShell;
  let timer: NodeJS.Timeout | undefined;
  try {
    const output = await Promise.race([
      run(shell, ['-ilc', 'env -0'], timeoutMs), // i18n-ignore: the command
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
    ]);
    const env = parseEnvZero(output);
    return Object.keys(env).length ? env : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
