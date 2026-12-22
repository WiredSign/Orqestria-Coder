/**
 * The perpetual licence end to end (perpetual licence design): the runtime's API activates a code
 * against a stand-in account server (scripts/fakeAccount.ts), a board item then runs, a third Mac is
 * refused with the two Macs' names, and a build released after the licence's updates is not covered.
 */
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FAKE_OFFER, PERPETUAL_CODE, startFakeAccount } from '../../../scripts/fakeAccount.ts';
import { loadOrCreateToken } from '../src/auth.ts';
import { ScriptedBackend, type ScriptFn } from '../src/execution/backend.ts';
import { createHttpServer } from '../src/http.ts';
import { LicenceAccount } from '../src/licence/account.ts';
import { displayCode, publicKeyOf } from '../src/licence/key.ts';
import { LicenceService } from '../src/licence/service.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const { privateKey } = generateKeyPairSync('ed25519');
const trusted = [{ kid: 'fake-1', publicKey: publicKeyOf(privateKey) }];
const APPROVE = JSON.stringify({ verdict: 'approved', summary: 'ok', findings: [] });
const accepted = { terms: FAKE_OFFER.terms.version, privacy: FAKE_OFFER.privacy.version };

let dir: string | undefined;
const closers: Array<() => Promise<void>> = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const rt of runtimes.splice(0)) rt.close();
  for (const close of closers.splice(0)) await close();
  if (dir) cleanup(dir);
  dir = undefined;
});

const script: ScriptFn = async (req) => {
  if (req.role === 'reviewer') return { answer: APPROVE };
  if (req.mode === 'workspace_write') {
    writeFileSync(join(req.cwd, `${req.phase}.txt`), 'x\n');
    return { answer: 'LEAD-SELF-SUMMARY: changed files' };
  }
  return { answer: '# doc\n\nContent.' };
};

describe('perpetual licence end to end', () => {
  it('activates a code against the account server, runs a board item, and refuses a third Mac', async () => {
    const fake = await startFakeAccount({ privateKey, kid: 'fake-1' });
    closers.push(fake.close);
    const prev = process.env.ORQESTRIA_ACCOUNT_URL;
    process.env.ORQESTRIA_ACCOUNT_URL = `${fake.url}/api/v1`;
    dir = scratchDir();
    let rt: Runtime;
    try {
      rt = makeRuntime(dir, {}, { backend: new ScriptedBackend({ script }), licence: { required: true, trusted } });
    } finally {
      if (prev === undefined) delete process.env.ORQESTRIA_ACCOUNT_URL;
      else process.env.ORQESTRIA_ACCOUNT_URL = prev;
    }
    runtimes.push(rt);
    rt.orchestrator.recover();
    const token = loadOrCreateToken(rt.config.tokenPath);
    const http = createHttpServer(rt, { token }) as Server;
    closers.push(() => new Promise((resolve) => http.close(() => resolve())));
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: await res.json() as any };
    };

    expect((await call('GET', '/api/licence/offer')).body).toEqual(FAKE_OFFER);
    const activated = await call('POST', '/api/licence', { code: displayCode(PERPETUAL_CODE).toLowerCase(), accepted });
    expect(activated.body).toMatchObject({ status: 'valid', plan: 'perpetual', name: 'Kiss Péter', code4: 'JKMN' });

    const repo = await makeRepo(dir);
    const project = await rt.projects.register({ repoPath: repo }, 'test');
    for (const a of [{ name: 'Leo', role: 'Lead developer', provider: 'claude-code' }, { name: 'Maya', role: 'Code reviewer', provider: 'codex' }] as const) {
      rt.agents.create({ ...a, preferredModel: null, fallbackModels: [] } as never, 'test');
    }
    const item = rt.workItems.create({ projectId: project.id, type: 'subtask', title: 'Add health check' }, 'gabor');
    await rt.orchestrator.start(item.id, 'gabor');
    await rt.orchestrator.waitForIdle();
    expect(rt.orchestrator.latestRun(item.id)!.state).toBe('completed');

    // Two other Macs take the code's two places; a third is refused with their names.
    for (const id of ['mac-2', 'mac-3']) {
      const other = new LicenceAccount({ base: `${fake.url}/api/v1`, device: () => ({ id, name: id === 'mac-2' ? 'iMac' : 'MacBook', hw: null }), appVersion: '0.5.900', offerFile: join(dir, `${id}-offer.json`) });
      if (id === 'mac-2') await other.activate(PERPETUAL_CODE, accepted);
      else await expect(other.activate(PERPETUAL_CODE, accepted)).rejects.toMatchObject({ details: { reason: 'too_many_devices', devices: [expect.objectContaining({ name: expect.any(String) }), expect.objectContaining({ name: 'iMac' })] } });
    }
  });

  it('a build released after the licence updates ended is not covered', async () => {
    const fake = await startFakeAccount({ privateKey, kid: 'fake-1' });
    closers.push(fake.close);
    dir = scratchDir();
    const device = { id: 'mac-1', name: 'Mac', hw: null };
    const account = new LicenceAccount({ base: `${fake.url}/api/v1`, device: () => device, appVersion: '0.5.900', offerFile: join(dir, 'offer.json') });
    const licence = await account.activate(PERPETUAL_CODE, accepted);
    const inTwoYears = new Date(Date.now() + 2 * 365 * 86_400_000).toISOString().slice(0, 10);
    const service = new LicenceService({ secretsDir: join(dir, 'secrets'), required: true, trusted, statusUrl: null, device, buildDate: inTwoYears });
    expect(service.install(licence).status).toBe('not_covered');
    const today = new LicenceService({ secretsDir: join(dir, 'secrets-2'), required: true, trusted, statusUrl: null, device, buildDate: new Date().toISOString().slice(0, 10) });
    expect(today.install(licence).status).toBe('valid');
  });
});
