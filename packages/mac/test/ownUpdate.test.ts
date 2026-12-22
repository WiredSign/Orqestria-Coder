import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkOwnVersion, isNewer, LATEST_LINUX_URL, LATEST_URL, LATEST_WINDOWS_URL, noticeOnce, parseLatest } from '../src/ownUpdate.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orq-own-'));
  dirs.push(dir);
  return dir;
}

const dmg = 'https://orqestria.com/download/0.5.790/Orqestria-0.5.790-test.dmg';
const notes = { en: 'https://orqestria.com/download/0.5.790/notes/en.html', hu: 'https://orqestria.com/download/0.5.790/notes/hu.html', de: 'https://orqestria.com/download/0.5.790/notes/de.html' };
const latest = (version: string, mac = true) => ({ version, commit: 'abc1234', date: '2026-10-23', notes, download: 'https://orqestria.com/x', ...(mac ? { mac: { dmg } } : {}) });

describe('the app’s own version, when the Orqestria it shows does not look', () => {
  it('compares release versions part by part', () => {
    expect(isNewer('0.5.790', '0.5.789')).toBe(true);
    expect(isNewer('0.6.0', '0.5.999')).toBe(true);
    expect(isNewer('1.0.0', '0.99.99')).toBe(true);
    expect(isNewer('0.5.789', '0.5.789')).toBe(false);
    expect(isNewer('0.5.788', '0.5.789')).toBe(false);
    expect(isNewer('0.5.0-dev', '0.5.1')).toBe(false);
    expect(isNewer('0.5.790', '0.5.0-dev')).toBe(true);
  });

  it('offers a newer version that has a Mac download', () => {
    expect(parseLatest(latest('0.5.790'), '0.5.772')).toEqual({ version: '0.5.790', dmg, notes });
    expect(parseLatest({ ...latest('0.5.790'), described: false }, '0.5.772')).toEqual({ version: '0.5.790', dmg, notes: null });
    expect(parseLatest(latest('0.5.772'), '0.5.772')).toBeNull();
    expect(parseLatest(latest('0.5.790', false), '0.5.772')).toBeNull();
    expect(parseLatest({ version: 'soon' }, '0.5.772')).toBeNull();
    expect(parseLatest(null, '0.5.772')).toBeNull();
  });

  it('asks orqestria.com, sending nothing about the person', async () => {
    const asked: Array<[string, RequestInit | undefined]> = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      asked.push([url, init]);
      return new Response(JSON.stringify(latest('0.5.790')), { status: 200 });
    }) as typeof globalThis.fetch;
    expect(await checkOwnVersion({ current: '0.5.772', fetch })).toEqual({ failed: false, available: { version: '0.5.790', dmg, notes } });
    expect(asked[0]![0]).toBe(LATEST_URL);
    expect(asked[0]![1]).toMatchObject({ cache: 'no-store', credentials: 'omit' });
    expect(LATEST_URL).toBe('https://orqestria.com/updates/latest.json');
  });

  it('says when it could not ask', async () => {
    const down = (async () => new Response('nope', { status: 502 })) as typeof globalThis.fetch;
    expect(await checkOwnVersion({ current: '0.5.772', fetch: down })).toEqual({ failed: true, available: null });
    const offline = (async () => { throw new TypeError('fetch failed'); }) as typeof globalThis.fetch;
    expect(await checkOwnVersion({ current: '0.5.772', fetch: offline })).toEqual({ failed: true, available: null });
  });

  it('tells about a version once, also after the app starts again', () => {
    const file = join(scratch(), 'update.json');
    expect(noticeOnce(file, '0.5.790')).toBe(true);
    expect(noticeOnce(file, '0.5.790')).toBe(false);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ noticed: '0.5.790' });
    expect(noticeOnce(file, '0.5.791')).toBe(true);
    writeFileSync(file, 'garbage');
    expect(noticeOnce(file, '0.5.791')).toBe(true);
  });

  it('queries latest-windows.json and selects the target architecture installer on Windows', async () => {
    const arm64Exe = 'https://orqestria.com/download/0.5.790/Orqestria-Setup-0.5.790-arm64.exe';
    const x64Exe = 'https://orqestria.com/download/0.5.790/Orqestria-Setup-0.5.790-x64.exe';
    const shaArm64 = 'b'.repeat(64);
    const shaX64 = 'a'.repeat(64);
    const winBody = {
      version: '0.5.790',
      commit: 'abc1234',
      date: '2026-10-23',
      notes,
      download: x64Exe,
      windows: {
        x64: { installer: x64Exe, sha256: shaX64 },
        arm64: { installer: arm64Exe, sha256: shaArm64 },
      },
    };
    const asked: string[] = [];
    const fetch = (async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify(winBody), { status: 200 });
    }) as typeof globalThis.fetch;

    const res = await checkOwnVersion({
      current: '0.5.772',
      target: { platform: 'win32', arch: 'arm64' },
      fetch,
    });
    expect(asked).toEqual([LATEST_WINDOWS_URL]);
    expect(res).toEqual({
      failed: false,
      available: {
        version: '0.5.790',
        dmg: arm64Exe,
        installer: arm64Exe,
        sha256: shaArm64,
        notes,
      },
    });
  });

  it('queries latest-linux.json and offers the AppImage for this processor with its checksum on Linux', async () => {
    const x64 = 'https://orqestria.com/download/0.5.790/Orqestria-0.5.790-x64.AppImage';
    const arm64 = 'https://orqestria.com/download/0.5.790/Orqestria-0.5.790-arm64.AppImage';
    const body = {
      version: '0.5.790', commit: 'abc1234', date: '2026-10-23', notes, download: x64,
      linux: { x64: { appImage: x64, sha256: 'a'.repeat(64) }, arm64: { appImage: arm64, sha256: 'b'.repeat(64) } },
    };
    const asked: string[] = [];
    const fetch = (async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof globalThis.fetch;
    const res = await checkOwnVersion({ current: '0.5.772', target: { platform: 'linux', arch: 'x64' }, fetch });
    expect(asked).toEqual([LATEST_LINUX_URL]);
    expect(res).toEqual({ failed: false, available: { version: '0.5.790', dmg: x64, sha256: 'a'.repeat(64), notes } });
    // Without a checksum, or with another processor's file, there is nothing to offer.
    expect(parseLatest({ ...body, linux: { x64: { appImage: x64 } } }, '0.5.772', { platform: 'linux', arch: 'x64' })).toBeNull();
    expect(parseLatest({ ...body, linux: { x64: { appImage: arm64, sha256: 'a'.repeat(64) } } }, '0.5.772', { platform: 'linux', arch: 'x64' })).toBeNull();
  });
});
