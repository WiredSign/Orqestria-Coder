/**
 * Nix on Linux (spec section 6.6, Windows): the Windows app runs Orqestria in its own WSL
 * distribution as a user without root or sudo, so Nix is a single-user install of that account: no
 * daemon, no systemd, no approval. The host prepares an empty /nix that belongs to the account
 * (packages/mac/src/wslDistro.ts); without it this provider says so and never asks for root.
 * `status()` only reads. Install and repair run the pinned official installer, which only adds; no
 * /nix, store or profile is ever deleted.
 */
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { runProcess } from '@orqestria/providers';
import { shellQuote } from './admin.ts';
import { httpsDownloader, verifiedDownload, type Downloader } from './download.ts';
import { hasEntries, lockHeld, MIN_NIX_VERSION, NIX_RELEASE, olderThan, parseNixVersion, withLock, type CommandResult, type NixRelease } from './nixDarwin.ts';
import { EnvironmentFailure, type EnvironmentPhase, type EnvironmentProvider, type EnvironmentReason, type EnvironmentStatus } from './provider.ts';

const INSTALL_TIMEOUT_MS = 15 * 60_000;
/** Without a daemon a finished install answers at once; a few checks a second apart cover a slow disk. */
const READY_CHECKS = 5;

/** The same pinned release as the Mac (hashes as https://releases.nixos.org/nix/nix-2.35.4/install lists them). */
export const NIX_LINUX_RELEASE: NixRelease = {
  version: NIX_RELEASE.version,
  tarballs: {
    arm64: { system: 'aarch64-linux', sha256: '14a940a2d0ae5b2c623dc2ca168311c9367fd4bc416f6ded0c1087089d6de934' },
    x64: { system: 'x86_64-linux', sha256: 'ff66236d2f7e2a21f3350e73668e021ac6a8881ef277a38e16e952bfb22718c3' },
  },
};

/**
 * The folder of `nix`, `nix-build` and `nix-instantiate` this account uses: a shared (multi-user)
 * install's default profile when there is one, else the account's own profile, where the
 * single-user installer puts Nix.
 */
export function linuxNixBin(root = '/nix', home = homedir()): string {
  const shared = join(root, 'var', 'nix', 'profiles', 'default', 'bin');
  return existsSync(join(shared, 'nix-build')) ? shared : join(home, '.nix-profile', 'bin');
}

export interface NixLinuxDeps {
  /** Where Nix lives: /nix. */
  root: string;
  /** The folder of the Nix programs it checks (linuxNixBin). */
  nixBin: string;
  /** The account's home and name: the installer needs both. */
  home: string;
  user: string;
  /** Runs a command as this account; a binary that cannot start answers exitCode null. */
  run: (binary: string, args: string[], timeoutMs: number, options?: { env?: NodeJS.ProcessEnv; signal?: AbortSignal }) => Promise<CommandResult & { timedOut?: boolean }>;
  download: Downloader;
  release: NixRelease;
  arch: string;
  /** Orqestria's own folder for the download, the unpacked installer and the lock. */
  workDir: string;
  wait: (ms: number) => Promise<void>;
  /** Whether an install or repair Orqestria started still holds the lock. */
  lockHeld: (file: string) => boolean;
  /** Whether this account may write in the folder (/nix). */
  writable: (dir: string) => boolean;
}

const defaultRun: NixLinuxDeps['run'] = async (binary, args, timeoutMs, options = {}) => {
  try {
    const result = await runProcess(binary, args, { cwd: '/', timeoutMs, ...options });
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, timedOut: result.timedOut };
  } catch (error) {
    return { exitCode: null, stdout: '', stderr: (error as Error).message };
  }
};

function writableDir(dir: string): boolean {
  try {
    if (!statSync(dir).isDirectory()) return false;
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export class NixLinuxProvider implements EnvironmentProvider {
  readonly id = 'nix-linux';
  private readonly deps: NixLinuxDeps;

  constructor(deps: Partial<NixLinuxDeps> = {}) {
    const home = deps.home ?? homedir();
    const root = deps.root ?? '/nix';
    this.deps = {
      root, nixBin: linuxNixBin(root, home), home, user: deps.user ?? process.env.USER ?? userInfo().username, run: defaultRun, download: httpsDownloader(), release: NIX_LINUX_RELEASE,
      arch: process.arch, workDir: join(home, '.orqestria', 'environment'), wait: (ms) => new Promise((r) => setTimeout(r, ms)), lockHeld, writable: writableDir,
      ...deps,
    };
  }

  private lockFile(): string {
    return join(this.deps.workDir, 'install.lock');
  }

  async status(): Promise<EnvironmentStatus> {
    const { run, root, nixBin, writable } = this.deps;
    const result = (phase: EnvironmentPhase, reason: EnvironmentReason | null = null, version: string | null = null): EnvironmentStatus => ({ provider: this.id, phase, reason, version, approval: false });
    // Half-installed state means nothing while the installer still runs.
    if (this.deps.lockHeld(this.lockFile())) return result('busy');
    const nix = join(nixBin, 'nix');
    const answer = await run(nix, ['--version'], 10_000);
    const version = answer.exitCode === 0 ? parseNixVersion(answer.stdout) : null;
    if (version && olderThan(version, MIN_NIX_VERSION)) return result('unsupported', 'too_old', version);
    if (version && (await run(nix, ['--extra-experimental-features', 'nix-command', 'store', 'info'], 15_000)).exitCode === 0) return result('ready', null, version);
    // A Nix that does not reach its store, or a store without a Nix: the installer only adds what is
    // missing, so running it again repairs a /nix of this account's own. Anyone else's is left alone.
    if (version || hasEntries(join(root, 'store'))) return writable(root) ? result('needs_repair', 'incomplete', version) : result('leftover', 'incomplete', version);
    return result('missing');
  }

  async install(log: (line: string) => void, signal: AbortSignal): Promise<void> {
    const now = await this.status();
    if (now.phase !== 'missing') throw new EnvironmentFailure('not_now', now.phase);
    await this.runInstaller(log, signal);
  }

  async repair(log: (line: string) => void, signal: AbortSignal): Promise<void> {
    const now = await this.status();
    if (now.phase !== 'needs_repair') throw new EnvironmentFailure('not_now', now.phase);
    await this.runInstaller(log, signal);
  }

  /** Downloads the pinned release, checks its SHA-256, unpacks it and runs its single-user installer as this account. */
  private async runInstaller(log: (line: string) => void, signal: AbortSignal): Promise<void> {
    const { root, run, download, release, arch, workDir, home, user } = this.deps;
    // Without a /nix of its own the installer would ask for sudo; Orqestria never does.
    if (!this.deps.writable(root)) throw new EnvironmentFailure('unprepared', root);
    const tarball = release.tarballs[arch];
    if (!tarball) throw new EnvironmentFailure('unsupported_machine', arch);
    const name = `nix-${release.version}-${tarball.system}`;
    const url = `https://releases.nixos.org/nix/nix-${release.version}/${name}.tar.xz`;
    const file = join(workDir, `${name}.tar.xz`);
    log(`Downloading ${url}`); // i18n-ignore: diagnostic or command text, not shown to the person
    await verifiedDownload(url, tarball.sha256, file, download, signal);
    log(`Checked SHA-256 ${tarball.sha256}`); // i18n-ignore: diagnostic or command text, not shown to the person
    const unpack = join(workDir, `unpack-${Date.now()}`);
    await mkdir(unpack, { recursive: true });
    try {
      const tar = await run('tar', ['-xJf', file, '-C', unpack], 120_000, { signal });
      if (tar.exitCode !== 0) throw new EnvironmentFailure('installer', tar.stderr.trim() || 'tar failed'); // i18n-ignore: diagnostic or command text, not shown to the person
      const script = `${shellQuote(join(unpack, name, 'install'))} --no-daemon --no-channel-add --no-modify-profile`; // i18n-ignore: a shell command
      // Only what the installer uses: no NIX_* or other setting of the runtime's own reaches it.
      const env = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home, USER: user, LANG: 'C.UTF-8' };
      const outcome = await run('/bin/sh', ['-c', withLock(this.lockFile(), script)], INSTALL_TIMEOUT_MS, { env, signal });
      for (const line of `${outcome.stdout}\n${outcome.stderr}`.split('\n')) if (line.trim()) log(line);
      if (outcome.timedOut) throw new EnvironmentFailure('timeout');
      if (outcome.exitCode !== 0) throw new EnvironmentFailure('installer', `installer exit ${outcome.exitCode}`); // i18n-ignore: diagnostic or command text, not shown to the person
      await this.waitReady();
    } finally {
      // Orqestria's own unpacked copy; the installer has copied what it needs into /nix.
      await rm(unpack, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async waitReady(): Promise<void> {
    for (let i = 0; i < READY_CHECKS; i++) {
      if ((await this.status()).phase === 'ready') return;
      await this.deps.wait(1000);
    }
  }
}
