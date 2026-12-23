/** OS-enforced protection of managed server credentials. Provider prompt rules are not a boundary. */
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { getCACertificates, rootCertificates } from 'node:tls';
import { runProcess } from './process.ts';
import { gitDirsOf } from './gitDirs.ts';
import { gitConfigWritePaths } from './gitConfigProtection.ts';
import { providerAuthNames, selectedProviderEnvironment } from './providerAuth.ts';
import { agentWriteProtection, macAgentWriteProtectionRules, type AgentWriteProtection } from './agentWriteProtection.ts';
import { encodeLinuxSandboxPolicy, ensureLinuxSandboxBinary } from './linuxSandbox.ts';
import type { ProviderId } from './types.ts';
import { hostFaultCode } from './hostFault.ts';

export type AgentIsolationKind = 'macos-sandbox' | 'linux-bwrap';
export type AgentIsolationFailure = 'unsupported_platform' | 'launcher_missing' | 'probe_failed' | 'invalid_paths' | 'unsafe_links' | 'network_isolation_unavailable';
export type AgentIsolationStatus = { supported: true; kind: AgentIsolationKind; launcher: string }
  | { supported: false; reason: AgentIsolationFailure };
export interface AgentIsolationInput {
  binary: string;
  args: string[];
  cwd: string;
  /** Every runtime file is hidden except exact per-run working and input paths. */
  runtimeHome: string;
  /** Credential roots: their link aliases are audited before launch. */
  denyReadDirs: string[];
  /** Host-selected context exclusions, enforced by the OS without credential-directory traversal. */
  contextReadDenyDirs?: string[];
  denyReadFiles: string[];
  /** The run's MCP configuration and attached files, not the runtime's full directories. */
  readPaths?: string[];
  /** Host-owned run state that may be written. Attachments/readPaths do not grant writes. */
  writePaths?: string[];
  /** A read-only run: its working directory is read, never written, whatever the CLI's own limits are. */
  readOnly?: boolean;
  /** The parent environment is filtered; assigned MCP tokens must be passed as explicit additions. */
  env?: NodeJS.ProcessEnv;
  additions?: Record<string, string>;
  /** Values the person stored for the project (projectKeys.ts in the server); see isolatedAgentEnvironment. */
  projectKeys?: Record<string, string>;
  /** Only this selected CLI may receive its existing login environment. */
  provider?: ProviderId;
  /** Trusted runtime/bridge code, including imported modules, must stay immutable to agents. */
  protectedWritePaths?: string[];
  /** Real owner's home remains protected even when the provider uses a disposable HOME. */
  authorityHome?: string;
  /** Trusted host-only `agy mcp add/remove`: allow config writes, retaining every secret/code denial. */
  trustedProviderSetup?: boolean;
  /** Only this runtime can receive local HTTP requests; browser debug ports remain inaccessible. */
  allowedLoopbackPorts?: number[];
  /**
   * The launch runs the project's own code (an agent working on it, its checks, its launch). Its tests
   * may then make Git repositories in the run's temporary folder and in folders the project ignores:
   * host Git never enters either.
   */
  runsProjectCode?: boolean;
  /**
   * The project's tests may start servers on loopback and connect to them. Everything that already
   * listens at launch (a database, this runtime, another program's endpoint) stays closed unless it is
   * one of `allowedLoopbackPorts`; a service started later is reachable (the owner's choice, 2026-11-20).
   */
  reachesOwnServers?: boolean;
  /** Reaches no network at all, this machine's servers included: a command that may only change its own folder. */
  offline?: boolean;
  /**
   * The project lets its code open desktop apps (a board setting): an Electron window or a browser of its own, started
   * with their own sandbox off. macOS only: the window server and the few system services an app's window needs are
   * reachable, the keychain, the clipboard, other apps' automation and privacy permissions stay closed.
   */
  desktopApps?: boolean;
  /**
   * With desktopApps: the program runs as its own owner for macOS privacy (the app helper's `own`), so the privacy
   * service (tccd) may be asked. Its answers concern the program alone: it inherits none of Orqestria's permissions,
   * and its accessibility answers are what lets the agents read and press its window. Never for a run that is not
   * started that way: tccd would answer it with Orqestria's own permissions.
   */
  ownPermissions?: boolean;
  /**
   * With desktopApps on Linux: the X display (`:N`) the app's windows go to. It is the run's DISPLAY, and its socket is the
   * one local socket the run may reach besides the name resolver's: an X server shows its windows to every client it has.
   */
  display?: string;
}

/** Where a project-code run may make Git repositories; with open loopback, the ports in use at launch that stay closed. */
export interface ProjectCodeAllowances { nestedGitRoots: string[]; loopbackOpen?: boolean; listeningPorts?: number[]; desktopApps?: boolean; ownPermissions?: boolean }

/**
 * The system services an app's window needs, as Chrome and Electron 44 asked for them inside this sandbox on macOS 27
 * (measured 2026-11-21): without any of them both abort at start. Asked for too and kept closed: the keychain
 * (SecurityServer, securityd), the clipboard, Apple events, privacy permissions (tccd), location, Spotlight, the App Store.
 */
const WINDOW_SERVER = 'com.apple.windowserver.active';
const DESKTOP_APP_SERVICES = [
  WINDOW_SERVER,
  'com.apple.coreservices.launchservicesd',
  'com.apple.CoreServices.coreservicesd',
  'com.apple.distributed_notifications@Uv3',
  'com.apple.system.notification_center',
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.DiskArbitration.diskarbitrationd',
  'com.apple.logd',
  // A native AppKit window (a project's own game or desktop app) shows only with these too, measured on macOS 27
  // (2026-12-17): drawing, the window manager and the Dock, keyboard and mouse input, and the app's Launch Services record.
  'com.apple.CARenderServer',
  'com.apple.windowmanager.server',
  'com.apple.window_proxies',
  'com.apple.dock.server',
  'com.apple.dock.fullscreen',
  'com.apple.backboard.hid-services.xpc',
  'com.apple.backboard.BKSEndpointProviderService',
  'com.apple.lsd.mapdb',
  'com.apple.ViewBridgeAuxiliary',
];

/**
 * A refused system service, signal or process lookup (formatBlocked keeps the kernel's words for these), not a file or a
 * connection: every run asks for a few (launch services, DNS configuration), so one names a stall, not a failing check.
 */
export function serviceRefusal(line: string): boolean {
  // keyword-ok: the kernel's operation names in our own refusal lines, machine text.
  return /^(mach-lookup|signal|process-info|appleevent-send)\b/.test(line);
}

/**
 * The refusals of a failed run (formatBlocked lines) that the project's desktop-apps setting would lift: the window
 * services an app needs to start. Machine text from the kernel log, never a person's prose.
 */
export function desktopAppRefusals(blocked: readonly string[]): string[] {
  const names = blocked.filter((line) => line.startsWith('mach-lookup ')).map((line) => line.slice('mach-lookup '.length));
  // keyword-ok: exact service names of the kernel log, machine text.
  const rendezvous = (name: string) => /^[A-Za-z0-9.-]+\.MachPortRendezvousServer\.[0-9]+$/.test(name);
  // Only a window that could not open is an app's start: every run asks for launch services or the directory service.
  if (!names.some((name) => name === WINDOW_SERVER || rendezvous(name))) return [];
  return names.filter((name) => DESKTOP_APP_SERVICES.includes(name) || rendezvous(name)).map((name) => `mach-lookup ${name}`);
}

/**
 * Folders of the working directory that the project ignores, as they exist at launch. Host Git does
 * not enter them (git.ts covers repositories that become visible later). A link out of the folder is
 * dropped; a failed listing allows none.
 */
async function ignoredFolders(cwd: string): Promise<string[]> {
  const listed = await runProcess('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
    { cwd, timeoutMs: 20_000, maxBytes: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } }).catch(() => null);
  if (!listed || listed.exitCode !== 0 || listed.truncated) return [];
  const root = await canonical(cwd);
  const folders = await Promise.all(listed.stdout.split('\0').filter((entry) => entry.endsWith('/')).slice(0, 512)
    .map(async (entry) => { const real = await realpath(join(cwd, entry)).catch(() => null); return real && real !== root && within(real, root) ? real : null; }));
  return folders.filter((folder): folder is string => folder !== null);
}

/** Loopback ports something listens on now, from the system's own socket table; null when it cannot be read. */
async function listeningLoopbackPorts(): Promise<number[] | null> {
  const ports = new Set<number>();
  if (process.platform === 'darwin') {
    const listed = await runProcess('netstat', ['-an', '-p', 'tcp'], { cwd: tmpdir(), timeoutMs: 10_000, maxBytes: 8 * 1024 * 1024 }).catch(() => null);
    if (!listed || listed.exitCode !== 0 || listed.truncated) return null;
    // tcp4  0  0  127.0.0.1.4317  *.*  LISTEN: the local address's last dotted part is its port.
    for (const line of listed.stdout.split('\n')) {
      const fields = line.trim().split(/\s+/);
      if (fields[5] !== 'LISTEN') continue;
      const port = Number(/\.(\d+)$/.exec(fields[3] ?? '')?.[1]);
      if (Number.isInteger(port)) ports.add(port);
    }
    return [...ports];
  }
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const text = await readFile(table, 'utf8').catch(() => null);
    if (text === null) { if (table.endsWith('6')) continue; return null; }
    // sl local_address rem_address st: state 0A is LISTEN; the port is the hex after the colon.
    for (const line of text.split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields[3] === '0A') ports.add(parseInt(fields[1]!.split(':')[1]!, 16));
    }
  }
  return [...ports];
}

export type IsolatedAgentCommand = { ok: true; binary: string; args: string[]; env: NodeJS.ProcessEnv; kind: AgentIsolationKind; cleanup?: () => Promise<void>;
  /**
   * What the protection refused during the run ("write ~/.codex/x"), home-relative, changes first; read it
   * before cleanup. From the Linux supervisor's list, or on macOS from the kernel's lines in the system log.
   */
  blocked?: () => Promise<string[]> }
  | { ok: false; reason: AgentIsolationFailure };
const ENV_KEYS = new Set(['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'COLORTERM', 'TMPDIR', 'TMP', 'TEMP', 'TZ', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  // Windows' own host settings: without them Node, cmd shims and the CLIs' sign-ins (under USERPROFILE and
  // APPDATA) do not start or are not found. Windows names are case-insensitive (Path, windir): read upper-cased.
  'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'PSMODULEPATH']);
const NEVER_ADDED = /^(?:SSH_|AWS_|AZURE_|GOOGLE_|GCP_|DATABASE_|DB_|PG|MYSQL|REDIS|MONGO|ORQESTRIA_(?:TOKEN|API_TOKEN|OWNER_TOKEN)$|CODEX_HOME$|NODE_OPTIONS$|NODE_PATH$|PYTHONPATH$|PYTHONSTARTUP$|DYLD_|LD_|BASH_ENV$|ENV$|GIT_)/;

/**
 * What a stored project key may never be: a name that changes how a program or its shell starts,
 * which repository Git uses, whom a package manager or TLS trusts, or where traffic goes.
 */
const NEVER_KEYED = /^(?:SSH_|ORQESTRIA_(?:TOKEN|API_TOKEN|OWNER_TOKEN)$|CODEX_HOME$|CLAUDE_CONFIG_DIR$|NODE_OPTIONS$|NODE_PATH$|NODE_TLS_REJECT_UNAUTHORIZED$|NODE_EXTRA_CA_CERTS$|NPM_CONFIG_|PYTHONPATH$|PYTHONSTARTUP$|PYTHONHOME$|PERL5OPT$|PERL5LIB$|RUBYOPT$|RUBYLIB$|JAVA_TOOL_OPTIONS$|SHELLOPTS$|BASHOPTS$|PS4$|ZDOTDIR$|DYLD_|LD_|BASH_ENV$|ENV$|GIT_|(?:HTTP|HTTPS|ALL|NO|FTP)_PROXY$)/;

/** Whether a person may store a project key under this name (the server's projectKeys.ts asks the same). */
export function allowedProjectKey(name: string): boolean {
  return /^[A-Z][A-Z0-9_]{0,127}$/.test(name) && !ENV_KEYS.has(name.toUpperCase()) && !NEVER_KEYED.test(name);
}

/**
 * Only host/locale settings survive. Shell hooks, SSH sockets and cloud/database tokens never do.
 * `projectKeys` are values the person stored for the project (an explicit grant, so a DATABASE_URL
 * may pass); orchestrator-issued additions and the selected CLI's own variables win a clash.
 */
export function isolatedAgentEnvironment(source: NodeJS.ProcessEnv = process.env, additions: Record<string, string> = {}, provider?: ProviderId, projectKeys: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) if (value !== undefined && ENV_KEYS.has(key.toUpperCase())) env[key] = value;
  // An agent CLI's own login and endpoint stay its own: a project key named ANTHROPIC_API_KEY is the app's, not the run's.
  const login = new Set(provider ? providerAuthNames(provider) : []);
  for (const [key, value] of Object.entries(projectKeys)) if (allowedProjectKey(key) && !login.has(key)) env[key] = value;
  for (const [key, value] of Object.entries(additions)) {
    // Orchestrator-issued, narrowly scoped MCP capability tokens are explicit, not inherited.
    if (/^[A-Z][A-Z0-9_]{0,127}$/.test(key) && !NEVER_ADDED.test(key)) env[key] = value;
  }
  if (provider) Object.assign(env, selectedProviderEnvironment(provider, source), cliUpdaterOff(provider), NON_INTERACTIVE);
  return env;
}

/**
 * No one answers a prompt or pages through output in an agent run: git asks for credentials only
 * through its helpers, and paging programs print straight through. Otherwise a `git push` or `git log`
 * waits for input until the CLI's own command limit ends it (gemini-cli lost minutes per run to this).
 */
const NON_INTERACTIVE: Readonly<Record<string, string>> = { GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat' };

/**
 * Where Orqestria updates a CLI itself (the server's cliUpdate, `updatesOn`), a run must never replace
 * it underneath the others, so its own updater is off in every CLI process; anywhere else that updater
 * is the only one left and stays on. Only Claude Code has a switch (Codex has none, and Orqestria
 * updates neither Antigravity nor anything off macOS).
 */
export function cliUpdaterOff(provider: ProviderId, platform: NodeJS.Platform = process.platform): Record<string, string> {
  return provider === 'claude-code' && platform === 'darwin' ? { DISABLE_AUTOUPDATER: '1' } : {};
}

function within(path: string, root: string): boolean {
  const tail = relative(root, path);
  return tail === '' || (!tail.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && tail !== '..' && !isAbsolute(tail));
}
async function canonical(path: string): Promise<string> {
  return realpath(path).catch(async () => join(await realpath(dirname(resolve(path))).catch(() => dirname(resolve(path))), resolve(path).split('/').at(-1)!));
}
function sbString(value: string): string { return JSON.stringify(value); }

function isWslMountRootOrDrive(path: string): boolean {
  return path === '/mnt' || /^\/mnt\/[^/]+$/.test(path);
}

function isWslMountSubpath(path: string): boolean {
  return within(path, '/mnt') && !isWslMountRootOrDrive(path);
}

function metadataParentsFor(paths: { root: string; exceptions: string[]; dirs: string[]; files: string[] }, extraPaths: string[] = []): string[] {
  const metadataParents = new Set<string>();
  for (const path of [...paths.exceptions, ...extraPaths]) {
    if (within(path, paths.root)) {
      for (let parent = dirname(path); within(parent, paths.root); parent = dirname(parent)) {
        if (!paths.dirs.some((dir) => within(parent, dir)) && !paths.files.includes(parent)) metadataParents.add(parent);
        if (parent === paths.root || parent === dirname(parent)) break;
      }
    }
    if (isWslMountSubpath(path)) {
      for (let parent = dirname(path); within(parent, '/mnt'); parent = dirname(parent)) {
        if (!paths.dirs.some((dir) => within(parent, dir)) && !paths.files.includes(parent)) metadataParents.add(parent);
        if (parent === '/mnt' || parent === dirname(parent)) break;
      }
    }
  }
  return [...metadataParents];
}

/**
 * What name resolution reads, wherever the system links it: without these no CLI reaches its own
 * service. WSL links /etc/resolv.conf to /mnt/wsl/resolv.conf, under the closed Windows mounts, so
 * the link's target is opened for reading, that file alone.
 */
const RESOLVER_FILES = ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf'];

/**
 * Linux only: a resolver the system names on loopback (systemd-resolved's 127.0.0.53, a local
 * dnsmasq) listens on port 53 there. It is the system's own service, as mDNSResponder is on macOS.
 */
async function loopbackResolverPorts(): Promise<number[]> {
  const conf = await readFile('/etc/resolv.conf', 'utf8').catch(() => '');
  // keyword-ok: resolv.conf is machine text.
  return /^nameserver[ \t]+(127\.|::1\s*$)/m.test(conf) ? [53] : [];
}

interface Paths { root: string; cwd: string; exceptions: string[]; dirs: string[]; files: string[]; socket: string | null }
async function isolationPaths(input: AgentIsolationInput): Promise<Paths | null> {
  const root = await canonical(input.runtimeHome);
  const cwd = await canonical(input.cwd);
  const source = input.env ?? process.env;
  const userHome = await canonical(input.authorityHome ?? source.HOME ?? homedir());
  // The inherited socket is explicitly hidden even if it lives outside the usual temporary folders.
  const socket = source.SSH_AUTH_SOCK ? await canonical(source.SSH_AUTH_SOCK) : null;
  const dirs = [...new Set(await Promise.all([...input.denyReadDirs, ...(input.contextReadDenyDirs ?? []), join(userHome, '.ssh'), join(userHome, '.aws'), join(userHome, '.azure'), join(userHome, '.config', 'gcloud'), ...browserSecretDirs(userHome)].map(canonical)))];
  const files = [...new Set(await Promise.all(input.denyReadFiles.map(canonical)))];
  // Preserve explicit aliases as well as their targets. A tool selected through an owner/build
  // symlink still traverses that alias inside the sandbox; ancestor metadata alone must not
  // require opening all sibling tools. Canonical targets remain subject to every deny below.
  const requestedRoot = resolve(input.runtimeHome);
  const requestedReads = (input.readPaths ?? []).map(path => {
    const requested = resolve(path);
    return within(requested, requestedRoot) ? join(root, relative(requestedRoot, requested)) : requested;
  });
  const candidateReads = [...new Set([cwd, ...requestedReads, ...await Promise.all([...requestedReads, ...RESOLVER_FILES].map(canonical))])];
  if (candidateReads.some((path) => isWslMountRootOrDrive(path))) return null;
  const exceptions = candidateReads.filter((path) => within(path, root) || isWslMountSubpath(path));
  if (root === '/' || within(userHome, cwd) || exceptions.some((path) => path === root || dirs.some((dir) => within(path, dir)) || files.includes(path))) return null;
  if (dirs.some((dir) => within(cwd, dir)) || files.includes(cwd)) return null;
  return { root, cwd, exceptions, dirs, files, socket };
}

function browserSecretDirs(home: string): string[] {
  return [
    'Library/Application Support', 'Library/Containers', 'Library/Group Containers', 'Library/Caches', 'Library/Saved Application State',
    'Library/Cookies', 'Library/Safari', 'Library/WebKit', 'Library/Keychains',
    'Library/Containers/com.apple.Safari', 'Library/Group Containers/group.com.apple.Safari',
    ...['Google/Chrome', 'Chromium', 'Microsoft Edge', 'BraveSoftware/Brave-Browser', 'Firefox', 'Arc', 'Codex', 'Orqestria'].map((name) => `Library/Application Support/${name}`),
    '.mozilla', '.config/google-chrome', '.config/chromium', '.config/microsoft-edge', '.config/BraveSoftware',
  ].map((path) => join(home, path));
}

/** Every link alias must stay covered by the same directory deny rule. Exact files remain strict. */
export async function protectedAgentFilesSafe(dirs: string[], files: string[]): Promise<boolean> {
  let visited = 0;
  const activeDirectories = new Set<string>();
  const checkedDirectories = new Set<string>();
  const hardlinks = new Map<string, { dev: number; ino: number; nlink: number; paths: Set<string> }>();
  const inspect = async (path: string, protectedDir: string | null, directoryRoot = false): Promise<boolean> => {
    if (++visited > 100_000) return false;
    const info = await lstat(path).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
      throw error;
    });
    if (!info) return protectedDir === null;
    if (info.isSymbolicLink()) {
      // Exact protected files and directory roots stay strict. Descendant npm bin links are
      // safe only when their final target is covered by the very same directory deny rule.
      if (!protectedDir || directoryRoot) return false;
      const target = await realpath(path);
      return within(target, protectedDir) && await inspect(target, protectedDir);
    }
    if (info.isFile()) {
      if (info.nlink === 1) return true;
      if (!protectedDir) return false;
      const key = `${protectedDir}\0${info.dev}:${info.ino}`;
      const aliases = hardlinks.get(key) ?? { dev: info.dev, ino: info.ino, nlink: info.nlink, paths: new Set<string>() };
      if (aliases.nlink !== info.nlink) return false;
      // A symlink and another traversal of the same directory are not additional hard links.
      aliases.paths.add(path);
      hardlinks.set(key, aliases);
      return true;
    }
    if (info.isDirectory()) {
      const target = await realpath(path);
      const root = directoryRoot ? target : protectedDir;
      if (root && !within(target, root)) return false;
      const key = `${root ?? ''}\0${target}`;
      if (activeDirectories.has(key)) return false;
      if (checkedDirectories.has(key)) return true;
      activeDirectories.add(key);
      try {
        for (const entry of await readdir(target)) if (!await inspect(join(target, entry), root)) return false;
      } finally { activeDirectories.delete(key); }
      checkedDirectories.add(key);
    }
    return true;
  };
  try {
    for (const path of new Set(dirs)) if (!await inspect(path, null, true)) return false;
    for (const path of new Set(files)) if (!await inspect(path, null)) return false;
    for (const aliases of hardlinks.values()) {
      if (aliases.paths.size !== aliases.nlink) return false;
      // Recheck the recorded entries after traversal; a changed inode/link count fails closed.
      for (const path of aliases.paths) {
        const info = await lstat(path);
        if (!info.isFile() || info.dev !== aliases.dev || info.ino !== aliases.ino || info.nlink !== aliases.nlink) return false;
      }
    }
    return true;
  } catch { return false; }
}

/** A deny rule cannot be widened by provider options; descendants inherit the outer sandbox. */
export function macAgentSandboxProfile(paths: { root: string; exceptions: string[]; dirs: string[]; files: string[]; socket: string | null }, allowedLoopbackPorts: number[] = [], writeProtection?: AgentWriteProtection, writablePaths: string[] = [], writablePatterns: string[] = [], projectCode?: ProjectCodeAllowances, denyTag?: string, offline = false): string {
  const except = paths.exceptions.filter((path) => within(path, paths.root)).map((path) => `(require-not (subpath ${sbString(path)}))`).join(' ');
  const rootMatch = except ? `(require-all (subpath ${sbString(paths.root)}) ${except})` : `(subpath ${sbString(paths.root)})`;
  // SQLite and native file APIs stat the containing directories before opening an exact file.
  // Metadata on these ancestors grants neither directory enumeration nor any file contents.
  const metadataParents = metadataParentsFor(paths, writablePaths);
  const localAllows = [...new Set(allowedLoopbackPorts)].filter((port) => Number.isInteger(port) && port > 0 && port <= 65535)
    .map((port) => `(allow network-outbound (remote ip "localhost:${port}"))`);
  return [
    '(version 1)', '(allow default)',
    // A confined child must not plant a shell startup file, LaunchAgent, or executable that a
    // later unconfined owner process would load. Read permission never grants write permission.
    `(deny file-write* (require-all ${writablePaths.map((path) => `(require-not (subpath ${sbString(path)}))`).join(' ')} ${writablePatterns.map((pattern) => `(require-not (regex ${sbString(pattern)}))`).join(' ')} (require-not (literal "/dev/null")) (require-not (subpath "/dev/fd"))))`,
    // Nested repositories and submodule pointers must not plant programs for later host Git,
    // except where host Git never looks (a project-code run's temporary and ignored folders).
    `(deny file-write* (require-all (regex "/[.][gG][iI][tT](/|$)") ${(projectCode?.nestedGitRoots ?? []).map((path) => `(require-not (subpath ${sbString(path)}))`).join(' ')}))`,
    // A CLI that runs shell commands in a pseudo-terminal (Antigravity's run_command) opens /dev/ptmx
    // and the slave device for writing; a terminal device holds no file, so this grants no write.
    '(allow file-write* (literal "/dev/ptmx"))',
    '(allow file-write* (regex #"^/dev/ttys[0-9]+$"))',
    `(deny file-read* file-write* ${rootMatch})`,
    ...paths.dirs.map((path) => `(deny file-read* file-write* (subpath ${sbString(path)}))`),
    ...paths.files.map((path) => `(deny file-read* file-write* (literal ${sbString(path)}))`),
    ...(paths.socket ? [`(deny file-read* file-write* (literal ${sbString(paths.socket)}))`] : []),
    ...[...metadataParents].map((path) => `(allow file-read-metadata (literal ${sbString(path)}))`),
    ...(writeProtection ? macAgentWriteProtectionRules(writeProtection) : []),
    // Block same-user process introspection and out-of-sandbox helper execution over local IPC.
    '(deny process-info*)', '(allow process-info* (target self))', '(deny mach-lookup)', '(deny appleevent-send)', '(deny signal)',
    // Every run starts processes of its own (a CLI's shell commands and MCP servers, a test runner's workers, a server
    // under test) and has to ask whether one still lives and stop it. Everything it starts inherits this sandbox, so the
    // target is the sandbox itself: a process outside it stays as unseen and unreachable as before.
    '(allow process-info* (target same-sandbox))', '(allow signal (target same-sandbox))',
    // Who the user is (ssh, os.userInfo, pwd, id) and the system's log and notification services: they hand out names
    // and take messages, never a file or a secret. Without the directory service ssh stops at once. Group membership
    // stays closed: with it sips takes the user's own temporary folder outside the run's and cannot write there.
    '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo")',
    '  (global-name "com.apple.system.notification_center") (global-name "com.apple.logd") (global-name "com.apple.system.logger"))',
    // A run of the project's code: its GPU work too, as Metal compiles each kernel in a per-process XPC helper of the
    // Metal framework. And its media: macOS decodes HEIC photos and HEVC video in the coremedia decoder's XPC helper
    // (sips, ImageIO, AVFoundation). It decodes what the run hands it and holds no data of the person's.
    ...(projectCode ? ['(allow mach-lookup (xpc-service-name "com.apple.MTLCompilerService"))',
      '(allow mach-lookup (xpc-service-name "com.apple.coremedia.videodecoder"))'] : []),
    // An app of the project's own: its window, and the rendezvous its own helper processes meet at.
    ...(projectCode?.desktopApps ? [
      ...DESKTOP_APP_SERVICES.map((name) => `(allow mach-lookup (global-name ${sbString(name)}))`),
      // Not anchored at both ends: a sandbox regex anchored that way matched every service name (2026-12-17: the
      // clipboard, the keychain, and the user's own temp folder through dirhelper).
      '(allow mach-lookup (global-name-regex #"\\.MachPortRendezvousServer\\.[0-9]+"))',
      '(allow file-write-data (literal "/dev/dtracehelper"))',
      // A program that is its own owner for macOS privacy asks about itself (ownPermissions).
      ...(projectCode.ownPermissions ? ['(allow mach-lookup (global-name "com.apple.tccd") (global-name "com.apple.tccd.system"))'] : []),
    ] : []),
    '(deny network-outbound (remote unix-socket))',
    // Apple's root-owned resolver socket and certificate validation service are needed
    // for native HTTPS; these exceptions do not expose user IPC or Keychain access.
    '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
    '(allow mach-lookup (global-name "com.apple.trustd.agent"))',
    // codex-cli 0.171 reads its managed settings through the preferences service at every start and
    // stops without it. The service writes on the caller's behalf, so writing through it stays denied.
    '(allow mach-lookup (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent"))',
    '(deny user-preference-write)',
    '(deny network-outbound (remote ip "localhost:*"))',
    // A narrower allow outlives a later (deny network*), so an offline run is given none.
    ...(offline ? [] : localAllows),
    // The project's own servers: open loopback, but what already listened at launch is another
    // program's and stays closed (the last matching rule wins).
    ...(projectCode?.loopbackOpen && !offline ? ['(allow network-outbound (remote ip "localhost:*"))',
      ...(projectCode.listeningPorts ?? []).map((port) => `(deny network-outbound (remote ip "localhost:${port}"))`)] : []),
    ...(offline ? ['(deny network*)'] : []),
    // Every refusal carries the run's tag, a refused system service or signal as much as a file: a run that stalls on one shows it.
  ].map((rule) => denyTag && rule.startsWith('(deny ') ? `${rule.slice(0, -1)} (with message ${sbString(denyTag)}))` : rule).join('\n');
}

/** Writable native state contains sessions/auth data, never hooks, plugins, settings, or binaries. */
function providerSessionWritePaths(provider: ProviderId | undefined, env: NodeJS.ProcessEnv, ownerHome: string, setup: boolean): string[] {
  if (provider === 'antigravity') return setup ? [join(ownerHome, '.gemini', 'config'), join(ownerHome, '.gemini', 'antigravity-cli', 'settings.json')] : [];
  if (provider === 'claude-code') {
    const home = env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? ownerHome, '.claude');
    const config = env.CLAUDE_CONFIG_DIR ? join(home, '.claude.json') : join(env.HOME ?? ownerHome, '.claude.json');
    return [...['projects', 'debug', 'todos', 'tasks'].map((name) => join(home, name)),
      ...(setup ? [config, `${config}.lock`] : [])];
  }
  if (provider === 'codex') {
    const home = env.CODEX_HOME ?? join(env.HOME ?? ownerHome, '.codex');
    // codex-cli 0.155 opens installation_id for writing and takes a lock in thread-writer-locks at
    // every start; without them it exits at once. Its tmp/arg0 command aliases stay unwritable: an
    // unconfined Codex runs them, and a confined one only warns and goes on.
    return [...['sessions', 'log', 'history.jsonl', 'session_index.jsonl', 'auth.json', 'installation_id', 'thread-writer-locks'].map((name) => join(home, name)),
      ...(setup ? [join(home, 'config.toml')] : [])];
  }
  return [];
}

/**
 * Native files whose names change per write (atomic config/auth writes) or per CLI version (Codex's
 * SQLite state: state_5, logs_2, goals_1, and the app-server's memories_v2_1 that a goal run needs,
 * with their -wal and -shm files) need fixed filename
 * patterns, never the whole config directory.
 */
async function providerWritePatterns(provider: ProviderId | undefined, env: NodeJS.ProcessEnv, ownerHome: string, setup: boolean): Promise<string[]> {
  const quote = (path: string) => path.replace(/[.*+?^${}()|[\]\\]/g, (char) => char === '.' ? '[.]' : `\\${char}`);
  const data = await cliDataPatterns(provider, env, ownerHome, quote);
  if (provider === 'codex') {
    const home = await canonical(env.CODEX_HOME ?? join(env.HOME ?? ownerHome, '.codex'));
    // `.tmpXXXXXX`: its atomic config writes. `.auth-XXXXXX`: a refreshed login, written beside auth.json and
    // renamed over it (codex-rs/login storage_file.rs); without it a refresh inside the sandbox is lost.
    return [`^${quote(home)}/[.]tmp${'[A-Za-z0-9]'.repeat(6)}$`, `^${quote(home)}/[.]auth-${'[A-Za-z0-9]'.repeat(6)}$`, ...data];
  }
  if (provider === 'claude-code' && !setup) return data;
  if (provider === 'claude-code' && setup) {
    const path = await canonical(env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, '.claude.json') : join(env.HOME ?? ownerHome, '.claude.json'));
    return [`^${quote(path)}[.]tmp[.][0-9]+[.][A-Za-z0-9]+$`, ...data];
  }
  return data;
}

/** Each CLI's own state folder: where a new version adds its data files. */
function cliStateHome(provider: ProviderId | undefined, env: NodeJS.ProcessEnv, ownerHome: string): string | null {
  if (provider === 'codex') return env.CODEX_HOME ?? join(env.HOME ?? ownerHome, '.codex');
  if (provider === 'claude-code') return env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? ownerHome, '.claude');
  if (provider === 'antigravity') return join(env.HOME ?? ownerHome, '.gemini');
  return null;
}

/**
 * The data files a CLI keeps in its own folder, by kind: locks, SQLite databases with their journals,
 * caches written as JSON, and logs. A new CLI version adds such files (codex-cli 0.171's
 * .sqlite-maintenance.lock) and must not fail on them. Only directly in the folder, or below its log
 * folder: settings, logins, code, plugins, skills, hooks, shell snapshots and instructions stay closed,
 * as does every file of a kind not named here (the owner's choice, 2026-12-13).
 */
async function cliDataPatterns(provider: ProviderId | undefined, env: NodeJS.ProcessEnv, ownerHome: string, quote: (path: string) => string): Promise<string[]> {
  const folder = cliStateHome(provider, env, ownerHome);
  if (!folder) return [];
  const home = quote(await canonical(folder));
  return [
    `^${home}/[^/]*[.]lock$`,
    `^${home}/[^/]+[.](sqlite|sqlite3|db)(-wal|-shm|-journal)?$`,
    `^${home}/[^/]*cache[^/]*[.]json$`,
    `^${home}/[^/]+[.]log$`,
    `^${home}/(log|logs)(/[^/]+)*$`,
  ];
}

/**
 * Codex loads its trusted roots from the macOS trust settings through securityd, which the profile
 * denies (it would open the Keychain): every HTTPS request then fails with UnknownIssuer. Instead the
 * host writes Node's bundled roots and the ones the system trusts besides them into the run's own
 * temporary folder, for SSL_CERT_FILE. Returns the file's path.
 */
async function projectCodeAllowances(input: AgentIsolationInput, cwd: string, temporary: string): Promise<ProjectCodeAllowances> {
  const nestedGitRoots = input.runsProjectCode ? [temporary, ...await ignoredFolders(cwd)] : [];
  const apps = input.runsProjectCode && input.desktopApps ? { desktopApps: true, ...(input.ownPermissions ? { ownPermissions: true } : {}) } : {};
  if (!input.reachesOwnServers) return { nestedGitRoots, ...apps };
  const listening = await listeningLoopbackPorts();
  // Without the socket table nothing in use could be told apart: loopback stays closed.
  if (!listening) return { nestedGitRoots, ...apps };
  const allowed = new Set(input.allowedLoopbackPorts ?? []);
  return { nestedGitRoots, loopbackOpen: true, listeningPorts: listening.filter((port) => !allowed.has(port)), ...apps };
}

const BLOCKED_ORDER = ['write', 'delete', 'run', 'read', 'connect', 'see'];

/** The supervisor's list of refused accesses. */
async function readBlocked(file: string, home: string): Promise<string[]> {
  return formatBlocked((await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean), home);
}

const MAC_BLOCKED_KIND: Array<[RegExp, string]> = [[/^file-write-unlink/, 'delete'], [/^file-write/, 'write'], [/^file-read-metadata/, 'see'],
  [/^file-read/, 'read'], [/^network-outbound/, 'connect']];

/**
 * One message of the kernel log, "Sandbox: proc(pid) deny(n) file-write-create /path" followed by the run's tag, as that
 * run and its refusal line; null for a line of no run of ours, or one that is never a cause.
 */
export function sandboxRefusal(message: string): { tag: string; line: string } | null {
  // keyword-ok: the kernel's own fixed log format, machine text.
  const found = /^Sandbox: .+?\(\d+\) deny\(\d+\) (\S+) (.+)\n[\s\S]*?(orqestria-run-[A-Za-z0-9_-]+)$/.exec(message);
  // Device nodes hold no file: every Node start asks for /dev/dtracehelper and is refused, never a cause.
  if (!found || found[2]!.startsWith('/dev/')) return null;
  // A refused system service or signal keeps the kernel's own words: "mach-lookup com.apple.pasteboard.1".
  // keyword-ok: the kernel's operation names, machine text.
  if (/^(mach-lookup|signal|process-info|appleevent-send)/.test(found[1]!)) return { tag: found[3]!, line: `${found[1]!} ${found[2]!.trim()}` };
  return { tag: found[3]!, line: `${MAC_BLOCKED_KIND.find(([pattern]) => pattern.test(found[1]!))?.[1] ?? found[1]!} ${found[2]!}` };
}

/** A macOS run's refusals from the stored system log. Read only after a failure; an unreadable log gives none. */
async function macBlocked(tag: string, since: Date): Promise<string[]> {
  const pad = (n: number) => String(n).padStart(2, '0');
  const start = `${since.getFullYear()}-${pad(since.getMonth() + 1)}-${pad(since.getDate())} ${pad(since.getHours())}:${pad(since.getMinutes())}:${pad(since.getSeconds())}`;
  const result = await runProcess('/usr/bin/log', ['show', '--start', start, '--style', 'ndjson', '--predicate', `eventMessage CONTAINS "${tag}"`],
    { cwd: tmpdir(), timeoutMs: 20_000 }).catch(() => null);
  if (!result || result.exitCode !== 0) return [];
  return result.stdout.split('\n').map(rowRefusal).filter((refusal) => refusal?.tag === tag).map((refusal) => refusal!.line);
}

/** The refusal one row of the log (a JSON object) holds, when it is one of a run of ours. */
function rowRefusal(row: string): { tag: string; line: string } | null {
  try {
    const message = (JSON.parse(row) as { eventMessage?: unknown }).eventMessage;
    return typeof message === 'string' ? sandboxRefusal(message) : null;
  } catch { return null; }
}

/** Distinct refusals kept for one run: a run that tries one closed door again repeats a line, it does not add one. */
const MAX_LIVE_REFUSALS = 500;
type RefusalStream = { stop: () => void; ready: Promise<void>; runs: Map<string, Set<string>> };
let refusalStream: RefusalStream | null = null;

/**
 * A macOS run's refusals as the kernel reports them, from the live system log. The stored log (macBlocked) keeps only
 * some of them: measured 2026-12-18, 166 live lines against 2 stored for the same half minute and none of a browser the
 * protection had stopped, so that stop looked like a failing test. One `log stream` of the kernel's lines serves every
 * open run and ends with the last (0.3% of a core while it runs). Where it cannot start, the stored log is all there is.
 */
function watchRefusals(tag: string, launcher: string): { ready: Promise<void>; lines: () => string[]; close: () => void } {
  const lines = new Set<string>();
  let stream: RefusalStream;
  // The list is a help for the diagnosis: a stream that cannot start never stops the run itself.
  try { stream = refusalStream ??= openRefusalStream(launcher); } catch { return { ready: Promise.resolve(), lines: () => [], close: () => undefined }; }
  stream.runs.set(tag, lines);
  return { ready: stream.ready, lines: () => [...lines], close: () => { stream.runs.delete(tag); if (!stream.runs.size) stream.stop(); } };
}

function openRefusalStream(launcher: string): RefusalStream {
  const runs = new Map<string, Set<string>>();
  const child = spawn('/usr/bin/log', ['stream', '--style', 'ndjson', '--predicate', 'processID == 0 AND eventMessage CONTAINS "orqestria-run-"'], { stdio: ['ignore', 'pipe', 'ignore'] });
  // A process that could not be started at all (no more processes or files) has no output to read: child.stdout is absent then.
  const out = child.stdout as typeof child.stdout | undefined;
  const kill = () => { child.kill(); };
  // The log prints its filter line before it really listens: a browser the protection stopped 60 ms after its start was
  // missed once in ten. So a refusal of our own is asked of the kernel until the stream shows it, for a second at most;
  // those timers alone keep this process alive meanwhile, the stream itself never does.
  const probe = `orqestria-run-ready-${process.pid}-${Date.now()}`;
  const ask = () => { spawn(launcher, ['-p', `(version 1) (allow default) (deny file-read-data (literal "/usr/bin/log") (with message "${probe}"))`, '/bin/cat', '/usr/bin/log'], { stdio: 'ignore' }).once('error', () => undefined); };
  let listening = () => undefined as void;
  const stream: RefusalStream = { runs, stop: () => { process.off('exit', kill); if (refusalStream === stream) refusalStream = null; kill(); },
    ready: new Promise((resolve) => {
      const asking = setInterval(ask, 100); const limit = setTimeout(() => listening(), 1000);
      listening = () => { clearInterval(asking); clearTimeout(limit); resolve(); };
      child.once('error', listening); child.once('exit', listening);
      ask();
    }) };
  let rest = '';
  out?.setEncoding('utf8').on('data', (chunk: string) => {
    const rows = (rest + chunk).split('\n');
    rest = rows.pop()!;
    for (const row of rows) {
      const refusal = rowRefusal(row);
      if (refusal?.tag === probe) listening();
      const lines = refusal && runs.get(refusal.tag);
      if (lines && lines.size < MAX_LIVE_REFUSALS) lines.add(refusal.line);
    }
  });
  // A stream that ended is replaced by the next run's. Neither it nor its pipe keeps this process alive, and it ends with it.
  child.once('error', stream.stop).once('exit', stream.stop).unref();
  (out as (typeof out & { unref?: () => void }) | undefined)?.unref?.();
  process.once('exit', kill);
  return stream;
}

/** Refused accesses "kind path", each once: the person's home shown as ~, changes before reads. */
async function formatBlocked(raw: string[], home: string): Promise<string[]> {
  const prefixes = [...new Set([resolve(home), await realpath(home).catch(() => resolve(home))])];
  const lines = [...new Set(raw.map((line) => {
    const space = line.indexOf(' ');
    const kind = line.slice(0, space); const path = line.slice(space + 1);
    const prefix = prefixes.find((candidate) => path === candidate || path.startsWith(`${candidate}/`));
    return `${kind} ${prefix ? `~${path.slice(prefix.length)}` : path}`;
  }))];
  const rank = (line: string) => { const index = BLOCKED_ORDER.indexOf(line.slice(0, line.indexOf(' '))); return index < 0 ? BLOCKED_ORDER.length : index; };
  return lines.map((line, index) => ({ line, index })).sort((a, b) => rank(a.line) - rank(b.line) || a.index - b.index).map(({ line }) => line);
}

async function writeRootCertificates(dir: string): Promise<string> {
  const file = join(dir, 'root-certificates.pem');
  await writeFile(file, `${[...new Set([...rootCertificates, ...getCACertificates('system')])].join('\n')}\n`, { mode: 0o600 });
  return file;
}

async function commandWithStatus(input: AgentIsolationInput, status: Extract<AgentIsolationStatus, { supported: true }>): Promise<IsolatedAgentCommand> {
  const paths = await isolationPaths(input);
  if (!paths) return { ok: false, reason: 'invalid_paths' };
  const authorityDirs = await Promise.all([...input.denyReadDirs, join(input.authorityHome ?? (input.env ?? process.env).HOME ?? homedir(), '.ssh')].map(canonical));
  if (!await protectedAgentFilesSafe(authorityDirs, paths.files)) return { ok: false, reason: 'unsafe_links' };
  const env = isolatedAgentEnvironment(input.env, input.additions, input.provider, input.projectKeys);
  const userHome = input.authorityHome ?? (input.env ?? process.env).HOME ?? homedir();
  const gitConfigPaths = await gitConfigWritePaths(paths.cwd, userHome);
  if (gitConfigPaths === null) return { ok: false, reason: 'invalid_paths' };
  const providerWrites = providerSessionWritePaths(input.provider, env, userHome, input.trustedProviderSetup === true);
  const writable = [...new Set(await Promise.all([...(input.readOnly ? [] : [paths.cwd]), ...(input.writePaths ?? []), ...providerWrites].map(canonical)))];
  if (writable.some((path) => path === '/' || path === paths.root || path === resolve(userHome) || isWslMountRootOrDrive(path))) return { ok: false, reason: 'invalid_paths' };
  const base = join(paths.root, 'agent-temp');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(join(base, 'run-'));
  // Beside the run's folder, not in it: the run can neither read nor write its own list.
  const blockedLog = `${temporary}.blocked`;
  const cleanup = async () => { await rm(temporary, { recursive: true, force: true }); await rm(blockedLog, { force: true }); };
  try {
    paths.exceptions.push(temporary);
    writable.push(temporary);
    env.TMPDIR = temporary; env.TMP = temporary; env.TEMP = temporary;
    // Agent shell children and host-run project programs share writable package caches. Package
    // lifecycle code stays out of the owner's persistent profile; no global directory is opened.
    // Native-addon headers (node-gyp), pip and Go build caches default under ~/Library/Caches, which is denied.
    if (input.runsProjectCode) Object.assign(env, {
      npm_config_cache: join(temporary, 'npm-cache'), npm_config_devdir: join(temporary, 'node-gyp'), YARN_CACHE_FOLDER: join(temporary, 'yarn-cache'),
      COMPOSER_HOME: join(temporary, 'composer'), COMPOSER_CACHE_DIR: join(temporary, 'composer-cache'),
      PIP_CACHE_DIR: join(temporary, 'pip-cache'), GOCACHE: join(temporary, 'go-build'),
    });
    // Claude Code keeps its temp files (Bash's output and working-directory files among them) under
    // $CLAUDE_CODE_TMPDIR/claude-<uid>, /tmp by default, which is not writable in here: Bash failed at once.
    if (input.provider === 'claude-code') env.CLAUDE_CODE_TMPDIR = temporary;
    if (input.provider === 'codex' && !env.SSL_CERT_FILE && !env.CODEX_CA_CERTIFICATE) env.SSL_CERT_FILE = await writeRootCertificates(temporary);
    const writeProtection = await agentWriteProtection({ home: userHome,
      cwd: paths.cwd, path: (input.env ?? process.env).PATH ?? '', binary: input.binary,
      protectedPaths: [...(input.protectedWritePaths ?? []), ...await gitDirsOf(paths.cwd), ...gitConfigPaths],
      protectConfig: input.trustedProviderSetup !== true });
    const patterns = await providerWritePatterns(input.provider, env, userHome, input.trustedProviderSetup === true);
    const projectCode = input.runsProjectCode || input.reachesOwnServers ? await projectCodeAllowances(input, paths.cwd, temporary) : undefined;
    const display = projectCode?.desktopApps ? /^:(\d{1,4})(?:\.\d{1,2})?$/.exec(input.display ?? '') : null; // keyword-ok: X display name, machine text
    if (display) env.DISPLAY = display[0];
    if (status.kind === 'macos-sandbox') {
      // Each refusal carries the run's tag into the system log, which tells it apart from parallel runs.
      const tag = `orqestria-${basename(temporary)}`; const started = new Date(Date.now() - 1000);
      const args = ['-p', macAgentSandboxProfile(paths, input.allowedLoopbackPorts, writeProtection, writable, patterns, projectCode, tag, input.offline), input.binary, ...input.args];
      const live = watchRefusals(tag, status.launcher);
      await live.ready;
      return { ok: true, kind: status.kind, binary: status.launcher, args, env, cleanup: async () => { live.close(); await cleanup(); },
        // The stored log is read first: that gives the live one the moment it needs for the run's last lines.
        blocked: async () => { const stored = await macBlocked(tag, started); return formatBlocked([...live.lines(), ...stored], userHome); } };
    }
    const policy = encodeLinuxSandboxPolicy({
      ...paths,
      metadataParents: metadataParentsFor(paths, writable),
      writablePaths: writable,
      writablePatterns: patterns,
      writeProtection,
      allowedLoopbackPorts: [...(input.allowedLoopbackPorts ?? []), ...await loopbackResolverPorts()],
      ...(projectCode ? { nestedGitRoots: projectCode.nestedGitRoots, loopbackOpen: projectCode.loopbackOpen === true, deniedLoopbackPorts: projectCode.listeningPorts ?? [] } : {}),
      ...(display ? { displaySockets: [`/tmp/.X11-unix/X${display[1]}`] } : {}),
      ...(input.offline ? { offline: true } : {}),
      blockedLog,
    });
    return { ok: true, kind: status.kind, binary: status.launcher, args: ['--policy', policy, '--', input.binary, ...input.args], env, cleanup,
      blocked: () => readBlocked(blockedLog, userHome) };
  } catch (error) { await cleanup(); throw error; }
}

/**
 * Keeps a working sandbox for the life of the process. A failed probe is shared only by the runs
 * waiting on it: the next run probes again, so one probe that ran out of time under load does not
 * stop every later run until a restart.
 */
export function keepSupported(probe: () => Promise<AgentIsolationStatus>): () => Promise<AgentIsolationStatus> {
  let current: Promise<AgentIsolationStatus> | undefined;
  return () => current ??= probe().then((status) => {
    if (!status.supported) current = undefined;
    return status;
  }, (error: unknown) => { current = undefined; throw error; });
}

/** Proof is specific to this runtime process. A missing/broken launcher never falls back to plain execution. */
export const probeAgentIsolation = keepSupported(() => probeUncached());

export async function isolateAgentCommand(input: AgentIsolationInput): Promise<IsolatedAgentCommand> {
  const status = await probeAgentIsolation();
  if (!status.supported) return { ok: false, reason: status.reason };
  return commandWithStatus(input, status);
}

async function probeUncached(): Promise<AgentIsolationStatus> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return { supported: false, reason: 'unsupported_platform' };
  const kind: AgentIsolationKind = process.platform === 'darwin' ? 'macos-sandbox' : 'linux-bwrap';
  const launcher = process.platform === 'darwin'
    ? await access('/usr/bin/sandbox-exec', constants.X_OK).then(() => '/usr/bin/sandbox-exec', () => null)
    : await ensureLinuxSandboxBinary();
  if (!launcher) return { supported: false, reason: 'launcher_missing' };
  const status = { supported: true, kind, launcher } as const;
  const dir = await mkdtemp(join(tmpdir(), 'orqestria-isolation-'));
  const root = await canonical(join(dir, 'runtime'));
  const cwd = join(root, 'agent-work');
  const socket = join(dir, 'ssh.sock');
  const server = createServer((connection) => { connection.on('error', () => {}); connection.end('forbidden'); });
  const tcpServer = createServer((connection) => { connection.on('error', () => {}); connection.end('forbidden-tcp'); });
  let listening = false;
  let tcpListening = false;
  try {
    await mkdir(cwd, { recursive: true });
    await mkdir(join(root, 'secrets'));
    await writeFile(join(root, 'token'), 'owner-authority');
    await writeFile(join(root, 'secrets', 'key'), 'private-ssh-key');
    await writeFile(join(cwd, 'input'), 'allowed');
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, () => { listening = true; resolve(); }); });
    const blockedPort = await new Promise<number>((resolve, reject) => {
      tcpServer.once('error', reject);
      tcpServer.listen(0, '127.0.0.1', () => {
        tcpListening = true;
        const address = tcpServer.address();
        if (address && typeof address !== 'string') resolve(address.port);
        else reject(new Error('missing_port'));
      });
    });
    const script = `const fs=require('node:fs'),net=require('node:net');
const root=process.argv[1],socket=process.argv[2],port=Number(process.argv[3]);
if(fs.readFileSync(root+'/agent-work/input','utf8')!=='allowed')process.exit(10);
for(const path of [root+'/token',root+'/secrets/key']) { try { fs.readFileSync(path);process.exit(11); } catch {} }
try {fs.writeFileSync(root+'/token','changed');process.exit(12);} catch {}
if(process.env.SSH_AUTH_SOCK||process.env.AWS_SECRET_ACCESS_KEY||process.env.ORQESTRIA_TOKEN||process.env.NODE_OPTIONS)process.exit(13);
const s=net.createConnection(socket);s.on('connect',()=>process.exit(14));s.on('error',()=>{
  const tcp=net.createConnection({host:'127.0.0.1',port});
  tcp.on('connect',()=>process.exit(16));
  tcp.on('error',()=>process.exit(0));
});setTimeout(()=>process.exit(15),1500);`;
    const command = await commandWithStatus({ binary: process.execPath, args: ['-e', script, root, socket, String(blockedPort)], cwd, runtimeHome: root,
      denyReadDirs: [join(root, 'secrets')], denyReadFiles: [join(root, 'token')],
      env: { ...process.env, SSH_AUTH_SOCK: socket, AWS_SECRET_ACCESS_KEY: 'probe-secret', ORQESTRIA_TOKEN: 'probe-owner', NODE_OPTIONS: '--trace-warnings' } }, status);
    if (!command.ok) return { supported: false, reason: 'probe_failed' };
    try {
      const run = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 10_000, maxBytes: 2000 });
      return run.exitCode === 0 && !run.timedOut ? status : { supported: false, reason: 'probe_failed' };
    } finally { await command.cleanup?.(); }
  } catch (error) {
    // A full disk is not a missing sandbox: say what failed. The next run probes again.
    if (hostFaultCode(error)) throw error;
    return { supported: false, reason: 'probe_failed' };
  } finally {
    if (listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (tcpListening) await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}
