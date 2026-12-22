/**
 * Android phones for launch services with a `device`: the emulator command, the readiness that
 * installs and starts the project's app, and what the app tools read and send through adb.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DomainError } from '../src/errors.ts';
import { createAndroidDevices, keyEvents, parseElements, typedText } from '../src/launch/androidDevice.ts';
import { cleanup, scratchDir } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) cleanup(dir); });

const DUMP = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">`
  + `<node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]">`
  + `<node index="0" text="Tide Planner" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[48,160][1032,258]" />`
  + `<node index="1" text="" resource-id="" class="android.widget.EditText" content-desc="Height" clickable="true" enabled="true" bounds="[48,258][1032,376]" />`
  + `<node index="2" text="Add tide" resource-id="" class="android.widget.Button" content-desc="" clickable="true" enabled="false" bounds="[48,376][1032,502]" />`
  + `</node></hierarchy>UI hierchary dumped to: /dev/tty`;

function sdk() {
  const home = scratchDir();
  dirs.push(home);
  const root = join(home, 'sdk');
  for (const [folder, name] of [['platform-tools', 'adb'], ['emulator', 'emulator']] as const) {
    mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(join(root, folder, name), '');
  }
  return { home, root };
}

type Call = { binary: string; args: string[] };

function fake(answer: (call: Call) => { code?: number; stdout?: string }) {
  const calls: Call[] = [];
  const { home, root } = sdk();
  const devices = createAndroidDevices({
    home, env: { ANDROID_HOME: root }, platform: 'darwin', portFree: async () => true,
    run: async (binary, args) => {
      calls.push({ binary, args });
      const { code = 0, stdout = '' } = answer({ binary, args });
      return { code, stdout: Buffer.from(stdout), stderr: '' };
    },
  });
  return { devices, calls, root, home };
}

describe('android devices', () => {
  it('reads the elements a person sees, with their frames, and presses one by its id', async () => {
    expect(parseElements(DUMP).map((node) => [node.id, node.role, node.title ?? '', node.enabled])).toEqual([
      ['1', 'TextView', 'Tide Planner', true], ['2', 'EditText', 'Height', true], ['3', 'Button', 'Add tide', false],
    ]);
    expect(parseElements(DUMP)[2]).toMatchObject({ x: 48, y: 376, width: 984, height: 126, depth: 1 });
    const { devices, calls } = fake(({ args }) => ({ stdout: args.includes('dump') ? DUMP : '' }));
    await devices.elements('emulator-5554', 100);
    await devices.press('emulator-5554', '2');
    expect(calls.at(-1)?.args).toEqual(['-s', 'emulator-5554', 'shell', 'input', 'tap', '540', '317']);
    await expect(devices.press('emulator-5554', '9')).rejects.toBeInstanceOf(DomainError);
  });

  it('types text the device shell takes as it is, and keys by name', () => {
    expect(typedText("it's 3.2 m")).toBe("'it'\\''s%s3.2%sm'");
    expect(() => typedText('árapály')).toThrow(DomainError);
    expect(keyEvents('return')).toEqual(['keyevent', '66']);
    expect(keyEvents('escape')).toEqual(['keyevent', '4']);
    expect(keyEvents('ctrl+a')).toEqual(['keycombination', '113', '29']);
    expect(() => keyEvents('cmd+nothing')).toThrow(DomainError);
  });

  it('starts a phone of its own on a free port, shown only when asked', async () => {
    const { devices, root } = fake(({ args }) => ({ stdout: args[0] === '-list-avds' ? 'Pixel_8\norqestria-phone\n' : '' }));
    const shown = await devices.command({ window: true });
    expect(shown.serial).toBe('emulator-5554');
    expect(shown.argv).toEqual([join(root, 'emulator', 'emulator'), '-avd', 'orqestria-phone', '-read-only', '-no-audio', '-no-boot-anim', '-port', '5554']);
    expect((await devices.command({ window: false })).argv.at(-1)).toBe('-no-window');
  });

  it('on Linux (and so in WSL on Windows) needs the computer\'s virtualization, and starts without a window where there is no display', async () => {
    const { root, home } = sdk();
    const run = async (_binary: string, args: string[]) => ({ code: 0, stdout: Buffer.from(args[0] === '-list-avds' ? 'orqestria-phone\n' : ''), stderr: '' });
    const linux = (kvm: 'ok' | 'missing' | 'denied', env: NodeJS.ProcessEnv = {}) =>
      createAndroidDevices({ home, env: { ANDROID_HOME: root, ...env }, platform: 'linux', portFree: async () => true, run, kvm: () => kvm });
    await expect(linux('missing').command({ window: false })).rejects.toThrow(/virtualization/);
    await expect(linux('denied').command({ window: false })).rejects.toThrow(/\/dev\/kvm/);
    expect((await linux('ok').command({ window: true })).argv.at(-1)).toBe('-no-window');
    expect((await linux('ok', { WAYLAND_DISPLAY: 'wayland-0' }).command({ window: true })).argv).not.toContain('-no-window');
  });

  it('says what is missing instead of starting nothing', async () => {
    const { devices } = fake(() => ({ stdout: '' }));
    await expect(devices.command({ window: false })).rejects.toBeInstanceOf(DomainError);
    const bare = createAndroidDevices({ home: '/nowhere', env: {}, platform: 'darwin', run: async () => ({ code: 0, stdout: Buffer.from(''), stderr: '' }) });
    await expect(bare.command({ window: false })).rejects.toBeInstanceOf(DomainError);
  });

  it('is ready once the phone booted and the app is installed and started, each once', async () => {
    let booted = false;
    const { devices, calls, home } = fake(({ args }) => {
      if (args.includes('getprop')) return { stdout: booted ? '1\n' : '' };
      if (args.includes('resolve-activity')) return { stdout: 'priority=0\ncom.orqestria.tides/.Main\n' };
      return { stdout: 'Success' };
    });
    mkdirSync(join(home, 'app'), { recursive: true });
    writeFileSync(join(home, 'app', 'tides.apk'), '');
    const ready = devices.readiness('emulator-5554', { platform: 'android', app: 'app/tides.apk', id: 'com.orqestria.tides' }, home);
    expect(await ready()).toBe(false);
    booted = true;
    expect(await ready()).toBe(true);
    expect(await ready()).toBe(true);
    const sent = calls.map((call) => call.args.slice(2).join(' '));
    expect(sent.filter((line) => line.startsWith('install'))).toEqual([`install -r -t ${join(home, 'app', 'tides.apk')}`]);
    expect(sent.filter((line) => line.includes('am start'))).toEqual(['shell am start -W -n com.orqestria.tides/.Main']);
  });

  it('fails the start when the app package is not there', async () => {
    const { devices, home } = fake(({ args }) => ({ stdout: args.includes('getprop') ? '1' : '' }));
    await expect(devices.readiness('emulator-5554', { platform: 'android', app: 'missing.apk', id: 'x.y' }, home)()).rejects.toBeInstanceOf(DomainError);
  });
});
