/**
 * The runtime as the shell's child process (Mac app design, "Decisions"): the bundled runtime on the
 * app's own Node, never inside Electron's Node, so it runs exactly as in the tarball. The child gets
 * ORQESTRIA_SHELL (mac, or linux in the Linux app) and an IPC channel, over which it hands its notices to the shell
 * (packages/server/src/shellNotifier.ts). Its output is kept, so a failed start can say why.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

const KEEP_LINES = 200;

export class RuntimeProcess extends EventEmitter {
  private readonly o: { node: string; entry: string; port: number; env: Record<string, string>; shell?: 'mac' | 'linux'; healthTimeoutMs?: number; healthPath?: string };
  private child: ChildProcess | null = null;
  private readonly lines: string[] = [];

  constructor(o: { node: string; entry: string; port: number; env: Record<string, string>; shell?: 'mac' | 'linux'; healthTimeoutMs?: number; healthPath?: string }) {
    super();
    this.o = o;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** The child's last lines of output. */
  output(): string {
    return this.lines.join('\n');
  }

  async start(): Promise<void> {
    const child = spawn(this.o.node, [this.o.entry, 'start', '--port', String(this.o.port)], {
      env: { ...this.o.env, ORQESTRIA_SHELL: this.o.shell ?? 'mac' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    this.child = child;
    const keep = (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line) continue;
        this.lines.push(line);
        if (this.lines.length > KEEP_LINES) this.lines.shift();
        this.emit('output', line);
      }
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.on('message', (message) => this.emit('notice', message));
    child.on('error', (error) => {
      keep(Buffer.from(error.message));
      // The runtime's Node could not be started (missing, not executable): no 'exit' follows.
      if (child.pid === undefined && exited === undefined) {
        exited = null;
        if (this.child === child) this.child = null;
      }
    });
    let exited: number | null | undefined;
    // The signal says what ended a runtime that did not exit by itself (killed, crashed): the log keeps it.
    child.on('exit', (code, signal) => {
      exited = code;
      if (this.child === child) this.child = null;
      this.emit('exit', code, signal);
    });

    const deadline = Date.now() + (this.o.healthTimeoutMs ?? 30_000);
    const url = `http://127.0.0.1:${this.o.port}${this.o.healthPath ?? '/api/health'}`;
    while (Date.now() < deadline) {
      if (exited !== undefined) throw new Error(`the runtime exited (${exited}):\n${this.output()}`); // i18n-ignore: internal, the dialog shows the log
      const ok = await fetch(url, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    await this.stop();
    throw new Error(`the runtime did not become healthy:\n${this.output()}`); // i18n-ignore: internal, the dialog shows the log
  }

  /** SIGTERM, which runs the runtime's own shutdown; SIGKILL after 10 s. */
  async stop(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => child.kill('SIGKILL'), 10_000);
      child.once('exit', () => {
        clearTimeout(kill);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }
}
