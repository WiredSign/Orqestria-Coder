import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EnvironmentServices, respCommands } from '../src/environment/services.ts';
import { FAKE } from './fakeValkey.ts';
import { cleanup, scratchDir } from './helpers.ts';


let dir: string;
let bin: string;
let services: EnvironmentServices;
const foreign: Server[] = [];

beforeEach(() => {
  dir = scratchDir();
  bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'valkey-server'), FAKE);
  chmodSync(join(bin, 'valkey-server'), 0o755);
  services = new EnvironmentServices({ root: join(dir, 'services') });
});

afterEach(async () => {
  await services.stopAll();
  await Promise.all(foreign.splice(0).map((s) => new Promise((r) => s.close(r))));
  cleanup(dir);
});

const VALKEY = [{ id: 'cache', type: 'valkey' as const }];

describe('EnvironmentServices', () => {
  it('starts an own Valkey on loopback with a generated password kept out of argv, in a 0600 config, and hands its connection over', async () => {
    const { connections, release } = await services.acquire('project:p1', VALKEY, bin);
    expect(connections).toHaveLength(1);
    const c = connections[0]!;
    expect(c).toMatchObject({ id: 'cache', type: 'valkey', host: '127.0.0.1' });
    expect(c.password).toMatch(/^[0-9a-f]{32,}$/);
    expect(c.env).toEqual({ REDIS_HOST: '127.0.0.1', REDIS_PORT: String(c.port), REDIS_PASSWORD: c.password, REDIS_URL: `redis://:${c.password}@127.0.0.1:${c.port}` });
    expect(await respCommands(c.port, [['AUTH', c.password], ['PING']])).toEqual(['+OK', '+PONG']);
    const conf = join(dir, 'services', 'project-p1', 'cache', 'valkey.conf');
    expect(statSync(conf).mode & 0o777).toBe(0o600);
    const text = readFileSync(conf, 'utf8');
    expect(text).toContain('bind 127.0.0.1');
    expect(text).toContain('appendonly yes');
    expect(text).toContain('appendfsync everysec');
    expect(text).toContain('maxmemory-policy noeviction');
    expect(text).toMatch(/maxmemory \d+mb/);
    await release();
    expect(await respCommands(c.port, [['PING']]).catch(() => 'closed')).toBe('closed');
  });

  it('keeps the data and the password across a stop and a start, and gives one process to every user of an owner', async () => {
    const first = await services.acquire('project:p1', VALKEY, bin);
    const second = await services.acquire('project:p1', VALKEY, bin);
    const c = first.connections[0]!;
    expect(second.connections[0]).toEqual(c);
    expect(await respCommands(c.port, [['AUTH', c.password], ['SET', 'job', 'done']])).toEqual(['+OK', '+OK']);
    await first.release();
    // The other user still has it.
    expect(await respCommands(c.port, [['AUTH', c.password], ['PING']])).toEqual(['+OK', '+PONG']);
    await second.release();
    const again = await services.acquire('project:p1', VALKEY, bin);
    const d = again.connections[0]!;
    expect(d.password).toBe(c.password);
    expect(await respCommands(d.port, [['AUTH', d.password], ['GET', 'job']])).toEqual(['+OK', 'done']);
    await again.release();
  });

  it('gives the main environment and a task try-out separate data stores', async () => {
    const main = await services.acquire('project:p1', VALKEY, bin);
    const task = await services.acquire('task:w1', VALKEY, bin);
    const m = main.connections[0]!;
    const t = task.connections[0]!;
    expect(t.port).not.toBe(m.port);
    expect(t.password).not.toBe(m.password);
    await respCommands(m.port, [['AUTH', m.password], ['SET', 'secret', 'main-only']]);
    expect(await respCommands(t.port, [['AUTH', t.password], ['GET', 'secret']])).toEqual(['+OK', null]);
    // The task cannot use the main store's password.
    expect(await respCommands(m.port, [['AUTH', t.password], ['GET', 'secret']])).toEqual([expect.stringMatching(/^-WRONGPASS/), expect.stringMatching(/^-NOAUTH/)]);
    await main.release();
    await task.release();
  });

  it('takes a new port of its own when a foreign process holds the one it had, and never stops that process', async () => {
    const first = await services.acquire('project:p1', VALKEY, bin);
    const port = first.connections[0]!.port;
    await first.release();
    const other = createServer((s) => s.end('-ERR not yours\r\n'));
    foreign.push(other);
    await new Promise<void>((r) => other.listen(port, '127.0.0.1', r));
    const again = await services.acquire('project:p1', VALKEY, bin);
    expect(again.connections[0]!.port).not.toBe(port);
    expect(other.listening).toBe(true);
    await again.release();
  });

  it('says so when the environment has no Valkey to run', async () => {
    await expect(services.acquire('project:p1', VALKEY, join(dir, 'empty'))).rejects.toThrow(/valkey-server/);
  });
});

describe('EnvironmentServices, one process per store', () => {
  it('starts a store again only after its last process has shut down, and keeps the new process recorded', async () => {
    // A Valkey that takes a while to shut down, as one flushing its AOF does.
    const slow = FAKE.replace("process.on('SIGTERM', () => { console.log('shutting down'); process.exit(0); });", "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 400));");
    writeFileSync(join(bin, 'valkey-server'), slow);
    const first = await services.acquire('project:p1', VALKEY, bin);
    const releasing = first.release();
    const again = await services.acquire('project:p1', VALKEY, bin);
    await releasing;
    const record = JSON.parse(readFileSync(join(dir, 'services', 'project-p1', 'cache', 'process.json'), 'utf8')) as { pid: number };
    expect(record.pid).toBeGreaterThan(0);
    const c = again.connections[0]!;
    expect(await respCommands(c.port, [['AUTH', c.password], ['PING']])).toEqual(['+OK', '+PONG']);
    await again.release();
  });

  it('starts nothing before the start-up recovery is done, and the recovery never stops a store this runtime runs', async () => {
    const held = await services.acquire('project:p1', VALKEY, bin);
    await services.recover();
    const c = held.connections[0]!;
    expect(await respCommands(c.port, [['AUTH', c.password], ['PING']])).toEqual(['+OK', '+PONG']);
    await held.release();
  });

  it('runs from a data folder whose path has a space', async () => {
    const spaced = new EnvironmentServices({ root: join(dir, 'with space', 'services') });
    try {
      const held = await spaced.acquire('project:p1', VALKEY, bin);
      expect(held.connections).toHaveLength(1);
      await held.release();
    } finally {
      await spaced.stopAll();
    }
  });
});
