import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appImagePath, canReplaceAppImage, installAppImage, stageAppImage, verifySha256 } from '../src/linuxUpdate.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orq-appimage-'));
  dirs.push(dir);
  return dir;
}
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

describe('the Linux app replacing its own AppImage', () => {
  it('knows the AppImage it runs from only by the absolute path the AppImage starter names', () => {
    const dir = folder();
    const file = join(dir, 'Orqestria.AppImage');
    writeFileSync(file, 'old');
    expect(appImagePath({ APPIMAGE: file })).toBe(file);
    expect(appImagePath({})).toBeNull();
    expect(appImagePath({ APPIMAGE: 'Orqestria.AppImage' })).toBeNull();
    expect(appImagePath({ APPIMAGE: join(dir, 'missing.AppImage') })).toBeNull();
    expect(appImagePath({ APPIMAGE: dir })).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('replaces it only where it may write both the file and its folder', () => {
    const dir = folder();
    const file = join(dir, 'Orqestria.AppImage');
    writeFileSync(file, 'old');
    expect(canReplaceAppImage(file)).toBe(true);
    expect(canReplaceAppImage(null)).toBe(false);
    chmodSync(dir, 0o555);
    expect(canReplaceAppImage(file)).toBe(false);
  });

  it('keeps a download only when its SHA-256 is the one the feed names', async () => {
    const dir = folder();
    const file = join(dir, 'Orqestria-0.5.790-x64.AppImage');
    writeFileSync(file, 'NEW-APP');
    await expect(verifySha256(file, sha('NEW-APP').toUpperCase())).resolves.toBeUndefined();
    expect(existsSync(file)).toBe(true);
    await expect(verifySha256(file, sha('OTHER'))).rejects.toThrow('SHA-256');
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, 'NEW-APP');
    await expect(verifySha256(file, 'not-a-sum')).rejects.toThrow('SHA-256');
    expect(existsSync(file)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('puts the checked version beside the running one, runnable, and swaps it in at once', () => {
    const dir = folder();
    const appImage = join(dir, 'Orqestria.AppImage');
    writeFileSync(appImage, 'old');
    const downloads = join(folder(), 'dl');
    mkdirSync(downloads);
    const downloaded = join(downloads, 'Orqestria-0.5.790-x64.AppImage');
    writeFileSync(downloaded, 'new');
    const staged = stageAppImage({ downloaded, appImage, version: '0.5.790' });
    expect(staged.startsWith(`${dir}/`)).toBe(true);
    expect(statSync(staged).mode & 0o777).toBe(0o755);
    expect(readFileSync(appImage, 'utf8')).toBe('old');
    installAppImage({ staged, appImage });
    expect(readFileSync(appImage, 'utf8')).toBe('new');
    expect(statSync(appImage).mode & 0o777).toBe(0o755);
    expect(readdirSync(dir)).toEqual(['Orqestria.AppImage']);
  });
});
