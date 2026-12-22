/**
 * The licence through the API and the execution gate (licence keys design, "Where it is enforced"):
 * GET and POST /api/licence, and no agent execution without a valid key.
 */
import { generateKeyPairSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { cortexAgent } from '../src/chat.ts';
import type { ExecutionBackend, ExecutionRequest } from '../src/execution/backend.ts';
import { createHttpServer } from '../src/http.ts';
import type { AccountFetch } from '../src/licence/account.ts';
import * as deviceModule from '../src/licence/device.ts';
import { gateBackend } from '../src/licence/gate.ts';
import { licenceUrls } from '../src/licence/service.ts';
import { publicKeyOf, signKey, type TrustedKey } from '../src/licence/key.ts';
import type { Runtime, RuntimeDeps } from '../src/runtime.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

const { privateKey } = generateKeyPairSync('ed25519');
const trusted: TrustedKey[] = [{ kid: 'test-1', publicKey: publicKeyOf(privateKey) }];
const now = Math.floor(Date.now() / 1000);
const validKey = signKey({ sn: '7K2M9QXP', name: 'Kiss Péter', src: 'friend', plan: 'full', iat: now, exp: now + 30 * 86_400 }, 'test-1', privateKey);

let dir: string | undefined;
const runtimes: Runtime[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
  vi.restoreAllMocks();
});

async function serve(licence?: { required: boolean; trusted: TrustedKey[] }, backend?: ExecutionBackend, accountFetch?: AccountFetch, licenceDeviceDescription?: RuntimeDeps['licenceDeviceDescription']) {
  dir = scratchDir();
  const rt = makeRuntime(dir, {}, { ...(licence ? { licence } : {}), ...(backend ? { backend } : {}), ...(accountFetch ? { accountFetch } : {}), ...(licenceDeviceDescription ? { licenceDeviceDescription } : {}) });
  runtimes.push(rt);
  const token = loadOrCreateToken(rt.config.tokenPath);
  const http = createHttpServer(rt, { token });
  servers.push(http);
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() as any };
  };
  return { rt, call };
}

describe('licence API', () => {
  it('says not_required in a source checkout', async () => {
    const { call } = await serve();
    expect((await call('GET', '/api/licence')).body).toMatchObject({ status: 'not_required', required: false });
  });

  it('activates a key pasted with line breaks', async () => {
    const { call } = await serve({ required: true, trusted });
    expect((await call('GET', '/api/licence')).body.status).toBe('missing');
    const wrapped = validKey.replace(/.{70}/g, (chunk) => `${chunk}\r\n`);
    const res = await call('POST', '/api/licence', { key: wrapped });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'valid', serial: 'ORQ-7K2M-9QXP', name: 'Kiss Péter', channel: 'friend' });
    expect((await call('GET', '/api/licence')).body.status).toBe('valid');
  });

  it('refuses garbage with a localized message', async () => {
    const { call } = await serve({ required: true, trusted });
    const en = await call('POST', '/api/licence', { key: 'not a key' });
    expect(en.status).toBe(400);
    expect(en.body.error).toEqual({ code: 'validation_error', message: 'This is not an Orqestria licence key. Check that you pasted all of it.', details: { reason: 'invalid' } });
    const hu = await call('POST', '/api/licence', { key: 'not a key' }, { 'Accept-Language': 'hu' });
    expect(hu.body.error.message).toBe('Ez nem Orqestria-licenckulcs. Nézd meg, hogy az egészet bemásoltad-e.');
    expect((await call('POST', '/api/licence', {})).status).toBe(400);
  });

  it('gates agent executions on the licence', async () => {
    const inner: ExecutionBackend = { name: 'cli', run: vi.fn(async () => ({ ok: true, exitCode: 0, cancelled: false, timedOut: false, quota: [], durationMs: 1, log: '' })) } as unknown as ExecutionBackend;
    let allowed = false;
    const gated = gateBackend(inner, { allowsAgents: () => allowed });
    expect(gated.name).toBe('cli');
    const refused = await gated.run({} as ExecutionRequest);
    expect(refused).toMatchObject({ ok: false, errorClass: 'licence', exitCode: null, cancelled: false, timedOut: false, durationMs: 0 });
    expect(inner.run).not.toHaveBeenCalled();
    allowed = true;
    expect((await gated.run({} as ExecutionRequest)).ok).toBe(true);
    expect(inner.run).toHaveBeenCalledTimes(1);
  });

  it('wraps the runtime backend with the gate', async () => {
    const inner = { name: 'scripted', run: vi.fn(async () => ({ ok: true, exitCode: 0, cancelled: false, timedOut: false, quota: [], durationMs: 1, log: '' })) } as unknown as ExecutionBackend;
    const { rt, call } = await serve({ required: true, trusted }, inner);
    const request: ExecutionRequest = { agent: cortexAgent('codex'), model: null, cwd: dir!, prompt: '', mode: 'read_only', role: 'lead', phase: 'chat', signal: new AbortController().signal };
    expect((await rt.backend.run(request)).errorClass).toBe('licence');
    expect(inner.run).not.toHaveBeenCalled();
    await call('POST', '/api/licence', { key: validKey });
    expect((await rt.backend.run(request)).ok).toBe(true);
    expect(inner.run).toHaveBeenCalledTimes(1);
  });

  it.each(['fixture default', 'explicit override'] as const)('activates through the account server with a synthetic description (%s)', async (source) => {
    const realDescription = vi.spyOn(deviceModule, 'describeDevice').mockImplementation(() => { throw new Error('a runtime fixture must not collect real device descriptions'); });
    vi.spyOn(deviceModule, 'loadDevice').mockReturnValue({ id: 'synthetic-device', name: 'Synthetic identity', hw: 'synthetic-hash' });
    const prev = process.env.ORQESTRIA_ACCOUNT_URL;
    process.env.ORQESTRIA_ACCOUNT_URL = 'https://account.test/api/v1';
    try {
      let sentBody: Record<string, unknown> = {};
      const accountFetch: AccountFetch = async (url, init) => {
        sentBody = JSON.parse(String(init.body));
        const issued = signKey({ sn: 'P3RP3TV4', name: 'Kiss Péter', src: 'friend', plan: 'perpetual', iat: now, sup: now + 365 * 86_400, dev: String(sentBody.deviceId), c4: 'JKMN' } as never, 'test-1', privateKey);
        return { ok: url.endsWith('/licences/activate'), status: 200, json: async () => ({ licence: issued }) };
      };
      const description = source === 'explicit override' ? () => ({ name: 'Injected computer', deviceMetadata: { model: 'TestModel,1', osName: 'TestOS', osVersion: '1.2.3', architecture: 'test-arch', macAddresses: [{ interface: 'en0', address: '02:00:00:00:00:01' }] } }) : undefined;
      const { call } = await serve({ required: true, trusted }, undefined, accountFetch, description);
      const res = await call('POST', '/api/licence', { code: 'orq-abcd-efgh-jkmn', accepted: { terms: 'v1', privacy: 'v1' } });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'valid', plan: 'perpetual', code4: 'JKMN' });
      expect(sentBody).toMatchObject({ code: 'ORQ-ABCD-EFGH-JKMN', accepted: { terms: 'v1', privacy: 'v1' }, deviceName: source === 'explicit override' ? 'Injected computer' : 'Test computer' });
      if (source === 'explicit override') expect(sentBody.deviceMetadata).toEqual({ model: 'TestModel,1', osName: 'TestOS', osVersion: '1.2.3', architecture: 'test-arch', macAddresses: [{ interface: 'en0', address: '02:00:00:00:00:01' }] });
      else expect(sentBody).not.toHaveProperty('deviceMetadata');
      expect(realDescription).not.toHaveBeenCalled();
      expect((await call('POST', '/api/licence', { code: 'nope', accepted: { terms: 'v1', privacy: 'v1' } })).body.error.details).toEqual({ reason: 'invalid' });
    } finally {
      if (prev === undefined) delete process.env.ORQESTRIA_ACCOUNT_URL;
      else process.env.ORQESTRIA_ACCOUNT_URL = prev;
    }
  });

  it('serves the offer, and null without an account server', async () => {
    const { call } = await serve();
    expect((await call('GET', '/api/licence/offer')).body).toBeNull();
  });

  it('honours the account and status overrides only outside a release', () => {
    const env = { ORQESTRIA_ACCOUNT_URL: 'http://127.0.0.1:9/api/v1', ORQESTRIA_LICENCE_STATUS_URL: 'http://127.0.0.1:9/licences/status.json' };
    expect(licenceUrls('git', env, false)).toEqual({ account: 'http://127.0.0.1:9/api/v1', status: 'http://127.0.0.1:9/licences/status.json' });
    expect(licenceUrls('release', env, true)).toEqual({ account: 'https://orqestria.com/api/v1', status: 'https://orqestria.com/licences/status.json' });
    expect(licenceUrls('release', env, false)).toEqual({ account: 'https://orqestria.com/api/v1', status: 'https://orqestria.com/licences/status.json' });
    expect(licenceUrls('git', {}, false)).toEqual({ account: null, status: null });
  });
});
