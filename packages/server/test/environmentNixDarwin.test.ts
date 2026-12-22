import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { shellQuote } from '../src/environment/admin.ts';
import { LIST_VOLUMES, NixDarwinProvider, VOLUME_GUARD, type CommandResult, type NixDarwinDeps, type NixRelease } from '../src/environment/nixDarwin.ts';
import { EnvironmentDeclined, type EnvironmentFailure } from '../src/environment/provider.ts';
import { EnvironmentService } from '../src/environment/service.ts';
import { cleanup, scratchDir } from './helpers.ts';

const UUID = 'CD898526-E2BA-4CE3-A2B9-375B9BD5C1AB';

interface Volume { special: string; uuid: string; encrypted: boolean; keychain: boolean }

interface Machine {
  version?: string;
  daemon?: boolean;
  volumes?: Volume[];
  busy?: boolean;
}

const volume = (over: Partial<Volume> = {}): Volume => ({ special: 'disk3s7', uuid: UUID, encrypted: true, keychain: true, ...over });

/** Answers the provider's read-only commands the way a Mac in the given state would. */
function commands(machine: Machine, calls: string[][]): NixDarwinDeps['run'] {
  return async (binary, args): Promise<CommandResult> => {
    calls.push([binary, ...args]);
    const no: CommandResult = { exitCode: 1, stdout: '', stderr: '' };
    if (binary.endsWith('/bin/nix') && args[0] === '--version') return machine.version ? { exitCode: 0, stdout: `nix (Nix) ${machine.version}\n`, stderr: '' } : { exitCode: null, stdout: '', stderr: 'ENOENT' };
    if (binary.endsWith('/bin/nix') && args.includes('info')) return machine.daemon ? { exitCode: 0, stdout: 'Store URL: daemon\n', stderr: '' } : { ...no, stderr: 'cannot connect to socket' };
    if (binary === '/bin/bash' && args[1]?.includes('AppleAPFSVolume')) return { exitCode: 0, stdout: (machine.volumes ?? []).map((v) => `${v.special}=${v.uuid}\n`).join(''), stderr: '' };
    if (binary === '/usr/sbin/diskutil' && args[1] === 'listCryptoUsers') {
      const found = (machine.volumes ?? []).find((v) => v.special === args.at(-1));
      return { exitCode: 0, stdout: found?.encrypted ? '<key>APFSCryptoUserUUID</key><string>x</string>' : '<array/>', stderr: '' };
    }
    if (binary === '/usr/bin/security') return (machine.volumes ?? []).some((v) => v.uuid === args[2] && v.keychain) ? { exitCode: 0, stdout: '', stderr: '' } : { exitCode: 44, stdout: '', stderr: '' };
    return no;
  };
}

describe('NixDarwinProvider.status', () => {
  let dir: string;
  let deps: Pick<NixDarwinDeps, 'root' | 'etc' | 'launchDaemons'>;
  let calls: string[][];
  beforeEach(() => {
    dir = scratchDir();
    deps = { root: join(dir, 'nix'), etc: join(dir, 'etc'), launchDaemons: join(dir, 'LaunchDaemons') };
    for (const path of Object.values(deps)) mkdirSync(path, { recursive: true });
    calls = [];
  });
  afterEach(() => cleanup(dir));

  const provider = (machine: Machine) => new NixDarwinProvider({ ...deps, run: commands(machine, calls), lockHeld: () => machine.busy === true });
  const touch = (path: string) => writeFileSync(path, '');

  it('is ready when the installed Nix and its daemon answer', async () => {
    expect(await provider({ version: '2.35.4', daemon: true }).status()).toEqual({ provider: 'nix', phase: 'ready', reason: null, version: '2.35.4', approval: true });
  });

  it('needs repair when the daemon does not answer', async () => {
    expect(await provider({ version: '2.35.4', daemon: false }).status()).toMatchObject({ phase: 'needs_repair', reason: 'daemon_unreachable', version: '2.35.4' });
  });

  it('calls a version older than 2.18 unsupported', async () => {
    expect(await provider({ version: '2.17.9', daemon: true }).status()).toMatchObject({ phase: 'unsupported', reason: 'too_old', version: '2.17.9' });
    expect(await provider({ version: '2.18', daemon: true }).status()).toMatchObject({ phase: 'ready' });
    expect(await provider({ version: '3.0.0', daemon: true }).status()).toMatchObject({ phase: 'ready' });
  });

  it('needs repair when the store volume is not attached', async () => {
    touch(join(deps.launchDaemons, 'org.nixos.darwin-store.plist'));
    expect(await provider({}).status()).toMatchObject({ phase: 'needs_repair', reason: 'volume_unmounted', version: null });
  });

  it('leaves a volume alone that has a crypto user and no keychain password', async () => {
    expect(await provider({ volumes: [volume({ keychain: false })] }).status()).toMatchObject({ phase: 'leftover', reason: 'locked_volume' });
    expect(calls).toContainEqual(['/usr/sbin/diskutil', 'apfs', 'listCryptoUsers', '-plist', 'disk3s7']);
    expect(calls).toContainEqual(['/usr/bin/security', 'find-generic-password', '-s', UUID, '/Library/Keychains/System.keychain']);
  });

  it('checks every Nix Store volume, not only the first one diskutil names', async () => {
    const volumes = [volume(), volume({ special: 'disk5s2', uuid: '11111111-2222-3333-4444-555555555555', keychain: false })];
    expect(await provider({ volumes }).status()).toMatchObject({ phase: 'leftover', reason: 'locked_volume' });
  });

  it('lets the installer reuse a volume it can open, and one without a crypto user', async () => {
    expect(await provider({ volumes: [volume()] }).status()).toMatchObject({ phase: 'missing' });
    expect(await provider({ volumes: [volume({ encrypted: false, keychain: false })] }).status()).toMatchObject({ phase: 'missing' });
  });

  it('calls a store without Nix in it incomplete', async () => {
    mkdirSync(join(deps.root, 'store', 'abc-something'), { recursive: true });
    expect(await provider({ volumes: [volume()] }).status()).toMatchObject({ phase: 'leftover', reason: 'incomplete' });
  });

  it('reports the traces of an earlier install, for each file the installer backs up', async () => {
    for (const backup of ['bashrc', 'zshrc', 'bash.bashrc', 'profile.d/nix.sh', 'zsh/zshrc']) {
      const file = join(deps.etc, `${backup}.backup-before-nix`);
      mkdirSync(join(file, '..'), { recursive: true });
      touch(file);
      expect(await provider({}).status()).toMatchObject({ phase: 'leftover', reason: 'previous_install' });
      rmSync(file);
    }
  });

  it('is busy while an install or repair of its own still runs', async () => {
    expect(await provider({ busy: true }).status()).toEqual({ provider: 'nix', phase: 'busy', reason: null, version: null, approval: true });
    expect(await provider({ busy: true, version: '2.35.4', daemon: false }).status()).toMatchObject({ phase: 'busy' });
  });

  it('does not count the backups next to a working install', async () => {
    touch(join(deps.etc, 'zshrc.backup-before-nix'));
    touch(join(deps.etc, 'bashrc.backup-before-nix'));
    expect(await provider({ version: '2.35.4', daemon: true }).status()).toMatchObject({ phase: 'ready' });
  });

  it('is missing on a clean Mac', async () => {
    expect(await provider({}).status()).toEqual({ provider: 'nix', phase: 'missing', reason: null, version: null, approval: true });
  });

  it('only reads: no command it runs changes anything', async () => {
    for (const machine of [{}, { version: '2.35.4', daemon: true }, { volumes: [volume({ keychain: false })] }]) await provider(machine).status();
    for (const call of calls) expect(call.join(' ')).not.toMatch(/\b(rm|mount|unmount|delete|kickstart|bootstrap|erase)\b/);
  });
});

describe('NixDarwinProvider install and repair', () => {
  const BYTES = 'pretend tarball';
  const SHA = createHash('sha256').update(BYTES).digest('hex');
  const release: NixRelease = { version: '9.9.9', tarballs: { arm64: { system: 'aarch64-darwin', sha256: SHA }, x64: { system: 'x86_64-darwin', sha256: SHA } } };
  const signal = new AbortController().signal;
  let dir: string;
  let workDir: string;
  beforeEach(() => {
    dir = scratchDir();
    workDir = join(dir, 'data dir "with" it\'s quotes', 'environment');
  });
  afterEach(() => cleanup(dir));

  /** A Mac that becomes installed (or repaired) when the admin script runs. */
  function mac(start: Machine, options: { downloads?: Array<'fail' | 'bad' | 'ok' | 'full'>; adminExit?: number; declined?: boolean; daemonLate?: boolean } = {}) {
    const machine = { ...start };
    const calls: string[][] = [];
    const scripts: string[] = [];
    const guards: string[] = [];
    const downloads = [...(options.downloads ?? ['ok'])];
    let downloaded = 0;
    let waits = 0;
    const provider = new NixDarwinProvider({
      root: join(dir, 'nix'), etc: join(dir, 'etc'), launchDaemons: join(dir, 'LaunchDaemons'), workDir, release, arch: 'arm64', lockHeld: () => false,
      wait: async () => { waits++; if (options.daemonLate) machine.daemon = true; },
      run: async (binary, args, timeoutMs) => {
        if (binary === 'tar') {
          calls.push([binary, ...args]);
          mkdirSync(join(args[3]!, 'nix-9.9.9-aarch64-darwin'), { recursive: true });
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return commands(machine, calls)(binary, args, timeoutMs);
      },
      download: async (url, file) => {
        downloaded++;
        calls.push(['download', url]);
        const next = downloads.shift() ?? 'ok';
        if (next === 'fail') throw new Error('getaddrinfo ENOTFOUND releases.nixos.org');
        if (next === 'full') throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
        writeFileSync(file, next === 'bad' ? 'something else' : BYTES);
      },
      admin: async (script) => {
        scripts.push(script);
        const guard = /\/bin\/bash ('(?:[^']|'\\'')*orqestria-volume-guard\.sh')/.exec(script)?.[1];
        if (guard) guards.push(readFileSync(guard.slice(1, -1).replace(/'\\''/g, "'"), 'utf8'));
        if (options.declined) throw new EnvironmentDeclined();
        if ((options.adminExit ?? 0) === 0) Object.assign(machine, { version: '9.9.9', daemon: !options.daemonLate });
        return { exitCode: options.adminExit ?? 0, output: '' };
      },
    });
    return { provider, calls, scripts, guards, downloaded: () => downloaded, waits: () => waits };
  }

  it('refuses to install over a leftover', async () => {
    const { provider, scripts, downloaded } = mac({ volumes: [volume({ keychain: false })] });
    const error = await provider.install(() => undefined, signal).catch((e: unknown) => e);
    expect((error as EnvironmentFailure).code).toBe('not_now');
    expect(scripts).toEqual([]);
    expect(downloaded()).toBe(0);
  });

  it('never prompts when the download does not match', async () => {
    const { provider, scripts } = mac({}, { downloads: ['bad'] });
    const error = await provider.install(() => undefined, signal).catch((e: unknown) => e);
    expect((error as EnvironmentFailure).code).toBe('checksum');
    expect(scripts).toEqual([]);
    expect(existsSync(join(workDir, 'nix-9.9.9-aarch64-darwin.tar.xz'))).toBe(false);
  });

  it('retries a failed download twice, then gives up', async () => {
    const { provider, scripts, downloaded } = mac({}, { downloads: ['fail', 'fail', 'fail'] });
    const error = await provider.install(() => undefined, signal).catch((e: unknown) => e);
    expect((error as EnvironmentFailure).code).toBe('network');
    expect(downloaded()).toBe(3);
    expect(scripts).toEqual([]);
  });

  it('runs the pinned installer once with the fixed arguments', async () => {
    const lines: string[] = [];
    const { provider, calls, scripts } = mac({}, { downloads: ['fail', 'ok'] });
    await provider.install((line) => lines.push(line), signal);
    expect(calls.filter((c) => c[0] === 'download')).toEqual([
      ['download', 'https://releases.nixos.org/nix/nix-9.9.9/nix-9.9.9-aarch64-darwin.tar.xz'],
      ['download', 'https://releases.nixos.org/nix/nix-9.9.9/nix-9.9.9-aarch64-darwin.tar.xz'],
    ]);
    expect(scripts).toHaveLength(1);
    const unpack = calls.find((c) => c[0] === 'tar')![4]!;
    const logPrefix = shellQuote(join(workDir, 'install-')).slice(0, -1);
    const lock = shellQuote(join(workDir, 'admin.lock'));
    const guard = shellQuote(join(unpack, 'orqestria-volume-guard.sh'));
    expect(scripts[0]).toMatch(new RegExp(`^echo \\$\\$ > ${escape(lock)}; trap ${escape(shellQuote(`: > ${lock}`))} EXIT; /bin/bash ${escape(guard)} && ${escape(shellQuote(join(unpack, 'nix-9.9.9-aarch64-darwin', 'install')))} --daemon --yes --no-channel-add > ${escape(logPrefix)}\\d+\\.log' 2>&1$`));
    expect(await provider.status()).toMatchObject({ phase: 'ready' });
  });

  it('checks every Nix Store volume as root right before the installer, as the installer does', async () => {
    const { provider, guards } = mac({});
    await provider.install(() => undefined, signal);
    expect(guards).toHaveLength(1);
    expect(guards[0]).toContain('/usr/sbin/ioreg -ra -c AppleAPFSVolume');
    expect(guards[0]).toContain('/usr/sbin/diskutil apfs listCryptoUsers -plist "$special"');
    expect(guards[0]).toContain('/usr/bin/security find-generic-password -s "$uuid" -w');
    expect(guards[0]).toContain('/usr/sbin/diskutil apfs unlockVolume "$special" -verify -stdinpassphrase -user "$uuid"');
    expect(guards[0]).toMatch(/\|\| exit 86/);
  });

  it('reports a locked volume the guard found, without running the installer', async () => {
    const { provider } = mac({}, { adminExit: 86 });
    const error = await provider.install(() => undefined, signal).catch((e: unknown) => e);
    expect((error as EnvironmentFailure).code).toBe('locked_volume');
  });

  it('waits for the daemon after installing', async () => {
    const { provider, waits } = mac({}, { daemonLate: true });
    await provider.install(() => undefined, signal);
    expect(waits()).toBeGreaterThan(0);
    expect(await provider.status()).toMatchObject({ phase: 'ready' });
  });

  it('calls a full disk a full disk, not a network problem, and does not retry it', async () => {
    const { provider, downloaded } = mac({}, { downloads: ['full'] });
    const error = await provider.install(() => undefined, signal).catch((e: unknown) => e);
    expect((error as EnvironmentFailure).code).toBe('disk');
    expect(downloaded()).toBe(1);
  });

  it('names an unknown processor without English text', async () => {
    const provider = new NixDarwinProvider({ root: join(dir, 'nix'), etc: join(dir, 'etc'), launchDaemons: join(dir, 'LaunchDaemons'), workDir, release, arch: 'ppc', lockHeld: () => false, run: commands({}, []) });
    const error = await provider.install(() => undefined, signal).catch((e: unknown) => e);
    expect((error as EnvironmentFailure).code).toBe('unsupported_machine');
  });

  it('reuses a verified download', async () => {
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(workDir, 'nix-9.9.9-aarch64-darwin.tar.xz'), BYTES);
    const { provider, downloaded } = mac({});
    await provider.install(() => undefined, signal);
    expect(downloaded()).toBe(0);
  });

  it('passes on a cancelled prompt', async () => {
    const { provider } = mac({}, { declined: true });
    await expect(provider.install(() => undefined, signal)).rejects.toBeInstanceOf(EnvironmentDeclined);
  });

  it('reports a failing installer', async () => {
    const { provider } = mac({}, { adminExit: 1 });
    const error = await provider.install(() => undefined, signal).catch((e: unknown) => e);
    expect((error as EnvironmentFailure).code).toBe('installer');
  });

  it('repair runs the fixed launchctl script under the lock and waits for the daemon', async () => {
    const { provider, scripts } = mac({ version: '9.9.9', daemon: false });
    await provider.repair(() => undefined, signal);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toMatch(/^echo \$\$ > '[^]*admin\.lock'; trap /);
    expect(scripts[0]).toContain('launchctl kickstart -k system/org.nixos.darwin-store');
    expect(scripts[0]).toContain('launchctl kickstart -k system/org.nixos.nix-daemon');
    expect(await provider.status()).toMatchObject({ phase: 'ready' });
  });

  it('refuses to repair what does not need it', async () => {
    const { provider, scripts } = mac({});
    const error = await provider.repair(() => undefined, signal).catch((e: unknown) => e);
    expect((error as EnvironmentFailure).code).toBe('not_now');
    expect(scripts).toEqual([]);
  });

  it('no admin script or guard deletes anything', async () => {
    const all: string[] = [];
    for (const [start, action] of [[{}, 'install'], [{ version: '9.9.9', daemon: false }, 'repair']] as const) {
      const { provider, scripts, guards } = mac(start);
      await provider[action](() => undefined, signal);
      all.push(...scripts, ...guards);
    }
    expect(all).toHaveLength(3);
    for (const script of all) expect(script).not.toMatch(/\brm\b|deleteVolume|eraseVolume|delete-generic-password|backup-before-nix|\bunmount\b/);
  });
});

/** A regular expression matching `text` literally. */
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('the development environment on this machine', () => {
  it('lists the Nix Store volumes as diskutil does, and the guard is valid bash', async () => {
    const guard = spawnSync('/bin/bash', ['-n'], { input: VOLUME_GUARD, encoding: 'utf8' });
    expect(guard.status).toBe(0);
    if (process.platform !== 'darwin') return;
    const listed = spawnSync('/bin/bash', ['-c', LIST_VOLUMES], { encoding: 'utf8' });
    expect(listed.status).toBe(0);
    const ours = listed.stdout.split('\n').filter(Boolean);
    const independent = spawnSync('/usr/sbin/diskutil', ['apfs', 'list'], { encoding: 'utf8' }).stdout.split('\n').filter((line) => /Name:\s+Nix Store\b/.test(line));
    expect(ours).toHaveLength(independent.length);
    for (const line of ours) expect(line).toMatch(/^disk\d+s\d+=[0-9A-F-]{36}$/);
  });

  it('reads this machine as an independent check does', async () => {
    if (process.platform !== 'darwin') {
      // Without a provider (native Windows) the service says so instead of guessing.
      expect(await new EnvironmentService(null).status()).toMatchObject({ phase: 'unsupported', reason: 'platform' });
      return;
    }
    const installed = existsSync('/nix/var/nix/profiles/default/bin/nix') && existsSync('/nix/var/nix/daemon-socket/socket');
    const status = await new NixDarwinProvider().status();
    if (installed) expect(status).toMatchObject({ provider: 'nix', phase: 'ready' });
    else expect(status.phase).not.toBe('ready');
  });
});
