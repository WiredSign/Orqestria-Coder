/**
 * Managed local services of an environment (spec section 7): a service the recipe declares in
 * `environment.services` (Valkey first) runs as Orqestria's own process, outside the sandbox, from
 * the environment's bin folder. It belongs to the environment's owner (a project's main
 * environment, a task), not to one start: Open project and an agent's run use the same one, and
 * it stops when the last of them lets it go.
 *
 * - Its own port, on loopback only; a generated password in a 0600 config file, never in argv.
 * - Its own data folder per owner, kept across stops and restarts and never deleted here: the main
 *   environment and a task try-out never share a store (AC-10).
 * - Ready only when it answers our password: a foreign process on the port is never taken for it,
 *   and is never stopped; the service takes a new port instead (AC-14).
 * - Its process group is recorded, so a runtime that crashed stops it on the next start.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { groupAlive, processStartTime, stopGroup } from '@orqestria/providers';
import { LaunchError } from '../launch/workspace.ts';
import { ServiceProcess } from '../launch/supervisor.ts';
import { freePort } from '../preview.ts';
import type { ServiceRequirement } from './requirements.ts';

export interface ServiceConnection {
  id: string;
  type: ServiceRequirement['type'];
  host: string;
  port: number;
  password: string;
  /** The variables the project's clients read to reach it (by the type's convention). */
  env: Record<string, string>;
}

/** The host a project's own Redis settings name when it is not this computer, else null (machine text from its .env). */
export function externalRedisHost(env: ReadonlyMap<string, string>): string | null {
  const local = new Set(['', 'localhost', '127.0.0.1', '::1', '[::1]']);
  const host = env.get('REDIS_HOST')?.trim() ?? '';
  if (!local.has(host.toLowerCase())) return host;
  const url = env.get('REDIS_URL')?.trim();
  if (url) {
    try {
      const named = new URL(url).hostname.toLowerCase();
      if (!local.has(named)) return named;
    } catch {
      // Not a URL: nothing to keep.
    }
  }
  return null;
}

interface ServiceType {
  /** The program in the environment's bin folder. */
  binary: string;
  /** The line it prints once it accepts connections (a regular expression). */
  readyLine: string;
  config(input: { port: number; password: string; dir: string }): string;
  env(input: { host: string; port: number; password: string }): Record<string, string>;
}

/** What each supported type needs; a new type is a new entry here, not new control flow. */
const SERVICE_TYPES: Record<ServiceRequirement['type'], ServiceType> = {
  valkey: {
    binary: 'valkey-server',
    readyLine: 'Ready to accept connections',
    config: ({ port, password, dir }) => [
      'bind 127.0.0.1',
      'protected-mode yes',
      `port ${port}`,
      `requirepass ${password}`,
      // The process runs in its data folder: a relative dir survives any path, spaces included.
      'dir .',
      'appendonly yes',
      'appendfsync everysec',
      'maxmemory 128mb',
      'maxmemory-policy noeviction',
      'daemonize no',
      '',
    ].join('\n'), // i18n-ignore: a Valkey config file
    // Redis-compatible clients (Laravel, Node, Python) read these names.
    env: ({ host, port, password }) => ({
      REDIS_HOST: host, REDIS_PORT: String(port), REDIS_PASSWORD: password, REDIS_URL: `redis://:${password}@${host}:${port}`,
    }),
  },
};

const HOST = '127.0.0.1';
const READY_MS = 30_000;
const STOP_GRACE_MS = 5_000;
/** A recorded process group is ours only when its leader started within this long of the record (pid reuse). */
const START_TOLERANCE_MS = 15_000;
const OWNER = /^(project|task):([A-Za-z0-9_-]{1,128})$/;

interface Running {
  key: string;
  dir: string;
  proc: ServiceProcess;
  connection: ServiceConnection;
  users: number;
}

/** Sends RESP commands on one connection and returns each reply: a status or error line, a string, or null. */
export function respCommands(port: number, commands: string[][], timeoutMs = 3000): Promise<Array<string | null>> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: HOST, port });
    let buffer = '';
    const replies: Array<string | null> = [];
    const done = (error?: Error) => {
      socket.destroy();
      if (error) reject(error);
      else resolve(replies);
    };
    socket.setTimeout(timeoutMs, () => done(new Error('timeout')));
    socket.once('error', (error) => done(error));
    socket.once('close', () => { if (replies.length < commands.length) done(new Error('closed')); });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const end = buffer.indexOf('\r\n');
        if (end < 0) return;
        const line = buffer.slice(0, end);
        if (line.startsWith('$')) {
          const length = Number(line.slice(1));
          if (length < 0) {
            replies.push(null);
            buffer = buffer.slice(end + 2);
          } else {
            if (buffer.length < end + 2 + length + 2) return;
            replies.push(buffer.slice(end + 2, end + 2 + length));
            buffer = buffer.slice(end + 2 + length + 2);
          }
        } else {
          replies.push(line);
          buffer = buffer.slice(end + 2);
        }
        if (replies.length === commands.length) return done();
      }
    });
    socket.once('connect', () => {
      socket.write(commands.map((args) => `*${args.length}\r\n${args.map((arg) => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`).join('')}`).join(''));
    });
  });
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen(port, HOST, () => server.close(() => resolve(true)));
  });
}

/** Removes the process record only while it still names `pid`: a newer process's record stays. */
async function forgetRecord(dir: string, pid: number | null): Promise<void> {
  const file = join(dir, 'process.json');
  try {
    if ((JSON.parse(readFileSync(file, 'utf8')) as { pid?: number }).pid !== pid) return;
  } catch {
    return;
  }
  await rm(file, { force: true });
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return null;
  }
}

export class EnvironmentServices {
  private readonly root: string;
  private readonly running = new Map<string, Running>();
  private readonly starting = new Map<string, Promise<Running>>();
  /** Services still shutting down: a new start of the same store waits for it (no two processes on one data folder). */
  private readonly stopping = new Map<string, Promise<void>>();
  /** The start-up recovery: no service starts before it has stopped what a crashed runtime left. */
  private recovering: Promise<void> | null = null;

  constructor(d: { root: string }) {
    this.root = d.root;
  }

  private ownerDir(owner: string): string {
    const match = OWNER.exec(owner);
    if (!match) throw new Error(`not an environment owner: ${owner}`); // i18n-ignore: an internal invariant
    return join(this.root, `${match[1]}-${match[2]}`);
  }

  /**
   * Starts (or joins) the owner's services from `bin` and returns their connections; `release`
   * lets this user go, and the last one stops them. `log` gets what a service prints while it starts.
   */
  async acquire(owner: string, needs: ServiceRequirement[], bin: string, options: { log?: (line: string) => void } = {}): Promise<{ connections: ServiceConnection[]; release: () => Promise<void> }> {
    const taken: Running[] = [];
    await this.recovering;
    try {
      for (const need of needs) {
        const key = `${owner}/${need.id}`;
        let entry = this.running.get(key);
        if (!entry) {
          let start = this.starting.get(key);
          if (!start) {
            start = this.start(key, join(this.ownerDir(owner), need.id), need, bin, options.log ?? (() => undefined)).finally(() => this.starting.delete(key));
            this.starting.set(key, start);
          }
          entry = await start;
        }
        entry.users++;
        taken.push(entry);
      }
    } catch (error) {
      await Promise.all(taken.map((entry) => this.letGo(entry)));
      throw error;
    }
    let released = false;
    return {
      connections: taken.map((entry) => entry.connection),
      release: async () => {
        if (released) return;
        released = true;
        await Promise.all(taken.map((entry) => this.letGo(entry)));
      },
    };
  }

  /** The connections of the owner's services that run now. */
  connectionsOf(owner: string): ServiceConnection[] {
    return [...this.running.values()].filter((entry) => entry.key.startsWith(`${owner}/`)).map((entry) => entry.connection);
  }

  /** Stops every service this runtime runs (shutdown). The data stays. */
  async stopAll(): Promise<void> {
    await Promise.allSettled([...this.starting.values()]);
    const entries = [...this.running.values()];
    this.running.clear();
    await Promise.all(entries.map((entry) => this.stopProcess(entry)));
  }

  /** Shutdown that cannot wait: SIGTERM to every service group now (Valkey shuts down cleanly on it). The data stays. */
  kill(): void {
    for (const entry of this.running.values()) entry.proc.kill();
    this.running.clear();
  }

  /** After a crash: the service processes the previous runtime recorded and that still run are stopped. */
  recover(): Promise<void> {
    this.recovering ??= this.recoverNow();
    return this.recovering;
  }

  private async recoverNow(): Promise<void> {
    let owners: string[];
    try {
      owners = readdirSync(this.root);
    } catch {
      return;
    }
    for (const owner of owners) {
      let ids: string[];
      try {
        ids = readdirSync(join(this.root, owner));
      } catch {
        continue;
      }
      for (const id of ids) {
        // A store this runtime already runs is its own, whatever the record says.
        const dir = join(this.root, owner, id);
        if ([...this.running.values()].some((entry) => entry.dir === dir)) continue;
        const file = join(dir, 'process.json');
        const text = readText(file);
        if (text === null) continue;
        try {
          const { pid, startedAt } = JSON.parse(text) as { pid: number; startedAt: string };
          const began = processStartTime(pid);
          if (began && Math.abs(began.getTime() - Date.parse(startedAt)) <= START_TOLERANCE_MS && groupAlive(pid)) await stopGroup(pid, STOP_GRACE_MS);
        } catch {
          // A broken record names nothing to stop.
        }
        await rm(file, { force: true });
      }
    }
  }

  private async start(key: string, dir: string, need: ServiceRequirement, bin: string, log: (line: string) => void): Promise<Running> {
    await this.stopping.get(key);
    const type = SERVICE_TYPES[need.type];
    const binary = join(bin, type.binary);
    if (!existsSync(binary)) throw new LaunchError(m.srv_launch_managed_missing({ id: need.id, binary: type.binary }), 'environment');
    const data = join(dir, 'data');
    mkdirSync(data, { recursive: true, mode: 0o700 });
    // The password stays with the store: the app's cached configuration keeps working after a restart.
    const passwordFile = join(dir, 'password');
    let password = readText(passwordFile);
    if (!password || !/^[0-9a-f]{32,}$/.test(password)) {
      password = randomBytes(24).toString('hex');
      await writeFile(passwordFile, `${password}\n`, { mode: 0o600 });
    }
    // The port it had, unless something else holds it now: then a new one of its own (AC-14).
    const portFile = join(dir, 'port');
    const kept = Number(readText(portFile));
    let port = Number.isInteger(kept) && kept >= 1024 && kept <= 65535 && await portFree(kept) ? kept : await freePort();
    for (let attempt = 0; ; attempt++) {
      try {
        const entry = await this.run(key, dir, need, type, binary, data, password, port, log);
        await writeFile(portFile, `${port}\n`);
        return entry;
      } catch (error) {
        // Another program took the port between the check and the bind: once more on a new one.
        if (attempt > 0 || await portFree(port)) throw error;
        port = await freePort();
      }
    }
  }

  private async run(key: string, dir: string, need: ServiceRequirement, type: ServiceType, binary: string, data: string, password: string, port: number, log: (line: string) => void): Promise<Running> {
    const config = join(dir, 'valkey.conf');
    await writeFile(config, type.config({ port, password, dir: data }), { mode: 0o600 });
    await chmod(config, 0o600);
    let starting = true;
    const proc = new ServiceProcess({
      id: need.id,
      argv: [binary, config],
      cwd: data,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? data, LANG: process.env.LANG ?? 'C' },
      onLine: (line) => { if (starting) log(line); },
      onExit: () => {
        const current = this.running.get(key);
        if (current?.proc === proc) this.running.delete(key);
        void forgetRecord(dir, proc.pid);
      },
    });
    if (proc.pid !== null) await writeFile(join(dir, 'process.json'), JSON.stringify({ pid: proc.pid, startedAt: proc.startedAt }));
    try {
      const signal = new AbortController().signal;
      await proc.waitReady({ log: type.readyLine, port: true }, { url: null, port, timeoutMs: READY_MS, signal });
      const answer = await respCommands(port, [['AUTH', password], ['PING']]).catch(() => [] as Array<string | null>);
      if (answer[0] !== '+OK' || answer[1] !== '+PONG') throw new LaunchError(m.srv_launch_managed_not_ours({ id: need.id, port: String(port) }), 'environment');
    } catch (error) {
      starting = false;
      await proc.stop();
      throw error instanceof LaunchError ? error : new LaunchError(m.srv_launch_managed_not_ready({ id: need.id, seconds: READY_MS / 1000 }), 'environment');
    }
    starting = false;
    const connection: ServiceConnection = { id: need.id, type: need.type, host: HOST, port, password, env: type.env({ host: HOST, port, password }) };
    const entry: Running = { key, dir, proc, connection, users: 0 };
    this.running.set(key, entry);
    return entry;
  }

  private async letGo(entry: Running): Promise<void> {
    entry.users = Math.max(0, entry.users - 1);
    if (entry.users > 0 || this.running.get(entry.key) !== entry) return;
    this.running.delete(entry.key);
    const stop = this.stopProcess(entry).finally(() => {
      if (this.stopping.get(entry.key) === stop) this.stopping.delete(entry.key);
    });
    this.stopping.set(entry.key, stop);
    await stop;
  }

  private async stopProcess(entry: Running): Promise<void> {
    await entry.proc.stop();
    await forgetRecord(entry.dir, entry.proc.pid);
  }
}
