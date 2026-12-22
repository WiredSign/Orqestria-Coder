/**
 * Native app windows on Linux, and so in Orqestria's WSL distribution on Windows: the X11 side of
 * nativeApp.ts. xdotool finds an app's windows (by the process that owns them) and sends real input
 * events; xwd dumps a window, turned into a PNG here.
 *
 * - An app no person watches (an agent's or a check's start) gets a virtual display of its own (Xvfb):
 *   input there never touches the person's screen, apps started side by side never see each other
 *   (an X server shows every client's windows to every other), and every window on it is that app's,
 *   which matters because many toolkits (Tk, some game engines) do not name the process of a window.
 *   A display whose app is gone serves the next start. The person's Open goes to their display
 *   (WSLg's on Windows 11), or to a virtual one where there is none.
 * - Each process is driven on the display it runs on: its DISPLAY, read from /proc.
 * - Accessibility (AT-SPI) is not read: an app shows no elements, and the agents look and click.
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import type { AppWindow, NativeApps } from './nativeApp.ts';

type Run = (binary: string, args: string[], display?: string) => Promise<{ code: number | null; stdout: Buffer; stderr: string }>;

const CALL_MS = 30_000;
const TOOLS = ['xdotool', 'xwd', 'Xvfb'];
/** Points of one wheel notch: the Mac's scroll takes points. */
const NOTCH = 40;

const run: Run = (binary, args, display) => new Promise((resolve) => {
  execFile(binary, args, { timeout: CALL_MS, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer', env: { ...process.env, ...(display ? { DISPLAY: display } : {}) } }, (error, stdout, stderr) => {
    const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : null) : 0;
    resolve({ code, stdout, stderr: stderr.toString('utf8') });
  });
});

const onPath = (env: NodeJS.ProcessEnv) => (name: string) => (env.PATH ?? '').split(delimiter).some((dir) => dir && existsSync(join(dir, name)));

/** The processes in a process group, its leader first, from /proc. */
async function groupMembers(pgid: number): Promise<number[]> {
  const pids: number[] = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue; // keyword-ok: /proc entry names, machine text
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      // The command name in parentheses may hold spaces: the fields after it are fixed.
      if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]) === pgid) pids.push(Number(entry));
    } catch { /* A process that ended meanwhile. */ }
  }
  return [pgid, ...pids.filter((pid) => pid !== pgid)];
}

/** Whether any process runs with this DISPLAY. */
function displayUsed(display: string): boolean {
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue; // keyword-ok: /proc entry names, machine text
    if (processDisplay(Number(entry)) === display) return true;
  }
  return false;
}

function processDisplay(pid: number): string | null {
  try {
    const entry = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').find((line) => line.startsWith('DISPLAY='));
    return entry ? entry.slice('DISPLAY='.length) : null;
  } catch { return null; }
}

const KEY_NAMES: Record<string, string> = {
  return: 'Return', enter: 'Return', escape: 'Escape', esc: 'Escape', tab: 'Tab', space: 'space', backspace: 'BackSpace', delete: 'BackSpace',
  forwarddelete: 'Delete', left: 'Left', right: 'Right', up: 'Up', down: 'Down', home: 'Home', end: 'End', pageup: 'Prior', pagedown: 'Next',
};
// An app's shortcuts take Ctrl on Linux where they take Cmd on a Mac.
const MODIFIERS: Record<string, string> = { cmd: 'ctrl', command: 'ctrl', ctrl: 'ctrl', control: 'ctrl', shift: 'shift', alt: 'alt', option: 'alt', opt: 'alt', super: 'super' };

/** A key combination as the agents write it (cmd+s, shift+tab, return), named the way xdotool takes it. */
export function xdotoolKeys(combo: string): string {
  const parts = combo.toLowerCase().split('+').map((part) => part.trim()).filter(Boolean);
  const key = parts.pop() ?? '';
  const named = KEY_NAMES[key] ?? (/^f([1-9]|1[0-2])$/.test(key) ? key.toUpperCase() : /^[a-z0-9]$|^[-=[\];',./`\\]$/.test(key) ? key : null); // keyword-ok: key names, machine text
  const modifiers = parts.map((part) => MODIFIERS[part]);
  if (!named || modifiers.some((modifier) => !modifier)) throw new DomainError('validation_error', m.srv_launch_app_unknown_key({ combo }));
  return [...modifiers, named].join('+');
}

/** A PNG of an X window dump (ZPixmap, 24 or 32 bits a pixel, true colour), the form xwd writes. */
export function xwdToPng(dump: Buffer): Buffer {
  const field = (index: number) => dump.readUInt32BE(index * 4);
  const [headerSize, format, width, height, byteOrder, bitsPerPixel, bytesPerLine] = [field(0), field(2), field(4), field(5), field(7), field(11), field(12)];
  const masks = [field(14), field(15), field(16)];
  if (format !== 2 || (bitsPerPixel !== 32 && bitsPerPixel !== 24)) throw new DomainError('conflict', m.srv_launch_app_failed({ detail: `xwd ${format}/${bitsPerPixel}` }));
  const data = headerSize + field(19) * 12;
  const shifts = masks.map((mask) => (mask ? 31 - Math.clz32(mask & -mask) : 0));
  const step = bitsPerPixel / 8;
  const rows = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const out = y * (1 + width * 3);
    for (let x = 0; x < width; x++) {
      const at = data + y * bytesPerLine + x * step;
      const pixel = step === 4 ? (byteOrder === 0 ? dump.readUInt32LE(at) : dump.readUInt32BE(at)) : (byteOrder === 0 ? dump.readUIntLE(at, 3) : dump.readUIntBE(at, 3));
      masks.forEach((mask, channel) => { rows[out + 1 + x * 3 + channel] = ((pixel & mask) >>> shifts[channel]!) & 0xff; });
    }
  }
  const chunk = (type: string, body: Buffer) => {
    const head = Buffer.concat([Buffer.from(type, 'latin1'), body]);
    const size = Buffer.alloc(4); size.writeUInt32BE(body.length);
    const check = Buffer.alloc(4); check.writeUInt32BE(crc32(head));
    return Buffer.concat([size, head, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

/** Starts an X server and resolves once it takes clients; false when it could not. */
async function startXvfb(argv: string[]): Promise<boolean> {
  const display = argv[1]!.slice(1);
  const child = spawn(argv[0]!, argv.slice(1), { stdio: 'ignore', detached: true });
  child.unref();
  let ended = false;
  child.once('exit', () => { ended = true; });
  child.once('error', () => { ended = true; });
  process.once('exit', () => { try { child.kill(); } catch { /* Already gone. */ } });
  for (let waited = 0; waited < 10_000 && !ended; waited += 100) {
    if (existsSync(`/tmp/.X11-unix/X${display}`)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

export function createLinuxApps(o: {
  env?: NodeJS.ProcessEnv; run?: Run; has?: (name: string) => boolean;
  members?: (pgid: number) => Promise<number[]>; displayOf?: (pid: number) => string | null;
  startServer?: (argv: string[]) => Promise<boolean>; free?: (display: number) => boolean;
  used?: (display: string) => boolean; now?: () => number;
}): NativeApps {
  const env = o.env ?? process.env;
  const exec = o.run ?? run;
  const has = o.has ?? onPath(env);
  const members = o.members ?? groupMembers;
  const displayOf = o.displayOf ?? processDisplay;
  const startServer = o.startServer ?? startXvfb;
  const free = o.free ?? ((n: number) => !existsSync(`/tmp/.X11-unix/X${n}`) && !existsSync(`/tmp/.X${n}-lock`));
  const used = o.used ?? displayUsed;
  const now = o.now ?? Date.now;
  const windowDisplays = new Map<number, string>();
  /** Orqestria's virtual displays, each with the time until which it is held for the start it was handed to. */
  const virtuals = new Map<string, number>();
  /** A start takes a moment to run with its DISPLAY: until then the display stays its. */
  const HELD_MS = 60_000;
  let starting: Promise<string> | null = null;

  const tools = () => {
    const missing = TOOLS.filter((name) => !has(name));
    if (missing.length) throw new DomainError('conflict', m.srv_launch_app_linux_tools({ programs: missing.join(', ') }));
  };
  const xdotool = async (display: string, args: string[]) => {
    tools();
    const result = await exec('xdotool', args, display);
    if (result.code !== 0) throw new DomainError('conflict', m.srv_launch_app_failed({ detail: (result.stderr.trim() || `xdotool ${args[0]}`).slice(0, 300) }));
    return result.stdout.toString('utf8');
  };
  const displayFor = (pid: number) => {
    const display = displayOf(pid);
    if (!display) throw new DomainError('conflict', m.srv_launch_app_failed({ detail: 'DISPLAY' }));
    return display;
  };
  const windowsOf = async (pid: number, display: string): Promise<number[]> => {
    tools();
    const found = await exec('xdotool', ['search', '--onlyvisible', '--pid', String(pid)], display);
    // xdotool says 1 when there is no such window.
    return found.code === 0 ? found.stdout.toString('utf8').split('\n').map(Number).filter((id) => Number.isInteger(id) && id > 0) : [];
  };
  const focusOn = async (pid: number) => {
    const display = displayFor(pid);
    const [window] = await windowsOf(pid, display);
    if (window !== undefined) await xdotool(display, ['windowfocus', '--sync', String(window)]);
    return display;
  };

  return {
    display: async (shown) => {
      if (shown && env.DISPLAY) return env.DISPLAY;
      tools();
      // One at a time: two starts at once must not take the same display.
      while (starting) await starting.catch(() => undefined);
      const idle = [...virtuals].find(([display, heldUntil]) => heldUntil <= now() && !used(display))?.[0];
      if (idle) { virtuals.set(idle, now() + HELD_MS); return idle; }
      starting = (async () => {
        for (let n = 99; n < 200; n++) {
          if (!free(n) || virtuals.has(`:${n}`)) continue;
          if (await startServer(['Xvfb', `:${n}`, '-screen', '0', '1440x900x24', '-nolisten', 'tcp'])) return `:${n}`;
        }
        throw new DomainError('conflict', m.srv_launch_app_failed({ detail: 'Xvfb' }));
      })();
      try {
        const display = await starting;
        virtuals.set(display, now() + HELD_MS);
        return display;
      } finally { starting = null; }
    },
    access: async () => { tools(); return { accessibility: true, screen: true }; },
    ownLauncher: async () => null,
    windows: async (pgid) => {
      tools();
      const found: AppWindow[] = [];
      const add = async (id: number, pid: number, display: string) => {
        const shape = Object.fromEntries((await xdotool(display, ['getwindowgeometry', '--shell', String(id)])).split('\n').map((line) => line.split('=')));
        const title = (await xdotool(display, ['getwindowname', String(id)])).trim();
        windowDisplays.set(id, display);
        found.push({ id, pid, title, x: Number(shape.X), y: Number(shape.Y), width: Number(shape.WIDTH), height: Number(shape.HEIGHT) });
      };
      const displays = new Map<string, number>();
      for (const pid of await members(pgid)) {
        const display = displayOf(pid);
        if (!display) continue;
        if (!displays.has(display)) displays.set(display, pid);
        for (const id of await windowsOf(pid, display)) await add(id, pid, display);
      }
      // A display of the app's own holds its windows only: those that name no process are its too (named ones: a toolkit's
      // unnamed helper windows cover the screen).
      for (const [display, pid] of displays) {
        if (found.length || !virtuals.has(display)) continue;
        const listed = await exec('xdotool', ['search', '--onlyvisible', '--maxdepth', '1', '--name', '.'], display);
        for (const id of listed.code === 0 ? listed.stdout.toString('utf8').split('\n').map(Number).filter((id) => Number.isInteger(id) && id > 0) : []) await add(id, pid, display);
      }
      return found;
    },
    screenshot: async (windowId) => {
      tools();
      const dump = await exec('xwd', ['-silent', '-id', String(windowId)], windowDisplays.get(windowId));
      if (dump.code !== 0) throw new DomainError('conflict', m.srv_launch_app_failed({ detail: (dump.stderr.trim() || 'xwd').slice(0, 300) }));
      return xwdToPng(dump.stdout);
    },
    tree: async () => [],
    press: async (_pid, elementId) => { throw new DomainError('not_found', m.srv_launch_app_no_element({ id: elementId })); },
    click: async (pid, x, y, kind, focus) => {
      const display = focus ? await focusOn(pid) : displayFor(pid);
      await xdotool(display, ['mousemove', '--sync', String(Math.round(x)), String(Math.round(y)), 'click', ...(kind === 'double' ? ['--repeat', '2'] : []), kind === 'right' ? '3' : '1']);
    },
    scroll: async (pid, x, y, dy) => {
      const notches = Math.min(50, Math.max(1, Math.round(Math.abs(dy) / NOTCH)));
      await xdotool(displayFor(pid), ['mousemove', '--sync', String(Math.round(x)), String(Math.round(y)), 'click', '--repeat', String(notches), dy < 0 ? '4' : '5']);
    },
    type: async (pid, text) => { await xdotool(await focusOn(pid), ['type', '--delay', '8', '--', text]); },
    key: async (pid, combo) => {
      const keys = xdotoolKeys(combo);
      await xdotool(await focusOn(pid), ['key', '--', keys]);
    },
    focus: async (pid) => { await focusOn(pid); },
  };
}
