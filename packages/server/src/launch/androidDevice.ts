/**
 * Android phones for launch services that declare a `device` (a mobile app): Orqestria starts a
 * virtual phone from the Android SDK, installs the project's app package on it, starts the app, and
 * lets the app tools see and drive it through adb.
 *
 * - The emulator is Orqestria's own program, like a managed database: it runs outside the agent
 *   sandbox, and the project's code runs inside the phone, a virtual machine of its own.
 * - Each start gets its own phone (`-read-only` on a free console port): the person's Open and an
 *   agent's try-out never share one. An agent's phone has no window; the person's has.
 * - The SDK is where Android Studio and Orqestria's installer put it (ANDROID_HOME, else the
 *   platform's default folder). Without it, or without a virtual phone, a start says what to install.
 */
import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import type { AppNode, ClickKind } from './nativeApp.ts';
import type { RecipeDevice } from './recipe.ts';

type Run = (binary: string, args: string[], timeoutMs: number) => Promise<{ code: number | null; stdout: Buffer; stderr: string }>;

const run: Run = (binary, args, timeoutMs) => new Promise((done) => {
  execFile(binary, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' }, (error, stdout, stderr) => {
    done({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr: stderr.toString('utf8') });
  });
});

const CALL_MS = 30_000;
const INSTALL_MS = 180_000;
/** The phone Orqestria's installer makes; any other virtual phone does too. */
export const ORQESTRIA_PHONE = 'orqestria-phone';
/** Emulator console ports: even, each with the next one for adb. */
const FIRST_PORT = 5554;
const LAST_PORT = 5680;

export interface AndroidDevices {
  /** The emulator command for a new phone on a free port, and the adb serial it will have. */
  command(o: { window: boolean }): Promise<{ argv: string[]; serial: string }>;
  /** A readiness probe for the phone: true once it booted and the app is installed and started (each done once). */
  readiness(serial: string, device: RecipeDevice, cwd: string): () => Promise<boolean>;
  size(serial: string): Promise<{ width: number; height: number }>;
  /** A PNG of the phone's screen, in its pixels. */
  screenshot(serial: string): Promise<Buffer>;
  elements(serial: string, limit: number): Promise<AppNode[]>;
  press(serial: string, id: string): Promise<void>;
  tap(serial: string, x: number, y: number, kind: ClickKind): Promise<void>;
  scroll(serial: string, x: number, y: number, dy: number): Promise<void>;
  type(serial: string, text: string): Promise<void>;
  key(serial: string, combo: string): Promise<void>;
}

/** Where the Android SDK is: ANDROID_HOME (or the older ANDROID_SDK_ROOT), else where Android Studio and Orqestria put it. */
export function androidSdk(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform): string {
  return env.ANDROID_HOME || env.ANDROID_SDK_ROOT || (platform === 'darwin' ? join(home, 'Library', 'Android', 'sdk') : join(home, 'Android', 'Sdk'));
}

/**
 * What a mobile app's build steps (Gradle) need from this computer: the SDK and Java, named in
 * ANDROID_HOME and JAVA_HOME and readable in the sandbox. Java is the person's own, else the one
 * Orqestria's installer put in its folder.
 */
export function androidBuild(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform): { env: Record<string, string>; readPaths: string[] } {
  const sdk = androidSdk(env, home, platform);
  const own = join(home, '.local', 'share', 'orqestria', 'jdk', ...(platform === 'darwin' ? ['Contents', 'Home'] : []));
  const java = env.JAVA_HOME || (existsSync(own) ? own : '');
  return { env: { ANDROID_HOME: sdk, ...(java ? { JAVA_HOME: java } : {}) }, readPaths: [sdk, ...(java ? [java] : [])] };
}

function attribute(tag: string, name: string): string {
  return new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? ''; // keyword-ok: uiautomator XML is machine text
}

const unescape = (text: string) => text.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/**
 * The elements of a uiautomator dump a person can see or use: those with text, a description, or
 * that take a tap. Ids are the node's place in the dump, so they hold until the screen changes.
 */
export function parseElements(xml: string): AppNode[] {
  const nodes: AppNode[] = [];
  let depth = -1;
  let index = -1;
  for (const match of xml.matchAll(/<node\b([^>]*?)(\/?)>|<\/node>/g)) { // keyword-ok: uiautomator XML is machine text
    if (match[0] === '</node>') { depth -= 1; continue; }
    index += 1;
    const tag = match[1]!;
    const level = depth + 1;
    if (match[2] !== '/') depth = level;
    const text = unescape(attribute(tag, 'text'));
    const description = unescape(attribute(tag, 'content-desc'));
    const usable = ['clickable', 'checkable', 'scrollable', 'long-clickable'].some((name) => attribute(tag, name) === 'true');
    if (!text && !description && !usable) continue;
    const bounds = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(attribute(tag, 'bounds')); // keyword-ok: uiautomator XML is machine text
    const role = attribute(tag, 'class').split('.').at(-1) || 'View';
    const editable = role.includes('EditText');
    const node: AppNode = { id: String(index), depth: level, role, enabled: attribute(tag, 'enabled') !== 'false' };
    const title = editable ? description : (text || description);
    if (title) node.title = title;
    if (editable && text) node.value = text;
    if (bounds) {
      const [x1, y1, x2, y2] = bounds.slice(1).map(Number) as [number, number, number, number];
      Object.assign(node, { x: x1, y: y1, width: x2 - x1, height: y2 - y1 });
    }
    nodes.push(node);
  }
  return nodes;
}

/** `input text` takes the device shell's word: spaces as %s, the whole quoted for the shell. */
export function typedText(text: string): string {
  // shortcut: adb's `input text` takes printable ASCII only; other letters need an input method on the phone.
  if (!/^[\x20-\x7e]*$/.test(text)) throw new DomainError('validation_error', m.srv_launch_device_text_ascii()); // keyword-ok: character class, not prose
  return `'${text.replace(/ /g, '%s').replace(/'/g, "'\\''")}'`;
}

const KEYS: Record<string, number> = {
  return: 66, enter: 66, escape: 4, back: 4, tab: 61, delete: 67, backspace: 67, forward_delete: 112, space: 62,
  home: 3, menu: 82, up: 19, down: 20, left: 21, right: 22, page_up: 92, page_down: 93,
};
const MODIFIERS: Record<string, number> = { ctrl: 113, control: 113, shift: 59, alt: 57, option: 57, cmd: 117, meta: 117 };

/** The `input` arguments for a key name or combination (ctrl+a, shift+tab, return). */
export function keyEvents(combo: string): string[] {
  const parts = combo.toLowerCase().split('+').map((part) => part.trim()).filter(Boolean);
  const key = parts.pop();
  const code = key === undefined ? undefined : KEYS[key] ?? (/^[a-z]$/.test(key) ? 29 + key.charCodeAt(0) - 97 : /^[0-9]$/.test(key) ? 7 + Number(key) : undefined); // keyword-ok: key names are machine text
  const modifiers = parts.map((part) => MODIFIERS[part]);
  if (code === undefined || modifiers.some((value) => value === undefined)) throw new DomainError('validation_error', m.srv_launch_app_unknown_key({ combo }));
  return modifiers.length > 0 ? ['keycombination', ...modifiers.map(String), String(code)] : ['keyevent', String(code)];
}

function portFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const server = createServer();
    server.once('error', () => done(false));
    server.listen(port, '127.0.0.1', () => server.close(() => done(true)));
  });
}

/** Linux's hardware virtualization for the phone: in WSL it is there on Windows 11 (nested virtualization). */
function kvmState(): 'ok' | 'missing' | 'denied' {
  if (!existsSync('/dev/kvm')) return 'missing';
  try { accessSync('/dev/kvm', constants.R_OK | constants.W_OK); return 'ok'; } catch { return 'denied'; }
}

export function createAndroidDevices(o: { home: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; run?: Run; portFree?: (port: number) => Promise<boolean>; kvm?: () => 'ok' | 'missing' | 'denied' }): AndroidDevices {
  const exec = o.run ?? run;
  const free = o.portFree ?? portFree;
  /** The last elements read per phone: a press finds its element there. */
  const seen = new Map<string, Map<string, { x: number; y: number }>>();
  const taken = new Set<number>();

  const tools = () => {
    const sdk = androidSdk(o.env ?? process.env, o.home, o.platform ?? process.platform);
    const adb = join(sdk, 'platform-tools', 'adb');
    const emulator = join(sdk, 'emulator', 'emulator');
    if (!existsSync(adb) || !existsSync(emulator)) throw new DomainError('conflict', m.srv_launch_device_no_sdk());
    return { adb, emulator };
  };

  const adb = async (serial: string, args: string[], timeoutMs = CALL_MS) => {
    const result = await exec(tools().adb, ['-s', serial, ...args], timeoutMs);
    if (result.code !== 0) throw new DomainError('conflict', m.srv_launch_device_failed({ detail: (result.stderr.trim() || result.stdout.toString('utf8').trim()).slice(0, 300) || String(result.code) }));
    return result.stdout;
  };
  const shell = (serial: string, args: string[]) => adb(serial, ['shell', ...args]);

  const elements = async (serial: string, limit: number) => {
    const nodes = parseElements((await adb(serial, ['exec-out', 'uiautomator', 'dump', '/dev/tty'])).toString('utf8'));
    seen.set(serial, new Map(nodes.filter((node) => node.x !== undefined).map((node) => [node.id, { x: node.x! + Math.round(node.width! / 2), y: node.y! + Math.round(node.height! / 2) }])));
    return nodes.slice(0, limit);
  };
  const size = async (serial: string) => {
    // The override a test may set comes last.
    const last = [...(await shell(serial, ['wm', 'size'])).toString('utf8').matchAll(/(\d+)x(\d+)/g)].at(-1); // keyword-ok: wm output
    return last ? { width: Number(last[1]), height: Number(last[2]) } : { width: 0, height: 0 };
  };
  const tap = (serial: string, x: number, y: number) => shell(serial, ['input', 'tap', String(Math.round(x)), String(Math.round(y))]);

  return {
    command: async ({ window }) => {
      const { emulator } = tools();
      const env = o.env ?? process.env;
      const linux = (o.platform ?? process.platform) === 'linux';
      if (linux) {
        const kvm = (o.kvm ?? kvmState)();
        if (kvm === 'missing') throw new DomainError('conflict', m.srv_launch_device_no_kvm());
        if (kvm === 'denied') throw new DomainError('conflict', m.srv_launch_device_kvm_denied());
      }
      // Without a display (WSL without WSLg, a server) the phone runs without its window rather than failing.
      const shown = window && !(linux && !env.DISPLAY && !env.WAYLAND_DISPLAY);
      const listed = (await exec(emulator, ['-list-avds'], CALL_MS)).stdout.toString('utf8').split('\n').map((line) => line.trim()).filter((line) => /^[\w.-]+$/.test(line)); // keyword-ok: emulator output
      const avd = listed.includes(ORQESTRIA_PHONE) ? ORQESTRIA_PHONE : listed[0];
      if (!avd) throw new DomainError('conflict', m.srv_launch_device_no_phone());
      for (let port = FIRST_PORT; port <= LAST_PORT; port += 2) {
        if (taken.has(port) || !(await free(port)) || !(await free(port + 1))) continue;
        // The emulator binds the port a moment later: a start right after this one must not pick it too.
        taken.add(port);
        setTimeout(() => taken.delete(port), 60_000).unref();
        return { argv: [emulator, '-avd', avd, '-read-only', '-no-audio', '-no-boot-anim', '-port', String(port), ...(shown ? [] : ['-no-window'])], serial: `emulator-${port}` };
      }
      throw new DomainError('conflict', m.srv_launch_device_no_port());
    },
    readiness: (serial, device, cwd) => {
      let done = false;
      return async () => {
        if (done) return true;
        const booted = await exec(tools().adb, ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], CALL_MS).catch(() => null);
        if (booted?.code !== 0 || booted.stdout.toString('utf8').trim() !== '1') return false;
        const app = resolve(cwd, device.app);
        if (!existsSync(app)) throw new DomainError('conflict', m.srv_launch_device_no_app({ path: device.app }));
        await adb(serial, ['install', '-r', '-t', app], INSTALL_MS);
        const activity = (await shell(serial, ['cmd', 'package', 'resolve-activity', '--brief', device.id])).toString('utf8').trim().split('\n').at(-1)?.trim() ?? '';
        if (!activity.includes('/')) throw new DomainError('conflict', m.srv_launch_device_no_start({ id: device.id }));
        await shell(serial, ['am', 'start', '-W', '-n', activity]);
        done = true;
        return true;
      };
    },
    size,
    screenshot: (serial) => adb(serial, ['exec-out', 'screencap', '-p']),
    elements,
    press: async (serial, id) => {
      const point = seen.get(serial)?.get(id) ?? (await elements(serial, Number.MAX_SAFE_INTEGER), seen.get(serial)?.get(id));
      if (!point) throw new DomainError('not_found', m.srv_launch_app_no_element({ id }));
      await tap(serial, point.x, point.y);
    },
    tap: async (serial, x, y, kind) => {
      if (kind === 'right') { await shell(serial, ['input', 'swipe', ...[x, y, x, y].map((v) => String(Math.round(v))), '700']); return; }
      await tap(serial, x, y);
      if (kind === 'double') await tap(serial, x, y);
    },
    scroll: async (serial, x, y, dy) => {
      // The finger moves the other way: a positive dy (down) swipes up.
      const { height } = await size(serial);
      const to = Math.max(0, Math.min(Math.max(height - 1, 0), y - dy));
      await shell(serial, ['input', 'swipe', String(Math.round(x)), String(Math.round(y)), String(Math.round(x)), String(Math.round(to)), '300']);
    },
    type: async (serial, text) => {
      const lines = text.split('\n');
      for (const [index, line] of lines.entries()) {
        if (line) await shell(serial, ['input', 'text', typedText(line)]);
        if (index < lines.length - 1) await shell(serial, ['input', 'keyevent', '66']);
      }
    },
    key: async (serial, combo) => { await shell(serial, ['input', ...keyEvents(combo)]); },
  };
}
