import { createHash, createPublicKey, verify, X509Certificate } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AcmeError, needsRenewal, obtainCertificate } from '../../../src/remote/phone/acme.ts';
import { hasOpenssl, makeCert } from './helpers.ts';

const HOST = 'abcdefgh12345678.apps.orqestria.com';
const WILD = `*.${HOST}`;
const ok = hasOpenssl();
type JsonWebKey = Record<string, string>;

describe.skipIf(!ok)('needsRenewal', () => {
  const { cert } = makeCert([HOST]); // 2 days
  const end = new X509Certificate(cert).validToDate.getTime();
  const day = 24 * 3600_000;

  it('is true within 30 days of the end, false before', () => {
    expect(needsRenewal(cert, end - 31 * day)).toBe(false);
    expect(needsRenewal(cert, end - 30 * day)).toBe(true);
    expect(needsRenewal(cert, end - 29 * day)).toBe(true);
    expect(needsRenewal(cert, new Date(end + day))).toBe(true);
  });

  it('is true for an unreadable certificate', () => {
    expect(needsRenewal('not a certificate', 0)).toBe(true);
    expect(needsRenewal('', 0)).toBe(true);
  });
});

type Fake = {
  url: string;
  csr: Buffer | null;
  accountJwk: JsonWebKey | null;
  /** The identifiers of the last order. */
  identifiers: string[];
  /** The TXT value each authorization expects, in authorization order. */
  expectedTxt: () => string[];
  /** Sets what the "DNS" currently holds. */
  dns: string[];
  close(): Promise<void>;
  failAuthz: boolean;
  badNonceOnce: boolean;
};

/** A small fake ACME server: checks the JWS signature, the url and nonce headers and the TXT values. */
async function fakeAcme(issued: string, names: string[]): Promise<Fake> {
  const nonces = new Set<string>();
  let n = 0;
  const f: Fake = {
    url: '', csr: null, accountJwk: null, identifiers: [], expectedTxt: () => [], dns: [], close: async () => {}, failAuthz: false, badNonceOnce: false,
  };
  let base = '';
  const authz: Array<'pending' | 'valid' | 'invalid'> = names.map(() => 'pending');
  const tokens = names.map((_, i) => `tok${i}-` + 'x'.repeat(30));
  const thumb = () => {
    const j = f.accountJwk!;
    return createHash('sha256').update(`{"crv":"${j.crv}","kty":"${j.kty}","x":"${j.x}","y":"${j.y}"}`).digest('base64url');
  };
  f.expectedTxt = () => (f.accountJwk ? tokens.map((t) => createHash('sha256').update(`${t}.${thumb()}`).digest('base64url')) : []);

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const fresh = () => { const v = `n${++n}`; nonces.add(v); return v; };
      const send = (status: number, body: unknown, headers: Record<string, string> = {}, raw = false) => {
        res.writeHead(status, { 'replay-nonce': fresh(), 'content-type': raw ? 'application/pem-certificate-chain' : 'application/json', ...headers });
        res.end(req.method === 'HEAD' ? undefined : raw ? String(body) : JSON.stringify(body));
      };
      const u = req.url ?? '';
      if (u === '/dir') return send(200, { newNonce: `${base}/nonce`, newAccount: `${base}/acct`, newOrder: `${base}/order` });
      if (u === '/nonce') return send(200, {});
      const jws = JSON.parse(Buffer.concat(chunks).toString()) as { protected: string; payload: string; signature: string };
      const prot = JSON.parse(Buffer.from(jws.protected, 'base64url').toString()) as { alg: string; nonce: string; url: string; jwk?: JsonWebKey; kid?: string };
      if (f.badNonceOnce) {
        f.badNonceOnce = false;
        return send(400, { type: 'urn:ietf:params:acme:error:badNonce', detail: 'bad nonce' });
      }
      if (!nonces.delete(prot.nonce)) return send(400, { type: 'urn:ietf:params:acme:error:badNonce', detail: 'unknown nonce' });
      if (prot.url !== `${base}${u}` || prot.alg !== 'ES256') return send(400, { type: 'urn:ietf:params:acme:error:malformed', detail: 'url/alg' });
      const jwk = prot.jwk ?? f.accountJwk;
      if (prot.jwk) f.accountJwk = prot.jwk;
      else if (prot.kid !== `${base}/acct/1`) return send(401, { type: 'urn:ietf:params:acme:error:unauthorized', detail: 'kid' });
      const good = verify('sha256', Buffer.from(`${jws.protected}.${jws.payload}`), { key: createPublicKey({ key: jwk as never, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(jws.signature, 'base64url'));
      if (!good) return send(403, { type: 'urn:ietf:params:acme:error:malformed', detail: 'signature' });
      const payload = jws.payload ? JSON.parse(Buffer.from(jws.payload, 'base64url').toString()) as Record<string, unknown> : null;
      if (u === '/acct') return send(201, { status: 'valid' }, { location: `${base}/acct/1` });
      if (u === '/order') {
        f.identifiers = (payload as { identifiers: Array<{ value: string }> }).identifiers.map((i) => i.value);
        if (f.identifiers[0] !== names[0]) return send(400, { type: 'urn:ietf:params:acme:error:rejectedIdentifier', detail: 'name' });
        return send(201, { status: 'pending', authorizations: names.map((_, i) => `${base}/authz/${i}`), finalize: `${base}/finalize/1` }, { location: `${base}/order/1` });
      }
      const az = /^\/authz\/(\d+)$/.exec(u);
      if (az) {
        const i = Number(az[1]);
        return send(200, { status: authz[i], challenges: [{ type: 'http-01', url: `${base}/x`, token: 'x' }, { type: 'dns-01', url: `${base}/chall/${i}`, token: tokens[i] }] });
      }
      const ch = /^\/chall\/(\d+)$/.exec(u);
      if (ch) {
        const i = Number(ch[1]);
        authz[i] = !f.failAuthz && f.dns.includes(f.expectedTxt()[i]!) ? 'valid' : 'invalid';
        return send(200, { status: 'processing' });
      }
      if (u === '/finalize/1') { f.csr = Buffer.from((payload as { csr: string }).csr, 'base64url'); return send(200, { status: 'valid' }); }
      if (u === '/order/1') return send(200, { status: 'valid', certificate: `${base}/cert/1` });
      if (u === '/cert/1') return send(200, issued, {}, true);
      return send(404, { type: 'x', detail: 'none' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  f.url = `${base}/dir`;
  f.close = () => new Promise<void>((r) => { server.close(() => r()); });
  return f;
}

describe.skipIf(!ok)('obtainCertificate (fake ACME server)', () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => { for (const c of closers.splice(0)) await c(); });

  const setup = async (names = [HOST, WILD]) => {
    const issued = makeCert(names);
    const f = await fakeAcme(issued.cert, names);
    closers.push(f.close);
    const calls: string[][] = [];
    const opts = {
      hostnames: names, directoryUrl: f.url, pollMs: 10,
      setTxt: async (v: string[]) => { calls.push(['set', ...v]); f.dns = [...v]; },
      clearTxt: async () => { calls.push(['clear']); f.dns = []; },
    };
    return { f, issued, calls, opts };
  };

  const csrText = (csr: Buffer) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'acme-test-'));
    try {
      writeFileSync(path.join(dir, 'c.der'), csr);
      execFileSync('openssl', ['req', '-inform', 'DER', '-in', path.join(dir, 'c.der'), '-verify', '-noout'], { stdio: 'ignore' });
      return execFileSync('openssl', ['req', '-inform', 'DER', '-in', path.join(dir, 'c.der'), '-noout', '-text'], { encoding: 'utf8' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('orders both names, sets both TXT values in one call, validates, issues, clears; the CSR carries both SANs', async () => {
    const { f, issued, calls, opts } = await setup();
    const waited: string[][] = [];
    const r = await obtainCertificate({ ...opts, waitForDns: async (v) => { waited.push(v); } });
    expect(f.identifiers).toEqual([HOST, WILD]);
    expect(r.certPem).toBe(issued.cert);
    expect(r.keyPem).toContain('BEGIN PRIVATE KEY');
    expect(r.accountKeyPem).toContain('BEGIN PRIVATE KEY');
    expect(r.notAfter).toBe(new X509Certificate(issued.cert).validToDate.toISOString());
    const expected = f.expectedTxt();
    expect(expected).toHaveLength(2);
    expect(expected[0]).not.toBe(expected[1]);
    expect(calls).toEqual([['set', ...expected], ['clear']]);
    expect(waited).toEqual([expected]);
    // openssl accepts the CSR, and it names both the host and its wildcard (CN = host).
    const text = csrText(f.csr!);
    expect(text).toContain(`DNS:${HOST}`);
    expect(text).toContain(`DNS:${WILD}`);
    expect(text).toMatch(/Subject: CN ?= ?abcdefgh12345678\.apps\.orqestria\.com\n/);
    expect(text).toContain('prime256v1');
  });

  it('a single name still works with one TXT value', async () => {
    const { f, calls, opts } = await setup([HOST]);
    await obtainCertificate(opts);
    expect(calls).toEqual([['set', f.expectedTxt()[0]!], ['clear']]);
    const text = csrText(f.csr!);
    expect(text).toContain(`DNS:${HOST}`);
    expect(text).not.toContain('DNS:*.');
  });

  it('does not ask for validation when the wildcard TXT is missing', async () => {
    const { f, opts } = await setup();
    // Only the first value reaches DNS: the second authorization is invalid.
    await expect(obtainCertificate({ ...opts, setTxt: async (v) => { f.dns = [v[0]!]; } })).rejects.toMatchObject({ message: 'acme:authorization_invalid' });
  });

  it('reuses the given account key', async () => {
    const a = await setup();
    const first = await obtainCertificate(a.opts);
    const b = await setup();
    const second = await obtainCertificate({ ...b.opts, accountKeyPem: first.accountKeyPem });
    expect(second.accountKeyPem).toBe(first.accountKeyPem);
    expect(b.f.accountJwk).toEqual(a.f.accountJwk);
  });

  it('retries after a bad nonce', async () => {
    const { f, opts } = await setup();
    f.badNonceOnce = true;
    await expect(obtainCertificate(opts)).resolves.toBeTruthy();
  });

  it('clears the TXT records and throws when validation fails', async () => {
    const { f, calls, opts } = await setup();
    f.failAuthz = true;
    await expect(obtainCertificate(opts)).rejects.toBeInstanceOf(AcmeError);
    expect(calls.at(-1)).toEqual(['clear']);
  });

  it('clears the TXT records when waiting for DNS fails', async () => {
    const { calls, opts } = await setup();
    await expect(obtainCertificate({ ...opts, waitForDns: async () => { throw new Error('dns'); } })).rejects.toThrow('dns');
    expect(calls.at(-1)).toEqual(['clear']);
  });

  it('never sends a bad or empty name list', async () => {
    const { opts } = await setup();
    await expect(obtainCertificate({ ...opts, hostnames: ['NOT VALID'] })).rejects.toBeInstanceOf(AcmeError);
    await expect(obtainCertificate({ ...opts, hostnames: [HOST, 'a b'] })).rejects.toBeInstanceOf(AcmeError);
    await expect(obtainCertificate({ ...opts, hostnames: [] })).rejects.toBeInstanceOf(AcmeError);
  });

  it('reports an unreachable directory as a network error', async () => {
    const { opts } = await setup();
    await expect(obtainCertificate({ ...opts, directoryUrl: 'http://127.0.0.1:1/dir' })).rejects.toMatchObject({ message: 'acme:network' });
  });
});
