/**
 * Missing programs (launch/tools.ts): which programs a recipe runs, which of them are not on PATH,
 * which Orqestria installs itself, and the install job. The runner is replaced, so nothing installs.
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  describeMissing, ensureToolDirsOnPath, installCommand, installOrder, missingPrograms, programsOf, ToolInstalls, type ToolRunner,
} from '../src/launch/tools.ts';
import { androidSdk } from '../src/launch/androidDevice.ts';
import { cleanup, scratchDir } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) cleanup(dir); });

describe('programsOf', () => {
  it('lists each bare program name once, skipping paths', () => {
    expect(programsOf([['php', 'artisan', 'serve'], ['npm', 'ci'], ['./vendor/bin/pint'], ['php', 'artisan', 'queue:work'], []])).toEqual(['php', 'npm']);
  });
});

describe('missingPrograms', () => {
  it('reports the programs no PATH folder holds as an executable file', async () => {
    const dir = scratchDir();
    dirs.push(dir);
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'php'), '#!/bin/sh\n');
    chmodSync(join(bin, 'php'), 0o755);
    writeFileSync(join(bin, 'composer'), 'not executable');
    expect(await missingPrograms(['php', 'composer', 'node'], [join(dir, 'none'), bin].join(delimiter))).toEqual(['composer', 'node']);
  });
});

describe('describeMissing and installOrder', () => {
  it('names the tool that brings each program, null when Orqestria cannot install it', () => {
    expect(describeMissing(['composer', 'python3', 'pnpm'])).toEqual([
      { binary: 'composer', tool: 'php' }, { binary: 'python3', tool: null }, { binary: 'pnpm', tool: 'pnpm' },
    ]);
  });

  it('installs each tool once, Node first, and adds Node when a package manager needs it', () => {
    expect(installOrder(['php', 'pnpm', 'composer'], { nodeFound: false })).toEqual(['node', 'pnpm', 'php']);
    expect(installOrder(['yarn'], { nodeFound: true })).toEqual(['yarn']);
    expect(installOrder(['npx', 'node'], { nodeFound: false })).toEqual(['node']);
    expect(installOrder(['python3'], { nodeFound: false })).toEqual([]);
  });
});

describe('installCommand', () => {
  const home = '/Users/someone';

  it('installs the Node version Orqestria runs on, checked against the official checksums', () => {
    const command = installCommand('node', { platform: 'darwin', arch: 'arm64', nodeVersion: '24.21.0', home });
    expect(command).toContain('https://nodejs.org/dist/v24.21.0/node-v24.21.0-darwin-arm64.tar.gz');
    expect(command).toContain('SHASUMS256.txt');
    expect(command).toContain('/Users/someone/.local/bin');
    expect(installCommand('node', { platform: 'linux', arch: 'x64', nodeVersion: '24.21.0', home })).toContain('node-v24.21.0-linux-x64.tar.gz');
  });

  it('installs the Android tools into the SDK folder, checked, with a virtual phone, never with sudo', () => {
    const options = { platform: 'darwin' as const, arch: 'arm64', nodeVersion: '24.21.0', home, node: '/app/node' };
    const command = installCommand('android', options);
    // A JDK from Temurin (a mobile app's Gradle build needs one, not only a JRE) and Google's command-line tools, each checked; the person's own JAVA_HOME is not touched.
    expect(command).toContain('api.adoptium.net/v3/assets/latest/21/hotspot?architecture=aarch64&image_type=jdk&os=mac');
    expect(command).toContain('/Users/someone/.local/share/orqestria/jdk');
    expect(command).toContain('commandlinetools-mac-15641748_latest.zip');
    expect(command).toContain('a2253766e128f6d4ff594d23857b67f52028a7e8773b2634dcc3d3e60d13b290');
    expect(command).toContain('/Users/someone/Library/Android/sdk');
    expect(command).toContain('system-images;android-35;google_apis;arm64-v8a');
    expect(command).toContain('orqestria-phone');
    expect(command).not.toContain('sudo');
    // Its own pinned tools: a newer sdkmanager of the person's (Google's Android CLI) sends usage data.
    expect(command).toContain('cmdline-tools/orqestria');
    expect(command).not.toContain('cmdline-tools/latest');
    const linux = installCommand('android', { ...options, platform: 'linux', arch: 'x64' });
    // Version 21 on both: from 22 on Linux (24 on a Mac) Google's tools are its Android CLI, which sends usage data.
    expect(linux).toContain('commandlinetools-linux-15641748_latest.zip');
    expect(linux).toContain('a66d5ef0238fc0162e9c1446602ce0dd41702d4dd7a94d2ce42d12b7f80baf7e');
    expect(linux).toContain('system-images;android-35;google_apis;x86_64');
    expect(linux).toContain('/Users/someone/Android/Sdk');
    // Orqestria's Linux distribution on Windows has no unzip: the JDK's jar unpacks the tools instead.
    expect(linux).toContain('"$JAVA_HOME/bin/jar" xf');
    expect(describeMissing(['adb', 'emulator'])).toEqual([{ binary: 'adb', tool: 'android' }, { binary: 'emulator', tool: 'android' }]);
  });

  it("uses Laravel's php.new installer for PHP and Composer, per platform", () => {
    expect(installCommand('php', { platform: 'darwin', arch: 'arm64', nodeVersion: '24.21.0', home })).toContain('https://php.new/install/mac/8.5');
    expect(installCommand('php', { platform: 'linux', arch: 'x64', nodeVersion: '24.21.0', home })).toContain('https://php.new/install/linux/8.5');
  });

  it('installs pnpm and yarn with npm into the home folder, without sudo', () => {
    const command = installCommand('pnpm', { platform: 'darwin', arch: 'arm64', nodeVersion: '24.21.0', home });
    expect(command).toContain('npm install --global --prefix "/Users/someone/.local" pnpm');
    expect(command).not.toContain('sudo');
  });
});

describe('ensureToolDirsOnPath', () => {
  it('appends the folders the installers use, once', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    ensureToolDirsOnPath(env, '/h');
    ensureToolDirsOnPath(env, '/h');
    const sdk = androidSdk({}, '/h', process.platform);
    expect(env.PATH).toBe(['/usr/bin', '/h/.local/bin', '/h/.config/herd-lite/bin', '/h/.bun/bin', join(sdk, 'platform-tools'), join(sdk, 'emulator'), join(sdk, 'cmdline-tools', 'orqestria', 'bin')].join(delimiter));
  });
});

describe('ToolInstalls', () => {
  const opts = { platform: 'darwin' as const, arch: 'arm64', nodeVersion: '24.21.0', home: '/h' };

  function installs(runner: ToolRunner, stillMissing: string[] = []) {
    return new ToolInstalls({ runner, options: opts, missing: async (binaries) => binaries.filter((binary) => stillMissing.includes(binary)), nodeFound: () => false });
  }

  async function settled(jobs: ToolInstalls) {
    for (let i = 0; i < 50 && jobs.get()?.state === 'running'; i++) await new Promise((r) => setTimeout(r, 5));
    return jobs.get()!;
  }

  it('runs the installers in order and succeeds once every program is found', async () => {
    const commands: string[] = [];
    const jobs = installs(async (command, onLine) => { commands.push(command); onLine('ok'); return { exitCode: 0, timedOut: false }; });
    const job = jobs.start(['composer', 'pnpm']);
    expect(job.tools).toEqual(['node', 'pnpm', 'php']);
    expect(jobs.start(['composer'])).toBe(job);
    const done = await settled(jobs);
    expect(done.state).toBe('succeeded');
    expect(commands).toHaveLength(3);
    expect(done.lines).toContain('ok');
  });

  it('gives the Android download more time than a small installer', async () => {
    const limits: Array<number | undefined> = [];
    const jobs = installs(async (_command, _onLine, timeoutMs) => { limits.push(timeoutMs); return { exitCode: 0, timedOut: false }; });
    jobs.start(['pnpm', 'adb']);
    await settled(jobs);
    expect(limits[0]).toBeUndefined();
    expect(limits.at(-1)).toBeGreaterThanOrEqual(30 * 60_000);
  });

  it('stops at the first installer that fails', async () => {
    const commands: string[] = [];
    const jobs = installs(async (command) => { commands.push(command); return { exitCode: 7, timedOut: false }; });
    jobs.start(['php', 'pnpm']);
    const done = await settled(jobs);
    expect(done.state).toBe('failed');
    expect(done.error).toBeTruthy();
    expect(commands).toHaveLength(1);
  });

  it('fails when a program is still missing after the installers finished', async () => {
    const jobs = installs(async () => ({ exitCode: 0, timedOut: false }), ['composer']);
    jobs.start(['composer']);
    const done = await settled(jobs);
    expect(done.state).toBe('failed');
    expect(done.error).toContain('composer');
  });
});
