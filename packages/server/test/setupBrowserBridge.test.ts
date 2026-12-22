import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createConnection } from 'node:net';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { openSignIn } from '../src/setupInstall.ts';
import { createSignInBrowserHelper } from '../src/setupBrowserBridge.ts';

const exec = promisify(execFile);
const dirs: string[] = [];
const controllers: AbortController[] = [];
afterEach(async () => {
  controllers.splice(0).forEach(c => c.abort());
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe.skipIf(process.platform === 'win32')('WSL sign-in browser handoff (Linux runtime)', () => {
  it.each(['claude-code', 'codex', 'antigravity'] as const)('delivers %s browser requests to the desktop instead of an unread file', async provider => {
    const dir = await mkdtemp(join(tmpdir(), 'sign-in-')); dirs.push(dir);
    const controller = new AbortController(); controllers.push(controller);
    const cli = join(dir, "fixture cli's login");
    await writeFile(cli, '#!/bin/bash\n"$BROWSER" "$TEST_URL"\n', { mode: 0o700 });
    const urls: string[] = [];
    const url = 'https://accounts.example.org/authorize?state=a%26b&code_challenge=test#fragment';
    const result = await openSignIn(provider, {
      platform: 'linux', shell: 'windows', dataDir: dir, which: async () => cli,
      openBrowser: async (value: string) => { urls.push(value); }, signal: controller.signal,
      open: async file => { await exec('/bin/bash', [file], { env: { ...process.env, TEST_URL: url }, timeout: 5000 }); },
    });
    expect(result.opened).toBe(true);
    expect(urls).toEqual([url]);
    await expect(readFile(join(dir, 'setup', 'browser-events.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('supports an xdg-open caller from another domain without shell-interpreting its URL', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sign-in-')); dirs.push(dir);
    const controller = new AbortController(); controllers.push(controller);
    const cli = join(dir, 'git-login');
    await writeFile(cli, '#!/bin/bash\nxdg-open "$TEST_URL"\n', { mode: 0o700 });
    const urls: string[] = [];
    const url = "https://git.example.org/oauth?state=$(touch%20never);a='quoted'&b=%22";
    const result = await openSignIn('codex', {
      platform: 'linux', shell: 'windows', dataDir: dir, which: async () => cli,
      openBrowser: async value => { urls.push(value); }, signal: controller.signal,
      open: async file => { await exec('/bin/bash', [file], { env: { ...process.env, TEST_URL: url }, timeout: 5000 }); },
    });
    expect(result.opened).toBe(true);
    expect(urls).toEqual([new URL(url).toString()]);
  });

  it('rejects malformed, oversized and non-HTTPS requests, then still delivers a valid request', async () => {
    const controller = new AbortController(); controllers.push(controller);
    const urls: string[] = [];
    const helper = await createSignInBrowserHelper(async url => { urls.push(url); }, controller.signal);
    for (const raw of ['{}\n', 'broken\n', JSON.stringify('file:///etc/passwd') + '\n',
      JSON.stringify('https://user:secret@example.org/') + '\n', JSON.stringify('https://example.org/\n') + '\n', 'x'.repeat(16_385)]) {
      await new Promise<void>((resolve, reject) => {
        const client = createConnection(join(dirname(helper.file), 'socket'));
        client.on('error', reject);
        client.on('connect', () => client.write(raw));
        client.resume();
        client.on('close', () => resolve());
      });
    }
    expect(urls).toEqual([]);
    await exec(helper.file, ['https://example.org/login']);
    expect(urls).toEqual(['https://example.org/login']);
    controller.abort();
    await expect(exec(helper.file, ['https://example.org/stale'])).rejects.toBeDefined();
    expect(urls).toHaveLength(1);
  });

  it('reports delivery failures to the CLI and refuses a terminal launch without the bridge', async () => {
    const controller = new AbortController(); controllers.push(controller);
    const helper = await createSignInBrowserHelper(async () => { throw new Error('desktop_closed'); }, controller.signal);
    await expect(exec(helper.file, ['https://example.org/login'])).rejects.toMatchObject({ code: 1 });
    const dir = await mkdtemp(join(tmpdir(), 'sign-in-')); dirs.push(dir);
    let opened = false;
    expect(await openSignIn('codex', {
      platform: 'linux', shell: 'windows', dataDir: dir, which: async () => 'codex',
      open: async () => { opened = true; },
    })).toMatchObject({ opened: false });
    expect(opened).toBe(false);
  });
});
