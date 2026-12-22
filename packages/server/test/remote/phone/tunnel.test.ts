import tls from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { startTunnel, type Tunnel } from '../../../src/remote/phone/tunnel.ts';
import { fakeRelay, hasOpenssl, makeCert, until, type FakeRelay } from './helpers.ts';

const HOST = 'abcdefgh12345678.apps.orqestria.com';
const TOKEN = 'ab'.repeat(32);

describe.skipIf(!hasOpenssl())('relay tunnel (fake relay)', () => {
  const relayCert = makeCert(['localhost'], ['127.0.0.1']);
  const hostCert = makeCert([HOST]);
  const closers: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const c of closers.splice(0).reverse()) await c();
  });

  const startRelay = async (port = 0, token = TOKEN): Promise<FakeRelay> => {
    const relay = await fakeRelay(relayCert, token, port);
    closers.push(() => relay.stop());
    return relay;
  };

  /** A gateway stand-in: the raw socket goes to its own TLS server, like the real gateway. */
  const gateway = (peers?: unknown[]) => {
    const srv = tls.createServer({ key: hostCert.key, cert: hostCert.cert }, (c) => {
      c.on('data', (d) => c.write(d));
      c.on('error', () => {});
    });
    closers.push(() => { srv.close(); });
    return { srv, onSocket: (s: import('node:net').Socket, peer?: unknown) => { peers?.push(peer); srv.emit('connection', s); } };
  };

  const tunnelFor = (port: number, extra: Partial<Parameters<typeof startTunnel>[0]> = {}, peers?: unknown[]): Tunnel => {
    const gw = gateway(peers);
    const t = startTunnel({
      relayHost: '127.0.0.1', relayPort: port, hostname: HOST, token: TOKEN,
      onSocket: gw.onSocket, ca: relayCert.cert, backoffMs: { min: 50, max: 200 }, ...extra,
    });
    closers.push(() => t.stop());
    return t;
  };

  const phoneEcho = async (relay: FakeRelay, text: string, peer?: { ip: string; country?: string; city?: string }): Promise<string> => {
    const data = await relay.open(peer);
    const phone = tls.connect({ socket: data, servername: HOST, ca: hostCert.cert });
    phone.on('error', () => {});
    try {
      await new Promise<void>((resolve, reject) => { phone.once('secureConnect', () => resolve()); phone.once('error', reject); });
      let got = '';
      phone.on('data', (c: Buffer) => { got += c.toString(); });
      phone.write(text);
      await until(() => got.length >= text.length);
      return got;
    } finally {
      phone.destroy();
    }
  };

  it('comes up, says hello with the token, and carries the phone TLS traffic to the gateway', async () => {
    const r = await startRelay();
    const peers: unknown[] = [];
    const t = tunnelFor(r.port, {}, peers);
    await until(() => t.state() === 'connected');
    expect(r.seen[0]).toEqual({ type: 'hello', token: TOKEN });
    expect(await phoneEcho(r, 'hello-phone', { ip: '192.0.2.1', country: 'HU', city: 'Pecs' })).toBe('hello-phone');
    expect(await phoneEcho(r, 'second')).toBe('second');
    expect(r.seen.filter((s) => s.type === 'data')).toHaveLength(2);
    // The relay's idea of the phone's address reaches the gateway, nothing else does.
    expect(peers).toEqual([{ ip: '192.0.2.1', country: 'HU', city: 'Pecs' }, undefined]);
  });

  it('serves several phones at once', async () => {
    const r = await startRelay();
    const t = tunnelFor(r.port);
    await until(() => t.state() === 'connected');
    const res = await Promise.all([1, 2, 3, 4, 5].map((i) => phoneEcho(r, `m${i}`)));
    expect(res).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
  });

  it('reconnects by itself after the relay restarts', async () => {
    const r1 = await startRelay();
    const t = tunnelFor(r1.port);
    await until(() => t.state() === 'connected');
    await r1.stop();
    await until(() => t.state() === 'retrying');
    const r2 = await startRelay(r1.port);
    await until(() => t.state() === 'connected');
    expect(await phoneEcho(r2, 'again')).toBe('again');
  });

  it('asks the account before reconnecting and stays disconnected on refusal', async () => {
    const relay = await startRelay();
    let checks = 0;
    const t = tunnelFor(relay.port, { beforeReconnect: async () => { checks++; throw new Error('denied'); } });
    await until(() => t.state() === 'connected');
    await relay.stop();
    await until(() => t.state() === 'retrying');
    await startRelay(relay.port);
    await until(() => checks >= 2 || t.state() === 'connected');
    expect(t.state()).toBe('retrying');
    expect(checks).toBeGreaterThanOrEqual(2);
  });

  it('a wrong token never becomes connected, and stop ends it', async () => {
    const r = await startRelay();
    const t = tunnelFor(r.port, { token: '0'.repeat(64) });
    await new Promise((x) => setTimeout(x, 500));
    expect(t.state()).not.toBe('connected');
    expect(r.controls()).toBe(0);
    await t.stop();
    expect(t.state()).toBe('stopped');
  });

  it('after stop the control connection is gone from the relay', async () => {
    const r = await startRelay();
    const t = tunnelFor(r.port);
    await until(() => t.state() === 'connected');
    await t.stop();
    expect(t.state()).toBe('stopped');
    await until(() => r.controls() === 0);
  });

  it('logs states and error codes, never the token', async () => {
    const r = await startRelay();
    const log: string[] = [];
    const t = tunnelFor(r.port, { log: (m) => log.push(m) });
    await until(() => t.state() === 'connected');
    await t.stop();
    expect(log).toContain('tunnel up');
    expect(log.join('\n')).not.toContain(TOKEN);
  });
});
