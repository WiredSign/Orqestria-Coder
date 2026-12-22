/**
 * ACME (RFC 8555) DNS-01 certificate client, written on Node's built-in modules only (ported from Orqestria
 * Legal; `acme-client` brings axios and node-forge for a narrow job).
 *
 * The certificate's key pair (ECDSA P-256) is made here and the private key never leaves the machine: the CA
 * gets only the CSR and signed requests. The caller sets the DNS challenge TXT records (`setTxt`) through
 * the account server, which never sees a key. One certificate covers several names (the computer's
 * hostname and its `*.` wildcard for app subdomains); names sharing one challenge record get all their
 * values at once.
 */
import {
  X509Certificate, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign,
  type KeyObject,
} from 'node:crypto';

const REQUEST_TIMEOUT_MS = 30_000;
const RENEW_BEFORE_MS = 30 * 24 * 3600_000;
const MAX_BODY = 256 * 1024;

export class AcmeError extends Error {
  /** The CA's problem type (`urn:ietf:params:acme:error:…`), if any. */
  readonly problem: string | null;
  constructor(message: string, problem: string | null = null) {
    super(message);
    this.name = 'AcmeError';
    this.problem = problem;
  }
}

export type ObtainOptions = {
  /** The names on the certificate, e.g. `<host>` and `*.<host>`. */
  hostnames: string[];
  directoryUrl: string;
  accountKeyPem?: string;
  /** Sets all values of the `_acme-challenge.<host>` TXT record at once. */
  setTxt(values: string[]): Promise<void>;
  clearTxt(): Promise<void>;
  /** Waits until the TXT values show in public DNS (optional). */
  waitForDns?(values: string[]): Promise<void>;
  /** Validation polling interval (default 2 s). */
  pollMs?: number;
  /** Upper bound for validation and issuance (default 5 minutes). */
  timeoutMs?: number;
};

export type Certificate = { certPem: string; keyPem: string; accountKeyPem: string; notAfter: string };

// --- DER helpers for the CSR ---

const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  let len: Buffer;
  if (body.length < 0x80) len = Buffer.from([body.length]);
  else if (body.length < 0x100) len = Buffer.from([0x81, body.length]);
  else len = Buffer.from([0x82, body.length >> 8, body.length & 0xff]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
};
const seq = (...p: Buffer[]) => der(0x30, ...p);
const set = (...p: Buffer[]) => der(0x31, ...p);
const oid = (...bytes: number[]) => der(0x06, Buffer.from(bytes));

/** PKCS#10 CSR: CN (first name) + SAN (every dNSName), ECDSA-SHA256 signed. */
export function buildCsr(hostnames: string[], key: KeyObject): Buffer {
  const names = hostnames.map((h) => Buffer.from(h, 'ascii'));
  const spki = createPublicKey(key).export({ type: 'spki', format: 'der' });
  const subject = seq(set(seq(oid(0x55, 0x04, 0x03), der(0x0c, names[0]!))));
  const san = seq(oid(0x55, 0x1d, 0x11), der(0x04, seq(...names.map((n) => der(0x82, n)))));
  const extReq = seq(oid(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x0e), set(seq(san)));
  const info = seq(der(0x02, Buffer.from([0])), subject, spki, der(0xa0, extReq));
  const sig = sign('sha256', info, { key, dsaEncoding: 'der' });
  const algorithm = seq(oid(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02));
  return seq(info, algorithm, der(0x03, Buffer.concat([Buffer.from([0]), sig])));
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

type Jwk = { crv: string; kty: string; x: string; y: string };

function jwkOf(key: KeyObject): Jwk {
  const j = createPublicKey(key).export({ format: 'jwk' }) as Jwk;
  return { crv: j.crv, kty: j.kty, x: j.x, y: j.y };
}

/** The account key's RFC 7638 thumbprint (for the challenge key authorization). */
function thumbprint(jwk: Jwk): string {
  return createHash('sha256').update(`{"crv":"${jwk.crv}","kty":"${jwk.kty}","x":"${jwk.x}","y":"${jwk.y}"}`).digest('base64url');
}

type Directory = { newNonce: string; newAccount: string; newOrder: string };
type Reply = { status: number; headers: Headers; json: unknown; text: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

class Session {
  private nonce: string | null = null;
  kid: string | null = null;
  readonly jwk: Jwk;
  private readonly dir: Directory;
  private readonly key: KeyObject;
  constructor(dir: Directory, key: KeyObject) {
    this.dir = dir;
    this.key = key;
    this.jwk = jwkOf(key);
  }

  private async raw(url: string, init: RequestInit): Promise<Reply> {
    let res: Response;
    try {
      res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch {
      throw new AcmeError('acme:network');
    }
    const text = (await res.text()).slice(0, MAX_BODY);
    let json: unknown;
    try { json = JSON.parse(text); } catch { /* PEM or empty */ }
    return { status: res.status, headers: res.headers, json, text };
  }

  private async freshNonce(): Promise<string> {
    const r = await this.raw(this.dir.newNonce, { method: 'HEAD' });
    const n = r.headers.get('replay-nonce');
    if (!n) throw new AcmeError('acme:no_nonce');
    return n;
  }

  /** Signed POST; `payload === null` is POST-as-GET. Retries on a bad nonce. */
  async post(url: string, payload: unknown | null, useJwk = false): Promise<Reply> {
    for (let attempt = 0; ; attempt++) {
      const nonce = this.nonce ?? await this.freshNonce();
      this.nonce = null;
      const protectedHeader = { alg: 'ES256', nonce, url, ...(useJwk || !this.kid ? { jwk: this.jwk } : { kid: this.kid }) };
      const p64 = b64u(JSON.stringify(protectedHeader));
      const body64 = payload === null ? '' : b64u(JSON.stringify(payload));
      const signature = sign('sha256', Buffer.from(`${p64}.${body64}`), { key: this.key, dsaEncoding: 'ieee-p1363' });
      const r = await this.raw(url, {
        method: 'POST',
        headers: { 'content-type': 'application/jose+json', accept: 'application/json, application/pem-certificate-chain' },
        body: JSON.stringify({ protected: p64, payload: body64, signature: b64u(signature) }),
      });
      this.nonce = r.headers.get('replay-nonce');
      if (r.status >= 200 && r.status < 300) return r;
      const problem = isObj(r.json) && typeof r.json.type === 'string' ? r.json.type : null;
      if (problem === 'urn:ietf:params:acme:error:badNonce' && attempt < 2) continue;
      const detail = isObj(r.json) && typeof r.json.detail === 'string' ? r.json.detail.slice(0, 300) : '';
      throw new AcmeError(`acme:${r.status}${detail ? ` ${detail}` : ''}`, problem);
    }
  }
}

async function getDirectory(url: string): Promise<Directory> {
  let res: Response;
  try {
    res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch {
    throw new AcmeError('acme:network');
  }
  const j: unknown = await res.json().catch(() => null);
  if (!res.ok || !isObj(j) || typeof j.newNonce !== 'string' || typeof j.newAccount !== 'string' || typeof j.newOrder !== 'string') {
    throw new AcmeError('acme:bad_directory');
  }
  return { newNonce: j.newNonce, newAccount: j.newAccount, newOrder: j.newOrder };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function obtainCertificate(o: ObtainOptions): Promise<Certificate> {
  if (!o.hostnames.length || o.hostnames.some((h) => !/^(\*\.)?[a-z0-9.-]{1,253}$/.test(h))) throw new AcmeError('acme:bad_hostname');
  const pollMs = o.pollMs ?? 2000;
  const deadline = Date.now() + (o.timeoutMs ?? 5 * 60_000);

  const accountKey = o.accountKeyPem
    ? createPrivateKey(o.accountKeyPem)
    : generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  const accountKeyPem = accountKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const certKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;

  const dir = await getDirectory(o.directoryUrl);
  const s = new Session(dir, accountKey);

  const acct = await s.post(dir.newAccount, { termsOfServiceAgreed: true }, true);
  s.kid = acct.headers.get('location');
  if (!s.kid) throw new AcmeError('acme:no_account_url');

  const order = await s.post(dir.newOrder, { identifiers: o.hostnames.map((value) => ({ type: 'dns', value })) });
  const orderUrl = order.headers.get('location');
  const ord = order.json;
  if (!orderUrl || !isObj(ord) || !Array.isArray(ord.authorizations) || typeof ord.finalize !== 'string') {
    throw new AcmeError('acme:bad_order');
  }

  // Every pending authorization's DNS-01 value; `<host>` and `*.<host>` share one record name.
  const pending: Array<{ authzUrl: string; challengeUrl: string; value: string }> = [];
  for (const authzUrl of ord.authorizations) {
    if (typeof authzUrl !== 'string') throw new AcmeError('acme:bad_order');
    const az = (await s.post(authzUrl, null)).json;
    if (!isObj(az) || !Array.isArray(az.challenges)) throw new AcmeError('acme:bad_authorization');
    if (az.status === 'valid') continue;
    const ch = az.challenges.find((c): c is Record<string, unknown> => isObj(c) && c.type === 'dns-01');
    if (!ch || typeof ch.token !== 'string' || typeof ch.url !== 'string') throw new AcmeError('acme:no_dns01');
    const value = createHash('sha256').update(`${ch.token}.${thumbprint(s.jwk)}`).digest('base64url');
    pending.push({ authzUrl, challengeUrl: ch.url, value });
  }

  if (pending.length) {
    const values = [...new Set(pending.map((p) => p.value))];
    let txtSet = false;
    try {
      await o.setTxt(values);
      txtSet = true;
      if (o.waitForDns) await o.waitForDns(values);
      for (const p of pending) await s.post(p.challengeUrl, {});
      for (const p of pending) {
        for (;;) {
          const cur = (await s.post(p.authzUrl, null)).json;
          const st = isObj(cur) ? cur.status : undefined;
          if (st === 'valid') break;
          if (st === 'invalid') throw new AcmeError('acme:authorization_invalid');
          if (Date.now() > deadline) throw new AcmeError('acme:timeout');
          await sleep(pollMs);
        }
      }
    } finally {
      if (txtSet) await o.clearTxt().catch(() => { /* cleanup must not hide the main error */ });
    }
  }

  await s.post(ord.finalize, { csr: b64u(buildCsr(o.hostnames, certKey)) });
  let certUrl: string | null = null;
  for (;;) {
    const cur = (await s.post(orderUrl, null)).json;
    const st = isObj(cur) ? cur.status : undefined;
    if (st === 'valid' && isObj(cur) && typeof cur.certificate === 'string') { certUrl = cur.certificate; break; }
    if (st === 'invalid') throw new AcmeError('acme:order_invalid');
    if (Date.now() > deadline) throw new AcmeError('acme:timeout');
    await sleep(pollMs);
  }
  const pem = (await s.post(certUrl, null)).text;
  if (!pem.includes('BEGIN CERTIFICATE')) throw new AcmeError('acme:bad_certificate');
  const notAfter = new Date(new X509Certificate(pem).validTo).toISOString();
  return { certPem: pem, keyPem: certKey.export({ type: 'pkcs8', format: 'pem' }).toString(), accountKeyPem, notAfter };
}

/** True when the certificate ends within 30 days (or cannot be read): time for a new one. */
export function needsRenewal(certPem: string, now: Date | number = new Date()): boolean {
  try {
    const end = new Date(new X509Certificate(certPem).validTo).getTime();
    if (!Number.isFinite(end)) return true;
    const t = typeof now === 'number' ? now : now.getTime();
    return end - t <= RENEW_BEFORE_MS;
  } catch {
    return true;
  }
}
