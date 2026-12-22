import { createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RuntimeProcess } from '../src/runtimeProcess.ts';

const fixture = (name: string) => join(import.meta.dirname, 'fixtures', name);
const freePort = () => new Promise<number>((done) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const p = (s.address() as { port: number }).port;
    s.close(() => done(p));
  });
});
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const started: RuntimeProcess[] = [];
afterEach(async () => {
  for (const p of started.splice(0)) await p.stop();
});

describe('the runtime as the shell’s child', () => {
  it('starts it, waits for its health and hears its notices', async () => {
    const rp = new RuntimeProcess({ node: process.execPath, entry: fixture('fakeRuntime.mjs'), port: await freePort(), env: { PATH: process.env.PATH ?? '' } });
    started.push(rp);
    const notices: unknown[] = [];
    rp.on('notice', (n) => notices.push(n));
    await rp.start();
    await new Promise((r) => setTimeout(r, 100));
    expect(notices).toEqual([{ type: 'notice', title: 'T', body: 'B' }]);
    expect(rp.output()).toContain('shell=mac');
  });

  it('says why when the runtime cannot start', async () => {
    const rp = new RuntimeProcess({ node: process.execPath, entry: fixture('exitAtOnce.mjs'), port: await freePort(), env: {}, healthTimeoutMs: 5_000 });
    started.push(rp);
    await expect(rp.start()).rejects.toThrow('Another Orqestria (process 4242) is already using this data folder.');
  });

  it('says at once when the runtime’s Node cannot start', async () => {
    const rp = new RuntimeProcess({ node: '/nowhere/node', entry: fixture('fakeRuntime.mjs'), port: await freePort(), env: {} });
    started.push(rp);
    const begun = Date.now();
    await expect(rp.start()).rejects.toThrow('the runtime exited');
    expect(Date.now() - begun).toBeLessThan(3_000);
    expect(rp.output()).toContain('ENOENT');
  });

  it('says which signal ended a runtime that something else killed', async () => {
    const rp = new RuntimeProcess({ node: process.execPath, entry: fixture('fakeRuntime.mjs'), port: await freePort(), env: {} });
    started.push(rp);
    await rp.start();
    const exited = new Promise<unknown[]>((done) => rp.once('exit', (...args: unknown[]) => done(args)));
    process.kill(rp.pid!, 'SIGKILL');
    // Windows reports forced external termination as an exit code, not a POSIX signal.
    expect(await exited).toEqual(process.platform === 'win32' ? [1, null] : [null, 'SIGKILL']);
  });

  it('stops it and leaves no process behind', async () => {
    const rp = new RuntimeProcess({ node: process.execPath, entry: fixture('fakeRuntime.mjs'), port: await freePort(), env: {} });
    await rp.start();
    const pid = rp.pid!;
    expect(alive(pid)).toBe(true);
    await rp.stop();
    expect(alive(pid)).toBe(false);
  });

  it('gives up on a runtime that never becomes healthy', async () => {
    const rp = new RuntimeProcess({ node: process.execPath, entry: fixture('fakeRuntime.mjs'), port: await freePort(), env: {}, healthTimeoutMs: 300, healthPath: '/never' });
    started.push(rp);
    await expect(rp.start()).rejects.toThrow('did not become healthy');
    expect(rp.pid === undefined || !alive(rp.pid)).toBe(true);
  });
});
