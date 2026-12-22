import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { DomainError } from '../src/errors.ts';
import { createLinuxApps, xdotoolKeys, xwdToPng } from '../src/launch/linuxApps.ts';

/** An X window dump of `pixels` (0xRRGGBB, one row), 32 bits a pixel, least significant byte first. */
function xwd(pixels: number[]): Buffer {
  const name = Buffer.from('w\0');
  const header = Buffer.alloc(100);
  const fields = [100 + name.length, 7, 2, 24, pixels.length, 1, 0, 0, 32, 0, 32, 32, pixels.length * 4, 4, 0xff0000, 0xff00, 0xff, 8, 0, 0, pixels.length, 1, 0, 0, 0];
  fields.forEach((value, index) => header.writeUInt32BE(value, index * 4));
  const data = Buffer.alloc(pixels.length * 4);
  pixels.forEach((pixel, index) => data.writeUInt32LE(pixel, index * 4));
  return Buffer.concat([header, name, data]);
}

type Call = { binary: string; args: string[]; display?: string };

function fake(answer: (call: Call) => { code?: number; stdout?: string | Buffer } = () => ({})) {
  const calls: Call[] = [];
  const apps = createLinuxApps({
    env: { PATH: '/usr/bin', DISPLAY: ':0' },
    has: () => true,
    displayOf: () => ':7',
    members: async (pgid) => [pgid, pgid + 1],
    run: async (binary, args, display) => {
      calls.push({ binary, args, ...(display ? { display } : {}) });
      const { code = 0, stdout = '' } = answer({ binary, args, display });
      return { code, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout), stderr: '' };
    },
  });
  return { apps, calls };
}

describe('native app windows on Linux (and so in Windows WSL)', () => {
  it('turns an X window dump into a PNG of the same pixels', () => {
    const png = xwdToPng(xwd([0x112233, 0xaabbcc]));
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([2, 1]);
    const at = png.indexOf('IDAT');
    const rows = inflateSync(png.subarray(at + 4, at + 4 + png.readUInt32BE(at - 4)));
    expect([...rows]).toEqual([0, 0x11, 0x22, 0x33, 0xaa, 0xbb, 0xcc]);
  });

  it('finds the windows of every process of the app, on the display each runs on', async () => {
    const { apps, calls } = fake(({ args }) => {
      if (args[0] === 'search') return args.at(-1) === '41' ? { stdout: '83886082\n' } : { code: 1 };
      if (args[0] === 'getwindowgeometry') return { stdout: 'WINDOW=83886082\nX=10\nY=20\nWIDTH=640\nHEIGHT=480\nSCREEN=0\n' };
      return { stdout: 'Tide planner\n' };
    });
    expect(await apps.windows(40)).toEqual([{ id: 83886082, pid: 41, title: 'Tide planner', x: 10, y: 20, width: 640, height: 480 }]);
    expect(calls.every((call) => call.binary === 'xdotool' && call.display === ':7')).toBe(true);
  });

  it('takes every window of an app\'s own display when its toolkit does not say which process owns it', async () => {
    const apps = createLinuxApps({ env: {}, has: () => true, startServer: async () => true, free: () => true, used: () => false,
      members: async (pgid) => [pgid], displayOf: () => ':99',
      run: async (_binary, args) => {
        if (args.includes('--pid')) return { code: 1, stdout: Buffer.from(''), stderr: '' };
        if (args[0] === 'search') return { code: 0, stdout: Buffer.from(args.includes('--maxdepth') ? '9\n' : ''), stderr: '' };
        if (args[0] === 'getwindowgeometry') return { code: 0, stdout: Buffer.from('X=0\nY=0\nWIDTH=320\nHEIGHT=160\n'), stderr: '' };
        return { code: 0, stdout: Buffer.from('Tide planner'), stderr: '' };
      } });
    // On a display of another's (the person's) a window that names no process stays unknown.
    expect(await apps.windows(40)).toEqual([]);
    expect(await apps.display(false)).toBe(':99');
    expect(await apps.windows(40)).toEqual([{ id: 9, pid: 40, title: 'Tide planner', x: 0, y: 0, width: 320, height: 160 }]);
  });

  it('clicks, scrolls, types and presses keys with real input events on the app\'s display', async () => {
    const { apps, calls } = fake(({ args }) => (args[0] === 'search' ? { stdout: '5\n' } : {}));
    await apps.click(41, 110, 220, 'double', false, 5);
    await apps.scroll(41, 110, 220, 200, 5);
    await apps.type(41, 'Tide 3.2 m');
    await apps.key(41, 'cmd+s');
    const sent = calls.filter((call) => call.args[0] !== 'search').map((call) => call.args.join(' '));
    expect(sent).toEqual([
      'mousemove --sync 110 220 click --repeat 2 1',
      'mousemove --sync 110 220 click --repeat 5 5',
      'windowfocus --sync 5',
      'type --delay 8 -- Tide 3.2 m',
      'windowfocus --sync 5',
      'key -- ctrl+s',
    ]);
  });

  it('names keys the way xdotool does, and refuses one it does not know', () => {
    expect(xdotoolKeys('shift+tab')).toBe('shift+Tab');
    expect(xdotoolKeys('return')).toBe('Return');
    expect(xdotoolKeys('option+left')).toBe('alt+Left');
    expect(xdotoolKeys('f5')).toBe('F5');
    expect(() => xdotoolKeys('cmd+warp')).toThrow(DomainError);
  });

  it('gives each app no person watches a display of its own, used again once its app is gone', async () => {
    const started: string[][] = [];
    let now = 0;
    const used = new Set<string>();
    const apps = createLinuxApps({ env: { DISPLAY: ':0' }, has: () => true, startServer: async (argv) => { started.push(argv); return true; },
      free: (n) => n >= 101, used: (display) => used.has(display), now: () => now });
    expect(await apps.display(true)).toBe(':0');
    expect(await apps.display(false)).toBe(':101');
    // Handed out a moment ago, its app not started yet: the next start gets another.
    expect(await apps.display(false)).toBe(':102');
    now = 120_000;
    used.add(':101');
    expect(await apps.display(false)).toBe(':102');
    expect(started.map((argv) => argv[1])).toEqual([':101', ':102']);
    expect(started[0]).toEqual(['Xvfb', ':101', '-screen', '0', '1440x900x24', '-nolisten', 'tcp']);
    // No display of the person's (WSL without its window support): the app still runs, on Orqestria's.
    const headless = createLinuxApps({ env: {}, has: () => true, startServer: async () => true, free: () => true, used: () => false });
    expect(await headless.display(true)).toBe(':99');
  });

  it('says which programs to install when the X tools are missing, and reads no elements', async () => {
    const apps = createLinuxApps({ env: {}, has: (name) => name !== 'xdotool' });
    await expect(apps.windows(40)).rejects.toThrow(/xdotool/);
    expect(await fake().apps.tree(41)).toEqual([]);
    expect(await fake().apps.ownLauncher()).toBeNull();
  });
});
