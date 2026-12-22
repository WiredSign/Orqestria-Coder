/**
 * The computer's side of the relay tunnel (ported from Orqestria Legal): an outbound TLS control connection
 * to the relay, and a new data connection for every `open`. After the data connection's first line the raw
 * socket goes to `onSocket`; the phone's TLS runs over it and ends in the gateway.
 *
 * Reconnects with growing delay (1 s → 60 s, with jitter). Logs only states and error codes, never the
 * token or data.
 */
import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import tls from 'node:tls';
import { peerInfo, type PeerInfo } from './pairInfo.ts';

export type TunnelState = 'connecting' | 'connected' | 'retrying' | 'stopped';

export type TunnelOptions = {
  relayHost: string;
  relayPort: number;
  hostname: string;
  token: string;
  beforeReconnect?: () => Promise<void>;
  onSocket: (s: net.Socket, peer?: PeerInfo) => void;
  /** CA for the relay's certificate (default: the system roots). */
  ca?: string | Buffer;
  log?: (msg: string) => void;
  /** Tests only: reconnect delay bounds (ms). */
  backoffMs?: { min: number; max: number };
  /** How long the relay may stay silent before the connection counts as dead (default 75 s). */
  deadAfterMs?: number;
};

export type Tunnel = { stop(): Promise<void>; state(): TunnelState };

const MAX_LINE = 1024;
const MAX_DIALS = 64;

export function startTunnel(o: TunnelOptions): Tunnel {
  const log = o.log ?? (() => {});
  const minMs = o.backoffMs?.min ?? 1000;
  const maxMs = o.backoffMs?.max ?? 60_000;
  const deadAfterMs = o.deadAfterMs ?? 75_000;
  let state: TunnelState = 'connecting';
  let stopped = false;
  let attempt = 0;
  let control: tls.TLSSocket | null = null;
  let retryTimer: NodeJS.Timeout | undefined;
  let deadTimer: NodeJS.Timeout | undefined;
  const dialing = new Set<tls.TLSSocket>();

  const connect = (): tls.TLSSocket => tls.connect({
    host: o.relayHost,
    port: o.relayPort,
    ca: o.ca,
    servername: net.isIP(o.relayHost) ? undefined : o.relayHost,
    minVersion: 'TLSv1.2',
  });

  const first = (type: 'hello' | 'data', id?: string): string =>
    `${JSON.stringify({ type, hostname: o.hostname, token: o.token, ...(id ? { id } : { peerInfo: true }) })}\n`;

  function dial(id: string, peer?: PeerInfo): void {
    if (dialing.size >= MAX_DIALS) { log('data connection skipped: too many in progress'); return; }
    const d = connect();
    dialing.add(d);
    d.setNoDelay(true);
    d.once('secureConnect', () => {
      // From here the socket belongs to the gateway; nothing more is read after the first line.
      dialing.delete(d);
      d.removeAllListeners('error');
      d.on('error', () => d.destroy());
      d.write(first('data', id));
      try {
        o.onSocket(d, peer);
      } catch {
        d.destroy();
      }
    });
    d.once('error', (e: NodeJS.ErrnoException) => {
      dialing.delete(d);
      log(`data connection error: ${e.code ?? 'unknown'}`);
      d.destroy();
    });
  }

  function scheduleRetry(): void {
    if (stopped) return;
    state = 'retrying';
    const base = Math.min(maxMs, minMs * 2 ** Math.min(attempt, 16));
    attempt++;
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    log(`reconnecting in ${delay} ms`);
    retryTimer = setTimeout(() => {
      if (stopped) return;
      if (o.beforeReconnect) void o.beforeReconnect().then(open, scheduleRetry);
      else open();
    }, delay);
  }

  function open(): void {
    if (stopped) return;
    state = 'connecting';
    const s = connect();
    control = s;
    s.setNoDelay(true);
    const decoder = new StringDecoder('utf8');
    let buf = '';
    let ready = false;
    const armDead = () => {
      clearTimeout(deadTimer);
      deadTimer = setTimeout(() => { log('relay went silent'); s.destroy(); }, deadAfterMs);
    };
    s.once('secureConnect', () => {
      s.write(first('hello'));
      armDead();
    });
    s.on('data', (chunk: Buffer) => {
      buf += decoder.write(chunk);
      armDead();
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg: { type?: unknown; id?: unknown; peer?: unknown; error?: unknown } = {};
        try { msg = JSON.parse(line) as typeof msg; } catch { continue; }
        // The relay is on the network: `null` or a number parses too, and a throw here would end the runtime.
        if (!msg || typeof msg !== 'object') continue;
        if (msg.type === 'ready') {
          ready = true;
          attempt = 0;
          state = 'connected';
          log('tunnel up');
        } else if (msg.type === 'ping') {
          s.write('{"type":"pong"}\n');
        } else if (msg.type === 'open' && ready && typeof msg.id === 'string' && /^[0-9a-f]{8,64}$/.test(msg.id)) {
          dial(msg.id, peerInfo(msg.peer));
        } else if (msg.type === 'error') {
          log(`relay refused: ${typeof msg.error === 'string' ? msg.error.slice(0, 40) : '?'}`);
        }
      }
      if (buf.length > MAX_LINE) s.destroy();
    });
    s.once('error', (e: NodeJS.ErrnoException) => log(`control error: ${e.code ?? 'unknown'}`));
    s.once('close', () => {
      clearTimeout(deadTimer);
      if (control === s) control = null;
      if (!stopped) scheduleRetry();
    });
  }

  open();

  return {
    state: () => state,
    async stop() {
      stopped = true;
      state = 'stopped';
      clearTimeout(retryTimer);
      clearTimeout(deadTimer);
      for (const d of dialing) d.destroy();
      dialing.clear();
      const c = control;
      control = null;
      if (c && !c.destroyed) {
        await new Promise<void>((resolve) => {
          c.once('close', () => resolve());
          c.destroy();
        });
      }
    },
  };
}
