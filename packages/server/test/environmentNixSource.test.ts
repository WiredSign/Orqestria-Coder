import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nixExpression, NIX_PIN } from '../src/environment/nixMap.ts';
import { NixSource, type NixSourceDeps } from '../src/environment/nixSource.ts';
import type { EnvironmentProvider, EnvironmentStatus } from '../src/environment/provider.ts';
import type { CommandResult } from '../src/environment/nixDarwin.ts';
import { cleanup, scratchDir } from './helpers.ts';

const signal = new AbortController().signal;

describe('nixExpression', () => {
  it('maps neutral needs to the pinned packages, choosing the highest version that fits', () => {
    const { attrs, unsupported } = nixExpression([
      { name: 'node', version: '24' },
      { name: 'php', version: '>=8.3', extensions: ['redis'] },
      { name: 'composer' },
      { name: 'python', version: '3.12' },
      { name: 'valkey' },
      { name: 'ffmpeg', hints: { nix: 'ffmpeg-full' } },
      { name: 'hello' },
    ]);
    expect(unsupported).toEqual([]);
    expect(attrs).toEqual({
      node: 'pkgs."nodejs_24"',
      php: '(pkgs."php85".withExtensions ({ enabled, all }: enabled ++ builtins.filter (e: !(builtins.elem e enabled)) [ all."redis" ]))',
      composer: 'pkgs."php85Packages".composer',
      python: 'pkgs."python312"',
      valkey: 'pkgs."valkey"',
      ffmpeg: 'pkgs."ffmpeg-full"',
      hello: 'pkgs."hello"',
    });
  });

  it('uses the long-term defaults when no version is asked, and says what no pinned version fits', () => {
    expect(nixExpression([{ name: 'node' }, { name: 'php' }, { name: 'python' }]).attrs).toEqual({ node: 'pkgs."nodejs_24"', php: 'pkgs."php84"', python: 'pkgs."python313"' });
    expect(nixExpression([{ name: 'php', version: '5.6' }, { name: 'node', version: '>=27' }]).unsupported).toEqual(['php', 'node']);
  });

  it('builds one environment from the pinned, checksummed nixpkgs', () => {
    const { expression } = nixExpression([{ name: 'node', version: '24' }]);
    expect(expression).toContain(`url = "${NIX_PIN.url}"`);
    expect(expression).toContain(`sha256 = "${NIX_PIN.sha256}"`);
    expect(expression).toContain('pkgs.buildEnv');
    expect(expression).toContain('pkgs."nodejs_24"');
  });
});

describe('NixSource', () => {
  let dir: string;
  let phase: EnvironmentStatus['phase'];
  let calls: string[][];
  let answers: Record<string, CommandResult>;
  beforeEach(() => {
    dir = scratchDir();
    phase = 'ready';
    calls = [];
    answers = {};
  });
  afterEach(() => cleanup(dir));

  const provider = (): EnvironmentProvider => ({ id: 'nix', status: async () => ({ provider: 'nix', phase, reason: null, version: '2.35.4', approval: true }), install: async () => undefined, repair: async () => undefined });
  const source = (over: Partial<NixSourceDeps> = {}) => new NixSource({
    provider: provider(), nixBin: '/nix/bin', store: join(dir, 'store'),
    run: async (binary, args) => {
      calls.push([binary, ...args]);
      const key = Object.keys(answers).find((k) => [binary, ...args].join(' ').includes(k));
      return key ? answers[key]! : { exitCode: 0, stdout: '{}', stderr: '' };
    },
    ...over,
  });

  it('offers to install itself first when it is not there, and runs no Nix command', async () => {
    phase = 'missing';
    expect(await source().offer([{ name: 'node', version: '24' }])).toEqual({ source: 'nix', covers: ['node'], provider: 'install', downloadBytes: null, build: 'none', unverified: [] });
    phase = 'needs_repair';
    expect((await source().offer([{ name: 'node' }]))?.provider).toBe('repair');
    expect(calls).toEqual([]);
  });

  it('never installs itself for a name it cannot check yet (a typo must not install Nix)', async () => {
    phase = 'missing';
    expect(await source().offer([{ name: 'ffmpg' }])).toMatchObject({ covers: [], unverified: ['ffmpg'], provider: 'install' });
    expect(await source().offer([{ name: 'ffmpg' }, { name: 'node' }])).toMatchObject({ covers: ['node'], provider: 'install', unverified: ['ffmpg'] });
  });

  it('asks the dry run once for the same needs', async () => {
    answers['--dry-run'] = { exitCode: 0, stdout: '', stderr: 'these 1 paths will be fetched (1.0 MiB download, 2.0 MiB unpacked):\n' };
    const nix = source();
    await nix.offer([{ name: 'node' }]);
    await nix.offer([{ name: 'node' }]);
    expect(calls.filter((c) => c.includes('--dry-run'))).toHaveLength(1);
  });

  it('remembers the version of a package it has no probe for, and finds it by that', async () => {
    answers['--eval'] = { exitCode: 0, stdout: JSON.stringify({ ffmpeg: '8.1.3' }), stderr: '' };
    const run: NixSourceDeps['run'] = async (binary, args, timeoutMs, signal) => {
      calls.push([binary, ...args]);
      seenSignal = signal;
      if (binary.endsWith('nix-build') && args[0] === '-o') {
        mkdirSync(join(args[1]!, 'bin'), { recursive: true });
        writeFileSync(join(args[1]!, 'bin', 'ffmpeg'), '#!/bin/sh\n');
        chmodSync(join(args[1]!, 'bin', 'ffmpeg'), 0o755);
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      const key = Object.keys(answers).find((k) => [binary, ...args].join(' ').includes(k));
      return key ? answers[key]! : { exitCode: 0, stdout: '{}', stderr: '' };
    };
    let seenSignal: AbortSignal | undefined;
    const nix = source({ run });
    const stop = new AbortController();
    await nix.supply([{ name: 'ffmpeg', version: '8' }], () => undefined, stop.signal);
    expect(seenSignal).toBe(stop.signal);
    expect(await nix.find({ name: 'ffmpeg', version: '8' })).toMatchObject({ source: 'nix', version: '8.1.3' });
    expect(await nix.find({ name: 'ffmpeg', version: '9' })).toEqual({ miss: 'version' });
  });

  it('offers nothing while it is busy or blocked by a leftover', async () => {
    for (const blocked of ['busy', 'leftover', 'unsupported'] as const) {
      phase = blocked;
      expect(await source().offer([{ name: 'node' }])).toBeNull();
    }
  });

  it('prices the gap with a dry run and tells thin joins from real builds', async () => {
    answers['--dry-run'] = { exitCode: 0, stdout: '', stderr: 'these 3 derivations will be built:\n  /nix/store/aaa-php-with-extensions-8.4.27.drv\n  /nix/store/bbb-orqestria-env.drv\n  /nix/store/ccc-nodejs-24.22.1.drv\nthese 210 paths will be fetched (385.6 MiB download, 1.7 GiB unpacked):\n  /nix/store/x\n' };
    answers['derivation show /nix/store/ccc-nodejs-24.22.1.drv'] = { exitCode: 0, stdout: JSON.stringify({ '/nix/store/ccc-nodejs-24.22.1.drv': { env: { buildCommand: 'mkdir -p $out\nfor i in "${paths[@]}"; do lndir -silent $i $out; done' } } }), stderr: '' };
    expect(await source().offer([{ name: 'php', version: '8.4' }, { name: 'node', version: '24' }])).toEqual({ source: 'nix', covers: ['php', 'node'], provider: 'ready', downloadBytes: Math.round(385.6 * 1024 * 1024), build: 'wrapper' });
    answers['derivation show /nix/store/ccc-nodejs-24.22.1.drv'] = { exitCode: 0, stdout: JSON.stringify({ '/nix/store/ccc-nodejs-24.22.1.drv': { builder: '/nix/store/bash', args: ['-e', 'configure-and-make.sh'], env: {} } }), stderr: '' };
    expect((await source().offer([{ name: 'node', version: '24' }]))?.build).toBe('compile');
  });

  it('leaves out what the pinned packages do not have', async () => {
    answers['--eval'] = { exitCode: 0, stdout: JSON.stringify({ nosuchtool: false }), stderr: '' };
    answers['--dry-run'] = { exitCode: 0, stdout: '', stderr: 'these 1 paths will be fetched (1.0 MiB download, 2.0 MiB unpacked):\n' };
    expect(await source().offer([{ name: 'nosuchtool' }, { name: 'php', version: '5.6' }])).toBeNull();
    expect((await source().offer([{ name: 'nosuchtool' }, { name: 'node' }]))?.covers).toEqual(['node']);
  });

  it('finds only what it already built, and never builds to find', async () => {
    const out = join(dir, 'store', 'abc');
    mkdirSync(join(out, 'bin'), { recursive: true });
    const node = join(out, 'bin', 'node');
    writeFileSync(node, '#!/bin/sh\necho v24.22.1\n');
    chmodSync(node, 0o755);
    writeFileSync(join(dir, 'store', 'abc.json'), JSON.stringify({ tools: ['node'] }));
    const found = await source({ run: async (binary, args) => { calls.push([binary, ...args]); return { exitCode: 0, stdout: 'v24.22.1\n', stderr: '' }; } }).find({ name: 'node', version: '24' });
    expect(found).toMatchObject({ source: 'nix', version: '24.22.1', binaries: { node } });
    expect(await source().find({ name: 'php' })).toEqual({ miss: 'not_found' });
    for (const call of calls) expect(call.join(' ')).not.toMatch(/nix-build/);
  });

  it('will not build while it is not ready', async () => {
    phase = 'missing';
    await expect(source().supply([{ name: 'node' }], () => undefined, signal)).rejects.toThrow();
    expect(calls.filter((c) => c[0]!.endsWith('nix-build'))).toEqual([]);
  });

  it('lets go of the builds no kept environment reaches: their out-links and manifests, never the Nix store', async () => {
    const built = (key: string) => {
      const target = join(dir, 'nixstore', key);
      mkdirSync(join(target, 'bin'), { recursive: true });
      writeFileSync(join(target, 'bin', 'hello'), '#!/bin/sh\n');
      mkdirSync(join(dir, 'store'), { recursive: true });
      symlinkSync(target, join(dir, 'store', key));
      writeFileSync(join(dir, 'store', `${key}.json`), JSON.stringify({ tools: ['hello'] }));
      return target;
    };
    const kept = built('k1');
    const dropped = built('k2');
    expect(await source().collect([])).toEqual([]);
    const gone = await source({ graceMs: 0 }).collect([join(dir, 'store', 'k1', 'bin', 'hello')]);
    expect(gone).toEqual(['k2']);
    expect(existsSync(join(dir, 'store', 'k1'))).toBe(true);
    expect(existsSync(join(dir, 'store', 'k1.json'))).toBe(true);
    expect(existsSync(join(dir, 'store', 'k2'))).toBe(false);
    expect(existsSync(join(dir, 'store', 'k2.json'))).toBe(false);
    expect(existsSync(join(kept, 'bin', 'hello'))).toBe(true);
    expect(existsSync(join(dropped, 'bin', 'hello'))).toBe(true);
  });
});

