import { createHash } from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { STAGING_FEEDS } from '../../../scripts/releaseStaging.ts';
import { fixture } from './fixtures/releaseStagingFixture.ts';

const repo = resolve(import.meta.dirname, '../../..');
const cli = join(repo, 'scripts/releaseStagingCli.ts');
const caddy = process.env.ORQESTRIA_STAGING_CADDY;
const call = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { cwd: repo, encoding: 'utf8', timeout: 20_000, env: { ...process.env, ORQESTRIA_STAGING_PAUSE: '' } }).trim());
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function input(root: string, version: string) {
  const candidate = fixture(version); const path = join(root, `fixture-${version}.json`);
  writeFileSync(path, JSON.stringify({ feeds: candidate.feeds, packages: Object.fromEntries(Object.entries(candidate.packages).map(([name, bytes]) => [name, Buffer.from(bytes).toString('base64')])) }), { flag: 'wx' });
  return { path, candidate };
}
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit'); process.kill(-child.pid!, 'SIGTERM');
  const killed = setTimeout(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already stopped */ } }, 3000);
  try { await exited; } finally { clearTimeout(killed); }
}
async function checkpoint(child: ChildProcess, phase: string) {
  let text = ''; let errors = '';
  child.stderr?.on('data', chunk => errors += chunk.toString());
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`checkpoint timeout: ${errors}`)), 15_000);
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`early CLI exit ${code}: ${errors}`)); });
    child.stdout?.on('data', chunk => {
      text += chunk.toString();
      for (const line of text.split('\n').filter(Boolean)) {
        try { if (JSON.parse(line).checkpoint === phase) { clearTimeout(timer); resolve(); } } catch { /* wait for complete JSON */ }
      }
    });
  });
}

describe.skipIf(process.platform !== 'darwin' || !caddy)('real Caddy plus fresh-process staging CLI recovery', { timeout: 90_000 }, () => {
  it.each(['before-pointer', 'after-pointer'] as const)('recovers all six HTTP routes after SIGKILL at %s', async phase => {
    expect(createHash('sha256').update(readFileSync(caddy!)).digest('hex')).toBe(process.env.ORQESTRIA_STAGING_CADDY_SHA256);
    const { root } = call('init') as { root: string };
    const baseline = input(root, '0.5.700'); const candidate = input(root, '0.5.701');
    const old = call('stage', root, baseline.path).generation as string;
    expect(call('activate', root, old, '-').result).toBe('activated');
    const reservation = createServer(); await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve));
    const address = reservation.address(); if (!address || typeof address === 'string') throw new Error('No local port');
    await new Promise<void>(resolve => reservation.close(() => resolve()));
    const config = call('config', root, String(address.port)).path as string;
    const env = { ...process.env, XDG_DATA_HOME: join(root, 'caddy-data'), XDG_CONFIG_HOME: join(root, 'caddy-config') };
    const validation = execFileSync(caddy!, ['validate', '--config', config, '--adapter', 'caddyfile'], { cwd: root, env, encoding: 'utf8', timeout: 10_000 });
    writeFileSync(join(root, 'caddy-validation.txt'), validation);
    const log = openSync(join(root, 'caddy-runtime.log'), 'wx');
    const server = spawn(caddy!, ['run', '--config', config, '--adapter', 'caddyfile'], { cwd: root, env, detached: true, stdio: ['ignore', log, log] }); closeSync(log);
    let interrupted: ChildProcess | undefined;
    const base = `http://127.0.0.1:${address.port}`; const observations: unknown[] = [];
    const check = async (label: string, expected: ReturnType<typeof fixture>) => {
      const responses = await Promise.all(STAGING_FEEDS.map(async name => {
        const response = await fetch(`${base}/updates/${name}`, { signal: AbortSignal.timeout(3000) });
        expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store');
        const body = await response.json(); expect(body).toEqual(expected.feeds[name]);
        return { url: `${base}/updates/${name}`, status: response.status, cacheControl: response.headers.get('cache-control'), body };
      })); observations.push({ label, responses });
    };
    try {
      const deadline = Date.now() + 10_000; let ready = false;
      while (Date.now() < deadline) {
        if (server.exitCode !== null || server.signalCode !== null) throw new Error('Caddy exited before readiness');
        try { ready = (await fetch(`${base}/updates/latest.json`, { signal: AbortSignal.timeout(500) })).ok; } catch { /* startup only */ }
        if (ready) break; await delay(50);
      }
      expect(ready).toBe(true); await check('baseline', baseline.candidate);
      const next = call('stage', root, candidate.path).generation as string; await check('staged', baseline.candidate);
      interrupted = spawn(process.execPath, [cli, 'activate', root, next, old], { cwd: repo, env: { ...process.env, ORQESTRIA_STAGING_PAUSE: phase }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      await checkpoint(interrupted, phase);
      const exited = once(interrupted, 'exit'); process.kill(-interrupted.pid!, 'SIGKILL'); await exited;
      expect(interrupted.signalCode).toBe('SIGKILL');
      await check('after-process-loss', phase === 'before-pointer' ? baseline.candidate : candidate.candidate);
      expect(call('status', root).current).toBe(phase === 'before-pointer' ? old : next);
      expect(call('activate', root, next, old).result).toBe(phase === 'before-pointer' ? 'activated' : 'already-current');
      await check('fresh-process-retry', candidate.candidate);
      expect(call('activate', root, old, next).result).toBe('activated'); await check('fresh-process-rollback', baseline.candidate);
      expect((await fetch(`${base}/updates/unlisted.json`)).status).toBe(404);
      writeFileSync(join(root, 'process-http-observations.json'), JSON.stringify({ root, phase, transport: 'Caddy', binary: caddy, config, killedCliPid: interrupted.pid, observations }, null, 2));
    } finally { if (interrupted) await stop(interrupted); await stop(server); }
    writeFileSync(join(root, 'closed.json'), JSON.stringify({ caddyExitCode: server.exitCode, caddySignal: server.signalCode, cliSignal: interrupted?.signalCode }));
  });
});
