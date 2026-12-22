/**
 * Inside the Mac app the runtime is the shell's child (Mac app design): its notices go to the shell
 * over the IPC channel, and the shell asks what language the person uses and whether agents work.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { insideShell, shellNotifier, takeShell } from '../src/shellNotifier.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

describe('inside the Mac app', () => {
  it('knows it from ORQESTRIA_SHELL', () => {
    expect(insideShell({ ORQESTRIA_SHELL: 'mac' })).toBe('mac');
    expect(insideShell({ ORQESTRIA_SHELL: 'windows' })).toBe('windows');
    expect(insideShell({})).toBeNull();
    expect(insideShell({ ORQESTRIA_SHELL: 'linux' })).toBe('linux');
    expect(insideShell({ ORQESTRIA_SHELL: 'other' })).toBeNull();
  });

  it('takes ORQESTRIA_SHELL out of its environment, so agents and test runs never see it', () => {
    const env: NodeJS.ProcessEnv = { ORQESTRIA_SHELL: 'mac', PATH: '/usr/bin' };
    expect(takeShell(env)).toBe('mac');
    expect(env).toEqual({ PATH: '/usr/bin' });
    const winEnv: NodeJS.ProcessEnv = { ORQESTRIA_SHELL: 'windows', PATH: '/usr/bin' };
    expect(takeShell(winEnv)).toBe('windows');
    expect(winEnv).toEqual({ PATH: '/usr/bin' });
    expect(takeShell({})).toBeNull();
  });

  it('stops cleanly when the shell that started it goes away', async () => {
    dir = scratchDir();
    const home = join(dir, 'home');
    const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'start', '--port', '0', '--scripted'], {
      env: { ...process.env, ORQESTRIA_HOME: home, ORQESTRIA_SHELL: 'mac' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    await new Promise<void>((resolve, reject) => {
      child.stdout!.on('data', (chunk: Buffer) => { if (chunk.toString().includes('listening')) resolve(); });
      child.once('exit', (code) => reject(new Error(`exited early with ${code}`)));
    });
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.disconnect();
    const code = await Promise.race([exited, new Promise<'still running'>((r) => setTimeout(() => r('still running'), 15_000))]);
    if (code === 'still running') child.kill('SIGKILL');
    expect(code).toBe(0);
    expect(existsSync(join(home, 'runtime.lock'))).toBe(false);
  }, 60_000);

  it('hands its notices to the shell', async () => {
    const sent: unknown[] = [];
    const notifier = shellNotifier((message) => sent.push(message));
    expect(await notifier.post({ title: 'T', body: 'B' })).toBe('shell');
    expect(await notifier.post({ title: 'T', subtitle: 'S', body: 'B' })).toBe('shell');
    expect(await notifier.allow()).toBe('shell');
    await notifier.openSettings();
    expect(sent).toEqual([
      { type: 'notice', title: 'T', body: 'B' },
      { type: 'notice', title: 'T', subtitle: 'S', body: 'B' },
      { type: 'notice-allow' },
      { type: 'notice-settings' },
    ]);
  });

  it('tells the shell the language and whether agents work', async () => {
    dir = scratchDir();
    const rt = makeRuntime(dir);
    runtimes.push(rt);
    const token = loadOrCreateToken(rt.config.tokenPath);
    const http = createHttpServer(rt, { token });
    servers.push(http);
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const state = async () => (await (await fetch(`${base}/api/shell/state`, { headers: { Authorization: `Bearer ${token}` } })).json()) as { locale: string | null; agents: unknown };
    // Before any page said which language it shows, the shell keeps the Mac's.
    expect(await state()).toEqual({ locale: null, agents: { running: 0, waiting: 0 }, errorReports: { enabled: false, installationId: null } });
    // English is said too, though it is the default.
    rt.notices.rememberLocale('en');
    expect((await state()).locale).toBe('en');
    rt.notices.rememberLocale('hu');
    const res = await fetch(`${base}/api/shell/state`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ locale: 'hu', agents: { running: 0, waiting: 0 }, errorReports: { enabled: false, installationId: null } });
    // Once the person lets errors be reported, the shell learns the anonymous id the reports carry.
    rt.settings.update({ 'errors.report': true }, 'person');
    const on = (await state() as unknown as { errorReports: { enabled: boolean; installationId: string } }).errorReports;
    expect(on.enabled).toBe(true);
    expect(on.installationId).toBe(rt.learning.installationId());
    expect((await fetch(`${base}/api/shell/state`)).status).toBe(401);
  });
});
