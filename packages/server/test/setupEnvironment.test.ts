import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { m } from '@orqestria/i18n';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import type { EnvironmentProvider, EnvironmentStatus } from '../src/environment/provider.ts';
import { EnvironmentService } from '../src/environment/service.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let server: Server;
let base: string;
let token: string;
let machine: EnvironmentStatus;
let installs: number;

const provider: { -readonly [K in keyof EnvironmentProvider]: EnvironmentProvider[K] } = {
  id: 'fake',
  status: async () => machine,
  install: async (log) => {
    installs++;
    log('installed');
    machine = { provider: 'fake', phase: 'ready', reason: null, version: '1.0', approval: true };
  },
  repair: async () => undefined,
};

beforeEach(async () => {
  dir = scratchDir();
  machine = { provider: 'fake', phase: 'missing', reason: null, version: null, approval: true };
  installs = 0;
  rt = makeRuntime(dir, {}, { environment: new EnvironmentService(provider) });
  token = loadOrCreateToken(rt.config.tokenPath);
  server = createHttpServer(rt, { token, allowedOrigins: ['http://localhost:5178'] });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rt.close();
  cleanup(dir);
});

const call = async (method: 'GET' | 'POST', path: string) => {
  const response = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
};

describe('the development environment in the setup API', () => {
  it('stays out of the setup state: setup neither reads nor offers it', async () => {
    let reads = 0;
    const counting = provider.status;
    provider.status = async () => { reads++; return counting(); };
    const { body } = await call('GET', '/api/setup');
    provider.status = counting;
    expect(body).not.toHaveProperty('environment');
    expect(reads).toBe(0);
  });

  it('installs when it is missing and shows the job until a fresh status is ready', async () => {
    expect((await call('GET', '/api/setup/environment')).body).toEqual({ status: machine, job: null });
    const started = await call('POST', '/api/setup/environment/install');
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ action: 'install' });
    let state = (await call('GET', '/api/setup/environment')).body;
    for (let i = 0; i < 50 && (state.job as { state: string }).state === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 5));
      state = (await call('GET', '/api/setup/environment')).body;
    }
    expect(state.status).toMatchObject({ phase: 'ready', version: '1.0' });
    expect(state.job).toMatchObject({ action: 'install', state: 'done', lines: ['installed'], error: null });
    expect(installs).toBe(1);
  });

  it('answers 409 when the machine does not need it', async () => {
    machine = { provider: 'fake', phase: 'ready', reason: null, version: '1.0', approval: true };
    const install = await call('POST', '/api/setup/environment/install');
    expect(install.status).toBe(409);
    expect(JSON.stringify(install.body)).toContain(m.srv_setup_environment_not_now());
    expect((await call('POST', '/api/setup/environment/repair')).status).toBe(409);
    expect(installs).toBe(0);
  });
});
