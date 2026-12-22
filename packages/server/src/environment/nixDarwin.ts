/**
 * Nix on macOS, the first development-environment provider (spec section 6.6). Multi-user Nix:
 * a `Nix Store` APFS volume at /nix, two LaunchDaemons, `_nixbld` users, /etc/nix/nix.conf.
 * `status()` only reads. Install and repair go through one macOS admin prompt (admin.ts) and never
 * delete a volume, the store, a keychain item or the installer's /etc backups.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { m } from '@orqestria/i18n';
import { processStartTime, runProcess } from '@orqestria/providers';
import { macAdminRunner, shellQuote, type AdminRunner } from './admin.ts';
import { httpsDownloader, verifiedDownload, type Downloader } from './download.ts';
import { EnvironmentFailure, type EnvironmentPhase, type EnvironmentProvider, type EnvironmentReason, type EnvironmentStatus } from './provider.ts';

export const MIN_NIX_VERSION = '2.18';
const SYSTEM_KEYCHAIN = '/Library/Keychains/System.keychain';
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const REPAIR_TIMEOUT_MS = 2 * 60_000;
/** After an install or repair the daemon may take a moment: up to 20 checks a second apart. */
const READY_CHECKS = 20;
/** The guard below exits with this when a volume would be deleted by the installer. */
const LOCKED_VOLUME_EXIT = 86;
/** Every file the multi-user installer backs up (its PROFILE_TARGETS on macOS); it refuses while a backup is there. */
const INSTALLER_BACKUPS = ['bashrc', 'profile.d/nix.sh', 'zshrc', 'bash.bashrc', 'zsh/zshrc'].map((file) => `${file}.backup-before-nix`);

/** The installer's own way to list "Nix Store" volumes (create-darwin-volume.sh volumes_labeled): one `special=uuid` line each. */
const VOLUMES_XSL = `<xsl:stylesheet xmlns:xsl="http://www.w3.org/1999/XSL/Transform" version="1.0">
  <xsl:output method="text"/>
  <xsl:template match="/">
    <xsl:apply-templates select="/plist/array/dict/key[text()='IORegistryEntryName']/following-sibling::*[1][text()=$label]/.."/>
  </xsl:template>
  <xsl:template match="dict">
    <xsl:apply-templates match="string" select="key[text()='BSD Name']/following-sibling::*[1]"/>
    <xsl:text>=</xsl:text>
    <xsl:apply-templates match="string" select="key[text()='UUID']/following-sibling::*[1]"/>
    <xsl:text>&#xA;</xsl:text>
  </xsl:template>
</xsl:stylesheet>`; // i18n-ignore: XSLT, not shown to the person
export const LIST_VOLUMES = `/usr/bin/xsltproc --novalid --stringparam label "Nix Store" - <(/usr/sbin/ioreg -ra -c AppleAPFSVolume) <<'XSL'\n${VOLUMES_XSL}\nXSL`; // i18n-ignore: a shell command

/**
 * Run as root right before the installer. With --yes the installer deletes an encrypted "Nix Store"
 * volume whose keychain password does not unlock it (create-darwin-volume.sh cure_volume). This
 * applies the same test to every such volume first and stops with LOCKED_VOLUME_EXIT, so the
 * installer never reaches that branch. It changes nothing.
 */
export const VOLUME_GUARD = /* i18n-ignore: a shell script run as root, not shown to the person */ `#!/bin/bash
set -u
volumes=$(${LIST_VOLUMES}) || exit 87
for volume in $volumes; do
  special=\${volume%%=*}
  uuid=\${volume#*=}
  if /usr/sbin/diskutil apfs listCryptoUsers -plist "$special" | /usr/bin/grep -q APFSCryptoUserUUID; then
    /usr/bin/security find-generic-password -s "$uuid" -w 2>/dev/null | /usr/sbin/diskutil apfs unlockVolume "$special" -verify -stdinpassphrase -user "$uuid" >/dev/null 2>&1 || exit ${LOCKED_VOLUME_EXIT}
  fi
done
exit 0
`;

/** Whether the lock file names a live process that started before the lock was written (a reused pid does not count). */
export function lockHeld(file: string): boolean {
  try {
    const text = readFileSync(file, 'utf8').trim();
    if (!/^\d+$/.test(text)) return false;
    const pid = Number(text);
    try {
      process.kill(pid, 0);
    } catch (error) {
      // EPERM: alive, but root's (the admin script runs as root).
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false;
    }
    const started = processStartTime(pid);
    return !!started && started.getTime() <= statSync(file).mtimeMs + 5_000;
  } catch {
    return false;
  }
}

export interface NixRelease {
  version: string;
  /** By Node's `process.arch`. */
  tarballs: Record<string, { system: string; sha256: string }>;
}

/** The pinned official release (hashes as https://nixos.org/nix/install lists them for 2.35.4). */
export const NIX_RELEASE: NixRelease = {
  version: '2.35.4',
  tarballs: {
    arm64: { system: 'aarch64-darwin', sha256: 'ed0c6b25cc15e29c6cbc78d4c20a8e7add3f5f60fdf7b95dd5e99d74e9ba4e45' },
    x64: { system: 'x86_64-darwin', sha256: '6453d85b33b1e6b45bd2c0f48d63d6bc163670190acefe0a8bc98f5c5ac33081' },
  },
};

export interface CommandResult { exitCode: number | null; stdout: string; stderr: string }

export interface NixDarwinDeps {
  /** Where Nix lives: /nix. */
  root: string;
  /** Where the installer leaves its shell-file backups: /etc. */
  etc: string;
  /** /Library/LaunchDaemons. */
  launchDaemons: string;
  /** Runs a command as the person; a binary that cannot start answers exitCode null. */
  run: (binary: string, args: string[], timeoutMs: number) => Promise<CommandResult>;
  admin: AdminRunner;
  download: Downloader;
  release: NixRelease;
  arch: string;
  /** Orqestria's own folder for the download, the unpacked installer, its log and the lock. */
  workDir: string;
  wait: (ms: number) => Promise<void>;
  /** Whether an install or repair Orqestria started still holds the lock. */
  lockHeld: (file: string) => boolean;
}

const defaultRun: NixDarwinDeps['run'] = async (binary, args, timeoutMs) => {
  try {
    const result = await runProcess(binary, args, { cwd: '/', timeoutMs });
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    return { exitCode: null, stdout: '', stderr: (error as Error).message };
  }
};

/** "2.35.4" from `nix (Nix) 2.35.4`. */
export function parseNixVersion(text: string): string | null {
  return /\b(\d+\.\d+(?:\.\d+)?)\b/.exec(text)?.[1] ?? null;
}

/** Whether `version` is older than `floor`, part by part. */
export function olderThan(version: string, floor: string): boolean {
  const a = version.split('.').map(Number);
  const b = floor.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

export class NixDarwinProvider implements EnvironmentProvider {
  readonly id = 'nix';
  protected readonly deps: NixDarwinDeps;

  constructor(deps: Partial<NixDarwinDeps> = {}) {
    this.deps = {
      root: '/nix', etc: '/etc', launchDaemons: '/Library/LaunchDaemons', run: defaultRun, admin: macAdminRunner(), download: httpsDownloader(),
      release: NIX_RELEASE, arch: process.arch, workDir: join(homedir(), '.orqestria', 'environment'), wait: (ms) => new Promise((r) => setTimeout(r, ms)), lockHeld,
      ...deps,
    };
  }

  /** The installed `nix` binary in the default profile. */
  protected nixBinary(): string {
    return join(this.deps.root, 'var', 'nix', 'profiles', 'default', 'bin', 'nix');
  }

  private lockFile(): string {
    return join(this.deps.workDir, 'admin.lock');
  }

  private locked(script: string): string {
    return withLock(this.lockFile(), script);
  }

  async status(): Promise<EnvironmentStatus> {
    const { run, root, etc, launchDaemons } = this.deps;
    const result = (phase: EnvironmentPhase, reason: EnvironmentReason | null = null, version: string | null = null): EnvironmentStatus => ({ provider: this.id, phase, reason, version, approval: true });
    // Half-installed or half-repaired state means nothing while the root script still runs.
    if (this.deps.lockHeld(this.lockFile())) return result('busy');

    const answer = await run(this.nixBinary(), ['--version'], 10_000);
    const version = answer.exitCode === 0 ? parseNixVersion(answer.stdout) : null;
    if (version) {
      if (olderThan(version, MIN_NIX_VERSION)) return result('unsupported', 'too_old', version);
      const daemon = await run(this.nixBinary(), ['--extra-experimental-features', 'nix-command', 'store', 'info', '--store', 'daemon'], 15_000);
      return daemon.exitCode === 0 ? result('ready', null, version) : result('needs_repair', 'daemon_unreachable', version);
    }
    // Installed, but the volume holding the binary is not attached.
    if (existsSync(join(launchDaemons, 'org.nixos.darwin-store.plist'))) return result('needs_repair', 'volume_unmounted');

    // Every "Nix Store" volume, as the installer finds them. One with a crypto user and no keychain
    // password would be deleted by the installer: Orqestria reports it and never lets it get there.
    // (Whether a password that is there actually unlocks the volume only root can test: VOLUME_GUARD.)
    const listed = await run('/bin/bash', ['-c', LIST_VOLUMES], 15_000);
    const volumes = listed.exitCode === 0 ? listed.stdout.split('\n').map((line) => line.trim().split('=')).filter((pair) => pair.length === 2 && pair[0] && pair[1]) : [];
    for (const [special, uuid] of volumes) {
      const crypto = await run('/usr/sbin/diskutil', ['apfs', 'listCryptoUsers', '-plist', special!], 15_000);
      if (!crypto.stdout.includes('APFSCryptoUserUUID')) continue;
      if ((await run('/usr/bin/security', ['find-generic-password', '-s', uuid!, SYSTEM_KEYCHAIN], 10_000)).exitCode !== 0) return result('leftover', 'locked_volume');
    }
    if (volumes.length && hasEntries(join(root, 'store'))) return result('leftover', 'incomplete');
    // The installer refuses to run while any of these is there.
    if (INSTALLER_BACKUPS.some((file) => existsSync(join(etc, file)))) return result('leftover', 'previous_install');
    return result('missing');
  }

  /**
   * Downloads the pinned release, checks its SHA-256, unpacks it, and runs its multi-user installer
   * under one admin prompt. The installer's own checks still apply; it never meets a volume it would
   * delete, because status() reports that case as leftover first.
   */
  async install(log: (line: string) => void, signal: AbortSignal): Promise<void> {
    const { run, admin, download, release, arch, workDir } = this.deps;
    const now = await this.status();
    if (now.phase !== 'missing') throw new EnvironmentFailure('not_now', now.phase);
    const tarball = release.tarballs[arch];
    if (!tarball) throw new EnvironmentFailure('unsupported_machine', arch);
    const name = `nix-${release.version}-${tarball.system}`;
    const url = `https://releases.nixos.org/nix/nix-${release.version}/${name}.tar.xz`;
    const file = join(workDir, `${name}.tar.xz`);
    log(`Downloading ${url}`); // i18n-ignore: diagnostic or command text, not shown to the person
    await verifiedDownload(url, tarball.sha256, file, download, signal);
    log(`Checked SHA-256 ${tarball.sha256}`); // i18n-ignore: diagnostic or command text, not shown to the person
    const stamp = Date.now();
    const unpack = join(workDir, `unpack-${stamp}`);
    await mkdir(unpack, { recursive: true });
    try {
      const tar = await run('tar', ['-xJf', file, '-C', unpack], 120_000);
      if (tar.exitCode !== 0) throw new EnvironmentFailure('installer', tar.stderr.trim() || 'tar failed'); // i18n-ignore: diagnostic or command text, not shown to the person
      const installLog = join(workDir, `install-${stamp}.log`);
      const guard = join(unpack, 'orqestria-volume-guard.sh');
      await writeFile(guard, VOLUME_GUARD, { mode: 0o644 });
      log('Asking macOS for approval'); // i18n-ignore: diagnostic or command text, not shown to the person
      const script = `/bin/bash ${shellQuote(guard)} && ${shellQuote(join(unpack, name, 'install'))} --daemon --yes --no-channel-add > ${shellQuote(installLog)} 2>&1`;
      const outcome = await admin(this.locked(script), m.srv_setup_environment_admin_prompt(), INSTALL_TIMEOUT_MS, signal);
      for (const line of readLines(installLog)) log(line);
      if (outcome.exitCode === LOCKED_VOLUME_EXIT) throw new EnvironmentFailure('locked_volume');
      if (outcome.exitCode !== 0) throw new EnvironmentFailure('installer', `installer exit ${outcome.exitCode}`); // i18n-ignore: diagnostic or command text, not shown to the person
      // The installer starts the daemon and returns; it may take a moment to answer.
      await this.waitReady();
    } finally {
      // Orqestria's own unpacked copy; the installer has copied what it needs into /nix.
      await rm(unpack, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Loads and restarts the store-volume and daemon LaunchDaemons the installer created, then waits for the daemon. */
  async repair(log: (line: string) => void, signal: AbortSignal): Promise<void> {
    const now = await this.status();
    if (now.phase !== 'needs_repair') throw new EnvironmentFailure('not_now', now.phase);
    await mkdir(this.deps.workDir, { recursive: true });
    const plist = (name: string) => shellQuote(join(this.deps.launchDaemons, `${name}.plist`));
    const script = [
      `launchctl bootstrap system ${plist('org.nixos.darwin-store')} 2>/dev/null`, // i18n-ignore: diagnostic or command text, not shown to the person
      'launchctl kickstart -k system/org.nixos.darwin-store', // i18n-ignore: diagnostic or command text, not shown to the person
      `launchctl bootstrap system ${plist('org.nixos.nix-daemon')} 2>/dev/null`, // i18n-ignore: diagnostic or command text, not shown to the person
      'launchctl kickstart -k system/org.nixos.nix-daemon', // i18n-ignore: diagnostic or command text, not shown to the person
    ].join('; ');
    log('Asking macOS for approval'); // i18n-ignore: diagnostic or command text, not shown to the person
    const outcome = await this.deps.admin(this.locked(script), m.srv_setup_environment_admin_prompt(), REPAIR_TIMEOUT_MS, signal);
    if (outcome.output.trim()) log(outcome.output.trim());
    if (outcome.exitCode !== 0) throw new EnvironmentFailure('installer', `repair exit ${outcome.exitCode}`); // i18n-ignore: diagnostic or command text, not shown to the person
    await this.waitReady();
  }

  private async waitReady(): Promise<void> {
    for (let i = 0; i < READY_CHECKS; i++) {
      if ((await this.status()).phase === 'ready') return;
      await this.deps.wait(1000);
    }
  }
}

/** A script's first and last words: it writes its pid to the lock and empties it when it ends, however it ends. */
export function withLock(lockFile: string, script: string): string {
  const lock = shellQuote(lockFile);
  return `echo $$ > ${lock}; trap ${shellQuote(`: > ${lock}`)} EXIT; ${script}`; // i18n-ignore: a shell command
}

function readLines(file: string): string[] {
  try {
    return readFileSync(file, 'utf8').split('\n').filter((line) => line.trim());
  } catch {
    return [];
  }
}

export function hasEntries(dir: string): boolean {
  try {
    return readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}
