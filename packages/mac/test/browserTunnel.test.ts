import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer, type Server as NetServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startBrowserTunnel } from '../src/browserTunnel.ts';

const closers: Array<() => void> = [];
afterEach(() => { for (const close of closers.splice(0)) close(); });

/** A runtime as far as the tunnel sees it: it takes upgrades on /api/host-mcp/browser with the token. */
async function fakeRuntime(token = 'tok') {
  const spares: Duplex[] = [];
  const auth: string[] = [];
  const server: Server = createHttpServer((_q, r) => r.writeHead(404).end());
  server.on('upgrade', (req, socket) => {
    auth.push(String(req.headers.authorization));
    if (req.headers.authorization !== `Bearer ${token}` || req.url !== '/api/host-mcp/browser') {
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: orqestria-tunnel\r\nConnection: Upgrade\r\n\r\n');
    spares.push(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => { for (const s of spares) s.destroy(); server.close(); });
  return { port: (server.address() as AddressInfo).port, spares, auth };
}

/** A "Chrome" debugging port that answers each chunk with "re:" and the chunk. */
async function fakeChrome() {
  const server: NetServer = createServer((socket: Socket) => socket.on('data', (d) => socket.write(`re:${d}`)));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => server.close());
  return (server.address() as AddressInfo).port;
}

const until = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10)); expect(check()).toBe(true); };

describe('the browser tunnel of the Windows app', () => {
  it('keeps spare connections in the runtime with the host token', async () => {
    const runtime = await fakeRuntime();
    const chrome = { start: vi.fn(async () => ({ port: 1 })), forget: vi.fn() };
    const tunnel = startBrowserTunnel({ runtimePort: runtime.port, token: 'tok', chrome, spares: 2 });
    closers.push(() => tunnel.stop());
    await until(() => runtime.spares.length === 2);
    expect(runtime.auth.every((a) => a === 'Bearer tok')).toBe(true);
  });

  it('Chrome starts only when the runtime asks, and bytes pass both ways', async () => {
    const runtime = await fakeRuntime();
    const port = await fakeChrome();
    const chrome = { start: vi.fn(async () => ({ port })), forget: vi.fn() };
    const tunnel = startBrowserTunnel({ runtimePort: runtime.port, token: 'tok', chrome, spares: 1 });
    closers.push(() => tunnel.stop());
    await until(() => runtime.spares.length === 1);
    expect(chrome.start).not.toHaveBeenCalled();
    const spare = runtime.spares[0]!;
    const answer = new Promise<string>((resolve) => spare.once('data', (d: Buffer) => resolve(d.toString())));
    spare.write('hello');
    expect(await answer).toBe('re:hello');
    expect(chrome.start).toHaveBeenCalledTimes(1);
    // A used spare is replaced.
    await until(() => runtime.spares.length === 2);
  });

  it('a closed Chrome is started again on the next request', async () => {
    const runtime = await fakeRuntime();
    const port = await fakeChrome();
    let first = true;
    const chrome = { start: vi.fn(async () => { if (first) { first = false; return { port: 1 }; } return { port }; }), forget: vi.fn() };
    const tunnel = startBrowserTunnel({ runtimePort: runtime.port, token: 'tok', chrome, spares: 1 });
    closers.push(() => tunnel.stop());
    await until(() => runtime.spares.length === 1);
    const spare = runtime.spares[0]!;
    const answer = new Promise<string>((resolve) => spare.once('data', (d: Buffer) => resolve(d.toString())));
    spare.write('again');
    expect(await answer).toBe('re:again');
    expect(chrome.forget).toHaveBeenCalledTimes(1);
  });

  it('a refused token does not hammer the runtime', async () => {
    const runtime = await fakeRuntime('other');
    const chrome = { start: vi.fn(async () => ({ port: 1 })), forget: vi.fn() };
    const tunnel = startBrowserTunnel({ runtimePort: runtime.port, token: 'tok', chrome, spares: 2, retryMs: 50 });
    closers.push(() => tunnel.stop());
    await new Promise((r) => setTimeout(r, 120));
    expect(runtime.auth.length).toBeLessThanOrEqual(8);
    tunnel.stop();
    const seen = runtime.auth.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(runtime.auth.length).toBe(seen);
  });
});
