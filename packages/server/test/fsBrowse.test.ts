import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveConfig } from '../src/config.ts';
import { createHttpServer } from '../src/http.ts';
import { existingDrives, listFolders, parentFolder } from '../src/fsBrowse.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

describe('Folder browser', () => {
  it('gives an example path of the platform when the path is not absolute', async () => {
    dir = scratchDir();
    const config = resolveConfig({}, { home: join(dir, 'home') });
    await expect(listFolders({ path: 'code' }, { config, registered: new Set(), platform: 'win32' })).rejects.toThrow('Give an absolute path, for example C:\\Users\\you\\code');
    await expect(listFolders({ path: 'code' }, { config, registered: new Set(), platform: 'darwin' })).rejects.toThrow('Give an absolute path, for example /Users/you/code');
    await expect(listFolders({ path: 'code' }, { config, registered: new Set() })).rejects.toThrow(process.platform === 'win32' ? 'C:\\Users\\you\\code' : '/Users/you/code');
  });

  it('marks a folder registered whatever the case of its path on Windows, and by the exact path elsewhere', async () => {
    dir = scratchDir();
    const base = join(dir, 'code');
    mkdirSync(join(base, 'api', '.git'), { recursive: true });
    const config = resolveConfig({}, { home: join(dir, 'home') });
    // Registered as typed once, listed with the case the folder has now (and the other way round).
    const registered = new Set([join(base, 'api').toUpperCase()]);
    const probe = async () => false;
    const onWindows = await listFolders({ path: base }, { config, registered, platform: 'win32', drives: { probe } });
    expect(onWindows.entries.find((e) => e.name === 'api')!.registered).toBe(true);
    const inside = await listFolders({ path: join(base, 'api') }, { config, registered, platform: 'win32', drives: { probe } });
    expect(inside.registered).toBe(true);
    const elsewhere = await listFolders({ path: base }, { config, registered, platform: 'linux' });
    expect(elsewhere.entries.find((e) => e.name === 'api')!.registered).toBe(false);
    expect((await listFolders({ path: join(base, 'api') }, { config, registered, platform: 'linux' })).registered).toBe(false);
  });

  it('lists folder names only, marks repository roots, registered and disallowed folders', async () => {
    dir = scratchDir();
    const base = join(dir, 'code');
    mkdirSync(join(base, 'api', '.git'), { recursive: true });
    mkdirSync(join(base, 'notes'), { recursive: true });
    mkdirSync(join(base, '.cache'), { recursive: true });
    mkdirSync(join(base, 'linked'), { recursive: true });
    writeFileSync(join(base, 'linked', '.git'), 'gitdir: /elsewhere/.git/worktrees/linked\n');
    writeFileSync(join(base, 'secret.env'), 'TOKEN=x\n');
    symlinkSync(join(base, 'notes'), join(base, 'notes-link'));
    const config = resolveConfig({}, { home: join(dir, 'home') });

    const listing = await listFolders({ path: base }, { config, registered: new Set([join(base, 'api')]) });
    expect(listing.entries.map((e) => e.name)).toEqual(['api', 'linked', 'notes', 'notes-link']);
    expect(listing.entries.find((e) => e.name === 'api')).toMatchObject({ repository: true, registered: true, blocked: null });
    expect(listing.entries.find((e) => e.name === 'linked')!.repository).toBe(false);
    expect(JSON.stringify(listing)).not.toContain('secret.env');
    expect(listing.parent).toBe(dir);
    expect(listing.empty).toBe(false);
    expect((await listFolders({ path: join(base, 'notes') }, { config, registered: new Set() })).empty).toBe(true);

    expect((await listFolders({ path: base, showHidden: true }, { config, registered: new Set() })).entries.map((e) => e.name)).toContain('.cache');
    await expect(listFolders({ path: 'code' }, { config, registered: new Set() })).rejects.toMatchObject({ code: 'validation_error' });
    await expect(listFolders({ path: join(base, 'missing') }, { config, registered: new Set() })).rejects.toMatchObject({ code: 'not_found' });
    await expect(listFolders({ path: join(base, 'secret.env') }, { config, registered: new Set() })).rejects.toMatchObject({ code: 'validation_error' });
    const tmp = await listFolders({ path: tmpdir() }, { config, registered: new Set() });
    expect(tmp.blocked).toMatch(/temp directory/);
  });

  it('marks folders inside a forbidden root as blocked, whatever the separator', async () => {
    dir = scratchDir();
    const forbidden = join(dir, 'forbidden');
    mkdirSync(join(forbidden, 'inner', 'deep'), { recursive: true });
    mkdirSync(join(forbidden, '..cache', 'repo'), { recursive: true });
    mkdirSync(join(dir, 'forbidden-not'), { recursive: true });
    const config = resolveConfig({}, { home: join(dir, 'home'), forbiddenRoots: [forbidden] });

    const listing = await listFolders({ path: forbidden }, { config, registered: new Set() });
    expect(listing.blocked).toMatch(/temp directory/);
    expect(listing.entries.map((e) => [e.name, e.blocked !== null])).toEqual([['inner', true]]);
    expect((await listFolders({ path: join(forbidden, 'inner') }, { config, registered: new Set() })).entries.map((e) => [e.name, e.blocked !== null])).toEqual([['deep', true]]);
    // A folder whose name merely starts with two dots is still inside it.
    const dotted = await listFolders({ path: join(forbidden, '..cache'), showHidden: true }, { config, registered: new Set() });
    expect(dotted.blocked).toMatch(/temp directory/);
    expect(dotted.entries.map((e) => [e.name, e.blocked !== null])).toEqual([['repo', true]]);
    // A folder that only starts with the same letters is not inside it.
    expect((await listFolders({ path: join(dir, 'forbidden-not') }, { config, registered: new Set() })).blocked).toBeNull();
  });

  it('lists no drives below a top folder', async () => {
    dir = scratchDir();
    const config = resolveConfig({}, { home: join(dir, 'home') });
    expect((await listFolders({ path: dir }, { config, registered: new Set() })).drives).toEqual([]);
  });

  it('lists drives at a drive root', async () => {
    const present = new Set(['C:\\', 'D:\\', 'Z:\\']);
    const probe = async (path: string) => present.has(path);
    expect(await existingDrives('win32', { probe })).toEqual(['C:\\', 'D:\\', 'Z:\\']);
    // Every letter is asked about, A to Z.
    const asked: string[] = [];
    await existingDrives('win32', { probe: async (path) => { asked.push(path); return false; } });
    expect(asked).toHaveLength(26);
    expect(asked[0]).toBe('A:\\');
    expect(asked[25]).toBe('Z:\\');
    expect(await existingDrives('darwin', { probe: async () => true })).toEqual([]);

    // A drive root (and a network share) has no parent; the drives are what lies above it.
    expect(parentFolder('C:\\', 'win32')).toBeNull();
    expect(parentFolder('\\\\server\\share\\', 'win32')).toBeNull();
    expect(parentFolder('C:\\Users', 'win32')).toBe('C:\\');
    expect(parentFolder('C:\\Users\\Ada\\code', 'win32')).toBe('C:\\Users\\Ada');
    expect(parentFolder('/', 'darwin')).toBeNull();
    expect(parentFolder('/Users', 'darwin')).toBe('/');

    // The listing of a top folder carries them (the top is `/` here, which win32 rules also call a root).
    dir = scratchDir();
    const config = resolveConfig({}, { home: join(dir, 'home') });
    const listing = await listFolders({ path: '/' }, { config, registered: new Set(), platform: 'win32', drives: { probe } });
    expect(listing.parent).toBeNull();
    expect(listing.drives).toEqual(['C:\\', 'D:\\', 'Z:\\']);
    expect((await listFolders({ path: '/' }, { config, registered: new Set(), platform: 'darwin', drives: { probe } })).drives).toEqual([]);
  });

  it('does not let a drive that never answers hold up the listing', async () => {
    dir = scratchDir();
    const config = resolveConfig({}, { home: join(dir, 'home') });
    // A disconnected network drive: its probe neither succeeds nor fails.
    const probe = (path: string) => (path === 'D:\\' ? new Promise<boolean>(() => {}) : Promise.resolve(path === 'C:\\' || path === 'E:\\'));
    const started = Date.now();
    const listing = await listFolders({ path: '/' }, { config, registered: new Set(), platform: 'win32', drives: { probe, timeoutMs: 100 } });
    expect(listing.drives).toEqual(['C:\\', 'E:\\']);
    expect(Date.now() - started).toBeLessThan(2000);
    // The probes run side by side: several silent drives cost one bound, not one each.
    const silent = (path: string) => (path < 'H' ? new Promise<boolean>(() => {}) : Promise.resolve(path === 'Z:\\'));
    const later = Date.now();
    expect(await existingDrives('win32', { probe: silent, timeoutMs: 200 })).toEqual(['Z:\\']);
    expect(Date.now() - later).toBeLessThan(1000);
  });

  it.runIf(process.platform === 'win32')('lists the drives of this machine at its drive root', async () => {
    dir = scratchDir();
    const config = resolveConfig({}, { home: join(dir, 'home') });
    const root = parse(dir).root;
    const listing = await listFolders({ path: root }, { config, registered: new Set() });
    expect(listing.parent).toBeNull();
    expect(listing.drives.map((d) => d.toUpperCase())).toContain(root.toUpperCase());
  });

  it('is served behind the API token', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir);
    runtimes.push(rt);
    const repo = await makeRepo(dir);
    await rt.projects.register({ repoPath: repo }, 't');
    const server = createHttpServer(rt, { token: 'tok' });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address() as { port: number };
      const url = `http://127.0.0.1:${port}/api/fs/folders?path=${encodeURIComponent(dir)}`;
      expect((await fetch(url)).status).toBe(401);
      const body = await (await fetch(url, { headers: { Authorization: 'Bearer tok' } })).json() as { entries: Array<{ name: string; repository: boolean; registered: boolean }> };
      expect(body.entries.find((e) => e.name === 'repo')).toMatchObject({ repository: true, registered: true });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
