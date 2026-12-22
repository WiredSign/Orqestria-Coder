/**
 * Missing programs for "Open project": which programs a recipe runs, which of them are not on PATH,
 * and installing the ones Orqestria knows, outside the agent sandbox, when the person asks.
 *
 * - Only a known list installs: Node.js (the version Orqestria itself runs on, from nodejs.org,
 *   checked against its SHASUMS256), pnpm and Yarn (npm into ~/.local), Bun (its own installer) and
 *   PHP with Composer (Laravel's php.new installer), and the Android tools (Java from Temurin and
 *   Google's command-line tools, both checked, then the emulator, a system image and a virtual phone
 *   into the Android SDK folder). Everything lands in the home folder, so nothing needs sudo, and no
 *   agent ever runs an installer. Installing the Android tools accepts Google's SDK licences: the
 *   dialog says so before the person starts it.
 * - A program the list does not know is only named; the person installs it.
 * - One job at a time, kept in memory so the dialog can poll it, like the CLI installs in setup.
 */
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { m } from '@orqestria/i18n';
import { createInstallRunner, type InstallRunner, type InstallState } from '../setupInstall.ts';
import { androidSdk, ORQESTRIA_PHONE } from './androidDevice.ts';

export type ToolId = 'node' | 'pnpm' | 'yarn' | 'bun' | 'php' | 'android';
export type ToolRunner = InstallRunner;

/** `choices`: the copies of a program several installed apps carry (launch/installedPrograms.ts), for the person to pick. */
export interface MissingProgram { binary: string; tool: ToolId | null; choices?: string[] }

/** `node`: the Node Orqestria runs on, which reads the installers' JSON answers. */
export interface ToolOptions { platform: NodeJS.Platform; arch: string; nodeVersion: string; home: string; node?: string }

const TOOL_OF: Record<string, ToolId> = {
  node: 'node', npm: 'node', npx: 'node', corepack: 'node',
  pnpm: 'pnpm', pnpx: 'pnpm', yarn: 'yarn',
  bun: 'bun', bunx: 'bun',
  php: 'php', composer: 'php', laravel: 'php',
  adb: 'android', emulator: 'android', sdkmanager: 'android', avdmanager: 'android',
};
const ORDER: ToolId[] = ['node', 'pnpm', 'yarn', 'bun', 'php', 'android']; // keyword-ok: tool ids, machine text
/** Product names, not translated. */
export const TOOL_NAMES: Record<ToolId, string> = { node: 'Node.js', pnpm: 'pnpm', yarn: 'Yarn', bun: 'Bun', php: 'PHP + Composer', android: 'Android SDK' };
/** The Android tools download about 2 GB; the others take the runner's five minutes. */
const TIMEOUTS: Partial<Record<ToolId, number>> = { android: 45 * 60_000 };
/** Google's command-line tools 21.0, pinned with their sha256 (their sha1 is the one Google's repository lists); later ones are its Android CLI, which sends usage data. */
const ANDROID_TOOLS = {
  darwin: { file: 'commandlinetools-mac-15641748_latest.zip', sha256: 'a2253766e128f6d4ff594d23857b67f52028a7e8773b2634dcc3d3e60d13b290' },
  linux: { file: 'commandlinetools-linux-15641748_latest.zip', sha256: 'a66d5ef0238fc0162e9c1446602ce0dd41702d4dd7a94d2ce42d12b7f80baf7e' },
};
const ANDROID_IMAGE = 'android-35';
/** PHP's minor version php.new installs; Laravel 13 needs 8.3 or newer. */
const PHP_VERSION = '8.5';

/** The program names the commands start, each once; a path (`./vendor/bin/pint`) is the project's own. */
export function programsOf(argvs: string[][]): string[] {
  const names = argvs.map((argv) => argv[0]).filter((name): name is string => !!name && !/[\\/]/.test(name));
  return [...new Set(names)];
}

/** Whether a folder of `path` holds `binary` as an executable file. */
export function onPath(binary: string, path: string): boolean {
  for (const folder of path.split(delimiter).filter(Boolean)) {
    const candidate = resolve(folder, binary);
    try { accessSync(candidate, constants.X_OK); if (statSync(candidate).isFile()) return true; } catch { /* Not here. */ }
  }
  return false;
}

export async function missingPrograms(binaries: string[], path: string = process.env.PATH ?? ''): Promise<string[]> {
  return binaries.filter((binary) => !onPath(binary, path));
}

export function describeMissing(binaries: string[], choices: Record<string, string[]> = {}): MissingProgram[] {
  return binaries.map((binary) => ({ binary, tool: TOOL_OF[binary] ?? null, ...(choices[binary] ? { choices: choices[binary] } : {}) }));
}

/** The tools that bring `binaries`, each once, in install order; Node comes along when a package manager needs it. */
export function installOrder(binaries: string[], facts: { nodeFound: boolean }): ToolId[] {
  const tools = new Set(binaries.map((binary) => TOOL_OF[binary]).filter((tool): tool is ToolId => !!tool));
  if (!facts.nodeFound && (tools.has('pnpm') || tools.has('yarn'))) tools.add('node');
  return ORDER.filter((tool) => tools.has(tool));
}

/** The folders the installers put programs in, after the ones the person already has. */
export function toolDirs(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  const sdk = androidSdk(env, home, process.platform);
  return [join(home, '.local', 'bin'), join(home, '.config', 'herd-lite', 'bin'), join(home, '.bun', 'bin'), join(sdk, 'platform-tools'), join(sdk, 'emulator'), join(sdk, 'cmdline-tools', 'orqestria', 'bin')];
}

/** Appends the tool folders missing from PATH, so a program installed a minute ago is found without a restart. */
export function ensureToolDirsOnPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): void {
  const parts = (env.PATH ?? '').split(delimiter).filter(Boolean);
  env.PATH = [...parts, ...toolDirs(home, env).filter((dir) => !parts.includes(dir))].join(delimiter);
}

const quoted = (value: string) => `"${value.replace(/["$`\\]/g, '\\$&')}"`;

/** The bash command that installs one tool. */
export function installCommand(tool: ToolId, o: ToolOptions): string {
  const local = join(o.home, '.local');
  const bin = join(local, 'bin');
  switch (tool) {
    case 'node': {
      const version = `v${o.nodeVersion}`;
      const file = `node-${version}-${o.platform === 'darwin' ? 'darwin' : 'linux'}-${o.arch}.tar.gz`;
      const dir = join(local, 'share', 'orqestria', 'node');
      return [
        'set -eu',
        `dir=${quoted(dir)}; bin=${quoted(bin)}; file=${quoted(file)}`,
        'tmp="$(mktemp -d)"; trap \'rm -rf "$tmp"\' EXIT; cd "$tmp"',
        `curl -fsSLo "$file" "https://nodejs.org/dist/${version}/${file}"`,
        `curl -fsSLo SHASUMS256.txt "https://nodejs.org/dist/${version}/SHASUMS256.txt"`,
        'grep "  $file\\$" SHASUMS256.txt > check.txt',
        'if command -v sha256sum >/dev/null; then sha256sum -c check.txt; else shasum -a 256 -c check.txt; fi',
        'rm -rf "$dir.new"; mkdir -p "$dir.new" "$bin"; tar -xzf "$file" -C "$dir.new" --strip-components 1',
        'rm -rf "$dir"; mv "$dir.new" "$dir"',
        // A program of the person's own in ~/.local/bin stays; only missing ones and our links change.
        'for name in node npm npx corepack; do if [ ! -e "$bin/$name" ] || [ -L "$bin/$name" ]; then ln -sfn "$dir/bin/$name" "$bin/$name"; fi; done',
      ].join('\n');
    }
    case 'pnpm':
    case 'yarn':
      return `npm install --global --prefix ${quoted(local)} ${tool}`;
    case 'bun':
      return 'curl -fsSL https://bun.sh/install | bash';
    case 'php':
      return `/bin/bash -c "$(curl -fsSL https://php.new/install/${o.platform === 'darwin' ? 'mac' : 'linux'}/${PHP_VERSION})"`;
    case 'android':
      return androidCommand(o);
  }
}

/**
 * Java 21 (Temurin's JDK, which a mobile app's Gradle build needs, in Orqestria's own folder, checked against the checksum Adoptium lists),
 * Google's command-line tools (pinned and checked) as the SDK's cmdline-tools, then the emulator,
 * platform tools and a system image through sdkmanager, and the virtual phone `orqestria-phone`.
 * Steps already done are skipped, so a second run only fills in what is missing.
 */
function androidCommand(o: ToolOptions): string {
  // shortcut: only macOS was tried for real (2026-12-17); Linux takes the same steps, Windows runs Orqestria in WSL.
  const mac = o.platform === 'darwin';
  const tools = mac ? ANDROID_TOOLS.darwin : ANDROID_TOOLS.linux;
  const arm = o.arch === 'arm64';
  const image = `system-images;${ANDROID_IMAGE};google_apis;${arm ? 'arm64-v8a' : 'x86_64'}`;
  const java = join(o.home, '.local', 'share', 'orqestria', 'jdk');
  const assets = `https://api.adoptium.net/v3/assets/latest/21/hotspot?architecture=${arm ? 'aarch64' : 'x64'}&image_type=jdk&os=${mac ? 'mac' : 'linux'}&vendor=eclipse`;
  const read = 'const p=JSON.parse(require("fs").readFileSync("assets.json","utf8"))[0].binary.package;console.log(p.link+" "+p.checksum)';
  return [
    'set -eu',
    `sdk=${quoted(androidSdk({}, o.home, o.platform))}; java=${quoted(java)}; node=${quoted(o.node ?? 'node')}`,
    'tmp="$(mktemp -d)"; trap \'rm -rf "$tmp"\' EXIT; cd "$tmp"',
    'sum() { if command -v sha256sum >/dev/null; then sha256sum -c -; else shasum -a 256 -c -; fi; }',
    'if [ ! -d "$java" ]; then',
    `  curl -fsSLo assets.json ${quoted(assets)}`,
    `  set -- $("$node" -e ${quoted(read)})`,
    '  curl -fsSLo jdk.tar.gz "$1"; echo "$2  jdk.tar.gz" | sum',
    '  rm -rf "$java.new"; mkdir -p "$java.new"; tar -xzf jdk.tar.gz -C "$java.new" --strip-components 1; mv "$java.new" "$java"',
    'fi',
    `export JAVA_HOME="$java${mac ? '/Contents/Home' : ''}"`,
    // Orqestria's own pinned tools, beside any the person has: from version 24 Google's sdkmanager is its
    // Android CLI, which sends usage data, so the person's `latest` is never run here.
    'tools="$sdk/cmdline-tools/orqestria"',
    'if [ ! -x "$tools/bin/sdkmanager" ]; then',
    `  curl -fsSLo tools.zip "https://dl.google.com/android/repository/${tools.file}"; echo "${tools.sha256}  tools.zip" | sum`,
    // Orqestria's Linux distribution on Windows has no unzip; the JDK's jar unpacks the same archive, without the execute bits.
    '  mkdir unpacked; if command -v unzip >/dev/null; then unzip -q tools.zip -d unpacked; else (cd unpacked && "$JAVA_HOME/bin/jar" xf ../tools.zip && chmod +x cmdline-tools/bin/*); fi',
    '  mkdir -p "$sdk/cmdline-tools"; rm -rf "$tools"; mv unpacked/cmdline-tools "$tools"',
    'fi',
    'bin="$tools/bin"',
    // The person accepted Google's SDK licences in the dialog that started this install.
    'yes | "$bin/sdkmanager" --sdk_root="$sdk" --licenses >/dev/null || true',
    `"$bin/sdkmanager" --sdk_root="$sdk" platform-tools emulator ${quoted(image)}`,
    `if ! "$sdk/emulator/emulator" -list-avds | grep -qx ${ORQESTRIA_PHONE}; then echo no | "$bin/avdmanager" create avd -n ${ORQESTRIA_PHONE} -k ${quoted(image)} -d pixel_6; fi`,
  ].join('\n');
}

export interface ToolInstallJob {
  /** The programs asked for, and the tools that bring them, in install order. */
  programs: string[];
  tools: ToolId[];
  state: InstallState;
  /** The installers' output; the last 500 lines. */
  lines: string[];
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

const KEEP_LINES = 500;

export interface ToolInstallsDeps {
  runner?: ToolRunner;
  options: ToolOptions;
  /** The programs of `binaries` still not on PATH. */
  missing: (binaries: string[]) => Promise<string[]>;
  nodeFound: () => boolean;
}

export class ToolInstalls {
  private job: ToolInstallJob | null = null;
  private readonly runner: ToolRunner;
  private readonly d: ToolInstallsDeps;

  constructor(d: ToolInstallsDeps) {
    this.d = d;
    this.runner = d.runner ?? createInstallRunner();
  }

  start(programs: string[]): ToolInstallJob {
    if (this.job?.state === 'running') return this.job;
    const tools = installOrder(programs, { nodeFound: this.d.nodeFound() });
    const job: ToolInstallJob = { programs, tools, state: 'running', lines: [], error: null, startedAt: new Date().toISOString(), finishedAt: null };
    this.job = job;
    void this.run(job);
    return job;
  }

  get(): ToolInstallJob | null {
    return this.job;
  }

  private async run(job: ToolInstallJob): Promise<void> {
    const push = (line: string) => {
      job.lines.push(line);
      if (job.lines.length > KEEP_LINES) job.lines.splice(0, job.lines.length - KEEP_LINES);
    };
    let error: string | null = null;
    try {
      for (const tool of job.tools) {
        push(`— ${TOOL_NAMES[tool]}`);
        const limit = TIMEOUTS[tool];
        const result = await this.runner(installCommand(tool, this.d.options), push, limit);
        if (result.timedOut) error = m.srv_launch_tools_timed_out({ tool: TOOL_NAMES[tool], minutes: String((limit ?? 5 * 60_000) / 60_000) });
        else if (result.exitCode !== 0) error = m.srv_launch_tools_failed({ tool: TOOL_NAMES[tool], code: String(result.exitCode) });
        if (error) break;
      }
      if (!error) {
        const still = await this.d.missing(job.programs.filter((program) => TOOL_OF[program]));
        if (still.length > 0) error = m.srv_launch_tools_still_missing({ programs: still.join(', ') });
      }
    } catch (e) {
      error = m.srv_launch_tools_could_not_start({ error: (e as Error).message });
    }
    job.error = error;
    job.state = error ? 'failed' : 'succeeded';
    job.finishedAt = new Date().toISOString();
  }
}
