/**
 * A stand-in for the account server (perpetual licence design), for local checks only, never
 * shipped. It speaks the API contract (docs/superpowers/plans/2026-10-25-perpetual-licence-app.md):
 * the offer, activation with a two-Mac limit, moving a licence, refreshing, and the status file.
 *
 * Two codes work: `ORQ-ABCD-EFGH-JKMN` (a perpetual licence with a year of updates) and
 * `ORQ-7R1A-1C0D-E000` (a 14-day trial). Run as a script, it signs with the real `orq-1` issuer key
 * from the Keychain (as scripts/licence.ts does), so an unchanged runtime trusts it:
 *
 *   node scripts/fakeAccount.ts            # http://127.0.0.1:4392
 *   ORQESTRIA_LICENCE=required ORQESTRIA_ACCOUNT_URL=http://127.0.0.1:4392/api/v1 \
 *     ORQESTRIA_LICENCE_STATUS_URL=http://127.0.0.1:4392/licences/status.json npm start
 */
import { execFileSync } from 'node:child_process';
import { createPrivateKey, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { displayCode, normaliseCode, signJws, signKey, type LicenceClaims } from '../packages/server/src/licence/key.ts';

export const PERPETUAL_CODE = 'ABCDEFGHJKMN';
export const TRIAL_CODE = '7R1A1C0DE000';
const DAY = 86_400;

export const FAKE_OFFER = {
  prices: [{ currency: 'HUF', licence: 350000, renewal: 50000, net: true }, { currency: 'EUR', licence: 875, renewal: 125, net: true }],
  buyUrl: 'https://orqestria.com/price',
  renewUrl: 'https://orqestria.com/price',
  terms: { url: 'https://orqestria.com/terms', version: '2026-10-25' },
  privacy: { url: 'https://orqestria.com/privacy', version: '2026-10-25' },
  support: 'support@example.test',
};

interface Activation {
  id: string;
  name: string;
  hw: string | null;
  lastSeen: string;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body ? JSON.parse(body) as Record<string, unknown> : {};
}

export async function startFakeAccount(o: { privateKey: KeyObject; kid: string; port?: number }): Promise<{ url: string; close(): Promise<void> }> {
  const devices = new Map<string, Activation[]>([[PERPETUAL_CODE, []], [TRIAL_CODE, []]]);
  const firstUse = new Map<string, number>();
  const sign = (code: string, device: Activation): string => {
    const now = Math.floor(Date.now() / 1000);
    const start = firstUse.get(code) ?? now;
    firstUse.set(code, start);
    const base = { sn: code === PERPETUAL_CODE ? 'P3RP3TV4' : 'TR1A1000', name: 'Kiss Péter', src: 'friend', iat: now, dev: device.id, ...(device.hw ? { hw: device.hw } : {}), c4: code.slice(8) };
    const claims = (code === PERPETUAL_CODE ? { ...base, plan: 'perpetual', sup: start + 365 * DAY } : { ...base, plan: 'trial', exp: start + 14 * DAY }) as LicenceClaims;
    return signKey(claims, o.kid, o.privateKey);
  };
  const server = createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === 'GET' && req.url === '/api/v1/offer') return send(200, FAKE_OFFER);
      if (req.method === 'GET' && req.url === '/licences/status.json') return send(200, { status: signJws({ iat: Math.floor(Date.now() / 1000), withdrawn: [] }, o.kid, o.privateKey) });
      if (req.method !== 'POST') return send(404, { error: 'invalid' });
      const body = await readJson(req);
      if (req.url === '/api/v1/licences/refresh') return send(200, { unchanged: true });
      const code = normaliseCode(String(body.code ?? ''));
      const list = code ? devices.get(code) : undefined;
      if (!code || !list) return send(404, { error: 'invalid' });
      const accepted = body.accepted as { terms?: string; privacy?: string } | undefined;
      if (accepted?.terms !== FAKE_OFFER.terms.version || accepted?.privacy !== FAKE_OFFER.privacy.version) return send(422, { error: 'terms_outdated' });
      const device: Activation = { id: String(body.deviceId), name: String(body.deviceName), hw: typeof body.hw === 'string' ? body.hw : null, lastSeen: new Date().toISOString() };
      if (req.url === '/api/v1/licences/move') {
        const from = list.findIndex((a) => a.id === body.fromDeviceId);
        if (from >= 0) list.splice(from, 1);
      } else if (req.url !== '/api/v1/licences/activate') {
        return send(404, { error: 'invalid' });
      }
      const same = list.find((a) => a.id === device.id);
      if (same) same.lastSeen = device.lastSeen;
      else if (list.length >= 2) return send(409, { error: 'too_many_devices', devices: list.map(({ id, name, lastSeen }) => ({ id, name, lastSeen })) });
      else list.push(device);
      return send(200, { licence: sign(code, device) });
    } catch {
      return send(400, { error: 'invalid' });
    }
  });
  await new Promise<void>((resolve) => server.listen(o.port ?? 0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const stored = execFileSync('security', ['find-generic-password', '-s', 'orqestria-licence-issuer', '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const [kid, der] = stored.split(':');
  const privateKey = createPrivateKey({ key: Buffer.from(der!, 'base64url'), format: 'der', type: 'pkcs8' });
  const { url } = await startFakeAccount({ privateKey, kid: kid!, port: Number(process.env.PORT ?? 4392) });
  console.log(`Fake account server on ${url}`);
  console.log(`Perpetual code: ${displayCode(PERPETUAL_CODE)}   Trial code: ${displayCode(TRIAL_CODE)}`);
}
