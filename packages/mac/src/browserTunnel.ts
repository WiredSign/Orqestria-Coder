/**
 * Windows: carries the runtime's browser connections (it lives in WSL) to Chrome on this side. The
 * app connects into the runtime, never the other way round (Windows WSL2 design §6): it keeps spare
 * connections there, opened with the host channel token, and when the runtime starts using one, the
 * app starts Chrome if needed (windowsChrome.ts) and pipes the bytes to its debugging port.
 */
import { request } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

export interface TunnelChrome {
  start(): Promise<{ port: number }>;
  /** The port did not answer: the next start checks Chrome again. */
  forget(): void;
}

export interface BrowserTunnelOptions {
  runtimePort: number;
  token: string;
  chrome: TunnelChrome;
  /** Connections kept waiting in the runtime. */
  spares?: number;
  /** The first wait before a failed connection is tried again; it doubles up to 30 s. */
  retryMs?: number;
}

const MAX_RETRY_MS = 30_000;

function toChrome(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

export function startBrowserTunnel(o: BrowserTunnelOptions): { stop(): void } {
  let stopped = false;
  let delay = o.retryMs ?? 1000;
  const open = new Set<Duplex>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const later = () => {
    if (stopped) return;
    const timer = setTimeout(() => { timers.delete(timer); spare(); }, delay);
    timers.add(timer);
    delay = Math.min(delay * 2, MAX_RETRY_MS);
  };

  /** Carries one connection the runtime started using: Chrome's port is tried twice, the second time after a fresh start. */
  const carry = async (socket: Duplex, first: Buffer) => {
    socket.pause();
    let chrome: Socket | null = null;
    for (let attempt = 0; attempt < 2 && !chrome && !stopped; attempt++) {
      try {
        chrome = await toChrome((await o.chrome.start()).port);
      } catch {
        o.chrome.forget();
      }
    }
    if (!chrome) {
      socket.destroy();
      return;
    }
    const end = () => { chrome!.destroy(); socket.destroy(); };
    chrome.once('close', end).once('error', end);
    socket.once('close', end).once('error', end);
    chrome.write(first);
    socket.pipe(chrome);
    chrome.pipe(socket);
    socket.resume();
  };

  const spare = () => {
    if (stopped) return;
    const req = request({
      host: '127.0.0.1', port: o.runtimePort, path: '/api/host-mcp/browser',
      headers: { Authorization: `Bearer ${o.token}`, Connection: 'Upgrade', Upgrade: 'orqestria-tunnel' }, // i18n-ignore: HTTP headers
    });
    req.on('upgrade', (_res, socket) => {
      delay = o.retryMs ?? 1000;
      let used = false;
      open.add(socket);
      socket.once('close', () => {
        open.delete(socket);
        // The runtime went away or restarted: wait for it, then leave a spare again.
        if (!used) later();
      });
      socket.once('error', () => undefined);
      socket.once('data', (first: Buffer) => {
        used = true;
        spare();
        void carry(socket, first);
      });
    });
    req.on('response', (res) => {
      res.resume();
      later();
    });
    req.on('error', later);
    req.end();
  };

  for (let i = 0; i < (o.spares ?? 2); i++) spare();
  return {
    stop: () => {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      for (const socket of open) socket.destroy();
    },
  };
}
