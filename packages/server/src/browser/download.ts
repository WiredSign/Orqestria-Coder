import { m } from '@orqestria/i18n';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DomainError } from '../errors.ts';

export interface BrowserDownload {
  suggestedFilename(): string;
  createReadStream(): Promise<Readable | null>;
  cancel(): Promise<void>;
}
export interface SavedBrowserDownload { path: string; bytes: number; mimeType: string }
const TYPES: Record<string, string> = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };

/** directory is created by trusted runtime code. Never use a website-provided path or overwrite files. */
export async function saveBrowserDownload(download: BrowserDownload, directory: string, signal?: AbortSignal, maxBytes = 512 * 1024 * 1024): Promise<SavedBrowserDownload> {
  const extension = extname(download.suggestedFilename()).toLowerCase();
  const mimeType = TYPES[extension];
  const path = join(directory, `asset${extension}`);
  let created = false;
  const timeout = AbortSignal.timeout(120_000);
  const activeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const cancel = () => { void download.cancel().catch(() => undefined); };
  activeSignal.addEventListener('abort', cancel, { once: true });
  try {
    if (!mimeType) throw new DomainError('validation_error', m.srv_mcp_browser_bad_argument({ name: 'download format' }));
    if (activeSignal.aborted) throw new DomainError('conflict', m.srv_mcp_browser_closed());
    const stream = await download.createReadStream();
    if (!stream) throw new DomainError('conflict', m.srv_mcp_browser_closed());
    let bytes = 0;
    const bound = new Transform({ transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      done(bytes > maxBytes ? new DomainError('payload_too_large', m.srv_mcp_browser_bad_argument({ name: 'download size' })) : null, chunk);
    } });
    const output = createWriteStream(path, { flags: 'wx', mode: 0o600 });
    output.once('open', () => { created = true; });
    await pipeline(stream, bound, output, { signal: activeSignal });
    if (bytes === 0) throw new DomainError('conflict', m.srv_mcp_browser_bad_argument({ name: 'empty download' }));
    return { path, bytes, mimeType };
  } catch (error) {
    await download.cancel().catch(() => undefined);
    if (created) await rm(path, { force: true }).catch(() => undefined);
    if (error instanceof DomainError) throw error;
    throw new DomainError('conflict', m.srv_mcp_browser_closed());
  } finally { activeSignal.removeEventListener('abort', cancel); }
}
