/**
 * Downloads that are used only once their SHA-256 matches the pinned value. A network failure is
 * retried at most twice; a mismatching file is removed (it is this module's own download).
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { EnvironmentFailure } from './provider.ts';

export type Downloader = (url: string, file: string, signal: AbortSignal) => Promise<void>;

const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

/** fetch into `<file>.part`, renamed to `file` only when complete. */
export function httpsDownloader(timeoutMs = DOWNLOAD_TIMEOUT_MS): Downloader {
  return async (url, file, signal) => {
    const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} for ${url}`); // i18n-ignore: diagnostic or command text, not shown to the person
    const part = `${file}.part`;
    await mkdir(dirname(file), { recursive: true });
    await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), createWriteStream(part));
    await rename(part, file);
  };
}

export async function sha256File(file: string): Promise<string | null> {
  try {
    const hash = createHash('sha256');
    await pipeline(createReadStream(file), hash);
    return hash.digest('hex');
  } catch {
    return null;
  }
}

/** Leaves a file whose SHA-256 is `sha256` at `file`, downloading it when it is not there yet. */
export async function verifiedDownload(url: string, sha256: string, file: string, download: Downloader, signal: AbortSignal, retries = 2): Promise<void> {
  if ((await sha256File(file)) === sha256) return;
  await mkdir(dirname(file), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      await download(url, file, signal);
      break;
    } catch (error) {
      await rm(`${file}.part`, { force: true });
      // A full disk does not get better by trying again.
      if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw new EnvironmentFailure('disk', (error as Error).message);
      if (signal.aborted || attempt >= retries) throw new EnvironmentFailure('network', (error as Error).message);
    }
  }
  if ((await sha256File(file)) !== sha256) {
    await rm(file, { force: true });
    throw new EnvironmentFailure('checksum');
  }
}
