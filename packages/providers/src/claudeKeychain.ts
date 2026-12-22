import { isAbsolute } from 'node:path';
import { runProcess } from './process.ts';

/**
 * Apple's security.c uses a 4096-byte readline buffer. Its split_line parser (not a shell)
 * accepts backslash-escaped quotes/backslashes inside quoted arguments. Keep the entire stdin
 * command below that limit; never fall back to credentials in process arguments.
 * https://github.com/apple-oss-distributions/Security/blob/main/SecurityTool/macOS/security.c
 */
function commandFor(service: string, account: string, home: string, encoded: string): string | null {
  if (!/^Claude Code-credentials(?:-[a-f0-9]{8})?$/.test(service)
    || !/^[a-zA-Z0-9._-]+$/.test(account) || !isAbsolute(home) || /[\r\n\0]/.test(home)
    || /[\r\n\0]/.test(encoded)) return null;
  try {
    const document: unknown = JSON.parse(encoded);
    if (!document || typeof document !== 'object' || Array.isArray(document)) return null;
  } catch { return null; }
  const quote = (value: string): string => `'${value.replace(/['\\]/g, (character) => `\\${character}`)}'`;
  const command = `add-generic-password -U -a ${quote(account)} -s ${quote(service)} -w ${quote(encoded)}\n`;
  return Buffer.byteLength(command, 'utf8') < 4095 ? command : null;
}

/** Check storage capacity before exchanging a refresh token; no native process or file access. */
export function canWriteClaudeKeychain(service: string, account: string, home: string, encoded: string): boolean {
  return commandFor(service, account, home, encoded) !== null;
}

/** The caller owns the native storage lock and verifies the saved record after this bounded write. */
export async function writeClaudeKeychain(service: string, account: string, home: string, encoded: string,
  run: typeof runProcess = runProcess): Promise<boolean> {
  const input = commandFor(service, account, home, encoded);
  if (input === null) return false;
  try {
    const result = await run('/usr/bin/security', ['-i'], {
      cwd: home, env: { HOME: home, USER: account, PATH: '/usr/bin:/bin' },
      timeoutMs: 10_000, maxBytes: 0, cleanupGroupOnExit: true, input,
    });
    return result.exitCode === 0 && !result.signal && !result.timedOut && !result.cancelled;
  } catch {
    // Native process diagnostics may contain credential data; expose only success/failure.
    return false;
  }
}
