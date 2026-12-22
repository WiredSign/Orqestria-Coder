/**
 * Real resolution on this machine: the real machine source, real Nix, real builds. It can download,
 * so it runs only with ORQESTRIA_REAL_ENVIRONMENT=1 and otherwise shows as skipped, not passed:
 *   ORQESTRIA_REAL_ENVIRONMENT=1 npx vitest run test/environmentReal.test.ts
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HostSource, hostDirs } from '../src/environment/hostSource.ts';
import { EnvironmentManager } from '../src/environment/manager.ts';
import { NixDarwinProvider } from '../src/environment/nixDarwin.ts';
import { NixSource } from '../src/environment/nixSource.ts';
import { EnvironmentServices } from '../src/environment/services.ts';
import { EnvironmentService } from '../src/environment/service.ts';
import { EnvironmentStore } from '../src/environment/store.ts';
import { cleanup, scratchDir } from './helpers.ts';

const real = process.env.ORQESTRIA_REAL_ENVIRONMENT === '1' && process.platform === 'darwin' && existsSync('/nix/var/nix/profiles/default/bin/nix-build');
const storeCount = () => readdirSync('/nix/store').length;

describe.skipIf(!real)('the development environment on this Mac, for real', () => {
  let dir: string;
  let manager: EnvironmentManager;
  let builds: string;
  const times: Record<string, number> = {};
  beforeAll(() => {
    dir = scratchDir();
    builds = join(dir, 'builds');
    const provider = new NixDarwinProvider({ workDir: join(dir, 'work') });
    manager = new EnvironmentManager({
      sources: [new HostSource({ dirs: hostDirs(process.env, [join(dir, 'environments')]) }), new NixSource({ provider, nixBin: '/nix/var/nix/profiles/default/bin', store: builds })],
      store: new EnvironmentStore(join(dir, 'environments')), provider: new EnvironmentService(provider),
    });
  });
  afterAll(() => {
    console.log(`times (ms): ${JSON.stringify(times)}`);
    cleanup(dir);
  });

  it('needs nothing: installs nothing', async () => {
    const before = storeCount();
    const { resolution } = await manager.prepare('project:none', { tools: [], services: [] }, { cwd: dir });
    expect(resolution).toMatchObject({ matches: [], gap: [], offer: null });
    expect(storeCount()).toBe(before);
  });

  it('takes node from the machine when it fits, and downloads nothing', async () => {
    const before = storeCount();
    const started = Date.now();
    const resolution = await manager.resolve({ tools: [{ name: 'node', version: execFileSync('node', ['--version'], { encoding: 'utf8' }).trim().slice(1).split('.')[0] }], services: [] });
    times.resolveNode = Date.now() - started;
    expect(resolution.matches).toMatchObject([{ name: 'node', source: 'host' }]);
    expect(resolution.offer).toBeNull();
    expect(storeCount()).toBe(before);
  });

  it('keeps the machine\'s PHP with redis and brings only valkey and hello from Nix', async () => {
    const needs = { tools: [{ name: 'php', version: '>=8.3', extensions: ['redis'] }, { name: 'hello' }], services: [{ id: 'cache', type: 'valkey' as const }] };
    const planned = await manager.resolve(needs);
    expect(planned.matches.map((m) => [m.name, m.source])).toEqual([['php', 'host']]);
    expect(planned.gap.map((n) => n.name).sort()).toEqual(['hello', 'valkey']);
    expect(planned.offer).toMatchObject({ source: 'nix', provider: 'ready', covers: expect.arrayContaining(['hello', 'valkey']) });
    expect(planned.offer?.build).not.toBe('compile');

    let started = Date.now();
    const { bin, resolution } = await manager.prepare('task:real-1', needs, { cwd: join(dir, 'wt1') });
    times.prepareFirst = Date.now() - started;
    expect(resolution.gap).toEqual([]);
    expect(execFileSync(join(bin, 'hello'), ['--version'], { encoding: 'utf8' })).toContain('GNU Hello');
    expect(execFileSync(join(bin, 'valkey-server'), ['--version'], { encoding: 'utf8' })).toContain('Valkey server');
    expect(execFileSync(join(bin, 'php'), ['-m'], { encoding: 'utf8' }).toLowerCase()).toContain('redis');
    expect(realpathSync(join(bin, 'php'))).toBe(realpathSync(execFileSync('/bin/sh', ['-c', 'command -v php'], { encoding: 'utf8' }).trim()));

    const before = storeCount();
    const builtBefore = readdirSync(builds).length;
    started = Date.now();
    const second = await manager.prepare('task:real-2', needs, { cwd: join(dir, 'wt2') });
    times.prepareSecond = Date.now() - started;
    expect(second.resolution.key).toBe(resolution.key);
    expect(storeCount()).toBe(before);
    expect(readdirSync(builds).length).toBe(builtBefore);
  }, 600_000);

  it('runs the real Valkey as each environment\'s own store: AUTH required, the data kept across a restart, main and task apart', async () => {
    const needs = { tools: [], services: [{ id: 'cache', type: 'valkey' as const }] };
    const main = await manager.prepare('project:real', needs, { cwd: join(dir, 'repo') });
    const task = await manager.prepare('task:real-3', needs, { cwd: join(dir, 'wt3') });
    const services = new EnvironmentServices({ root: join(dir, 'services') });
    const cli = (bin: string, port: number, password: string | null, ...args: string[]) =>
      execFileSync(join(bin, 'valkey-cli'), ['-h', '127.0.0.1', '-p', String(port), ...(password ? ['--no-auth-warning', '-a', password] : []), ...args], { encoding: 'utf8' }).trim();
    try {
      let started = Date.now();
      const held = await services.acquire('project:real', needs.services, main.bin);
      times.valkeyStart = Date.now() - started;
      const c = held.connections[0]!;
      expect(cli(main.bin, c.port, null, 'PING')).toMatch(/NOAUTH/);
      expect(cli(main.bin, c.port, c.password, 'SET', 'job', 'processed')).toBe('OK');
      expect(cli(main.bin, c.port, c.password, 'CONFIG', 'GET', 'maxmemory-policy')).toContain('noeviction');
      expect(cli(main.bin, c.port, c.password, 'CONFIG', 'GET', 'appendonly')).toContain('yes');
      const other = await services.acquire('task:real-3', needs.services, task.bin);
      const t = other.connections[0]!;
      expect(cli(task.bin, t.port, t.password, 'GET', 'job')).toBe('');
      await other.release();
      await held.release();
      started = Date.now();
      const again = await services.acquire('project:real', needs.services, main.bin);
      times.valkeyRestart = Date.now() - started;
      const d = again.connections[0]!;
      expect(cli(main.bin, d.port, d.password, 'GET', 'job')).toBe('processed');
      await again.release();
    } finally {
      await services.stopAll();
    }
  }, 600_000);
});
