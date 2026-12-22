/**
 * The runtime's answer to `/api/shell/state` (packages/server/src/http.ts): the person's language
 * and how many agents work. An error reply (a token that no longer fits) or an answer of another
 * shape reads as nothing, so quitting never fails on it.
 */

export interface ShellState {
  /** Null before the person opened a page: the shell keeps the Mac's language. */
  locale: string | null;
  agents: { running: number; waiting: number };
  /** Whether the person lets errors be reported, and the anonymous id then (errorReports.ts); null from an older runtime. */
  errorReports: { enabled: boolean; installationId: string | null } | null;
}

export function parseShellState(ok: boolean, body: unknown): ShellState | null {
  if (!ok || typeof body !== 'object' || body === null) return null;
  const { locale, agents } = body as { locale?: unknown; agents?: { running?: unknown; waiting?: unknown } };
  if ((typeof locale !== 'string' && locale !== null) || typeof agents !== 'object' || agents === null) return null;
  const { running, waiting } = agents;
  if (typeof running !== 'number' || typeof waiting !== 'number') return null;
  return { locale, agents: { running, waiting }, errorReports: errorReportsOf((body as { errorReports?: unknown }).errorReports) };
}

function errorReportsOf(value: unknown): ShellState['errorReports'] {
  if (typeof value !== 'object' || value === null) return null;
  const { enabled, installationId } = value as { enabled?: unknown; installationId?: unknown };
  if (typeof enabled !== 'boolean' || (typeof installationId !== 'string' && installationId !== null)) return null;
  return { enabled, installationId };
}
