/** Shared test helpers for the phone access tests: certificates, keys, a database and a fake relay. */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { openDatabase, type Db } from '../../../src/db.ts';
import { DomainError } from '../../../src/errors.ts';

export function hasOpenssl(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** A short-lived self-signed certificate (2 days by default) with the given names, made with `openssl`. */
export function makeCert(dns: string[], ips: string[] = [], days = 2): { key: string; cert: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'phone-test-'));
  try {
    const san = [...dns.map((d) => `DNS:${d}`), ...ips.map((i) => `IP:${i}`)].join(',');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'),
      '-subj', `/CN=${dns[0] ?? 'test'}`, '-addext', `subjectAltName=${san}`, '-days', String(days),
    ], { stdio: 'ignore' });
    return { key: readFileSync(path.join(dir, 'k.pem'), 'utf8'), cert: readFileSync(path.join(dir, 'c.pem'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** An in-memory database with the real migrations. */
export const openPhoneDb = (): Db => openDatabase(':memory:');

/** A phone's device key: public JWK for the server, private key to sign with. */
export function deviceKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const j = publicKey.export({ format: 'jwk' });
  return { jwk: { kty: j.kty!, crv: j.crv!, x: j.x!, y: j.y! }, privateKey };
}

export const signWith = (k: KeyObject, data: string): string =>
  sign('sha256', Buffer.from(data), { key: k, dsaEncoding: 'ieee-p1363' }).toString('base64url');

/** Asserts that `fn` throws a DomainError with this HTTP status. */
export function expectDomain(fn: () => unknown, status: number): void {
  try { fn(); } catch (e) {
    if (!(e instanceof DomainError)) throw e;
    if (e.status !== status) throw new Error(`expected status ${status}, got ${e.status}`);
    return;
  }
  throw new Error('did not throw');
}

export const until = async (cond: () => boolean, ms = 8000): Promise<void> => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
};

export type FakeRelay = {
  port: number;
  /** Number of ready control connections. */
  controls(): number;
  /** Asks the tunnel for a data connection; resolves with its raw socket (after the first line). */
  open(peer?: { ip: string; country?: string; city?: string }): Promise<tls.TLSSocket>;
  /** Tokens seen in first lines, accepted or not. */
  seen: Array<{ type: string; token: string }>;
  stop(): Promise<void>;
};

/**
 * A minimal relay speaking the tunnel's line protocol: `hello` (token checked) is answered with
 * `ready`, `open` asks for a data connection, and a `data` connection's socket is handed over.
 */
export async function fakeRelay(cert: { key: string; cert: string }, token: string, port = 0): Promise<FakeRelay> {
  const controls = new Set<tls.TLSSocket>();
  const waiting = new Map<string, (s: tls.TLSSocket) => void>();
  const sockets = new Set<tls.TLSSocket>();
  const seen: FakeRelay['seen'] = [];
  let n = 0;
  const server = tls.createServer({ key: cert.key, cert: cert.cert }, (s) => {
    sockets.add(s);
    s.on('close', () => { sockets.delete(s); controls.delete(s); });
    s.on('error', () => {});
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const i = buf.indexOf(10);
      if (i < 0) return;
      s.off('data', onData);
      s.pause();
      const rest = buf.subarray(i + 1);
      let msg: { type?: string; token?: string; id?: string } = {};
      try { msg = JSON.parse(buf.subarray(0, i).toString()) as typeof msg; } catch { /* bad line */ }
      seen.push({ type: String(msg.type), token: String(msg.token) });
      if (msg.token !== token) return void s.destroy();
      if (msg.type === 'hello') {
        controls.add(s);
        s.write('{"type":"ready"}\n');
        s.resume();
        s.on('data', () => {});
      } else if (msg.type === 'data' && msg.id && waiting.has(msg.id)) {
        if (rest.length) s.unshift(rest);
        waiting.get(msg.id)!(s);
        waiting.delete(msg.id);
      } else {
        s.destroy();
      }
    };
    s.on('data', onData);
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  return {
    port: (server.address() as import('node:net').AddressInfo).port,
    controls: () => controls.size,
    seen,
    open(peer) {
      const control = [...controls][0];
      if (!control) return Promise.reject(new Error('no control connection'));
      const id = (++n).toString(16).padStart(8, '0');
      return new Promise((resolve) => {
        waiting.set(id, resolve);
        control.write(`${JSON.stringify({ type: 'open', id, ...(peer ? { peer } : {}) })}\n`);
      });
    },
    async stop() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
