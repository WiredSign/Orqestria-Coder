import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { entryOf } from '../src/environment/catalog.ts';
import { HostSource, hostDirs } from '../src/environment/hostSource.ts';
import { cleanup, scratchDir } from './helpers.ts';

const signal = new AbortController().signal;

/** A fake program: prints `out` for the given first argument, or `fallback`. */
function program(dir: string, name: string, answers: Record<string, string>, fallback = ''): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  const cases = Object.entries(answers).map(([arg, out]) => `  ${JSON.stringify(arg)}) printf '%b\\n' ${JSON.stringify(out)} ;;`).join('\n');
  writeFileSync(file, `#!/bin/sh\ncase "$1" in\n${cases}\n  *) printf '%s\\n' ${JSON.stringify(fallback)} ;;\nesac\n`);
  chmodSync(file, 0o755);
  return file;
}

describe('the tool catalog', () => {
  it('knows the common tools and treats any other name as a program of that name', () => {
    expect(entryOf('node').binaries).toEqual(['node', 'npm', 'npx', 'corepack']);
    expect(entryOf('php').extensions?.args).toEqual(['-m']);
    expect(entryOf('ffmpeg')).toEqual({ binaries: ['ffmpeg'] });
  });
});

describe('HostSource', () => {
  let dir: string;
  let bin: string;
  let system: string;
  let clt: boolean;
  const calls: string[][] = [];
  beforeEach(() => {
    dir = scratchDir();
    bin = join(dir, 'bin');
    system = join(dir, 'usr-bin');
    clt = true;
    calls.length = 0;
    program(bin, 'node', { '--version': 'v24.22.1' });
    program(bin, 'npm', { '--version': '11.19.1' });
    program(bin, 'php', { '-v': 'PHP 8.4.27 (cli) (built: Oct 19 2026)', '-m': '[PHP Modules]\nCore\nctype\npdo_sqlite\n\n[Zend Modules]\n' });
    program(bin, 'ffmpeg', {});
  });
  afterEach(() => cleanup(dir));

  const host = () => new HostSource({ dirs: [bin, system], platform: 'darwin', systemDir: system, commandLineTools: async () => clt,
    run: async (binary, args, timeoutMs) => {
      calls.push([binary, ...args]);
      try {
        return { exitCode: 0, stdout: execFileSync(binary, args, { encoding: 'utf8', timeout: timeoutMs }), stderr: '' };
      } catch {
        return { exitCode: 1, stdout: '', stderr: '' };
      }
    } });

  it('finds a tool whose version fits, with its companions', async () => {
    expect(await host().find({ name: 'node', version: '24' })).toEqual({ name: 'node', source: 'host', version: '24.22.1', binaries: { node: join(bin, 'node'), npm: join(bin, 'npm') } });
    expect(await host().find({ name: 'node', version: '>=25' })).toEqual({ miss: 'version' });
    expect(await host().find({ name: 'python' })).toEqual({ miss: 'not_found' });
  });

  it('checks extensions with a real probe', async () => {
    expect(await host().find({ name: 'php', version: '>=8.3', extensions: ['pdo_sqlite', 'CTYPE'] })).toMatchObject({ source: 'host', version: '8.4.27' });
    expect(await host().find({ name: 'php', extensions: ['redis'] })).toEqual({ miss: 'extension' });
  });

  it('finds an unknown tool by name only when no version is asked', async () => {
    expect(await host().find({ name: 'ffmpeg' })).toEqual({ name: 'ffmpeg', source: 'host', version: null, binaries: { ffmpeg: join(bin, 'ffmpeg') } });
    expect(await host().find({ name: 'ffmpeg', version: '7' })).toEqual({ miss: 'version' });
  });

  it('does not count a macOS stub that only opens an installer', async () => {
    program(system, 'git', { '--version': 'git version 2.39.5' });
    clt = false;
    expect(await host().find({ name: 'git' })).toEqual({ miss: 'not_found' });
    clt = true;
    expect(await host().find({ name: 'git' })).toMatchObject({ source: 'host', version: '2.39.5' });
  });

  it('never installs anything', async () => {
    const source = host();
    expect(await source.offer([{ name: 'python' }])).toBeNull();
    await expect(source.supply([{ name: 'python' }], () => undefined, signal)).rejects.toThrow();
    for (const need of [{ name: 'node', version: '24' }, { name: 'php', extensions: ['redis'] }, { name: 'git' }]) await source.find(need);
    for (const call of calls) expect(call.slice(1).join(' ')).not.toMatch(/install|upgrade|(^|\s)-g(\s|$)|update/);
  });
});

describe('hostDirs', () => {
  it('keeps absolute PATH folders once, in order, and drops relative ones and Orqestria\'s own', () => {
    expect(hostDirs({ PATH: ['/usr/bin', '.', 'bin', '/usr/bin', '/data/environments/owners/x/bin', ''].join(delimiter), HOME: '/h' }, ['/data/environments']))
      .toEqual(['/usr/bin', '/opt/homebrew/bin', '/usr/local/bin', '/h/.local/bin']);
  });
});

describe('the machine source on this machine', () => {
  it('finds node exactly where an independent lookup does', async () => {
    const dirs = hostDirs({ PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' }, []);
    let expected: string | null = null;
    try {
      expected = execFileSync('/bin/sh', ['-c', 'command -v node'], { encoding: 'utf8', env: { PATH: dirs.join(delimiter) } }).trim() || null;
    } catch {
      expected = null;
    }
    const found = await new HostSource({ dirs }).find({ name: 'node' });
    if (!expected) {
      expect(found).toEqual({ miss: 'not_found' });
      return;
    }
    expect(found).toMatchObject({ source: 'host', binaries: { node: expected } });
    expect(`v${(found as { version: string }).version}`).toBe(execFileSync(expected, ['--version'], { encoding: 'utf8' }).trim());
  });
});
