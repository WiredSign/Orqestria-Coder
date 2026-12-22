/**
 * Downloads a new version (Mac app design, "Installing"): the dmg on a Mac, the installer on Windows,
 * the AppImage on Linux. Only those are fetched; the file is written under a name of its own and
 * renamed when complete, and the shell shows how far it got.
 */
import { randomUUID } from 'node:crypto';
import { createWriteStream, renameSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export async function downloadUpdate(url: string, o: { dir: string; fetch?: typeof globalThis.fetch; onProgress?: (received: number, total: number | null) => void }): Promise<string> {
  const name = basename(new URL(url).pathname);
  if (!/\.(dmg|exe|AppImage)$/.test(name)) throw new Error(`not an app download: ${name}`); // i18n-ignore: internal
  const fetch = o.fetch ?? globalThis.fetch;
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`download failed: ${res.status}`); // i18n-ignore: internal
  const total = Number(res.headers.get('content-length')) || null;
  let received = 0;
  const count = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      received += chunk.length;
      o.onProgress?.(received, total);
      done(null, chunk);
    },
  });
  const path = join(o.dir, name);
  const part = `${path}.${randomUUID()}.part`;
  try {
    await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), count, createWriteStream(part));
    renameSync(part, path);
  } catch (error) {
    rmSync(part, { force: true });
    throw error;
  }
  return path;
}

/** Runs `fn` once at a time: a call while one runs does nothing (a second click on Download). */
export function oneAtATime<A extends unknown[]>(fn: (...args: A) => Promise<void>): (...args: A) => Promise<void> {
  let running = false;
  return async (...args) => {
    if (running) return;
    running = true;
    try {
      await fn(...args);
    } finally {
      running = false;
    }
  };
}
