/**
 * The supervisor for launch steps and services (launch/supervisor.ts): setup steps with line
 * logs, long-running services in their own process group with readiness checks, and the log
 * buffer and relay that carry their output to the person. Real child processes; every test
 * stops what it started.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { groupAlive } from '@orqestria/providers';
import { LogBuffer, LogRelay, runStep, ServiceProcess } from '../src/launch/supervisor.ts';
import { LaunchError } from '../src/launch/workspace.ts';
import { freePort } from '../src/preview.ts';

const NODE = process.execPath;
const node = (script: string, ...args: string[]) => [NODE, '-e', script, ...args];
const nodeModule = (script: string) => [NODE, '--input-type=module', '-e', script];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ENV = { PATH: process.env.PATH ?? '' };

/**
 * A dev server as a project has one: it listens on PORT and prints its address like Vite (with
 * the colour codes a terminal would show).
 */
const DEV_SERVER = `
import { createServer } from 'node:http';
const port = Number(process.env.PORT);
createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1>' + req.url + '</h1>'); })
  .listen(port, '127.0.0.1', () => console.log('\\u001b[32m  ➜  Local:\\u001b[39m   http://localhost:' + port + '/'));
`;

/** A service that starts a long-lived grandchild in its group, prints the grandchild's pid and idles. */
const TREE = `
const { spawn } = require('node:child_process');
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
console.log('grandchild ' + grandchild.pid);
setInterval(() => {}, 1000);
`;
const IDLE = 'setInterval(() => {}, 1000)';

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const services: ServiceProcess[] = [];
const servers: Server[] = [];
const controllers: AbortController[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const c of controllers.splice(0)) c.abort();
  for (const s of servers.splice(0)) s.close();
  await Promise.all(services.splice(0).map((s) => s.stop()));
});

function signal(): AbortSignal {
  const controller = new AbortController();
  controllers.push(controller);
  return controller.signal;
}

interface Started {
  service: ServiceProcess;
  lines: string[];
  exits: Array<{ code: number | null; signal: string | null }>;
}

function start(argv: string[], env: NodeJS.ProcessEnv = ENV): Started {
  const lines: string[] = [];
  const exits: Started['exits'] = [];
  const service = new ServiceProcess({
    id: 'web',
    argv,
    cwd: process.cwd(),
    env,
    onLine: (line) => lines.push(line),
    onExit: (code, sig) => exits.push({ code, signal: sig }),
  });
  services.push(service);
  return { service, lines, exits };
}

async function until(condition: () => boolean, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end && !condition();) await sleep(25);
  expect(condition()).toBe(true);
}

/** A plain HTTP server in this process; it answers whatever path it is asked for. */
async function listen(): Promise<{ url: string; port: number }> {
  const server = createServer((_req, res) => res.end('ok'));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, port };
}

async function devServer(): Promise<{ started: Started; port: number }> {
  const port = await freePort();
  return { started: start(nodeModule(DEV_SERVER), { ...ENV, PORT: String(port) }), port };
}

describe('LogBuffer', () => {
  it('joins the lines it holds with a newline', () => {
    const buffer = new LogBuffer();
    expect(buffer.text()).toBe('');
    buffer.push('one');
    buffer.push('two');
    buffer.push('');
    buffer.push('four');
    expect(buffer.text()).toBe('one\ntwo\n\nfour');
  });

  it('keeps the newest 64 KiB of whole lines', () => {
    const buffer = new LogBuffer();
    const total = 3000;
    const make = (i: number) => `line-${String(i).padStart(5, '0')} ${'x'.repeat(90)}`;
    for (let i = 0; i < total; i++) buffer.push(make(i));
    const text = buffer.text();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(64 * 1024);
    // Close to the limit: it did not throw away more than it had to.
    expect(Buffer.byteLength(text)).toBeGreaterThan(64 * 1024 - 200);
    const kept = text.split('\n');
    expect(kept.at(-1)).toBe(make(total - 1));
    // Whole lines only, newest ones, in order and without a gap.
    const first = Number(/^line-(\d+)/.exec(kept[0]!)![1]);
    expect(kept).toHaveLength(total - first);
    expect(first).toBeGreaterThan(0);
    expect(kept.every((line, i) => line === make(first + i))).toBe(true);
  });

  it('honours another limit and counts bytes, not characters', () => {
    const buffer = new LogBuffer(20);
    buffer.push('éééé'); // 8 bytes
    buffer.push('éééé'); // 8 bytes, plus the newline between: 17
    expect(buffer.text()).toBe('éééé\néééé');
    buffer.push('éééé');
    expect(buffer.text()).toBe('éééé\néééé');
    expect(Buffer.byteLength(buffer.text())).toBeLessThanOrEqual(20);
  });

  it('keeps only the last bytes of a single line longer than the limit', () => {
    const buffer = new LogBuffer(10);
    buffer.push('older');
    buffer.push('0123456789abcdefghij');
    expect(buffer.text()).toBe('abcdefghij');
    buffer.push('ok');
    // A later line pushes the cut one out whole.
    expect(buffer.text()).toBe('ok');
    // A cut never splits a multi-byte character.
    const wide = new LogBuffer(5);
    wide.push('aéééé'); // a + 4 x 2 bytes
    const kept = wide.text();
    expect(Buffer.byteLength(kept)).toBeLessThanOrEqual(5);
    expect(kept).toBe('éé');
    expect(kept).not.toContain('�');
  });
});

describe('LogRelay', () => {
  it('batches lines until the interval has passed, counted from the first push', () => {
    vi.useFakeTimers();
    const batches: string[][] = [];
    const relay = new LogRelay((lines) => batches.push(lines));
    relay.push('a');
    vi.advanceTimersByTime(100);
    relay.push('b');
    vi.advanceTimersByTime(149);
    expect(batches).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(batches).toEqual([['a', 'b']]);

    // The next push starts a new interval.
    relay.push('c');
    vi.advanceTimersByTime(249);
    expect(batches).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(batches).toEqual([['a', 'b'], ['c']]);
    // Nothing is left to publish.
    vi.advanceTimersByTime(1000);
    expect(batches).toHaveLength(2);
  });

  it('publishes at most 200 lines per batch', () => {
    vi.useFakeTimers();
    const batches: string[][] = [];
    const relay = new LogRelay((lines) => batches.push(lines));
    for (let i = 0; i < 450; i++) relay.push(`l${i}`);
    vi.advanceTimersByTime(250);
    expect(batches.map((b) => b.length)).toEqual([200, 200, 50]);
    expect(batches.flat()).toEqual(Array.from({ length: 450 }, (_, i) => `l${i}`));
  });

  it('flush() publishes everything now, and the timer then has nothing to do', () => {
    vi.useFakeTimers();
    const batches: string[][] = [];
    const relay = new LogRelay((lines) => batches.push(lines), 1000);
    for (let i = 0; i < 205; i++) relay.push(`l${i}`);
    relay.flush();
    expect(batches.map((b) => b.length)).toEqual([200, 5]);
    relay.flush(); // empty: no empty batch
    vi.advanceTimersByTime(5000);
    expect(batches).toHaveLength(2);
    relay.push('later');
    vi.advanceTimersByTime(999);
    expect(batches).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(batches.at(-1)).toEqual(['later']);
  });

  it('close() flushes and ignores whatever is pushed after it', () => {
    vi.useFakeTimers();
    const batches: string[][] = [];
    const relay = new LogRelay((lines) => batches.push(lines));
    relay.push('a');
    relay.push('b');
    relay.close();
    expect(batches).toEqual([['a', 'b']]);
    relay.push('c');
    relay.flush();
    vi.advanceTimersByTime(5000);
    expect(batches).toEqual([['a', 'b']]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('runStep', () => {
  it('streams a step line by line and reports its exit code', async () => {
    const lines: string[] = [];
    // The second line waits, so "in order of arrival" does not depend on two pipes racing.
    const script = 'console.log("a"); setTimeout(() => { console.error("b"); process.exitCode = 3; }, 200);';
    const result = await runStep({ argv: node(script), cwd: process.cwd(), env: ENV, timeoutMs: 20_000, signal: signal(), onLine: (line) => lines.push(line) });
    expect(lines).toEqual(['a', 'b']);
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(3);
    expect(result.timedOut).toBe(false);
    expect(result.cancelled).toBe(false);
    expect(result.durationMs).toBeGreaterThanOrEqual(150);
  });

  it('is ok on exit 0, flushes a last line without a newline, and passes the env through', async () => {
    const lines: string[] = [];
    const script = 'console.log("greeting " + process.env.STEP_MARK); process.stdout.write("no newline at the end");';
    const result = await runStep({ argv: node(script), cwd: process.cwd(), env: { ...ENV, STEP_MARK: 'hello' }, timeoutMs: 20_000, signal: signal(), onLine: (line) => lines.push(line) });
    expect(result).toMatchObject({ ok: true, exitCode: 0, timedOut: false, cancelled: false });
    expect(lines).toEqual(['greeting hello', 'no newline at the end']);
  });

  it('drops the carriage return of a windows-style line end', async () => {
    const lines: string[] = [];
    await runStep({ argv: node('process.stdout.write("one\\r\\ntwo\\r\\n")'), cwd: process.cwd(), env: ENV, timeoutMs: 20_000, signal: signal(), onLine: (line) => lines.push(line) });
    expect(lines).toEqual(['one', 'two']);
  });

  it('times out, kills the whole group and is not ok', async () => {
    const lines: string[] = [];
    const result = await runStep({ argv: node(TREE), cwd: process.cwd(), env: ENV, timeoutMs: 3000, signal: signal(), onLine: (line) => lines.push(line) });
    expect(result).toMatchObject({ ok: false, timedOut: true, cancelled: false });
    const grandchild = Number(/^grandchild (\d+)$/.exec(lines[0] ?? '')?.[1]);
    expect(grandchild).toBeGreaterThan(0);
    await sleep(300);
    expect(alive(grandchild)).toBe(false);
  });

  it('is cancelled when the signal aborts', async () => {
    const controller = new AbortController();
    const result = await runStep({
      argv: node(TREE),
      cwd: process.cwd(),
      env: ENV,
      timeoutMs: 60_000,
      signal: controller.signal,
      onLine: () => controller.abort(),
    });
    expect(result).toMatchObject({ ok: false, cancelled: true, timedOut: false });
  });

  it('does not start a step whose signal has already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const lines: string[] = [];
    const result = await runStep({ argv: node('console.log("should not run")'), cwd: process.cwd(), env: ENV, timeoutMs: 20_000, signal: controller.signal, onLine: (line) => lines.push(line) });
    expect(result).toMatchObject({ ok: false, cancelled: true, exitCode: null });
    expect(lines).toEqual([]);
  });

  it('puts the reason in the log when the command cannot be started', async () => {
    const lines: string[] = [];
    const result = await runStep({ argv: ['orqestria-no-such-binary', '--flag'], cwd: process.cwd(), env: ENV, timeoutMs: 20_000, signal: signal(), onLine: (line) => lines.push(line) });
    expect(result).toMatchObject({ ok: false, exitCode: null, timedOut: false, cancelled: false });
    expect(lines.join('\n')).toMatch(/ENOENT/);
  });
});

describe('ServiceProcess', () => {
  it('becomes ready when a window of its process group is on screen', async () => {
    const { service } = start(node(IDLE));
    let asked = 0;
    const windows = async (pid: number) => { asked++; expect(pid).toBe(service.pid); return asked < 3 ? [] : [{ id: 7, pid, title: 'Game', x: 0, y: 0, width: 800, height: 600 }]; };
    await expect(service.waitReady({ window: true }, { url: null, port: null, timeoutMs: 30_000, signal: signal(), windows })).resolves.toBeNull();
    expect(asked).toBe(3);
  });

  it('cannot wait for a window where windows cannot be seen', async () => {
    const { service } = start(node(IDLE));
    await expect(service.waitReady({ window: true }, { url: null, port: null, timeoutMs: 5_000, signal: signal() })).rejects.toBeInstanceOf(LaunchError);
  });

  it('becomes ready when the http check answers', async () => {
    const { started, port } = await devServer();
    const url = `http://127.0.0.1:${port}`;
    const ready = await started.service.waitReady({ http: '/' }, { url, port: null, timeoutMs: 30_000, signal: signal() });
    // The configured address, unchanged (no slash added).
    expect(ready).toBe(url);
    expect(started.service.pid).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(started.service.startedAt))).toBe(false);
  });

  it('answers with the url of a path that is not the root', async () => {
    const { url } = await listen();
    const { service } = start(node(IDLE));
    const ready = await service.waitReady({ http: '/health' }, { url, port: null, timeoutMs: 30_000, signal: signal() });
    expect(ready).toBe(`${url}/health`);
  });

  it('becomes ready on a matching log line, also one printed before it was asked', async () => {
    const late = start(node('setTimeout(() => console.log("Server ready on port 8080"), 400); ' + IDLE));
    const began = Date.now();
    await expect(late.service.waitReady({ log: 'ready on port \\d+' }, { url: null, port: null, timeoutMs: 30_000, signal: signal() })).resolves.toBeNull();
    expect(Date.now() - began).toBeGreaterThanOrEqual(300);

    const early = start(node('console.log("booting"); console.error("Listening on 3000"); ' + IDLE));
    await until(() => early.lines.length === 2);
    const began2 = Date.now();
    await expect(early.service.waitReady({ log: '^Listening on \\d+$' }, { url: 'http://localhost:3000', port: null, timeoutMs: 30_000, signal: signal() })).resolves.toBe('http://localhost:3000');
    expect(Date.now() - began2).toBeLessThan(2000);
  });

  it('becomes ready on the printed local url when no url is configured', async () => {
    const { started, port } = await devServer();
    expect(started.service.printedUrl).toBeNull();
    const ready = await started.service.waitReady({ http: '/' }, { url: null, port: null, timeoutMs: 30_000, signal: signal() });
    expect(ready).toBe(`http://localhost:${port}/`);
    expect(started.service.printedUrl).toBe(`http://localhost:${port}/`);
    // The colour codes of the line it was read from are not part of it, and the line is in the log.
    expect(started.lines.some((line) => line.includes(`http://localhost:${port}/`))).toBe(true);
  });

  it('asks its port for the http check when it has no address and prints none', async () => {
    const { port } = await listen();
    const { service } = start(node(IDLE));
    await expect(service.waitReady({ http: '/' }, { url: null, port, timeoutMs: 30_000, signal: signal() })).resolves.toBe(`http://localhost:${port}`);
  });

  it('does not take a server that accepts connections but never answers for ready', async () => {
    const silent = createServer(() => {});
    servers.push(silent);
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const port = (silent.address() as AddressInfo).port;
    const { service } = start(node(IDLE));
    const failure = await service.waitReady({ http: '/' }, { url: null, port, timeoutMs: 1500, signal: signal() }).catch((e: unknown) => e);
    expect((failure as LaunchError).message).toBe(`web did not answer at http://localhost:${port}/ within 2 s. Check its log in the web tab.`);
    silent.closeAllConnections();
  });

  it('becomes ready when the port accepts a connection', async () => {
    const { started, port } = await devServer();
    const url = `http://localhost:${port}`;
    await expect(started.service.waitReady({ port: true }, { url, port, timeoutMs: 30_000, signal: signal() })).resolves.toBe(url);
  });

  it('does not become ready while nothing listens on the port', async () => {
    const { service } = start(node(IDLE));
    const port = await freePort();
    await expect(service.waitReady({ port: true }, { url: null, port, timeoutMs: 1200, signal: signal() })).rejects.toThrow(/did not become ready within 1 s/);
  });

  it('is ready only when every check it was given has passed', async () => {
    const { url } = await listen();
    const { service } = start(node('setTimeout(() => console.log("up"), 700); ' + IDLE));
    const began = Date.now();
    await service.waitReady({ http: '/', log: '^up$' }, { url, port: null, timeoutMs: 30_000, signal: signal() });
    // The http check answers at once; the log line is what it waited for.
    expect(Date.now() - began).toBeGreaterThanOrEqual(600);
  });

  it('with no check, is ready once the process has stayed alive for 3 s', { timeout: 20_000 }, async () => {
    const { service } = start(node(IDLE));
    const began = Date.now();
    await expect(service.waitReady(undefined, { url: 'http://localhost:9999', port: null, timeoutMs: 30_000, signal: signal() })).resolves.toBe('http://localhost:9999');
    expect(Date.now() - began).toBeGreaterThanOrEqual(2800);
    expect(Date.now() - began).toBeLessThan(10_000);
  });

  it('with no check, fails if the process stops before the 3 s are up', async () => {
    const { service } = start(node('setTimeout(() => process.exit(5), 300)'));
    await expect(service.waitReady({}, { url: null, port: null, timeoutMs: 30_000, signal: signal() })).rejects.toThrow(/stopped \(exit 5\)/);
  });

  it('fails fast when the service exits before it is ready', async () => {
    const { service, lines } = start(node('console.error("Error: Cannot find module vite"); process.exit(1)'));
    const began = Date.now();
    const failure = await service.waitReady({ http: '/' }, { url: 'http://localhost:1', port: null, timeoutMs: 90_000, signal: signal() }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(LaunchError);
    expect((failure as LaunchError).fault).toBe('environment');
    expect((failure as LaunchError).message).toBe('web stopped (exit 1) before it was ready');
    // Immediately, not after the 90 s timeout.
    expect(Date.now() - began).toBeLessThan(5000);
    // What it printed is in the log.
    expect(lines).toContain('Error: Cannot find module vite');
  });

  it('has reported the exit by the time the wait fails, even when a child keeps the output open', async () => {
    // The leader leaves; a child it started still holds the pipes, so they do not close with it.
    const script = `
      const { spawn } = require('node:child_process');
      spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
      console.log('bye');
      process.exit(1);
    `;
    const { service, lines, exits } = start(node(script));
    await expect(service.waitReady({ http: '/' }, { url: 'http://localhost:1', port: null, timeoutMs: 90_000, signal: signal() })).rejects.toThrow(/stopped \(exit 1\)/);
    expect(exits).toEqual([{ code: 1, signal: null }]);
    expect(lines).toContain('bye');
  });

  it('names the signal when the service was killed by one', async () => {
    const { service } = start(node('process.kill(process.pid, "SIGKILL")'));
    await expect(service.waitReady({ http: '/' }, { url: 'http://localhost:1', port: null, timeoutMs: 90_000, signal: signal() })).rejects.toThrow(/stopped \(SIGKILL\) before it was ready/);
  });

  it('does not count another process answering on its address once it has stopped', async () => {
    // The port was taken by someone else in between: the service dies, the other server answers.
    const { url } = await listen();
    const { service, exits } = start(node('process.exit(1)'));
    await until(() => exits.length === 1);
    await expect(service.waitReady({ http: '/' }, { url, port: null, timeoutMs: 90_000, signal: signal() })).rejects.toThrow(/stopped \(exit 1\)/);
  });

  it('does not count an answer that comes after the service has stopped', async () => {
    // The probe is in flight when the service dies; a slow answer from whoever holds the port is not the service.
    const server = createServer((_req, res) => setTimeout(() => res.end('ok'), 2000));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { service, exits } = start(node('setTimeout(() => process.exit(1), 100)'));
    await expect(service.waitReady({ http: '/' }, { url, port: null, timeoutMs: 90_000, signal: signal() })).rejects.toThrow(/stopped \(exit 1\)/);
    expect(exits).toHaveLength(1);
  });

  it('fails when the command cannot be started', async () => {
    const { service, lines, exits } = start(['orqestria-no-such-binary']);
    const failure = await service.waitReady({ http: '/' }, { url: 'http://localhost:1', port: null, timeoutMs: 90_000, signal: signal() }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(LaunchError);
    expect((failure as LaunchError).fault).toBe('environment');
    expect((failure as LaunchError).message).toMatch(/^web could not start: .*ENOENT/);
    expect(service.pid).toBeNull();
    expect(lines.join('\n')).toMatch(/ENOENT/);
    await until(() => exits.length === 1);
    expect(exits).toEqual([{ code: null, signal: null }]);
  });

  it('fails when it is not ready within the timeout', async () => {
    const { service } = start(node(IDLE));
    const began = Date.now();
    const failure = await service.waitReady({ http: '/' }, { url: 'http://127.0.0.1:1', port: null, timeoutMs: 1200, signal: signal() }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(LaunchError);
    expect((failure as LaunchError).fault).toBe('environment');
    // An http check that never got an answer says where it asked, and where the log is.
    expect((failure as LaunchError).message).toBe('web did not answer at http://127.0.0.1:1/ within 1 s. Check its log in the web tab.');
    expect(Date.now() - began).toBeLessThan(10_000);
  });

  it('fails when the start is cancelled, at once', async () => {
    const { service } = start(node(IDLE));
    const controller = new AbortController();
    const waiting = service.waitReady({ log: 'never printed' }, { url: null, port: null, timeoutMs: 90_000, signal: controller.signal });
    const began = Date.now();
    setTimeout(() => controller.abort(), 200);
    const failure = await waiting.catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(LaunchError);
    expect((failure as LaunchError).fault).toBe('environment');
    expect((failure as LaunchError).message).toBe('web: start cancelled');
    expect(Date.now() - began).toBeLessThan(3000);
    // Already aborted when asked.
    await expect(service.waitReady({ log: 'x' }, { url: null, port: null, timeoutMs: 90_000, signal: controller.signal })).rejects.toThrow(/start cancelled/);
  });

  it('refuses checks it cannot run, as a problem of the recipe', async () => {
    const { service } = start(node(IDLE));
    const opts = { url: 'http://127.0.0.1:1', port: null, timeoutMs: 90_000, signal: signal() };
    for (const [check, message] of [
      [{ log: '(' }, /regular expression/],
      [{ port: true }, /no port/],
      [{ http: 'http://example.com/' }, /outside/],
      [{ http: '//example.com/x' }, /outside/],
    ] as const) {
      const failure = await service.waitReady(check, opts).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(LaunchError);
      expect((failure as LaunchError).fault).toBe('task');
      expect((failure as LaunchError).message).toMatch(message);
    }
  });

  it('stop() ends the whole process group', async () => {
    const { service, lines, exits } = start(node(TREE));
    await until(() => lines.some((line) => line.startsWith('grandchild ')));
    const grandchild = Number(/^grandchild (\d+)$/.exec(lines[0]!)![1]);
    const pid = service.pid!;
    expect(groupAlive(pid)).toBe(true);
    expect(alive(grandchild)).toBe(true);

    await service.stop();
    expect(groupAlive(pid)).toBe(false);
    expect(alive(grandchild)).toBe(false);
    await until(() => exits.length === 1);
    expect(exits[0]?.signal).toBe('SIGTERM');

    // Twice, and after it is gone, is fine.
    await service.stop();
    await service.stop();
  });

  it('stop() ends a group whose leader has already exited', async () => {
    // The leader prints the pid of a detached-from-nothing child in its own group and leaves.
    const script = `
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      console.log('grandchild ' + child.pid);
      setTimeout(() => process.exit(0), 200);
    `;
    const { service, lines, exits } = start(node(script));
    await until(() => exits.length === 1);
    const grandchild = Number(/^grandchild (\d+)$/.exec(lines[0]!)![1]);
    expect(alive(grandchild)).toBe(true);
    await service.stop();
    expect(alive(grandchild)).toBe(false);
  });

  it('kill() signals the group synchronously and never throws', async () => {
    const { service, lines, exits } = start(node(TREE));
    await until(() => lines.length === 1);
    const grandchild = Number(/^grandchild (\d+)$/.exec(lines[0]!)![1]);
    expect(service.kill()).toBeUndefined();
    await until(() => exits.length === 1 && !groupAlive(service.pid!));
    expect(alive(grandchild)).toBe(false);
    expect(exits[0]).toEqual({ code: null, signal: 'SIGTERM' });
    // Gone already, and never started: no error.
    expect(() => service.kill()).not.toThrow();
    expect(() => start(['orqestria-no-such-binary']).service.kill()).not.toThrow();
  });

  it('does not signal the pid of a service that exited and left nothing behind', async () => {
    // Its pid may have been given to an unrelated process group by the time anyone asks to stop it.
    const { service, exits } = start(node('process.exit(0)'));
    await until(() => exits.length === 1);
    const kill = vi.spyOn(process, 'kill');
    try {
      service.kill();
      await service.stop();
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });

  it('runs with BROWSER=none, NO_COLOR=1 and FORCE_COLOR=0 on top of the env it was given', async () => {
    const script = 'console.log(["BROWSER", "NO_COLOR", "FORCE_COLOR", "CUSTOM", "FROM_PARENT"].map((k) => k + "=" + process.env[k]).join(" "))';
    process.env.FROM_PARENT = 'leaked';
    try {
      const { exits, lines } = start(node(script), { ...ENV, CUSTOM: 'mine', BROWSER: 'firefox' });
      await until(() => exits.length === 1);
      // The env is the one the caller built, not the server's own; the three keys are forced.
      expect(lines).toEqual(['BROWSER=none NO_COLOR=1 FORCE_COLOR=0 CUSTOM=mine FROM_PARENT=undefined']);
    } finally {
      delete process.env.FROM_PARENT;
    }
  });

  it('splits stdout and stderr into lines, and reports the exit after the last of them', async () => {
    const script = `
      process.stdout.write('first\\nsecond ');
      setTimeout(() => process.stdout.write('half\\n'), 100);
      setTimeout(() => { process.stderr.write('last words'); process.exitCode = 2; }, 250);
    `;
    const linesAtExit: string[][] = [];
    const lines: string[] = [];
    const service = new ServiceProcess({
      id: 'web',
      argv: node(script),
      cwd: process.cwd(),
      env: ENV,
      onLine: (line) => lines.push(line),
      onExit: () => linesAtExit.push([...lines]),
    });
    services.push(service);
    await until(() => linesAtExit.length === 1);
    expect(lines).toEqual(['first', 'second half', 'last words']);
    // onExit comes after the output, so the log it reads is complete.
    expect(linesAtExit[0]).toEqual(['first', 'second half', 'last words']);
  });

  it('cuts a line that never ends instead of holding it in memory', async () => {
    const { exits, lines } = start(node('process.stdout.write("x".repeat(300000)); process.stdout.write("\\ndone\\n")'));
    await until(() => exits.length === 1);
    expect(lines.at(-1)).toBe('done');
    expect(lines.length).toBeGreaterThan(2);
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(64 * 1024);
    expect(lines.join('').replace(/done$/, '').length).toBe(300000);
  });

  it('reports the exit code and signal to onExit', async () => {
    const { exits } = start(node('process.exit(7)'));
    await until(() => exits.length === 1);
    expect(exits).toEqual([{ code: 7, signal: null }]);
  });
});
