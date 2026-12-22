/**
 * The macOS admin prompt: `osascript` runs one shell script `with administrator privileges`, and
 * macOS shows its own password dialog with Orqestria's reason. Only the host side calls this;
 * an agent's sandbox denies Apple events, so an agent cannot open the prompt.
 */
import { runProcess } from '@orqestria/providers';
import { EnvironmentDeclined, EnvironmentFailure } from './provider.ts';

export type AdminRunner = (script: string, prompt: string, timeoutMs: number, signal: AbortSignal) => Promise<{ exitCode: number; output: string }>;

/** The process call the runner needs; runProcess by default. */
export type AdminProcess = (binary: string, args: string[], options: { timeoutMs: number; signal: AbortSignal }) => Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>;

/** A double-quoted AppleScript string literal. */
export function appleScriptString(text: string): string {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** One single-quoted POSIX shell word. */
export function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

export function adminAppleScript(script: string, prompt: string): string {
  return `do shell script ${appleScriptString(script)} with administrator privileges with prompt ${appleScriptString(prompt)}`; // i18n-ignore: diagnostic or command text, not shown to the person
}

const defaultProcess: AdminProcess = (binary, args, options) => runProcess(binary, args, { cwd: '/', ...options });

export function macAdminRunner(run: AdminProcess = defaultProcess): AdminRunner {
  return async (script, prompt, timeoutMs, signal) => {
    const result = await run('osascript', ['-e', adminAppleScript(script, prompt)], { timeoutMs, signal });
    if (result.timedOut) throw new EnvironmentFailure('timeout');
    if (result.exitCode === 0) return { exitCode: 0, output: result.stdout };
    // "execution error: User canceled. (-128)" when the person closes the dialog; otherwise the
    // script's own exit code in the last parentheses.
    const code = /\((-?\d+)\)\s*$/.exec(result.stderr.trim())?.[1];
    if (code === '-128') throw new EnvironmentDeclined();
    return { exitCode: code ? Number(code) : (result.exitCode ?? 1), output: result.stderr };
  };
}
