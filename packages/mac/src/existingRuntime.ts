/**
 * Whether the Orqestria answering on a port is the one for this data folder. `/api/health` answers
 * anyone and cannot tell Orqestria from another program, so the shell asks an authenticated route
 * (`/api/shell/state`) with the token from the data folder.
 */
import { parseShellState } from './shellState.ts';

export async function isOrqestriaWithToken(port: number, token: string, fetch: typeof globalThis.fetch = globalThis.fetch): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/shell/state`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) }); // i18n-ignore: an HTTP header
    return parseShellState(res.status === 200, await res.json()) !== null;
  } catch {
    return false;
  }
}
