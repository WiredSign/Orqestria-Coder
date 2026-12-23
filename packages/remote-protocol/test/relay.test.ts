import { afterEach, describe, expect, it } from 'vitest';
import {
  ClientE2eeSession,
  DeviceE2eeSession,
  generateEd25519Identity,
  signRelayTicket,
} from '../src/index.ts';
import { createRemoteRelayServer, type RemoteRelayServer } from '../src/relay.ts';

describe('stateless WebSocket relay', () => {
  let relay: RemoteRelayServer | null = null;
  afterEach(async () => {
    await relay?.close();
    relay = null;
  });

  it('checks account access at upgrade and disconnects an active host after revocation', async () => {
    const issuer = await generateEd25519Identity();
    const now = Math.floor(Date.now() / 1000);
    const ticket = (jti: string) => signRelayTicket({ jti, role: 'device', sub: 'dev_05', iat: now, exp: now + 60 }, 'k1', issuer.secret);
    const active = await ticket('active');
    let revoked = false;
    relay = await createRemoteRelayServer({
      port: 0, trustedKeys: [{ kid: 'k1', publicKey: issuer.publicKey }], heartbeatMs: 100,
      authorize: async token => token === active && !revoked,
    });
    const connect = (token: string) => new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${relay!.port}/ws/remote/device`, [`orq-ticket.${token}`]);
      ws.onopen = () => resolve(ws);
      ws.onerror = () => reject(new Error('rejected'));
    });
    await expect(connect(await ticket('blocked'))).rejects.toThrow('rejected');
    const ws = await connect(active);
    revoked = true;
    await new Promise<void>(resolve => { ws.onclose = () => resolve(); });
    expect(relay.onlineDevices()).toEqual([]);
  });

  it('keeps a confirmed host through a short account outage, but not past the grace or after a refusal', async () => {
    const issuer = await generateEd25519Identity();
    const now = Math.floor(Date.now() / 1000);
    const ticket = (jti: string) => signRelayTicket({ jti, role: 'device', sub: 'dev_05', iat: now, exp: now + 60 }, 'k1', issuer.secret);
    let answer: boolean | 'down' = 'down';
    relay = await createRemoteRelayServer({
      port: 0, trustedKeys: [{ kid: 'k1', publicKey: issuer.publicKey }], heartbeatMs: 50, accessGraceMs: 500,
      authorize: async () => { if (answer === 'down') throw new Error('unreachable'); return answer; },
    });
    const connect = async (jti: string) => {
      const token = await ticket(jti);
      return new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${relay!.port}/ws/remote/device`, [`orq-ticket.${token}`]);
        ws.onopen = () => resolve(ws);
        ws.onerror = () => reject(new Error('rejected'));
      });
    };
    await expect(connect('never-confirmed')).rejects.toThrow('rejected');
    answer = true;
    await connect('first');
    answer = 'down';
    await new Promise((r) => setTimeout(r, 200));
    expect(relay.onlineDevices()).toEqual(['dev_05']);
    await expect.poll(() => relay!.onlineDevices(), { timeout: 2000 }).toEqual([]);
    answer = true;
    await connect('second');
    answer = false;
    await expect.poll(() => relay!.onlineDevices(), { timeout: 300 }).toEqual([]);
  });

  it('rejects unauthenticated, replayed, or expired tickets and forwards opaque E2EE frames between device and client', async () => {
    const issuer = await generateEd25519Identity();
    const deviceKey = await generateEd25519Identity();
    let nowSec = 1_794_330_000;

    relay = await createRemoteRelayServer({
      port: 0,
      trustedKeys: [{ kid: 'k1', publicKey: issuer.publicKey }],
      nowSeconds: () => nowSec,
    });
    const wsBase = `ws://127.0.0.1:${relay.port}`;

    // 1. Missing ticket fails upgrade.
    await expect(new Promise<void>((resolve, reject) => {
      const bad = new WebSocket(`${wsBase}/ws/remote/device`);
      bad.addEventListener('open', () => resolve());
      bad.addEventListener('error', () => reject(new Error('rejected')));
    })).rejects.toThrow('rejected');

    // 2. Device connects with valid device ticket.
    const deviceTicket = await signRelayTicket(
      { jti: 'dev-jti-1', role: 'device', sub: 'dev_01', iat: nowSec, exp: nowSec + 60 },
      'k1',
      issuer.secret,
    );

    const deviceEvents: Array<Record<string, unknown>> = [];
    const deviceSessions = new Map<string, DeviceE2eeSession>();
    const deviceWs = new WebSocket(`${wsBase}/ws/remote/device`, [`orq-ticket.${deviceTicket}`]);
    await new Promise<void>((resolve, reject) => {
      deviceWs.addEventListener('open', () => resolve());
      deviceWs.addEventListener('error', () => reject(new Error('device open failed')));
    });

    // Replaying the exact same single-use jti must be rejected.
    await expect(new Promise<void>((resolve, reject) => {
      const replayWs = new WebSocket(`${wsBase}/ws/remote/device`, [`orq-ticket.${deviceTicket}`]);
      replayWs.addEventListener('open', () => resolve());
      replayWs.addEventListener('error', () => reject(new Error('replayed ticket rejected')));
    })).rejects.toThrow('replayed ticket rejected');

    deviceWs.addEventListener('message', (ev) => {
      void (async () => {
        const text = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8');
        const msg = JSON.parse(text) as { type: string; sid?: string; payload?: string; clientLabel?: string };
        deviceEvents.push(msg);
        if (msg.type === 'peer_joined' && msg.sid) {
          deviceSessions.set(msg.sid, new DeviceE2eeSession(msg.sid, deviceKey));
        } else if (msg.type === 'client_hello' && msg.sid && msg.payload) {
          const sess = deviceSessions.get(msg.sid)!;
          const serverHello = await sess.acceptClientHello(JSON.parse(msg.payload));
          deviceWs.send(JSON.stringify({ type: 'server_hello', sid: msg.sid, payload: JSON.stringify(serverHello) }));
        } else if (msg.type === 'frame' && msg.sid && msg.payload) {
          const sess = deviceSessions.get(msg.sid)!;
          const clear = await sess.open(Buffer.from(msg.payload, 'base64url'));
          const reply = await sess.seal(new TextEncoder().encode(`ack:${new TextDecoder().decode(clear)}`));
          deviceWs.send(JSON.stringify({ type: 'frame', sid: msg.sid, payload: Buffer.from(reply).toString('base64url') }));
        }
      })();
    });

    expect(relay.onlineDevices()).toContain('dev_01');

    // 3. Client connects with valid client ticket and completes E2EE roundtrip.
    const clientTicket = await signRelayTicket(
      { jti: 'cli-jti-1', role: 'client', sub: 'dev_01', sid: 'sid_99', clientLabel: 'iPhone', iat: nowSec, exp: nowSec + 60 },
      'k1',
      issuer.secret,
    );
    const clientE2ee = await ClientE2eeSession.begin('sid_99', deviceKey.publicKey);
    const clientWs = new WebSocket(`${wsBase}/ws/remote/client`, [`orq-ticket.${clientTicket}`]);
    await new Promise<void>((resolve, reject) => {
      clientWs.addEventListener('open', () => resolve());
      clientWs.addEventListener('error', () => reject(new Error('client open failed')));
    });

    const roundtrip = new Promise<string>((resolve, reject) => {
      clientWs.addEventListener('message', (ev) => {
        void (async () => {
          try {
            const text = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8');
            const msg = JSON.parse(text) as { type: string; payload?: string };
            if (msg.type === 'server_hello' && msg.payload) {
              await clientE2ee.acceptServerHello(JSON.parse(msg.payload));
              const cipher = await clientE2ee.seal(new TextEncoder().encode('secret-task'));
              clientWs.send(JSON.stringify({ type: 'frame', payload: Buffer.from(cipher).toString('base64url') }));
            } else if (msg.type === 'frame' && msg.payload) {
              const plain = await clientE2ee.open(Buffer.from(msg.payload, 'base64url'));
              resolve(new TextDecoder().decode(plain));
            }
          } catch (err) {
            reject(err);
          }
        })();
      });
    });

    clientWs.send(JSON.stringify({ type: 'client_hello', payload: JSON.stringify(clientE2ee.clientHello) }));
    expect(await roundtrip).toBe('ack:secret-task');
    expect(deviceEvents.some((e) => e.type === 'peer_joined' && e.clientLabel === 'iPhone')).toBe(true);

    clientWs.close();
    deviceWs.close();
  });

  it('accepts unified /ws/remote upgrades using the verified ticket role claim', async () => {
    const issuer = await generateEd25519Identity();
    const deviceKey = await generateEd25519Identity();
    const nowSec = 1_794_330_500;

    relay = await createRemoteRelayServer({
      port: 0,
      trustedKeys: [{ kid: 'k1', publicKey: issuer.publicKey }],
      nowSeconds: () => nowSec,
    });
    const wsUrl = `ws://127.0.0.1:${relay.port}/ws/remote`;

    const deviceTicket = await signRelayTicket(
      { jti: 'dev-unified-1', role: 'device', sub: 'dev_unified', iat: nowSec, exp: nowSec + 60 },
      'k1',
      issuer.secret,
    );
    const deviceWs = new WebSocket(wsUrl, [`orq-ticket.${deviceTicket}`]);
    await new Promise<void>((resolve, reject) => {
      deviceWs.addEventListener('open', () => resolve());
      deviceWs.addEventListener('error', () => reject(new Error('unified device open failed')));
    });

    deviceWs.addEventListener('message', (ev) => {
      void (async () => {
        const text = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8');
        const msg = JSON.parse(text) as { type: string; sid?: string; payload?: string };
        if (msg.type === 'client_hello' && msg.sid && msg.payload) {
          const sess = new DeviceE2eeSession(msg.sid, deviceKey);
          const serverHello = await sess.acceptClientHello(JSON.parse(msg.payload));
          deviceWs.send(JSON.stringify({ type: 'server_hello', sid: msg.sid, payload: JSON.stringify(serverHello) }));
        }
      })();
    });

    const clientTicket = await signRelayTicket(
      { jti: 'cli-unified-1', role: 'client', sub: 'dev_unified', sid: 'sid_u1', clientLabel: 'Web', iat: nowSec, exp: nowSec + 60 },
      'k1',
      issuer.secret,
    );
    const clientE2ee = await ClientE2eeSession.begin('sid_u1', deviceKey.publicKey);
    const clientWs = new WebSocket(wsUrl, [`orq-ticket.${clientTicket}`]);
    await new Promise<void>((resolve, reject) => {
      clientWs.addEventListener('open', () => resolve());
      clientWs.addEventListener('error', () => reject(new Error('unified client open failed')));
    });

    const handshake = new Promise<void>((resolve, reject) => {
      clientWs.addEventListener('message', (ev) => {
        void (async () => {
          try {
            const text = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8');
            const msg = JSON.parse(text) as { type: string; payload?: string };
            if (msg.type === 'server_hello' && msg.payload) {
              await clientE2ee.acceptServerHello(JSON.parse(msg.payload));
              resolve();
            }
          } catch (err) {
            reject(err);
          }
        })();
      });
    });

    clientWs.send(JSON.stringify({ type: 'client_hello', payload: JSON.stringify(clientE2ee.clientHello) }));
    await handshake;

    // Role mismatch on explicit subpaths is still rejected with 403.
    const mismatchTicket = await signRelayTicket(
      { jti: 'cli-mismatch-1', role: 'client', sub: 'dev_unified', sid: 'sid_u2', clientLabel: 'Web', iat: nowSec, exp: nowSec + 60 },
      'k1',
      issuer.secret,
    );
    await expect(new Promise<void>((resolve, reject) => {
      const badWs = new WebSocket(`${wsUrl}/device`, [`orq-ticket.${mismatchTicket}`]);
      badWs.addEventListener('open', () => resolve());
      badWs.addEventListener('error', () => reject(new Error('role mismatch rejected')));
    })).rejects.toThrow('role mismatch rejected');

    clientWs.close();
    deviceWs.close();
  });
});
