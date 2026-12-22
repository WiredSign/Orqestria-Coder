/**
 * One runtime per data folder (Mac app design, "One runtime per data folder"): a second copy of the
 * app, or the app next to a developer's `npm start`, must not run on the same database.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireRuntimeLock, currentBootTime } from '../src/runtimeLock.ts';
import { cleanup, scratchDir } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanup(dir);
});

/** This process's own start time unread: the lock keeps the two fields it had before. */
const unknown = () => null;

function home(): string {
  const dir = scratchDir();
  dirs.push(dir);
  return dir;
}

describe('the runtime lock', () => {
  it('takes a free lock and releases it', () => {
    const dir = home();
    const lock = acquireRuntimeLock(dir, { pid: 4242, bootTime: 2000, processStartTime: unknown });
    expect(lock.ok).toBe(true);
    expect(readFileSync(join(dir, 'runtime.lock'), 'utf8')).toBe('4242 2000');
    if (lock.ok) lock.release();
    expect(existsSync(join(dir, 'runtime.lock'))).toBe(false);
  });

  it('refuses while the holder lives', () => {
    const dir = home();
    writeFileSync(join(dir, 'runtime.lock'), '4242 2000');
    expect(acquireRuntimeLock(dir, { pid: 5000, bootTime: 2000, isAlive: () => true, processStartTime: unknown })).toEqual({ ok: false, heldBy: 4242 });
    // The boot time read twice can differ by a second or two.
    expect(acquireRuntimeLock(dir, { pid: 5000, bootTime: 2002, isAlive: () => true, processStartTime: unknown })).toEqual({ ok: false, heldBy: 4242 });
    expect(readFileSync(join(dir, 'runtime.lock'), 'utf8')).toBe('4242 2000');
  });

  it('takes over a lock left by a dead process', () => {
    const dir = home();
    writeFileSync(join(dir, 'runtime.lock'), '4242 2000');
    const lock = acquireRuntimeLock(dir, { pid: 5000, bootTime: 2000, isAlive: () => false, processStartTime: unknown });
    expect(lock.ok).toBe(true);
    expect(readFileSync(join(dir, 'runtime.lock'), 'utf8')).toBe('5000 2000');
  });

  it('takes over a lock from before a restart, even when its pid is taken again', () => {
    const dir = home();
    writeFileSync(join(dir, 'runtime.lock'), '4242 1000');
    const lock = acquireRuntimeLock(dir, { pid: 5000, bootTime: 2000, isAlive: () => true, processStartTime: unknown });
    expect(lock.ok).toBe(true);
    expect(readFileSync(join(dir, 'runtime.lock'), 'utf8')).toBe('5000 2000');
  });

  it('takes over a lock with garbage in it', () => {
    const dir = home();
    writeFileSync(join(dir, 'runtime.lock'), 'x');
    const lock = acquireRuntimeLock(dir, { pid: 5000, bootTime: 2000, isAlive: () => true, processStartTime: unknown });
    expect(lock.ok).toBe(true);
    expect(readFileSync(join(dir, 'runtime.lock'), 'utf8')).toBe('5000 2000');
  });

  it('does not remove a lock another runtime took over', () => {
    const dir = home();
    const lock = acquireRuntimeLock(dir, { pid: 4242, bootTime: 2000, processStartTime: unknown });
    writeFileSync(join(dir, 'runtime.lock'), '5000 2000');
    if (lock.ok) lock.release();
    expect(readFileSync(join(dir, 'runtime.lock'), 'utf8')).toBe('5000 2000');
  });

  it('takes over a lock whose pid now belongs to a process started later', () => {
    const dir = home();
    writeFileSync(join(dir, 'runtime.lock'), '4242 2000 1700000000');
    const startedAt = (pid: number) => new Date((pid === 4242 ? 1700000500 : 1700000900) * 1000);
    const lock = acquireRuntimeLock(dir, { pid: 5000, bootTime: 2000, isAlive: () => true, processStartTime: startedAt });
    expect(lock.ok).toBe(true);
    expect(readFileSync(join(dir, 'runtime.lock'), 'utf8')).toBe('5000 2000 1700000900');
  });

  it('refuses while the holder with the same start time lives', () => {
    const dir = home();
    writeFileSync(join(dir, 'runtime.lock'), '4242 2000 1700000000');
    const startedAt = () => new Date(1700000000 * 1000);
    expect(acquireRuntimeLock(dir, { pid: 5000, bootTime: 2000, isAlive: () => true, processStartTime: startedAt })).toEqual({ ok: false, heldBy: 4242 });
  });

  it('refuses when the holder\'s start time cannot be read', () => {
    const dir = home();
    writeFileSync(join(dir, 'runtime.lock'), '4242 2000 1700000000');
    expect(acquireRuntimeLock(dir, { pid: 5000, bootTime: 2000, isAlive: () => true, processStartTime: () => null })).toEqual({ ok: false, heldBy: 4242 });
  });

  it('treats a lock without a start time as before', () => {
    const dir = home();
    writeFileSync(join(dir, 'runtime.lock'), '4242 2000');
    const later = () => new Date(1700000900 * 1000);
    expect(acquireRuntimeLock(dir, { pid: 5000, bootTime: 2000, isAlive: () => true, processStartTime: later })).toEqual({ ok: false, heldBy: 4242 });
    expect(acquireRuntimeLock(dir, { pid: 5000, bootTime: 2000, isAlive: () => false, processStartTime: later }).ok).toBe(true);
  });

  it('writes the lock whole and leaves no temporary file', () => {
    const dir = home();
    const lock = acquireRuntimeLock(dir, { pid: 4242, bootTime: 2000, processStartTime: () => new Date(1700000000 * 1000) });
    expect(lock.ok).toBe(true);
    expect(readdirSync(dir)).toEqual(['runtime.lock']);
    expect(readFileSync(join(dir, 'runtime.lock'), 'utf8')).toBe('4242 2000 1700000000');
    expect(acquireRuntimeLock(dir, { pid: 5000, bootTime: 2000, isAlive: () => true, processStartTime: () => new Date(1700000000 * 1000) })).toEqual({ ok: false, heldBy: 4242 });
    expect(readdirSync(dir)).toEqual(['runtime.lock']);
  });

  it('stops a second runtime on the same data folder', async () => {
    const dir = home();
    const env = { ...process.env, ORQESTRIA_HOME: join(dir, 'home') };
    const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');
    const first = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'start', '--port', '0', '--scripted'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await new Promise<void>((resolve, reject) => {
        first.stdout.on('data', (chunk: Buffer) => { if (chunk.toString().includes('listening')) resolve(); });
        first.once('exit', (code) => reject(new Error(`the first runtime exited with ${code}`)));
      });
      const second = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'start', '--port', '0', '--scripted'], { env, encoding: 'utf8', timeout: 30_000 });
      expect(second.status).toBe(3);
      expect(second.stderr).toContain(`Another Orqestria (process ${first.pid}) is already using this data folder.`);
    } finally {
      first.kill('SIGTERM');
      await new Promise((r) => first.once('exit', r));
    }
    expect(existsSync(join(dir, 'home', 'runtime.lock'))).toBe(false);
  }, 60_000);

  it('knows a live process and this boot by default', () => {
    const dir = home();
    writeFileSync(join(dir, 'runtime.lock'), `${process.pid} ${currentBootTime()}`);
    expect(acquireRuntimeLock(dir, { pid: process.pid + 1 })).toEqual({ ok: false, heldBy: process.pid });
  });
});
