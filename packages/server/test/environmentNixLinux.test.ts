import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { shellQuote } from '../src/environment/admin.ts';
import { NIX_RELEASE, type CommandResult, type NixRelease } from '../src/environment/nixDarwin.ts';
import { nixForPlatform } from '../src/environment/nixForPlatform.ts';
import { linuxNixBin, NIX_LINUX_RELEASE, NixLinuxProvider, type NixLinuxDeps } from '../src/environment/nixLinux.ts';
import type { EnvironmentFailure } from '../src/environment/provider.ts';
import { cleanup, scratchDir } from './helpers.ts';

interface Machine {
  version?: string;
  store?: boolean;
  /** /nix exists and this account may write in it. */
  prepared?: boolean;
  busy?: boolean;
}

interface Call { binary: string; args: string[]; timeoutMs: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal }

/** Answers the provider's commands the way a Linux account in the given state would; the installer makes it ready. */
function linux(machine: Machine, calls: Call[], installer: { exit?: number; timedOut?: boolean } = {}): NixLinuxDeps['run'] {
  return async (binary, args, timeoutMs, options = {}): Promise<CommandResult & { timedOut?: boolean }> => {
    calls.push({ binary, args, timeoutMs, ...options });
    if (binary.endsWith('/nix') && args[0] === '--version') return machine.version ? { exitCode: 0, stdout: `nix (Nix) ${machine.version}\n`, stderr: '' } : { exitCode: null, stdout: '', stderr: 'ENOENT' };
    if (binary.endsWith('/nix') && args.includes('info')) return machine.store ? { exitCode: 0, stdout: 'Store URL: local\n', stderr: '' } : { exitCode: 1, stdout: '', stderr: 'cannot open the store' };
    if (binary === 'tar') {
      mkdirSync(join(args[3]!, 'nix-9.9.9-aarch64-linux'), { recursive: true });
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (binary === '/bin/sh') {
      if (installer.timedOut) return { exitCode: null, stdout: '', stderr: '', timedOut: true };
      if ((installer.exit ?? 0) === 0) Object.assign(machine, { version: '9.9.9', store: true });
      return { exitCode: installer.exit ?? 0, stdout: 'performing a single-user installation of Nix...\n', stderr: '' };
    }
    return { exitCode: 1, stdout: '', stderr: '' };
  };
}

describe('NixLinuxProvider.status', () => {
  let dir: string;
  let calls: Call[];
  beforeEach(() => {
    dir = scratchDir();
    calls = [];
  });
  afterEach(() => cleanup(dir));

  const provider = (machine: Machine) => new NixLinuxProvider({
    root: join(dir, 'nix'), nixBin: join(dir, 'home', '.nix-profile', 'bin'), workDir: join(dir, 'work'),
    run: linux(machine, calls), lockHeld: () => machine.busy === true, writable: () => machine.prepared === true,
  });

  it('is ready when the Nix of this account answers from its store, and never asks for an approval', async () => {
    expect(await provider({ version: '2.35.4', store: true, prepared: true }).status()).toEqual({ provider: 'nix-linux', phase: 'ready', reason: null, version: '2.35.4', approval: false });
    expect(calls.map((c) => c.binary)).toEqual([join(dir, 'home', '.nix-profile', 'bin', 'nix'), join(dir, 'home', '.nix-profile', 'bin', 'nix')]);
  });

  it('calls a version older than 2.18 unsupported', async () => {
    expect(await provider({ version: '2.17.9', store: true }).status()).toMatchObject({ phase: 'unsupported', reason: 'too_old', version: '2.17.9' });
  });

  it('repairs an unfinished Nix in a /nix of its own and leaves anyone else\'s alone', async () => {
    expect(await provider({ version: '2.35.4', store: false, prepared: true }).status()).toMatchObject({ phase: 'needs_repair', reason: 'incomplete', version: '2.35.4' });
    expect(await provider({ version: '2.35.4', store: false, prepared: false }).status()).toMatchObject({ phase: 'leftover', reason: 'incomplete', version: '2.35.4' });
    mkdirSync(join(dir, 'nix', 'store', 'abc-nix-2.35.4'), { recursive: true });
    expect(await provider({ prepared: true }).status()).toMatchObject({ phase: 'needs_repair', reason: 'incomplete', version: null });
    expect(await provider({ prepared: false }).status()).toMatchObject({ phase: 'leftover', reason: 'incomplete', version: null });
  });

  it('is busy while an install or repair of its own still runs', async () => {
    expect(await provider({ busy: true, version: '2.35.4', store: false, prepared: true }).status()).toEqual({ provider: 'nix-linux', phase: 'busy', reason: null, version: null, approval: false });
  });

  it('is missing on a clean machine, whether or not /nix is prepared yet', async () => {
    expect(await provider({ prepared: true }).status()).toEqual({ provider: 'nix-linux', phase: 'missing', reason: null, version: null, approval: false });
    expect(await provider({ prepared: false }).status()).toMatchObject({ phase: 'missing' });
  });
});

describe('NixLinuxProvider install and repair', () => {
  const BYTES = 'pretend tarball';
  const SHA = createHash('sha256').update(BYTES).digest('hex');
  const release: NixRelease = { version: '9.9.9', tarballs: { arm64: { system: 'aarch64-linux', sha256: SHA }, x64: { system: 'x86_64-linux', sha256: SHA } } };
  const signal = new AbortController().signal;
  let dir: string;
  let workDir: string;
  beforeEach(() => {
    dir = scratchDir();
    workDir = join(dir, 'data dir "with" it\'s quotes', 'environment');
  });
  afterEach(() => cleanup(dir));

  function account(start: Machine, options: { download?: 'ok' | 'bad'; installer?: { exit?: number; timedOut?: boolean }; arch?: string } = {}) {
    const machine = { prepared: true, ...start };
    const calls: Call[] = [];
    let downloaded = 0;
    const provider = new NixLinuxProvider({
      root: join(dir, 'nix'), nixBin: join(dir, 'home', '.nix-profile', 'bin'), home: join(dir, 'home'), user: 'orqestria',
      workDir, release, arch: options.arch ?? 'arm64', lockHeld: () => false, writable: () => machine.prepared, wait: async () => undefined,
      run: linux(machine, calls, options.installer),
      download: async (url, file) => {
        downloaded++;
        calls.push({ binary: 'download', args: [url], timeoutMs: 0 });
        writeFileSync(file, options.download === 'bad' ? 'something else' : BYTES);
      },
    });
    const installs = () => calls.filter((c) => c.binary === '/bin/sh');
    return { provider, calls, installs, downloaded: () => downloaded };
  }

  it('runs the pinned single-user installer once, as this account, under its lock, then is ready', async () => {
    const lines: string[] = [];
    const { provider, calls, installs } = account({});
    await provider.install((line) => lines.push(line), signal);
    expect(calls.filter((c) => c.binary === 'download').map((c) => c.args[0])).toEqual(['https://releases.nixos.org/nix/nix-9.9.9/nix-9.9.9-aarch64-linux.tar.xz']);
    expect(installs()).toHaveLength(1);
    const [run] = installs();
    const unpack = calls.find((c) => c.binary === 'tar')!.args[3]!;
    const lock = shellQuote(join(workDir, 'install.lock'));
    const installer = shellQuote(join(unpack, 'nix-9.9.9-aarch64-linux', 'install'));
    expect(run!.args).toEqual(['-c', `echo $$ > ${lock}; trap ${shellQuote(`: > ${lock}`)} EXIT; ${installer} --no-daemon --no-channel-add --no-modify-profile`]);
    expect(run!.env).toMatchObject({ HOME: join(dir, 'home'), USER: 'orqestria' });
    expect(run!.signal).toBe(signal);
    expect(lines).toContain('performing a single-user installation of Nix...');
    expect(await provider.status()).toMatchObject({ phase: 'ready', version: '9.9.9' });
    // Its own unpacked copy only; the installer copied what it needs into /nix.
    expect(existsSync(unpack)).toBe(false);
  });

  it('never asks for root: without a prepared /nix it says so and runs nothing', async () => {
    const { provider, calls, downloaded } = account({ prepared: false });
    const error = await provider.install(() => undefined, signal).catch((e: unknown) => e);
    expect((error as EnvironmentFailure).code).toBe('unprepared');
    expect(downloaded()).toBe(0);
    expect(calls.filter((c) => c.binary !== join(dir, 'home', '.nix-profile', 'bin', 'nix'))).toEqual([]);
  });

  it('never runs the installer when the download does not match', async () => {
    const { provider, installs } = account({}, { download: 'bad' });
    const error = await provider.install(() => undefined, signal).catch((e: unknown) => e);
    expect((error as EnvironmentFailure).code).toBe('checksum');
    expect(installs()).toEqual([]);
  });

  it('reports a failing installer, and one that ran out of time', async () => {
    const failing = await account({}, { installer: { exit: 1 } }).provider.install(() => undefined, signal).catch((e: unknown) => e);
    expect((failing as EnvironmentFailure).code).toBe('installer');
    const slow = await account({}, { installer: { timedOut: true } }).provider.install(() => undefined, signal).catch((e: unknown) => e);
    expect((slow as EnvironmentFailure).code).toBe('timeout');
  });

  it('names an unknown processor without English text', async () => {
    const error = await account({}, { arch: 'ppc' }).provider.install(() => undefined, signal).catch((e: unknown) => e);
    expect((error as EnvironmentFailure).code).toBe('unsupported_machine');
  });

  it('refuses to install over what is there, and to repair what does not need it', async () => {
    const installed = account({ version: '2.35.4', store: true });
    expect(((await installed.provider.install(() => undefined, signal).catch((e: unknown) => e)) as EnvironmentFailure).code).toBe('not_now');
    const clean = account({});
    expect(((await clean.provider.repair(() => undefined, signal).catch((e: unknown) => e)) as EnvironmentFailure).code).toBe('not_now');
    expect([...installed.installs(), ...clean.installs()]).toEqual([]);
  });

  it('repairs an unfinished install of its own by running the same installer again, which only adds', async () => {
    mkdirSync(join(dir, 'nix', 'store', 'abc-nix-2.35.4'), { recursive: true });
    const { provider, installs } = account({});
    await provider.repair(() => undefined, signal);
    expect(installs()).toHaveLength(1);
    expect(await provider.status()).toMatchObject({ phase: 'ready' });
    expect(existsSync(join(dir, 'nix', 'store', 'abc-nix-2.35.4'))).toBe(true);
  });

  it('no command it runs deletes anything or asks for root', async () => {
    const all: Call[] = [];
    for (const action of ['install', 'repair'] as const) {
      if (action === 'repair') mkdirSync(join(dir, 'nix', 'store', 'abc-nix-2.35.4'), { recursive: true });
      const { provider, calls } = account({});
      await provider[action](() => undefined, signal);
      all.push(...calls);
    }
    for (const call of all) expect([call.binary, ...call.args].join(' ')).not.toMatch(/\b(rm|sudo|su|doas|pkexec|chown)\b/);
  });
});

describe('the Nix a Linux account uses', () => {
  let dir: string;
  beforeEach(() => { dir = scratchDir(); });
  afterEach(() => cleanup(dir));

  it('is a shared install\'s default profile when there is one, else the account\'s own profile', () => {
    const root = join(dir, 'nix');
    const home = join(dir, 'home');
    expect(linuxNixBin(root, home)).toBe(join(home, '.nix-profile', 'bin'));
    mkdirSync(join(root, 'var', 'nix', 'profiles', 'default', 'bin'), { recursive: true });
    writeFileSync(join(root, 'var', 'nix', 'profiles', 'default', 'bin', 'nix-build'), '');
    expect(linuxNixBin(root, home)).toBe(join(root, 'var', 'nix', 'profiles', 'default', 'bin'));
  });

  it('pins the same Nix release as the Mac, for both Linux processors', () => {
    expect(NIX_LINUX_RELEASE.version).toBe(NIX_RELEASE.version);
    expect(Object.entries(NIX_LINUX_RELEASE.tarballs).map(([arch, t]) => [arch, t.system])).toEqual([['arm64', 'aarch64-linux'], ['x64', 'x86_64-linux']]);
    for (const tarball of Object.values(NIX_LINUX_RELEASE.tarballs)) expect(tarball.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('each platform gets its own provider and the folder of its Nix programs; native Windows has none', () => {
    const work = join(dir, 'environment');
    const mac = nixForPlatform('darwin', work);
    expect(mac?.provider.id).toBe('nix');
    expect(mac?.nixBin).toBe('/nix/var/nix/profiles/default/bin');
    const wsl = nixForPlatform('linux', work);
    expect(wsl?.provider.id).toBe('nix-linux');
    expect(wsl?.nixBin).toBe(linuxNixBin());
    expect(nixForPlatform('win32', work)).toBeNull();
  });
});
