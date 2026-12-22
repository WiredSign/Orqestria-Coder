/**
 * Which port the app's runtime uses (Mac app design, "Decisions"): 4317 as always. If an Orqestria
 * for this data folder already answers there (a developer's `npm start`), the app shows that one.
 * The page keeps the language and other choices in browser storage, which is tied to the port, so
 * the port in use is kept in shell.json and comes first next time; if something else holds both,
 * the app picks a free port and keeps that one.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_PORT = 4317;

function savedPort(folder: string): number | null {
  try {
    const { port } = JSON.parse(readFileSync(join(folder, 'shell.json'), 'utf8')) as { port?: unknown };
    return typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}

export async function choosePort(o: { folder: string; isFree: (port: number) => Promise<boolean>; isOurs: (port: number) => Promise<boolean>; freePort: () => Promise<number> }): Promise<{ port: number; attach: boolean }> {
  const saved = savedPort(o.folder);
  // An Orqestria for this folder that already answers is shown, first one on 4317 (a developer's `npm start`).
  const ports = saved === null || saved === DEFAULT_PORT ? [DEFAULT_PORT] : [saved, DEFAULT_PORT];
  for (const port of [DEFAULT_PORT, ...ports.filter((p) => p !== DEFAULT_PORT)]) {
    if (await o.isOurs(port)) return { port, attach: true };
  }
  // Else the port it used before comes first: another port would start the page with empty storage.
  for (const port of ports) {
    if (await o.isFree(port)) return remember(o.folder, port, saved);
  }
  return remember(o.folder, await o.freePort(), saved);
}

function remember(folder: string, port: number, saved: number | null): { port: number; attach: boolean } {
  if (port !== saved) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, 'shell.json'), `${JSON.stringify({ port })}\n`, { mode: 0o600 });
  }
  return { port, attach: false };
}
