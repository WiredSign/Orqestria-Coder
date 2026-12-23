/**
 * Zero-dependency stateless WebSocket Relay (`orqestria-relay`) for `orqestria.com`.
 *
 * - Authenticates upgrades exclusively via short-lived, single-use EdDSA `RelayTicket`s signed by
 *   `orqestria-account` (no database credentials, no plaintext payload access).
 * - Routes E2EE handshake and ciphertext frames between one `device` tunnel and up to 3 `client`
 *   sessions per `subjectId`.
 * - Exposes `GET /internal/presence` on loopback so `orqestria-account` can show live Online badges.
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { ACCESS_GRACE_MS } from './grace.ts';
import { verifyRelayTicket, type RelayTrustedKey } from './ticket.ts';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 256 * 1024;
const MAX_CLIENTS_PER_DEVICE = 3;
const PING_INTERVAL_MS = 25_000;

interface WsPeer {
  sendText(text: string): void;
  sendPing(): void;
  close(code?: number): void;
  onText: (text: string) => void;
  onClose: () => void;
  alive: boolean;
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function wrapSocket(socket: Duplex): WsPeer {
  let buf = Buffer.alloc(0);
  let closed = false;
  let fragOpcode = 0;
  let fragChunks: Buffer[] = [];
  let fragLen = 0;

  const peer: WsPeer = {
    alive: true,
    onText: () => undefined,
    onClose: () => undefined,
    sendText(text: string) {
      if (closed || socket.destroyed) return;
      socket.write(encodeFrame(0x1, Buffer.from(text, 'utf8')));
    },
    sendPing() {
      if (closed || socket.destroyed) return;
      socket.write(encodeFrame(0x9, Buffer.alloc(0)));
    },
    close(code = 1000) {
      if (closed) return;
      closed = true;
      if (!socket.destroyed) {
        const body = Buffer.alloc(2);
        body.writeUInt16BE(code, 0);
        socket.write(encodeFrame(0x8, body), () => socket.destroy());
      }
      peer.onClose();
    },
  };

  socket.on('data', (chunk: Buffer) => {
    if (closed) return;
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0]!;
      const b1 = buf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (!masked) {
        // RFC 6455 §5.1: client-to-server frames MUST be masked.
        peer.close(1002);
        return;
      }
      let offset = 2;
      let length = b1 & 0x7f;
      if (length === 126) {
        if (buf.length < 4) return;
        length = buf.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) {
          peer.close(1009);
          return;
        }
        length = Number(big);
        offset = 10;
      }
      if (length > MAX_FRAME_BYTES) {
        peer.close(1009);
        return;
      }
      if (buf.length < offset + 4 + length) return;
      const mask = buf.subarray(offset, offset + 4);
      const data = Buffer.from(buf.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < data.length; i++) data[i] = data[i]! ^ mask[i & 3]!;
      buf = buf.subarray(offset + 4 + length);

      peer.alive = true;
      if (opcode === 0x8) {
        peer.close(1000);
        return;
      }
      if (opcode === 0x9) {
        if (!closed && !socket.destroyed) socket.write(encodeFrame(0xa, data.subarray(0, 125)));
        continue;
      }
      if (opcode === 0xa) continue;

      if (opcode === 0x1 || opcode === 0x2) {
        fragOpcode = opcode;
        fragChunks = [data];
        fragLen = data.length;
      } else if (opcode === 0x0 && fragOpcode !== 0) {
        fragLen += data.length;
        if (fragLen > MAX_FRAME_BYTES) {
          peer.close(1009);
          return;
        }
        fragChunks.push(data);
      } else {
        peer.close(1003);
        return;
      }

      if (fin && fragOpcode !== 0) {
        const full = fragChunks.length === 1 ? fragChunks[0]! : Buffer.concat(fragChunks);
        const currentOp = fragOpcode;
        fragOpcode = 0;
        fragChunks = [];
        fragLen = 0;
        if (currentOp === 0x1) peer.onText(full.toString('utf8'));
      }
    }
  });

  socket.on('close', () => peer.close());
  socket.on('error', () => peer.close());
  return peer;
}

function extractTicket(req: IncomingMessage): { ticket: string | null; subprotocol: string | null } {
  const protoHeader = req.headers['sec-websocket-protocol'];
  const list = Array.isArray(protoHeader) ? protoHeader.join(',') : (protoHeader ?? '');
  for (const raw of list.split(',')) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('orq-ticket.')) {
      return { ticket: trimmed.slice('orq-ticket.'.length), subprotocol: trimmed };
    }
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    return { ticket: auth.slice(7).trim(), subprotocol: null };
  }
  return { ticket: null, subprotocol: null };
}

export interface RemoteRelayOptions {
  host?: string;
  port: number;
  trustedKeys: readonly RelayTrustedKey[];
  nowSeconds?: () => number;
  heartbeatMs?: number;
  /** Check continued account eligibility independently of the desktop. `false` is a refusal; a throw means the account could not answer. */
  authorize?: (deviceTicket: string) => Promise<boolean>;
  accessGraceMs?: number;
}

export interface RemoteRelayServer {
  readonly port: number;
  onlineDevices(): string[];
  close(): Promise<void>;
}

export async function createRemoteRelayServer(options: RemoteRelayOptions): Promise<RemoteRelayServer> {
  const host = options.host ?? '127.0.0.1';
  const nowSec = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const usedJtis = new Map<string, number>();

  interface DeviceRoom {
    device: WsPeer;
    ticket: string;
    confirmedAt: number;
    clients: Map<string, { peer: WsPeer; label: string }>;
  }
  const rooms = new Map<string, DeviceRoom>();

  const graceMs = options.accessGraceMs ?? ACCESS_GRACE_MS;
  const authorized = async (ticket: string, room?: DeviceRoom): Promise<boolean> => {
    if (!options.authorize) return true;
    try {
      const ok = await options.authorize(ticket);
      if (room) room.confirmedAt = ok ? Date.now() : 0;
      return ok;
    } catch {
      return !!room && Date.now() - room.confirmedAt < graceMs;
    }
  };

  const pruneJtis = (now: number) => {
    for (const [jti, exp] of usedJtis) {
      if (exp < now) usedJtis.delete(jti);
    }
  };

  const server: Server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/internal/presence') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ onlineDevices: Array.from(rooms.keys()) }));
      return;
    }
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });

  server.on('upgrade', (req, socket, head) => {
    void (async () => {
      const reject = (status: number) => {
        if (!socket.destroyed) {
          socket.write(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n\r\n`, () => socket.destroy());
        }
      };

      const pathname = ((req.url ?? '').split('?')[0] ?? '').replace(/\/+$/, '') || '/';
      if (pathname !== '/ws/remote' && pathname !== '/ws/remote/device' && pathname !== '/ws/remote/client') {
        reject(404);
        return;
      }
      const wsKey = req.headers['sec-websocket-key'];
      if (typeof wsKey !== 'string' || !wsKey) {
        reject(400);
        return;
      }

      const { ticket, subprotocol } = extractTicket(req);
      if (!ticket) {
        reject(401);
        return;
      }

      const now = nowSec();
      pruneJtis(now);
      const checked = await verifyRelayTicket(ticket, options.trustedKeys, now);
      if (!checked.ok) {
        reject(401);
        return;
      }
      const { claims } = checked;
      if (
        (pathname === '/ws/remote/device' && claims.role !== 'device') ||
        (pathname === '/ws/remote/client' && claims.role !== 'client')
      ) {
        reject(403);
        return;
      }
      if (usedJtis.has(claims.jti)) {
        reject(401);
        return;
      }
      usedJtis.set(claims.jti, claims.exp + 60);
      const current = rooms.get(claims.sub);
      const proof = claims.role === 'device' ? ticket : current?.ticket;
      if (options.authorize && (!proof || !(await authorized(proof, claims.role === 'client' ? current : undefined)) || nowSec() >= claims.exp
        || (claims.role === 'client' && current !== rooms.get(claims.sub)))) {
        reject(403);
        return;
      }
      if (socket.destroyed) return;

      const accept = createHash('sha1').update(wsKey + WS_GUID).digest('base64');
      const headers = [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        ...(subprotocol ? [`Sec-WebSocket-Protocol: ${subprotocol}`] : []),
        '',
        '',
      ].join('\r\n');
      socket.write(headers);
      if (head.length > 0) socket.unshift(head);

      const peer = wrapSocket(socket);

      if (claims.role === 'device') {
        const existing = rooms.get(claims.sub);
        if (existing) {
          existing.device.close(1001);
        }
        const room: DeviceRoom = { device: peer, ticket, confirmedAt: Date.now(), clients: new Map() };
        rooms.set(claims.sub, room);

        peer.onText = (raw) => {
          let msg: { type?: unknown; sid?: unknown; payload?: unknown; reason?: unknown };
          try {
            msg = JSON.parse(raw) as typeof msg;
          } catch {
            peer.close(1007);
            return;
          }
          if (typeof msg.sid !== 'string') return;
          const target = room.clients.get(msg.sid);
          if (!target) return;
          if ((msg.type === 'server_hello' || msg.type === 'frame') && typeof msg.payload === 'string') {
            target.peer.sendText(JSON.stringify({ type: msg.type, payload: msg.payload }));
          } else if (msg.type === 'disconnect_client') {
            const reason = typeof msg.reason === 'string' && msg.reason ? msg.reason : 'disconnected_by_owner';
            target.peer.sendText(JSON.stringify({ type: 'peer_offline', reason }));
            target.peer.close(1000);
          }
        };

        peer.onClose = () => {
          if (rooms.get(claims.sub) === room) {
            rooms.delete(claims.sub);
            for (const [, client] of room.clients) {
              client.peer.sendText(JSON.stringify({ type: 'peer_offline', reason: 'device_disconnected' }));
              client.peer.close(1001);
            }
            room.clients.clear();
          }
        };
      } else {
        const room = rooms.get(claims.sub);
        if (!room) {
          peer.sendText(JSON.stringify({ type: 'peer_offline', reason: 'device_offline' }));
          peer.close(1001);
          return;
        }
        if (room.clients.size >= MAX_CLIENTS_PER_DEVICE) {
          peer.sendText(JSON.stringify({ type: 'error', reason: 'too_many_sessions' }));
          peer.close(1008);
          return;
        }
        room.clients.set(claims.sid, { peer, label: claims.clientLabel });
        room.device.sendText(JSON.stringify({ type: 'peer_joined', sid: claims.sid, clientLabel: claims.clientLabel }));

        peer.onText = (raw) => {
          let msg: { type?: unknown; payload?: unknown };
          try {
            msg = JSON.parse(raw) as typeof msg;
          } catch {
            peer.close(1007);
            return;
          }
          if ((msg.type === 'client_hello' || msg.type === 'frame') && typeof msg.payload === 'string') {
            // Attach verified `claims.sid` so a client can never impersonate another session.
            room.device.sendText(JSON.stringify({ type: msg.type, sid: claims.sid, payload: msg.payload }));
          }
        };

        peer.onClose = () => {
          if (room.clients.delete(claims.sid)) {
            room.device.sendText(JSON.stringify({ type: 'peer_left', sid: claims.sid }));
          }
        };
      }
    })();
  });

  const heartbeat = setInterval(() => {
    for (const [, room] of rooms) {
      if (!room.device.alive) {
        room.device.close(1001);
        continue;
      }
      void authorized(room.ticket, room).then(ok => { if (!ok) room.device.close(1008); });
      room.device.alive = false;
      room.device.sendPing();
      for (const [, c] of room.clients) {
        if (!c.peer.alive) c.peer.close(1001);
        else {
          c.peer.alive = false;
          c.peer.sendPing();
        }
      }
    }
  }, options.heartbeatMs ?? PING_INTERVAL_MS);
  heartbeat.unref?.();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, host, () => resolve());
  });
  const actualPort = (server.address() as AddressInfo).port;

  return {
    port: actualPort,
    onlineDevices: () => Array.from(rooms.keys()),
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(heartbeat);
        for (const [, room] of rooms) {
          room.device.close(1001);
          for (const [, c] of room.clients) c.peer.close(1001);
        }
        rooms.clear();
        server.close(() => resolve());
      }),
  };
}
