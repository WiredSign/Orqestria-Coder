import { describe, expect, it } from 'vitest';
import { createHostClient, HostClientError, type AccountCall } from '../../../src/remote/phone/hostClient.ts';

type Call = { method: string; path: string; payload: Record<string, unknown> | undefined };

function fake(reply: (c: Call) => { status: number; json?: unknown }) {
  const calls: Call[] = [];
  const call: AccountCall = async (method, path, payload) => {
    const c = { method, path, payload };
    calls.push(c);
    return { json: null, ...reply(c) };
  };
  return { call, calls };
}

const HOSTNAME = 'abcdefgh12345678.apps.orqestria.com';
const TOKEN = 'ab'.repeat(32);
const TXT = 'A'.repeat(43);
const TXT2 = 'B'.repeat(43);

describe('hostClient', () => {
  it('register: POST, hostname and relay token come back', async () => {
    const { call, calls } = fake(() => ({ status: 200, json: { hostname: HOSTNAME, relay_token: TOKEN } }));
    expect(await createHostClient(call).register()).toEqual({ hostname: HOSTNAME, relayToken: TOKEN });
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/api/v1/remote/host' });
  });

  it('register accepts 201 too', async () => {
    const { call } = fake(() => ({ status: 201, json: { hostname: HOSTNAME, relay_token: TOKEN } }));
    await expect(createHostClient(call).register()).resolves.toMatchObject({ hostname: HOSTNAME });
  });

  it('register: refuses a badly shaped answer', async () => {
    for (const json of [{}, { hostname: 'x.example.com', relay_token: TOKEN }, { hostname: HOSTNAME, relay_token: 'zz' }, null]) {
      const { call } = fake(() => ({ status: 200, json }));
      await expect(createHostClient(call).register()).rejects.toMatchObject({ kind: 'unavailable' });
    }
  });

  it('setAcmeTxt: PUT all values at once, 204', async () => {
    const { call, calls } = fake(() => ({ status: 204 }));
    const c = createHostClient(call);
    await c.setAcmeTxt([TXT]);
    await c.setAcmeTxt([TXT, TXT2]);
    expect(calls[0]).toEqual({ method: 'PUT', path: '/api/v1/remote/host/acme', payload: { values: [TXT] } });
    expect(calls[1]!.payload).toEqual({ values: [TXT, TXT2] });
  });

  it('setAcmeTxt: never sends an empty list, more than two values or a badly shaped value', async () => {
    const { call, calls } = fake(() => ({ status: 204 }));
    const c = createHostClient(call);
    for (const values of [[], [TXT, TXT2, 'C'.repeat(43)], ['short'], [TXT, 'short']]) {
      await expect(c.setAcmeTxt(values)).rejects.toMatchObject({ kind: 'invalid_value' });
    }
    expect(calls).toHaveLength(0);
  });

  it('clearAcmeTxt and release: DELETE, 204', async () => {
    const { call, calls } = fake(() => ({ status: 204 }));
    const c = createHostClient(call);
    await c.clearAcmeTxt();
    await c.release();
    expect(calls.map((x) => `${x.method} ${x.path}`)).toEqual(['DELETE /api/v1/remote/host/acme', 'DELETE /api/v1/remote/host']);
  });

  it('maps the status codes to error kinds without echoing the answer', async () => {
    const cases: Array<[number, string]> = [[401, 'unauthenticated'], [402, 'licence_ineligible'], [403, 'licence_ineligible'],
      [409, 'no_remote_host'], [422, 'invalid_value'], [429, 'rate_limited'], [500, 'unavailable']];
    for (const [status, kind] of cases) {
      const { call } = fake(() => ({ status, json: { error: 'secret-detail' } }));
      const e = await createHostClient(call).clearAcmeTxt().catch((x: unknown) => x);
      expect(e).toBeInstanceOf(HostClientError);
      expect((e as HostClientError).kind).toBe(kind);
      expect((e as Error).message).not.toContain('secret');
    }
  });
});
