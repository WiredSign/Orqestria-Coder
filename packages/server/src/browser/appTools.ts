/**
 * The native app tools of the `orqestria_browser` server: a run of a project whose launch recipe
 * starts a native app (a service of kind `app`) opens that app the way Open project does, from a
 * copy of its folder, then sees and drives its window. Every call acts on that run's own app only:
 * the helper posts events to the app's processes, never to the person's frontmost app or cursor.
 * A mobile app (a service with a `device`) runs on a virtual phone of the run's own, driven through adb.
 * Tool texts are model input: English, not translated.
 */
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import type { AndroidDevices } from '../launch/androidDevice.ts';
import type { AppNode, AppWindow, ClickKind, NativeApps } from '../launch/nativeApp.ts';
import type { BrowserRunContext } from './mcpServer.ts';
import type { BrowserTool } from './tools.ts';

/** One run's app: started for it, given back when the run ends. */
/** A run's app: its process group, and for a mobile app the adb serial of its phone. */
export interface RunApp { pgid: number; device?: string }

export interface RunApps {
  /** Whether the run's project starts a native app (its launch recipe has a service of kind `app`, a phone too). */
  offered(ctx: BrowserRunContext): boolean;
  /** Starts the app for the run, or gives the one it already started. */
  open(ctx: BrowserRunContext, signal?: AbortSignal): Promise<RunApp>;
  /** The run's app, or null when it opened none (or it ended). */
  current(ctx: BrowserRunContext): Promise<RunApp | null>;
  close(ctx: BrowserRunContext): Promise<void>;
  native: NativeApps;
  /** Virtual phones, for a mobile app. */
  devices?: AndroidDevices;
}

const READS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const X = { type: 'number', description: 'Points from the window\'s left edge (on a phone, its pixels), as app_screenshot and app_elements give them.' }; // i18n-ignore: model input
const Y = { type: 'number', description: 'Points from the window\'s top edge.' }; // i18n-ignore: model input
const FOCUS = { type: 'boolean', description: 'Bring the app to the front first. Needed only for menu shortcuts and apps (games) that ignore input in the background; it takes the person\'s screen focus, so use it only when the plain call did nothing.' }; // i18n-ignore: model input

function tool(name: string, description: string, properties: Record<string, object>, required: string[]): BrowserTool {
  // A run of the app changes nothing in the run's folder (it runs from a copy), so reviewers may use these too.
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, annotations: READS };
}

export const APP_TOOLS: BrowserTool[] = [
  tool('app_open', 'Starts this project\'s native app the way Open project does, from a copy of your folder, and returns its window (title and size in points). Reuses the app this run already opened. On a Mac the window appears on the person\'s screen, on Linux on a display of its own; your clicks and keys go to the app only. A mobile app starts on a virtual phone of your own, without a window: its size is in the phone\'s pixels, and app_click taps.', {}, []), // i18n-ignore: model input
  tool('app_screenshot', 'Takes a picture of the app\'s window. The image may have more pixels than the window has points (a Retina screen): the answer says the scale; divide image pixels by it to get the points the other tools take.', {}, []), // i18n-ignore: model input
  tool('app_elements', 'Reads the app\'s accessibility tree: each element\'s id, role, title, value and frame in window points. Ids come from the latest read: read again after the app changes. An app may show no elements here (a game that draws everything itself, or an app that keeps its accessibility closed in the sandbox): then look with app_screenshot and drive it with app_type, app_key and app_click.', { limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Most elements to return (default 300).' } }, []), // i18n-ignore: model input
  tool('app_press', 'Presses an element (a button, a menu item, a checkbox) by its id from app_elements. Works while the app is in the background.', { id: { type: 'string', description: 'An element id from the latest app_elements, e.g. 0.0.2.1.' } }, ['id']), // i18n-ignore: model input
  tool('app_click', 'Clicks at a point of the window. A control there is pressed directly; anything else (a game\'s canvas) gets real mouse events.', { x: X, y: Y, button: { type: 'string', enum: ['left', 'right', 'double'], description: 'Default left.' }, focus: FOCUS }, ['x', 'y']), // i18n-ignore: model input
  tool('app_scroll', 'Scrolls at a point of the window; positive dy scrolls down.', { x: X, y: Y, dy: { type: 'number', description: 'Points to scroll, e.g. 200.' } }, ['x', 'y', 'dy']), // i18n-ignore: model input
  tool('app_type', 'Types text into the app\'s focused field.', { text: { type: 'string', description: 'At most 2000 characters.' } }, ['text']), // i18n-ignore: model input
  tool('app_key', 'Presses a key or a combination, e.g. return, escape, tab, left, cmd+s, shift+tab.', { combo: { type: 'string' }, focus: FOCUS }, ['combo']), // i18n-ignore: model input
  tool('app_close', 'Stops the app this run opened. Close it when you are done.', {}, []), // i18n-ignore: model input
];

export const APP_TOOL_NAMES = new Set(APP_TOOLS.map((t) => t.name));

/** The line the model reads about these tools. */
export const APP_PROMPT_LINE = 'This project is a native or mobile app: open it with app_open, look at it with app_screenshot and app_elements, and drive it with app_press, app_click, app_type, app_key and app_scroll, the way a person would, to check your work. Close it with app_close when you are done.'; // i18n-ignore: model input

type Content = Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;

function number(args: Record<string, unknown>, name: string): number {
  const value = args[name];
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 100_000) throw new DomainError('validation_error', m.srv_mcp_browser_bad_argument({ name }));
  return value;
}

function string(args: Record<string, unknown>, name: string, max: number): string {
  const value = args[name];
  if (typeof value !== 'string' || !value || value.length > max) throw new DomainError('validation_error', m.srv_mcp_browser_bad_argument({ name }));
  return value;
}

/** A PNG's width, from its header. */
function pngWidth(png: Buffer): number {
  return png.length > 24 ? png.readUInt32BE(16) : 0;
}

/** What the app tools act on: a native app's window, or a phone's screen. Coordinates are its own, from its top-left corner. */
interface Screen {
  title: string;
  width: number;
  height: number;
  screenshot(): Promise<Buffer>;
  elements(limit: number): Promise<AppNode[]>;
  press(id: string): Promise<void>;
  click(x: number, y: number, kind: ClickKind, focus: boolean): Promise<void>;
  scroll(x: number, y: number, dy: number): Promise<void>;
  type(text: string): Promise<void>;
  key(combo: string, focus: boolean): Promise<void>;
}

/** The app's frontmost window: the largest one, as an app's main window usually is. */
async function windowOf(apps: RunApps, pgid: number): Promise<AppWindow> {
  const windows = await apps.native.windows(pgid);
  const main = [...windows].sort((a, b) => b.width * b.height - a.width * a.height)[0];
  if (!main) throw new DomainError('conflict', m.srv_launch_app_no_window_now());
  return main;
}

function relative(node: AppNode, window: AppWindow): AppNode {
  if (node.x === undefined || node.y === undefined) return node;
  return { ...node, x: Math.round(node.x - window.x), y: Math.round(node.y - window.y), width: Math.round(node.width ?? 0), height: Math.round(node.height ?? 0) };
}

async function screenOf(apps: RunApps, running: RunApp): Promise<Screen> {
  if (running.device) {
    const serial = running.device;
    const phone = apps.devices;
    if (!phone) throw new DomainError('conflict', m.srv_launch_device_no_sdk());
    const { width, height } = await phone.size(serial);
    return {
      title: `Android phone ${serial}`, width, height, // i18n-ignore: model input
      screenshot: () => phone.screenshot(serial),
      elements: (limit) => phone.elements(serial, limit),
      press: (id) => phone.press(serial, id),
      click: (x, y, kind) => phone.tap(serial, x, y, kind),
      scroll: (x, y, dy) => phone.scroll(serial, x, y, dy),
      type: (text) => phone.type(serial, text),
      key: (combo) => phone.key(serial, combo),
    };
  }
  const window = await windowOf(apps, running.pgid);
  const native = apps.native;
  // The helper takes screen points; the tools take points of the window.
  const pids = [...new Set([window.pid, running.pgid])];
  return {
    title: window.title, width: window.width, height: window.height,
    screenshot: () => native.screenshot(window.id),
    elements: async (limit) => (await Promise.all(pids.map((p) => native.tree(p, limit).catch(() => [] as AppNode[])))).flat().slice(0, limit).map((node) => relative(node, window)),
    press: (id) => native.press(window.pid, id),
    click: (x, y, kind, focus) => native.click(window.pid, window.x + x, window.y + y, kind, focus, window.id),
    scroll: (x, y, dy) => native.scroll(window.pid, window.x + x, window.y + y, dy, window.id),
    type: (text) => native.type(window.pid, text),
    key: async (combo, focus) => { if (focus) await native.focus(window.pid); await native.key(window.pid, combo); },
  };
}

/** A picture of the run's app for the person's live view; it changes nothing in the app. */
export async function appPicture(apps: RunApps, running: RunApp): Promise<Buffer> {
  return (await screenOf(apps, running)).screenshot();
}

/** Brings the run's app window to the front for the person; a phone's screen has no window to raise. */
export async function showApp(apps: RunApps, running: RunApp): Promise<void> {
  if (running.device) return;
  await apps.native.focus((await windowOf(apps, running.pgid)).pid);
}

/** Runs one app tool for the run; the answer is the MCP content. */
export async function callAppTool(apps: RunApps, ctx: BrowserRunContext, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Content> {
  const json = (data: object): Content => [{ type: 'text', text: JSON.stringify(data) }];
  if (name === 'app_open') {
    const screen = await screenOf(apps, await apps.open(ctx, signal));
    return json({ title: screen.title, width: screen.width, height: screen.height });
  }
  if (name === 'app_close') {
    await apps.close(ctx);
    return json({ closed: true });
  }
  const running = await apps.current(ctx);
  if (!running) throw new DomainError('conflict', m.srv_launch_app_not_open());
  const screen = await screenOf(apps, running);
  switch (name) {
    case 'app_screenshot': {
      const png = await screen.screenshot();
      const scale = screen.width > 0 ? Math.round((pngWidth(png) / screen.width) * 100) / 100 : 1;
      return [
        { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
        { type: 'text', text: JSON.stringify({ title: screen.title, width: screen.width, height: screen.height, scale }) },
      ];
    }
    case 'app_elements': {
      const limit = args.limit === undefined ? 300 : Math.max(1, Math.min(1000, Math.round(number(args, 'limit'))));
      return json({ window: { title: screen.title, width: screen.width, height: screen.height }, elements: await screen.elements(limit) });
    }
    case 'app_press':
      await screen.press(string(args, 'id', 200));
      return json({ ok: true });
    case 'app_click': {
      const button = args.button === undefined ? 'left' : string(args, 'button', 10);
      if (!['left', 'right', 'double'].includes(button)) throw new DomainError('validation_error', m.srv_mcp_browser_bad_argument({ name: 'button' }));
      await screen.click(number(args, 'x'), number(args, 'y'), button as ClickKind, args.focus === true);
      return json({ ok: true });
    }
    case 'app_scroll':
      await screen.scroll(number(args, 'x'), number(args, 'y'), number(args, 'dy'));
      return json({ ok: true });
    case 'app_type':
      await screen.type(string(args, 'text', 2000));
      return json({ ok: true });
    case 'app_key':
      await screen.key(string(args, 'combo', 60), args.focus === true);
      return json({ ok: true });
    default:
      throw new DomainError('not_found', m.srv_mcp_internal_unknown_tool({ name }));
  }
}
