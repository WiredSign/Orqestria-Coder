/**
 * A folder macOS keeps from Orqestria (Mac app design, "Folder access prompts are accepted"): the
 * runtime recognises "Operation not permitted" and answers with its own error, and the page offers
 * to open System Settings › Privacy & Security › Files and Folders.
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { m, verbatim } from '@orqestria/i18n';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { DomainError } from '../src/errors.ts';
import { folderAccessError, openInFileManager, PRIVACY_SETTINGS_URL } from '../src/folderAccess.ts';
import { createHttpServer } from '../src/http.ts';
import { withLocale } from '../src/locale.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const eperm = (syscall: string, path?: string) =>
  Object.assign(new Error(`EPERM: operation not permitted, ${syscall}${path ? ` '${path}'` : ''}`), { code: 'EPERM', syscall, ...(path ? { path } : {}) });

describe('a folder macOS keeps from Orqestria', () => {
  const home = '/Users/a';

  it('is recognised from a file error, with its folder', () => {
    const error = folderAccessError(eperm('scandir', '/Users/a/Documents/shop'), 'darwin', home);
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ code: 'folder_access_denied', status: 403, details: { path: '/Users/a/Documents/shop' } });
    expect(error?.message).toBe(m.srv_core_folder_access_denied());
  });

  it('is recognised from what git says', () => {
    const git = new DomainError('git_error', verbatim("fatal: cannot open '/Users/a/Desktop/app/.git/HEAD': Operation not permitted"));
    expect(folderAccessError(git, 'darwin', home)?.details).toEqual({ path: '/Users/a/Desktop/app/.git/HEAD' });
    expect(folderAccessError(eperm('open', '/Volumes/Work/app/package.json'), 'darwin', home)?.details).toEqual({ path: '/Volumes/Work/app/package.json' });
    expect(folderAccessError(eperm('scandir', '/Users/a/Library/Mobile Documents/com~apple~CloudDocs/app'), 'darwin', home)).not.toBeNull();
  });

  it('is only about the folders macOS asks for', () => {
    // A file of another user, a locked file, a protected system path: not a question for Privacy & Security.
    expect(folderAccessError(eperm('chmod', '/Users/a/Projects/app/build'), 'darwin', home)).toBeNull();
    expect(folderAccessError(eperm('unlink', '/usr/local/lib/x'), 'darwin', home)).toBeNull();
    expect(folderAccessError(eperm('open', '/Users/a/Documentsx/app'), 'darwin', home)).toBeNull();
    expect(folderAccessError(new DomainError('git_error', verbatim("error: unable to unlink old '/Users/a/Projects/app/x': Operation not permitted")), 'darwin', home)).toBeNull();
    expect(folderAccessError(new Error('ls: .: Operation not permitted'), 'darwin', home)).toBeNull();
    // Another error that merely quotes the words keeps its own code and details.
    expect(folderAccessError(new DomainError('conflict', verbatim("'/Users/a/Documents/x': Operation not permitted"), { blockers: [] }), 'darwin', home)).toBeNull();
  });

  it('is nothing else', () => {
    expect(folderAccessError(eperm('scandir', '/Users/a/Documents/shop'), 'linux', home)).toBeNull();
    expect(folderAccessError(eperm('kill'), 'darwin', home)).toBeNull();
    expect(folderAccessError(Object.assign(new Error('EACCES'), { code: 'EACCES', path: '/Users/a/Documents/x' }), 'darwin', home)).toBeNull();
    expect(folderAccessError(new DomainError('not_found', verbatim('No such task')), 'darwin', home)).toBeNull();
    expect(folderAccessError('Operation not permitted', 'darwin', home)).toBeNull();
  });

  it('says so in the language of the page that asked', () => {
    const error = withLocale('hu', () => folderAccessError(eperm('open', '/Users/a/Documents/x'), 'darwin', home));
    expect(error?.message).toBe(withLocale('hu', () => m.srv_core_folder_access_denied()));
    expect(error?.message).not.toBe(m.srv_core_folder_access_denied());
  });
});

describe('opening the Files and Folders settings', () => {
  let dir: string | undefined;
  let rt: Runtime | undefined;
  let server: Server | undefined;
  afterEach(async () => {
    if (server) await new Promise((r) => server!.close(r));
    rt?.close();
    if (dir) cleanup(dir);
    server = undefined;
    rt = undefined;
    dir = undefined;
  });

  it('opens Privacy & Security › Files and Folders', async () => {
    dir = scratchDir();
    const opened: string[] = [];
    rt = makeRuntime(dir, {}, { openSystemSettings: async (url) => void opened.push(url) });
    const token = loadOrCreateToken(rt.config.tokenPath);
    server = createHttpServer(rt, { token });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await fetch(`${base}/api/system/privacy-settings`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    expect(opened).toEqual([PRIVACY_SETTINGS_URL]);
    expect(PRIVACY_SETTINGS_URL).toBe('x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders');
  });

  it('opens a project folder in Finder, Explorer or the Windows WSL shell', async () => {
    dir = scratchDir();
    const repo = await makeRepo(dir);
    const opened: string[] = [];
    rt = makeRuntime(dir, {}, { openFolder: async (path) => void opened.push(path) });
    const project = await rt.projects.registerExisting({ repoPath: repo }, 'test');
    const token = loadOrCreateToken(rt.config.tokenPath);
    server = createHttpServer(rt, { token });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await fetch(`${base}/api/projects/${encodeURIComponent(project.id)}/open-folder`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    expect(opened).toEqual([project.repoPath]);

    const calls: Array<{ binary: string; args: string[] }> = [];
    const run = async (binary: string, args: string[]) => {
      calls.push({ binary, args });
      return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, cancelled: false, truncated: false, durationMs: 1 };
    };
    await openInFileManager(repo, { platform: 'darwin', run });
    await openInFileManager(repo, { platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, run });
    const shellOpened: string[] = [];
    await openInFileManager(repo, { platform: 'linux', toWindowsShell: (p) => shellOpened.push(p), run });
    expect(calls).toEqual([
      { binary: 'open', args: [repo] },
      { binary: 'C:\\Windows\\explorer.exe', args: [repo] },
    ]);
    expect(shellOpened).toEqual([repo]);
  });
});
