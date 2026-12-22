/**
 * The development environment on Linux, for real: Nix installed by this account at the first need
 * (no root, no daemon), pinned tools built through the Nix source, and a tool from /nix/store run
 * inside the agent sandbox. It downloads and writes /nix, so it runs only with
 * ORQESTRIA_REAL_ENVIRONMENT=1 on Linux, in an account with a /nix of its own (the Windows app's
 * distribution after its preparation), and otherwise shows as skipped, not passed:
 *   ORQESTRIA_REAL_ENVIRONMENT=1 npx vitest run test/environmentLinuxReal.test.ts
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isolateAgentCommand, runProcess } from '@orqestria/providers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HostSource, hostDirs } from '../src/environment/hostSource.ts';
import { EnvironmentManager } from '../src/environment/manager.ts';
import { linuxNixBin, NixLinuxProvider } from '../src/environment/nixLinux.ts';
import { NixSource } from '../src/environment/nixSource.ts';
import { EnvironmentService } from '../src/environment/service.ts';
import { EnvironmentStore } from '../src/environment/store.ts';
import { cleanup, scratchDir } from './helpers.ts';

const real = process.env.ORQESTRIA_REAL_ENVIRONMENT === '1' && process.platform === 'linux';
const needs = { tools: [{ name: 'valkey' }, { name: 'hello' }], services: [] };

describe.skipIf(!real)('the development environment on this Linux account, for real', () => {
  let dir: string;
  let provider: NixLinuxProvider;
  let service: EnvironmentService;
  let manager: EnvironmentManager;
  let bin: string;
  const times: Record<string, number> = {};
  beforeAll(() => {
    dir = scratchDir();
    provider = new NixLinuxProvider({ workDir: join(dir, 'work') });
    service = new EnvironmentService(provider);
    manager = new EnvironmentManager({
      sources: [new HostSource({ dirs: hostDirs(process.env, [join(dir, 'environments')]) }), new NixSource({ provider: service, nixBin: linuxNixBin(), store: join(dir, 'builds') })],
      store: new EnvironmentStore(join(dir, 'environments')), provider: service,
    });
  });
  afterAll(() => {
    console.log(`times (ms): ${JSON.stringify(times)}`);
    cleanup(dir);
  });

  it('installs Nix as this account, without root or an approval, and only when asked', async () => {
    const before = await provider.status();
    console.log(`before: ${JSON.stringify(before)}`);
    expect(before).toMatchObject({ provider: 'nix-linux', approval: false });
    expect(['missing', 'ready']).toContain(before.phase);
    if (before.phase === 'missing') {
      const started = Date.now();
      let job = await service.start('install');
      while (job.state === 'running') {
        await new Promise((r) => setTimeout(r, 500));
        job = service.job()!;
      }
      times.install = Date.now() - started;
      for (const line of job.lines.slice(-5)) console.log(`installer: ${line}`);
      expect(job).toMatchObject({ state: 'done', error: null });
    }
    const after = await provider.status();
    console.log(`after: ${JSON.stringify(after)}`);
    expect(after).toMatchObject({ phase: 'ready', version: '2.35.4' });
  }, 900_000);

  it('builds pinned tools from the binary cache, without compiling, and they run', async () => {
    let started = Date.now();
    const planned = await manager.resolve(needs);
    times.resolve = Date.now() - started;
    console.log(`offer: ${JSON.stringify(planned.offer)}`);
    expect(planned.offer).toMatchObject({ source: 'nix', provider: 'ready', covers: expect.arrayContaining(['hello', 'valkey']) });
    expect(planned.offer?.build).not.toBe('compile');
    started = Date.now();
    const prepared = await manager.prepare('task:linux-1', needs, { cwd: join(dir, 'wt1') });
    times.prepare = Date.now() - started;
    bin = prepared.bin;
    expect(prepared.resolution.gap).toEqual([]);
    expect(execFileSync(join(bin, 'hello'), ['--version'], { encoding: 'utf8' })).toContain('GNU Hello');
    expect(execFileSync(join(bin, 'valkey-server'), ['--version'], { encoding: 'utf8' })).toContain('Valkey server');
    expect(realpathSync(join(bin, 'hello'))).toMatch(/^\/nix\/store\/[a-z0-9]{32}-hello-/);
  }, 900_000);

  it('runs a tool from /nix/store inside the agent sandbox, which still hides the runtime home', async () => {
    const runtimeHome = join(dir, 'runtime');
    const cwd = join(runtimeHome, 'agent-work');
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(runtimeHome, 'token'), 'owner-authority');
    const sandboxed = async (binary: string, args: string[]) => {
      const command = await isolateAgentCommand({ binary, args, cwd, runtimeHome, denyReadDirs: [], denyReadFiles: [join(runtimeHome, 'token')] });
      expect(command).toMatchObject({ ok: true, kind: 'linux-bwrap' });
      if (!command.ok) throw new Error(command.reason);
      try {
        const run = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 30_000 });
        console.log(`sandboxed ${binary}: exit ${run.exitCode} ${JSON.stringify(run.stdout.trim())} ${run.stderr.trim()}`);
        return run;
      } finally {
        await command.cleanup?.();
      }
    };
    const hello = await sandboxed(realpathSync(join(bin, 'hello')), ['--greeting=from the sandbox']);
    expect(hello).toMatchObject({ exitCode: 0, timedOut: false });
    expect(hello.stdout.trim()).toBe('from the sandbox');
    const peek = await sandboxed(process.execPath, ['-e', `try { require('node:fs').readFileSync(${JSON.stringify(join(runtimeHome, 'token'))}); process.exit(3) } catch { process.exit(0) }`]);
    expect(peek.exitCode).toBe(0);
  }, 60_000);
});
