/**
 * The Windows app's way to Chrome for a runtime in WSL. Chrome runs on the Windows side with its
 * debugging endpoint on Windows' 127.0.0.1, which WSL cannot reliably reach, so the app connects
 * into the runtime instead (docs/superpowers/specs/2026-10-27-windows-electron-wsl2-design.hu.md §6):
 * it leaves spare connections here, authenticated with its host channel token. Playwright connects
 * to a local port; each of its connections takes one spare and the bytes pass both ways unchanged,
 * so Chrome's HTTP and WebSocket endpoints work as they are. The local port is never given to an
 * agent's sandbox (execution/backend.ts allows only the runtime's own port).
 */
import { createServer, type Server, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

/** How long a local connection waits for a spare one from the app. */
const WAIT_MS = 10_000;

export class BrowserTunnel {
  private readonly spares: Duplex[] = [];
  private readonly waiting: Array<(spare: Duplex | null) => void> = [];
  private server: Server | null = null;
  private port: Promise<number> | null = null;
  private readonly waitMs: number;

  constructor(o: { waitMs?: number } = {}) {
    this.waitMs = o.waitMs ?? WAIT_MS;
  }

  /** A spare connection from the app. */
  attach(socket: Duplex): void {
    const next = this.waiting.shift();
    if (next) return next(socket);
    this.spares.push(socket);
    const drop = () => {
      const at = this.spares.indexOf(socket);
      if (at >= 0) this.spares.splice(at, 1);
    };
    socket.once('close', drop);
    socket.once('error', drop);
  }

  /** Whether the app is there: it keeps a spare connection while it runs. */
  connected(): boolean {
    return this.spares.length > 0;
  }

  /** The local address Playwright connects to, as Chrome's own debugging address. */
  async endpoint(): Promise<string> {
    this.port ??= new Promise((resolve, reject) => {
      const server = createServer((local) => this.pipe(local));
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
      this.server = server;
    });
    return `http://127.0.0.1:${await this.port}`;
  }

  close(): void {
    this.server?.close();
    for (const spare of this.spares.splice(0)) spare.destroy();
    for (const wait of this.waiting.splice(0)) wait(null);
  }

  private pipe(local: Socket): void {
    const take = (spare: Duplex | null) => {
      if (!spare || local.destroyed) {
        spare?.destroy();
        local.destroy();
        return;
      }
      spare.removeAllListeners('close');
      spare.removeAllListeners('error');
      const end = () => { local.destroy(); spare.destroy(); };
      local.once('close', end).once('error', end);
      spare.once('close', end).once('error', end);
      local.pipe(spare);
      spare.pipe(local);
    };
    const spare = this.spares.shift();
    if (spare) return take(spare);
    const timer = setTimeout(() => {
      const at = this.waiting.indexOf(waiter);
      if (at >= 0) this.waiting.splice(at, 1);
      take(null);
    }, this.waitMs);
    const waiter = (s: Duplex | null) => { clearTimeout(timer); take(s); };
    this.waiting.push(waiter);
  }
}
