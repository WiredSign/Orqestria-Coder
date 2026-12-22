/**
 * The browser tunnel of the Windows app: the app connects into the runtime (in WSL) and leaves spare
 * connections; each local connection Playwright makes takes one and the bytes pass both ways. Only
 * the app's host channel token opens it, never a run's token or the person's API token.
 */
import { request, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { connect } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { BrowserTunnel } from '../src/browser/tunnel.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

const HOST_TOKEN = 'host-channel-token-for-the-test-0123456789ab';
let dir: string | undefined;
const runtimes: Runtime[] = [];
const servers: Server[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const rt of runtimes.splice(0)) rt.close();
  for (const s of servers.splice(0)) await new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); });
  delete process.env.ORQESTRIA_HOST_MCP_CHANNEL_TOKEN;
  if (dir) cleanup(dir);
  dir = undefined;
});

async function setup() {
  dir = scratchDir();
  process.env.ORQESTRIA_HOST_MCP_CHANNEL_TOKEN = HOST_TOKEN;
  const rt = makeRuntime(dir);
  runtimes.push(rt);
  const apiToken = loadOrCreateToken(rt.config.tokenPath);
  const server = createHttpServer(rt, { token: apiToken, defaultHome: join(dir, 'the-default-home') });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  /** One spare connection as the app opens it; resolves with the status and, on 101, the socket. */
  const upgrade = (token: string | null) => new Promise<{ status: number; socket?: Socket }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/host-mcp/browser', headers: { Connection: 'Upgrade', Upgrade: 'orqestria-tunnel', ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
    req.on('upgrade', (res, socket) => { sockets.push(socket); resolve({ status: res.statusCode ?? 0, socket }); });
    req.on('response', (res) => { res.resume(); resolve({ status: res.statusCode ?? 0 }); });
    req.on('error', reject);
    req.end();
  });
  return { rt, apiToken, upgrade, port };
}

const once = (socket: Socket) => new Promise<string>((resolve) => socket.once('data', (d: Buffer) => resolve(d.toString())));

describe('the browser tunnel', () => {
  it('refuses a missing token and the person\'s API token, and takes the host channel token', async () => {
    const f = await setup();
    expect((await f.upgrade(null)).status).toBe(401);
    expect((await f.upgrade(f.apiToken)).status).toBe(401);
    expect((await f.upgrade(HOST_TOKEN)).status).toBe(101);
    await new Promise((r) => setTimeout(r, 20));
    expect(f.rt.browser.tunnel.connected()).toBe(true);
  });

  it('an upgrade with a malformed target or a reset connection does not end the runtime', async () => {
    const f = await setup();
    const raw = (target: string, reset: boolean) => new Promise<void>((resolve) => {
      const socket = connect(f.port, '127.0.0.1', () => {
        socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: orqestria-tunnel\r\n\r\n`);
        if (reset) setTimeout(() => socket.resetAndDestroy(), 5);
      });
      socket.on('error', () => undefined);
      socket.on('close', () => resolve());
      setTimeout(() => { socket.destroy(); resolve(); }, 300);
    });
    await raw('http://[bad/', false);
    for (let i = 0; i < 5; i++) await raw('/api/host-mcp/browser', true);
    await new Promise((r) => setTimeout(r, 50));
    expect((await f.upgrade(null)).status).toBe(401);
  });

  it('bytes pass both ways unchanged', async () => {
    const f = await setup();
    const host = (await f.upgrade(HOST_TOKEN)).socket!;
    await new Promise((r) => setTimeout(r, 20));
    const endpoint = new URL(await f.rt.browser.tunnel.endpoint());
    expect(endpoint.hostname).toBe('127.0.0.1');
    const local = connect({ host: '127.0.0.1', port: Number(endpoint.port) });
    sockets.push(local);
    const atHost = once(host);
    local.write('GET /json/version HTTP/1.1\r\n\r\n');
    expect(await atHost).toBe('GET /json/version HTTP/1.1\r\n\r\n');
    const atLocal = once(local);
    host.write('HTTP/1.1 200 OK\r\n\r\n{}');
    expect(await atLocal).toBe('HTTP/1.1 200 OK\r\n\r\n{}');
  });

  it('a dropped host connection closes the local one, it does not hang', async () => {
    const f = await setup();
    const host = (await f.upgrade(HOST_TOKEN)).socket!;
    await new Promise((r) => setTimeout(r, 20));
    const local = connect({ host: '127.0.0.1', port: Number(new URL(await f.rt.browser.tunnel.endpoint()).port) });
    sockets.push(local);
    await new Promise((r) => local.once('connect', r));
    local.write('x');
    await once(host);
    const closed = new Promise((r) => local.once('close', r));
    host.destroy();
    await closed;
    expect(f.rt.browser.tunnel.connected()).toBe(false);
  });

  it('without a spare connection a local one closes after the wait', async () => {
    const tunnel = new BrowserTunnel({ waitMs: 30 });
    const local = connect({ host: '127.0.0.1', port: Number(new URL(await tunnel.endpoint()).port) });
    sockets.push(local);
    await new Promise((r) => local.once('close', r));
    tunnel.close();
  });
});
