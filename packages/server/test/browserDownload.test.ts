import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { saveBrowserDownload } from '../src/browser/download.ts';
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function target() { const dir = await mkdtemp(join(tmpdir(), 'flow-download-')); dirs.push(dir); return dir; }
function download(name = 'movie.mp4', chunks = [Buffer.from('media')]) { return { suggestedFilename: () => name, createReadStream: async () => Readable.from(chunks), cancel: vi.fn(async () => {}) }; }
it('writes only a completed media stream to an exclusive safe filename', async () => {
  const dir = await target();
  const result = await saveBrowserDownload(download('../../movie.mp4'), dir);
  expect(result.path).toBe(join(dir, 'asset.mp4'));
  expect(result.bytes).toBe(5);
  expect(result.mimeType).toBe('video/mp4');
  expect(await readFile(result.path, 'utf8')).toBe('media');
  await expect(saveBrowserDownload(download(), dir)).rejects.toThrow();
  expect(await readFile(result.path, 'utf8')).toBe('media');
});
it('rejects executable downloads and cancels oversized streams without a partial output', async () => {
  const dir = await target();
  await expect(saveBrowserDownload(download('bad.exe'), dir)).rejects.toThrow();
  const d = download('clip.mp4', [Buffer.alloc(20)]);
  await expect(saveBrowserDownload(d, dir, undefined, 10)).rejects.toThrow();
  expect(d.cancel).toHaveBeenCalled();
  expect(await readdir(dir)).toEqual([]);
});
it('does not consume a cancelled download', async () => {
  const signal = AbortSignal.abort();
  const d = download();
  await expect(saveBrowserDownload(d, await target(), signal)).rejects.toThrow();
  expect(d.cancel).toHaveBeenCalled();
});
