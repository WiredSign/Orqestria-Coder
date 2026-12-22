import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadUpdate, oneAtATime } from '../src/updateDownload.ts';

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function serve(status: number, body: string): Promise<string> {
  const server = createServer((_req, res) => {
    // As Caddy serves a file: with its size.
    res.writeHead(status, { 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orq-dl-'));
  dirs.push(dir);
  return dir;
}

describe('downloading a test build', () => {
  it('saves the dmg under its own name', async () => {
    const base = await serve(200, 'DMG-BYTES');
    const dir = folder();
    const path = await downloadUpdate(`${base}/download/0.5.720/Orqestria-0.5.720-test.dmg`, { dir });
    expect(path).toBe(join(dir, 'Orqestria-0.5.720-test.dmg'));
    expect(readFileSync(path, 'utf8')).toBe('DMG-BYTES');
    expect(readdirSync(dir)).toEqual(['Orqestria-0.5.720-test.dmg']);
  });

  it('saves an AppImage or a Windows installer under its own name, and refuses anything else', async () => {
    const base = await serve(200, 'APPIMAGE-BYTES');
    const dir = folder();
    const path = await downloadUpdate(`${base}/download/0.5.720/Orqestria-0.5.720-x64.AppImage`, { dir });
    expect(path).toBe(join(dir, 'Orqestria-0.5.720-x64.AppImage'));
    expect(await downloadUpdate(`${base}/download/0.5.720/Orqestria-Setup-0.5.720-x64.exe`, { dir })).toBe(join(dir, 'Orqestria-Setup-0.5.720-x64.exe'));
    await expect(downloadUpdate(`${base}/download/0.5.720/run.sh`, { dir })).rejects.toThrow('run.sh');
  });

  it('leaves nothing behind when the server says no', async () => {
    const base = await serve(404, 'Not found');
    const dir = folder();
    await expect(downloadUpdate(`${base}/x/Orqestria-0.5.720-test.dmg`, { dir })).rejects.toThrow('404');
    expect(readdirSync(dir)).toEqual([]);
  });

  it('says how far it got', async () => {
    const base = await serve(200, 'x'.repeat(100_000));
    const progress: Array<[number, number | null]> = [];
    await downloadUpdate(`${base}/download/0.5.720/Orqestria-0.5.720-test.dmg`, { dir: folder(), onProgress: (received, total) => progress.push([received, total]) });
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.at(-1)).toEqual([100_000, 100_000]);
    expect(progress.every(([received], i) => i === 0 || received >= progress[i - 1]![0])).toBe(true);
  });

  it('downloads the same build twice at once without one spoiling the other', async () => {
    const base = await serve(200, 'DMG-BYTES');
    const dir = folder();
    const url = `${base}/download/0.5.720/Orqestria-0.5.720-test.dmg`;
    const [a, b] = await Promise.all([downloadUpdate(url, { dir }), downloadUpdate(url, { dir })]);
    expect(a).toBe(b);
    expect(readFileSync(a, 'utf8')).toBe('DMG-BYTES');
    expect(readdirSync(dir)).toEqual(['Orqestria-0.5.720-test.dmg']);
  });

  it('downloads one build at a time: a second click while one runs does nothing', async () => {
    let release!: () => void;
    const calls: string[] = [];
    const once = oneAtATime(async (url: string) => {
      calls.push(url);
      await new Promise<void>((r) => { release = r; });
    });
    const first = once('a');
    await once('b');
    release();
    await first;
    // Once it is done, the next click downloads again.
    const third = once('c');
    release();
    await third;
    expect(calls).toEqual(['a', 'c']);
  });

  it('downloads nothing but an app download', async () => {
    const fetch = vi.fn();
    const dir = folder();
    await expect(downloadUpdate('https://orqestria.com/download/0.5.720/notes/en.html', { dir, fetch })).rejects.toThrow('not an app download');
    await expect(downloadUpdate('https://orqestria.com/download/0.5.720/evil.zip', { dir, fetch })).rejects.toThrow('not an app download');
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(join(dir, 'evil.zip'))).toBe(false);
  });
});
