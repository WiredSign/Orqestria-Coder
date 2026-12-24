/**
 * Preview: screenshots of what a work item built, so the person sees it (MASTER-PRD approval gates:
 * "previews/diffs"). After the tests, the orchestrator itself, not an agent, starts the project's
 * dev server in the task worktree, opens the screens the lead named in its summary in the
 * installed Google Chrome (playwright-core, no browser download) and keeps the pictures as
 * attachments of the preview. An agent's word is not evidence; a picture of the running code is.
 *
 * Screenshots are on by default (System settings: previews.enabled). A project is previewed
 * by its settings.preview, or when it is detected: a package.json whose "dev" script runs a
 * known front-end tool. settings.preview = false turns it off for the project.
 *
 *   "preview": { "command": ["npm", "run", "dev"], "url": "http://localhost:{port}",
 *                "setup": ["npm", "ci"], "paths": ["/"], "mobile": false, "readyTimeoutSeconds": 90 }
 *
 * A page that adapts to the screen (it has a viewport meta tag) is checked at desktop, tablet and phone size;
 * "mobile": false keeps the project to the desktop size, true checks every page at every size.
 *
 * Every field is optional; an object without a command uses the detected one. {port} is a free
 * port Orqestria picks, also given to the server as PORT. Without a url the first local address
 * the server prints is used (Vite, Next and most dev servers print one), else localhost:{port}.
 *
 * The worktree is left as it was found: a worktree has no node_modules, so the project's own is
 * linked in for the preview and removed after it, and files the dev server wrote are put back.
 *
 * On Windows the person's own commands (preview.command, preview.setup) start through
 * resolveCommand, which finds `npm` as `npm.cmd` and runs any other batch file through cmd.exe
 * with every argument escaped; no shell is involved otherwise. The dev server is stopped as a tree
 * (taskkill), and not at all once it has exited, when its pid may belong to another program.
 *
 * The pictures go where the person looks: the task's Screenshots tab (every preview) and its
 * attachments (the latest one), the Agent Hub conversation of a task given there, and the work
 * item's implementation note in the Knowledge Base.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { lstat, rm, stat, symlink, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, relative, resolve, win32 } from 'node:path';
import { isolatedAgentEnvironment, resolveCommand, runProcess, stopGroup } from '@orqestria/providers';
import { maskKeys } from './execution/backend.ts';
import { m } from '@orqestria/i18n';
import type { ProviderProbeRunner } from './execution/providerProbe.ts';
import type { BlockShape } from './workflow/blockRetry.ts';
import { programAccess, projectEnvironment } from './launch/programs.ts';
import { MAX_WORK_ITEM_ATTACHMENTS, type Attachment, type AttachmentStore } from './attachments.ts';
import { now, type Db } from './db.ts';
import { git, noHooksConfig } from './git.ts';
import { KeyedMutex } from './locks.ts';
import type { Project } from './projects.ts';
import type { SettingsStore } from './settings.ts';
import { MAX_BROWSER_STEPS, stepOf } from './roadmap/checks.ts';
import type { BrowserStep } from './roadmap/types.ts';
import { LAYOUT_PROBE, type LayoutFinding } from './layoutProbe.ts';

/** The fenced block a lead ends its summary with to name the screens to photograph. */
export const SCREENS_FENCE = 'orqestria-screens';
/** The block as the lead prompt and the retry show it (blockRetry.ts); [] is valid for a change with no screen. */
export const SCREENS_BLOCK: BlockShape = {
  fence: SCREENS_FENCE,
  example: '[{"path": "/settings?tab=appearance", "title": "Settings with the new dark mode switch", "click": ["text=Dark mode"], "waitFor": "#theme-preview", "expectText": "Dark mode is on"}]',
};
export const MAX_SCREENS = 10;
const MAX_CLICKS = 5;
const DEFAULT_READY_MS = 90_000;
const SETUP_TIMEOUT_MS = 10 * 60_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
/** A long page is cut here: the top of it is what the person needs to see. */
const MAX_SHOT_HEIGHT = 4000;
const LOG_KEEP = 64 * 1024;

/** Tools whose "dev" script serves pages a browser can show. */
const FRONT_END = ['vite', 'next', 'nuxt', 'react-scripts', 'astro', '@sveltejs/kit', '@angular/cli', '@vue/cli-service', 'parcel', 'webpack-dev-server', 'gatsby', '@remix-run/dev', '@react-router/dev', 'vitepress', '@docusaurus/core'];
const FRONT_END_SCRIPT = /\b(vite|next|nuxi?|react-scripts|astro|ng serve|vue-cli-service|parcel|webpack(-dev-server| serve)|gatsby|remix|react-router|vitepress|docusaurus)\b/;

const VIEWPORTS = {
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
  tablet: { viewport: { width: 768, height: 1024 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
  mobile: { viewport: { width: 375, height: 812 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
} as const;

export type Viewport = keyof typeof VIEWPORTS;
export const SIZES = Object.keys(VIEWPORTS) as Viewport[];

/** false: desktop only; true: every page at every size; 'responsive': the smaller sizes for pages that adapt to them. */
export type SmallSizes = boolean | 'responsive';
export const smallSizes = (mobile: unknown): SmallSizes => (typeof mobile === 'boolean' ? mobile : 'responsive');
/** What a capture is asked for, from how the project treats small sizes. */
export const sizesFor = (mobile: SmallSizes): Pick<CaptureInput, 'viewports' | 'everySize'> => ({ viewports: mobile === false ? ['desktop'] : SIZES, ...(mobile === true ? { everySize: true as const } : {}) });

/** The states of a screen worth opening. `success` is the app's real answer, so it is never made up. */
export const SCREEN_STATES = ['success', 'empty', 'loading', 'error', 'extreme'] as const;
export type ScreenState = (typeof SCREEN_STATES)[number];
export const MAX_RESPONSES = 5;
/** An answer given to the page's own request (fetch or XHR) to `url`, a path, instead of the server's. */
export interface ScreenResponse { url: string; status?: number; json?: unknown; hold?: true }

export interface PreviewSettings {
  command: string[];
  url: string | null;
  setup: string[] | null;
  /** Pages photographed when the lead names none. */
  paths: string[];
  mobile: SmallSizes;
  readyTimeoutMs: number;
  source: 'settings' | 'detected';
}

export interface Screen {
  path: string;
  title: string;
  /** Selectors clicked in order before the picture (a tab, a button that opens a dialog). */
  click: string[];
  /** Selector awaited after the clicks and before the picture. */
  waitFor: string | null;
  /** Optional interactive DOM selector that must be visible after interactions settle. */
  expectSelector?: string;
  /** Optional text content that must be visible after interactions settle. */
  expectText?: string;
  /** The HTTP status the page should answer with, when the screen is an error page; any success otherwise. */
  expectStatus?: number;
  /** What a person does on the page before the picture, as a Roadmap browser check writes it (fill, select, press…); run after `click`. */
  steps?: BrowserStep[];
  state?: ScreenState;
  /** How the page's requests are answered to reach the state; not for `success`. */
  responses?: ScreenResponse[];
  /** The sizes the screen is made for; every size of the project when absent. */
  sizes?: Viewport[];
  /** Why the declaration cannot be used as written; the screen then counts as not shown. */
  invalid?: string;
  /** Photographed signed in: as the first test user (true), or as the user of the role it names (roadmap/login.ts). */
  signedIn?: true | string;
}

export interface Shot {
  screen: Screen;
  viewport: Viewport;
  url: string;
  png: Buffer | null;
  status: number | null;
  error: string | null;
  consoleErrors: string[];
  /** Errors the page threw and did not catch (`pageerror`), apart from what it logged: the try-out sends these back (tryout.ts). */
  pageErrors?: string[];
  /** Failed interactive DOM assertions (`expectSelector` / `expectText`) on developer-named screens. */
  assertionErrors?: string[];
  /** Layout problems measured on the page (layoutProbe.ts); absent when the page could not be measured. */
  layout?: LayoutFinding[];
}

export interface CaptureInput {
  baseUrl: string;
  screens: Screen[];
  viewports: Viewport[];
  /** Also the smaller sizes of pages that do not adapt to them. */
  everySize?: true;
  signal: AbortSignal;
  /** For screens marked signedIn: the steps that sign in with the run's test sign-in (roadmap/login.ts), or why there are none. */
  signIn?: { steps: BrowserStep[]; roles?: Record<string, BrowserStep[]> } | { reason: string };
}

/** The page did not answer with the status the screen should have: the one it names, else any below 400. */
export const unexpectedStatus = ({ status, screen }: Pick<Shot, 'status' | 'screen'>): boolean =>
  status !== null && (screen.expectStatus !== undefined ? status !== screen.expectStatus : status >= 400);

/** Takes the pictures; the default drives Chrome, tests replace it. */
export type Capturer = (input: CaptureInput) => Promise<Shot[]>;

export interface PreviewOutcome {
  url: string | null;
  shots: Shot[];
  error: string | null;
  /** The end of what the dev server printed. */
  log: string;
  durationMs: number;
}

export interface StoredShot {
  attachment: Attachment;
  position: number;
  title: string;
  path: string;
  viewport: Viewport;
  url: string;
  status: number | null;
  error: string | null;
}

export interface Preview {
  /** The report artifact's id. */
  id: string;
  runId: string;
  workItemId: string;
  report: string;
  createdAt: string;
  shots: StoredShot[];
}

class PreviewError extends Error {}

/**
 * What a preview needs from the machine. The defaults are the real ones; tests replace them to
 * run the Windows branches anywhere without starting, linking or stopping anything.
 */
export interface PreviewHost {
  /** Defaults to the running platform. */
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawn?: typeof spawn;
  symlink?: typeof symlink;
  unlink?: typeof unlink;
  stopGroup?: typeof stopGroup;
  runProcess?: typeof runProcess;
}

// ------------------------------------------------------------------ settings

/** How a project is previewed, or null when it is not (off, or nothing to serve). */
export function resolvePreview(project: Pick<Project, 'repoPath' | 'settings'>): PreviewSettings | null {
  const raw = project.settings.preview;
  if (raw === false || raw === null) return null;
  const given = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  const detected = detectCommand(project.repoPath);
  const command = argv(given?.command) ?? detected;
  if (!command) return null;
  const seconds = Number(given?.readyTimeoutSeconds);
  const paths = Array.isArray(given?.paths) ? given.paths.filter((p): p is string => typeof p === 'string' && safePath(p) !== null).slice(0, MAX_SCREENS) : [];
  return {
    command,
    url: typeof given?.url === 'string' && /^https?:\/\//.test(given.url) ? given.url : null,
    setup: argv(given?.setup),
    paths: paths.length ? paths : ['/'],
    mobile: smallSizes(given?.mobile),
    readyTimeoutMs: Number.isFinite(seconds) && seconds > 0 ? Math.min(600, Math.max(5, seconds)) * 1000 : DEFAULT_READY_MS,
    source: given?.command ? 'settings' : 'detected',
  };
}

function argv(value: unknown): string[] | null {
  return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string' && v.length > 0) ? (value as string[]) : null;
}

/** Whether a parsed package.json has a "dev" script that starts a front-end dev server. Pure, so a caller that reads its files its own way can ask. */
export function hasFrontEndDevServer(pkg: { scripts?: Record<string, unknown>; dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> }): boolean {
  const dev = pkg.scripts?.dev;
  if (typeof dev !== 'string' || !dev.trim()) return false;
  const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
  return deps.some((d) => FRONT_END.includes(d)) || FRONT_END_SCRIPT.test(dev);
}

/** `<package manager> run dev` when package.json has a front-end "dev" script. */
export function detectCommand(repoPath: string): string[] | null {
  let pkg: { scripts?: Record<string, unknown>; dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
  try {
    pkg = JSON.parse(readFileSync(join(repoPath, 'package.json'), 'utf8')) as typeof pkg;
  } catch {
    return null;
  }
  if (!hasFrontEndDevServer(pkg)) return null;
  const has = (file: string) => existsSync(join(repoPath, file));
  const manager = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') || has('bun.lock') ? 'bun' : 'npm';
  const command = [manager, 'run', 'dev'];
  // These frameworks accept an explicit port; Vite does not read PORT by itself.
  if (/\b(?:vite|next|nuxt|astro)\b/.test(String(pkg.scripts?.dev))) command.push(...(manager === 'npm' ? ['--'] : []), '--port', '{port}');
  return command;
}

/** A page of the dev server: an absolute path, no scheme, host or backslash. */
export function safePath(path: string): string | null {
  const p = path.trim();
  if (!p.startsWith('/') || p.startsWith('//') || p.length > 500 || /[\s\\\u0000-\u001f\u007f]/.test(p)) return null;
  return p;
}

// ------------------------------------------------------------------ the lead's screens

/**
 * The screens from the last orqestria-screens block of the lead's summary: null when there is
 * none (the project's default pages are used), [] when the lead says nothing shows on a screen.
 */
export function parseScreens(answer: string): Screen[] | null {
  const blocks = [...answer.matchAll(new RegExp('```' + SCREENS_FENCE + '[^\\n]*\\n([\\s\\S]*?)```', 'g'))];
  const body = blocks.at(-1)?.[1];
  if (body === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' && Array.isArray((parsed as { screens?: unknown }).screens) ? (parsed as { screens: unknown[] }).screens : null;
  if (!list) return null;
  const screens: Screen[] = [];
  for (const entry of list) {
    const e = typeof entry === 'string' ? { path: entry } : entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null;
    const path = typeof e?.path === 'string' ? safePath(e.path) : null;
    if (!e || !path) continue;
    const clicks = Array.isArray(e.click) ? e.click : typeof e.click === 'string' ? [e.click] : [];
    const expectSelector = typeof e.expectSelector === 'string' && e.expectSelector.trim() && e.expectSelector.length <= 200 ? e.expectSelector.trim() : undefined;
    const expectText = typeof e.expectText === 'string' && e.expectText.trim() && e.expectText.length <= 200 ? e.expectText.trim() : undefined;
    screens.push({
      path,
      title: typeof e.title === 'string' && e.title.trim() ? e.title.trim().slice(0, 120) : path,
      click: clicks.filter((c): c is string => typeof c === 'string' && c.trim().length > 0 && c.length <= 200).slice(0, MAX_CLICKS),
      waitFor: typeof e.waitFor === 'string' && e.waitFor.trim() && e.waitFor.length <= 200 ? e.waitFor.trim() : null,
      ...(expectSelector ? { expectSelector } : {}),
      ...(expectText ? { expectText } : {}),
      ...(Number.isInteger(e.expectStatus) ? { expectStatus: e.expectStatus as number } : {}),
      ...stateOf(e),
      ...(e.signedIn === true ? { signedIn: true as const } : typeof e.signedIn === 'string' && e.signedIn.trim() && e.signedIn.trim().length <= 40 ? { signedIn: e.signedIn.trim() } : {}),
    });
    if (screens.length === MAX_SCREENS) break;
  }
  return screens;
}

/** The steps, state, answers and sizes of a declared screen; `invalid` says what cannot be used. */
function stateOf(e: Record<string, unknown>): Pick<Screen, 'steps' | 'state' | 'responses' | 'sizes' | 'invalid'> {
  const list = (value: unknown): unknown[] => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]);
  const problems: string[] = [];
  const steps = list(e.steps).map(stepOf);
  if (steps.includes(null)) problems.push('one of its steps is not a browser check step');
  if (steps.length > MAX_BROWSER_STEPS) problems.push(`it has more than ${MAX_BROWSER_STEPS} steps`);
  const state = SCREEN_STATES.find((s) => s === e.state);
  if (e.state !== undefined && !state) problems.push(`its state is not one of ${SCREEN_STATES.join(', ')}`);
  const sizes = SIZES.filter((size) => list(e.sizes).includes(size));
  const responses = list(e.responses).map((raw): ScreenResponse | null => {
    const v = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const url = typeof v.url === 'string' ? safePath(v.url) : null;
    if (!url || (v.status !== undefined && !(Number.isInteger(v.status) && (v.status as number) >= 200 && (v.status as number) <= 599))) return null;
    return { url, ...(v.status !== undefined ? { status: v.status as number } : {}), ...(v.json !== undefined ? { json: v.json } : {}), ...(v.hold === true ? { hold: true as const } : {}) };
  });
  if (responses.includes(null) || responses.length > MAX_RESPONSES) problems.push(`its responses are not at most ${MAX_RESPONSES} entries with a "url" path`);
  // The working state is what the app really answers.
  if (responses.length && (!state || state === 'success')) problems.push('its responses need a state other than "success", which shows what the app really answers');
  const made = responses.filter((x) => x !== null).slice(0, MAX_RESPONSES);
  return {
    ...(steps.length ? { steps: steps.filter((x) => x !== null).slice(0, MAX_BROWSER_STEPS) } : {}),
    ...(state ? { state } : {}),
    ...(made.length ? { responses: made } : {}),
    ...(sizes.length ? { sizes } : {}),
    ...(problems.length ? { invalid: problems.join('; ') } : {}),
  };
}

export function defaultScreens(settings: PreviewSettings): Screen[] {
  return settings.paths.map((path) => ({ path, title: path === '/' ? 'Home page' : path, click: [], waitFor: null }));
}

// ------------------------------------------------------------------ the dev server

/** The first local address in a dev server's output ("Local: http://localhost:5173/"). */
export function extractLocalUrl(output: string): string | null {
  // eslint-disable-next-line no-control-regex
  const text = output.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
  const match = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d{2,5})?(?:\/[^\s'"<>)\]]*)?/i.exec(text);
  if (!match) return null;
  return match[0].replace(/[.,;]+$/, '').replace('//0.0.0.0', '//127.0.0.1').replace('//[::]', '//[::1]');
}

export function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (address && typeof address === 'object' ? resolvePort(address.port) : reject(new Error('no port'))));
    });
  });
}

const withPort = (text: string, port: number) => text.replaceAll('{port}', String(port));

/** The process may name only its selected loopback service, never the runtime or another local app. */
export function isPreviewAddress(address: string, port: number): boolean {
  try {
    const url = new URL(address);
    return ['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
      !url.username && !url.password && Number(url.port || (url.protocol === 'https:' ? 443 : 80)) === port;
  } catch { return false; }
}

class DevServer {
  private output = '';
  private exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private spawnError: Error | null = null;
  private child: ChildProcess | null = null;
  private readonly platform: NodeJS.Platform;
  private readonly stopTree: typeof stopGroup;

  private constructor(host: PreviewHost) {
    this.platform = host.platform ?? process.platform;
    this.stopTree = host.stopGroup ?? stopGroup;
  }

  /**
   * Starts the dev server's command (the port already in its arguments) with `env`. A command that
   * cannot start (not on PATH on Windows, no such program) is not thrown: ready() reports it, as it
   * does for a spawn error.
   */
  static async start(command: string[], cwd: string, env: NodeJS.ProcessEnv, host: PreviewHost = {}): Promise<DevServer> {
    const server = new DevServer(host);
    const windows = server.platform === 'win32';
    try {
      // Windows cannot start `npm` by name, and a .cmd needs cmd.exe: resolveCommand handles both, and elsewhere changes nothing.
      const start = await resolveCommand(command[0]!, command.slice(1), { allowBatch: true, env, platform: server.platform, cwd });
      const child = (host.spawn ?? spawn)(start.file, start.args, {
        cwd,
        env,
        shell: false,
        // Own process group, so the whole tree can be stopped. On Windows detaching would give it a console window of its own.
        detached: !windows,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(windows ? { windowsHide: true } : {}),
        ...(start.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      server.attach(child);
    } catch (error) {
      server.spawnError = error instanceof Error ? error : new Error(String(error));
    }
    return server;
  }

  private attach(child: ChildProcess): void {
    this.child = child;
    const keep = (chunk: Buffer) => {
      this.output = (this.output + chunk.toString('utf8')).slice(-LOG_KEEP);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.on('error', (error) => {
      this.spawnError = error;
    });
    child.on('exit', (code, signal) => {
      this.exit = { code, signal };
    });
  }

  log(): string {
    return this.output;
  }

  /** The address that answers first: the configured one, else the printed one or localhost:PORT. */
  async ready(settings: PreviewSettings, port: number, signal: AbortSignal): Promise<string> {
    const deadline = Date.now() + settings.readyTimeoutMs;
    while (Date.now() < deadline) {
      if (signal.aborted) throw new AbortError();
      if (this.spawnError) throw new PreviewError(`The dev server could not start: ${this.spawnError.message}`);
      if (this.exit) throw new PreviewError(`The dev server stopped (${this.exit.signal ?? `exit ${this.exit.code}`}) before it answered`);
      const printed = extractLocalUrl(this.output);
      const candidates = settings.url ? [withPort(settings.url, port)] : [...(printed ? [printed] : []), `http://localhost:${port}/`];
      for (const url of candidates) if (isPreviewAddress(url, port) && await answers(url)) return url;
      await sleep(500, signal);
    }
    throw new PreviewError(`The dev server did not answer within ${Math.round(settings.readyTimeoutMs / 1000)} s`);
  }

  async stop(): Promise<void> {
    const pid = this.child?.pid;
    if (pid === undefined) return;
    // On Windows the number of a process that has exited can belong to another program by now, and
    // taskkill /T would stop that program's tree. (Nothing of ours is left to stop then: taskkill
    // finds a tree by its root.) POSIX keeps asking: helpers of an exited leader share its group.
    if (this.platform === 'win32' && this.exit) return;
    await this.stopTree(pid, 5000, this.platform);
  }
}

class AbortError extends Error {}

/** The HTTP status the address answers with now (redirects not followed), or null when nothing answers. */
export async function answerStatus(url: string): Promise<number | null> {
  try {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(3000) });
    await res.body?.cancel();
    return res.status;
  } catch {
    return null;
  }
}

export async function answers(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(3000) });
    await res.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((done) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      done();
    }, { once: true });
  });
}

/** Changed and untracked files, by path, from `git status -z`. */
export async function worktreeChanges(cwd: string): Promise<Map<string, string>> {
  const result = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { allowFailure: true });
  const changes = new Map<string, string>();
  if (result.exitCode !== 0) return changes;
  const parts = result.stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!;
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    changes.set(entry.slice(3), code);
    if (code.includes('R') || code.includes('C')) i++;
  }
  return changes;
}

/**
 * Puts back what the dev server changed: files it created go, tracked files it rewrote are restored.
 * The restore is a `git checkout`, so it runs with repository hooks off (a post-checkout hook of the
 * repository is not Orqestria's to run).
 */
export async function restoreWorktree(cwd: string, before: Map<string, string>, dataDir: string): Promise<void> {
  const after = await worktreeChanges(cwd);
  const restore: string[] = [];
  for (const [path, code] of after) {
    if (before.has(path)) continue;
    const full = resolve(cwd, path);
    if (relative(cwd, full).startsWith('..')) continue;
    if (code === '??') await rm(full, { recursive: true, force: true });
    else restore.push(path);
  }
  if (restore.length) await git(cwd, [...noHooksConfig(dataDir), 'checkout', '--', ...restore], { allowFailure: true });
}

/**
 * A worktree has no node_modules: the project's own is linked in. Returns the link to remove.
 * On Windows the link is a junction, which needs neither administrator rights nor Developer Mode.
 */
export async function linkDependencies(cwd: string, repoPath: string, host: Pick<PreviewHost, 'platform' | 'symlink'> = {}): Promise<string | null> {
  const link = join(cwd, 'node_modules');
  const target = join(repoPath, 'node_modules');
  try {
    await lstat(link);
    return null;
  } catch {
    // none yet
  }
  try {
    if (!(await stat(target)).isDirectory()) return null;
    await (host.symlink ?? symlink)(target, link, (host.platform ?? process.platform) === 'win32' ? 'junction' : 'dir');
    return link;
  } catch {
    return null;
  }
}

/** Starts the dev server in the worktree, takes the pictures and stops it, whatever happens. */
export async function runPreview(input: {
  settings: PreviewSettings;
  cwd: string;
  repoPath: string;
  screens: Screen[];
  signal: AbortSignal;
  capture: Capturer;
  programs?: Pick<ProviderProbeRunner, 'runProgram' | 'prepareProgram'>;
  /** The project keys the person stored (projectKeys.ts): the setup and the dev server get them, its output masks them. */
  projectKeys?: Record<string, string>;
  /** Orqestria's data folder, where the empty hooks folder of Windows lives (git.ts, noHooksConfig). */
  dataDir: string;
  /** The real machine unless a test says otherwise. */
  host?: PreviewHost;
}): Promise<PreviewOutcome> {
  const { settings, cwd, signal } = input;
  const host = input.host ?? {};
  const keyed = input.projectKeys ? { projectKeys: input.projectKeys } : {};
  const keyValues = Object.values(input.projectKeys ?? {});
  const started = Date.now();
  const before = await worktreeChanges(cwd);
  const link = await linkDependencies(cwd, input.repoPath, host);
  let server: DevServer | null = null;
  let url: string | null = null;
  let setupLog = '';
  let release: (() => Promise<void>) | undefined;
  try {
    const configured = settings.url && !settings.url.includes('{port}') ? new URL(settings.url) : null;
    const port = configured ? Number(configured.port || (configured.protocol === 'https:' ? 443 : 80)) : await freePort();
    if (settings.url && !isPreviewAddress(withPort(settings.url, port), port)) throw new PreviewError(m.srv_ssh_agent_preview_address());
    const access = programAccess(cwd, { app: port }, undefined, { env: projectEnvironment(input.repoPath), repoPath: input.repoPath });
    const readPaths = [...(access.readPaths ?? []), join(input.repoPath, 'node_modules')];
    if (settings.setup) {
      // The person's own command: on Windows `npm ci` is npm.cmd, and a batch file of theirs runs through cmd.exe.
      const setup = await (input.programs ? input.programs.runProgram.bind(input.programs) : host.runProcess ?? runProcess)(settings.setup[0]!, settings.setup.slice(1), {
        cwd, timeoutMs: SETUP_TIMEOUT_MS, signal, cleanupGroupOnExit: true, allowBatch: true, ...(host.platform ? { platform: host.platform } : {}), ...(host.env ? { env: host.env } : {}),
        ...access, readPaths, ...keyed,
      });
      if (setup.cancelled) throw new AbortError();
      setupLog = maskKeys(`${setup.stdout}\n${setup.stderr}`, keyValues).slice(-LOG_KEEP);
      if (setup.exitCode !== 0 || setup.timedOut) throw new PreviewError(`The setup command (${settings.setup.join(' ')}) ${setup.timedOut ? 'timed out' : `failed with exit ${setup.exitCode}`}`);
    }
    const argv = settings.command.map((arg) => withPort(arg, port));
    // BROWSER=none: a dev server that opens a browser tab on start (Vite's server.open, CRA) does not.
    const env = { ...isolatedAgentEnvironment(host.env ?? process.env), PORT: String(port), BROWSER: 'none', NO_COLOR: '1', FORCE_COLOR: '0' };
    if (input.programs) {
      const prepared = await input.programs.prepareProgram({ binary: argv[0]!, args: argv.slice(1), cwd, env, ...access, readPaths, ...keyed });
      release = prepared.release;
      server = await DevServer.start([prepared.binary, ...prepared.args], prepared.cwd, prepared.env, host);
    } else server = await DevServer.start(argv, cwd, { ...env, ...isolatedAgentEnvironment({}, {}, undefined, input.projectKeys) }, host);
    url = await server.ready(settings, port, signal);
    const shots = await input.capture({ baseUrl: url, screens: input.screens, ...sizesFor(settings.mobile), signal });
    if (signal.aborted) throw new AbortError();
    return { url, shots, error: null, log: maskKeys(server.log(), keyValues), durationMs: Date.now() - started };
  } catch (error) {
    if (error instanceof AbortError || signal.aborted) throw new AbortError('The preview was cancelled');
    return { url, shots: [], error: maskKeys(error instanceof Error ? error.message : String(error), keyValues), log: server ? maskKeys(server.log(), keyValues) : setupLog, durationMs: Date.now() - started };
  } finally {
    await server?.stop();
    await release?.();
    if (link) await (host.unlink ?? unlink)(link).catch(() => undefined);
    await restoreWorktree(cwd, before, input.dataDir).catch(() => undefined);
  }
}

export function isAbort(error: unknown): boolean {
  return error instanceof AbortError;
}

// ------------------------------------------------------------------ the browser

/**
 * The installed Chrome (or Chromium, Edge, Brave); ORQESTRIA_CHROME or CHROME_PATH names another.
 * On Windows: Chrome, then Edge, in Program Files, Program Files (x86) and the user's own
 * folder. `platform`, `env` and `exists` default to the real machine and are injectable.
 */
export function findChrome(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): string | null {
  const candidates = [env.ORQESTRIA_CHROME, env.CHROME_PATH, ...(platform === 'win32' ? windowsBrowsers(env) : POSIX_BROWSERS)];
  return candidates.find((c): c is string => Boolean(c) && exists(c!)) ?? null;
}

const POSIX_BROWSERS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

function windowsBrowsers(env: NodeJS.ProcessEnv): string[] {
  // Windows names its variables without regard to case; a copy of the environment is a plain object.
  const variable = (name: string) => env[name] ?? Object.entries(env).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1];
  const folders = ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'].map(variable).filter((f): f is string => Boolean(f));
  return ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe'].flatMap((program) => folders.map((folder) => win32.join(folder, program)));
}

/**
 * Opens each screen once in headless Chrome, with reduced motion (no picture caught mid-animation), does what it
 * names, then resizes the same page through the viewports, so an action that saves something happens once. Each size
 * takes the page from the top, cut at MAX_SHOT_HEIGHT. A screen that fails is reported with its error; a click that
 * fails still gives the picture of the page as it is, at that size only.
 */
export const captureWithChrome: Capturer = async ({ baseUrl, screens, viewports, everySize, signal, signIn }) => {
  const executablePath = findChrome();
  if (!executablePath) throw new PreviewError('Google Chrome was not found; install it or set ORQESTRIA_CHROME to a Chromium-based browser');
  const { chromium } = await import('playwright-core');
  const { runStep } = await import('./roadmap/checks.ts');
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--hide-scrollbars', '--mute-audio'] });
  const onAbort = () => void browser.close().catch(() => undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  const base = new URL(baseUrl);
  const shots: Shot[] = [];
  try {
    const newContext = () => browser.newContext({ viewport: { ...VIEWPORTS.desktop.viewport }, reducedMotion: 'reduce', colorScheme: 'light', ignoreHTTPSErrors: true });
    const context = await newContext();
    // Screens behind the app's sign-in share one signed-in context per role, made at the first of them; the others stay signed out.
    const signedIn = new Map<string, Promise<import('playwright-core').BrowserContext | string>>();
    const signInOnce = (role: true | string) => {
      const key = role === true ? '' : role.trim().toLowerCase();
      const made = signedIn.get(key) ?? (async () => {
      if (!signIn || 'reason' in signIn) return `not signed in: ${signIn?.reason ?? 'no test sign-in for this run'}`;
      const { stepsFor } = await import('./roadmap/login.ts');
      const steps = stepsFor({ before: signIn.steps, ...(signIn.roles ? { roles: signIn.roles } : {}) }, role);
      if ('reason' in steps) return `not signed in: ${steps.reason}`;
      const ctx = await newContext();
      const page = await ctx.newPage();
      try {
        for (const step of steps) await runStep(page, step, base, []);
        return ctx;
      } catch (error) {
        await ctx.close().catch(() => undefined);
        return `sign-in failed: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 200)}`;
      } finally {
        await page.close().catch(() => undefined);
      }
      })();
      signedIn.set(key, made);
      return made;
    };
    for (const screen of screens) {
      if (signal.aborted) break;
      // The project's own setting bounds what a screen may ask for.
      const asked = viewports.filter((viewport) => !screen.sizes || screen.sizes.includes(viewport));
      const sizes = asked.length ? asked : viewports.slice(0, 1);
      const url = new URL(screen.path, base);
      const shotAt = (viewport: Viewport, status: number | null): Shot => {
        const shot: Shot = { screen, viewport, url: url.href, png: null, status, error: null, consoleErrors: [], pageErrors: [] };
        shots.push(shot);
        return shot;
      };
      let shot = shotAt(sizes[0] ?? 'desktop', null);
      if (screen.invalid) {
        shot.error = `the screen's declaration cannot be used: ${screen.invalid}`;
        shot.assertionErrors = [shot.error];
        continue;
      }
      if (url.origin !== base.origin) {
        shot.error = 'not a page of the dev server';
        continue;
      }
      const pageContext = screen.signedIn ? await signInOnce(screen.signedIn) : context;
      if (typeof pageContext === 'string') {
        shot.error = pageContext;
        continue;
      }
      const page = await pageContext.newPage();
      page.on('pageerror', (error) => shot.pageErrors!.push(error.message.slice(0, 300)));
      page.on('console', (message) => {
        // A missing favicon is the browser asking, not the page failing.
        if (message.type() === 'error' && !/\/favicon\.ico(\?|$)/.test(message.location().url)) shot.consoleErrors.push(message.text().slice(0, 300));
      });
      try {
        const cdp = await pageContext.newCDPSession(page);
        const unanswered = await answerRequests(page, screen.responses ?? []);
        for (const viewport of sizes) {
          const first = shot.viewport === viewport;
          if (!first) shot = shotAt(viewport, shot.status);
          const device = VIEWPORTS[viewport];
          const { width, height } = device.viewport;
          await page.setViewportSize({ width, height });
          await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, screenWidth: width, screenHeight: height, deviceScaleFactor: device.deviceScaleFactor, mobile: device.isMobile });
          await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: device.hasTouch });
          const missing: string[] = [];
          if (first) {
            const response = await page.goto(url.href, { waitUntil: 'load', timeout: NAVIGATION_TIMEOUT_MS });
            shot.status = response?.status() ?? null;
            await settle(page);
            const other = await signInInstead(page, screen, url);
            if (other) missing.push(other);
            else missing.push(...await perform(page, screen, (step) => runStep(page, step, base, [])));
            missing.push(...[...unanswered].map((path) => `the page never asked for ${path}, so the answer given for it was not used`));
          } else await settle(page);
          if (screen.expectSelector && !await appears(page.locator(screen.expectSelector))) missing.push(`expected selector ${screen.expectSelector} was not visible`);
          if (screen.expectText && !await appears(page.getByText(screen.expectText))) missing.push(`expected text "${screen.expectText}" was not visible`);
          if (missing.length) {
            shot.assertionErrors = missing;
            shot.error = missing.join('; ');
          }
          const layout = await page.evaluate(LAYOUT_PROBE).catch(() => null) as LayoutFinding[] | null;
          if (layout) shot.layout = layout;
          const full = Number(await page.evaluate('Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)')) || height;
          const clip = { x: 0, y: 0, width, height: Math.min(Math.max(full, height), MAX_SHOT_HEIGHT) };
          if (device.deviceScaleFactor === 1) shot.png = await page.screenshot({ type: 'png', fullPage: true, animations: 'disabled', clip });
          else {
            // Playwright's own screenshot puts the context's pixel density back, which would blur a phone's picture.
            await page.evaluate('document.getAnimations().forEach((a) => { try { a.finish(); } catch { a.cancel(); } })');
            const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { ...clip, scale: 1 } });
            shot.png = Buffer.from(data, 'base64');
          }
          if (missing.length) break;
          if (!everySize && !screen.sizes && !(await page.locator('meta[name="viewport"]').count())) break;
        }
      } catch (error) {
        if (signal.aborted) break;
        shot.error = (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 300);
      } finally {
        await page.close().catch(() => undefined);
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    await browser.close().catch(() => undefined);
  }
  return shots;
};

type Page = import('playwright-core').Page;

/** Whether it becomes visible. A busy machine can let the first look run out on a page that shows it, so it looks twice. */
async function appears(target: import('playwright-core').Locator): Promise<boolean> {
  for (const timeout of [5000, 10_000]) {
    if (await target.filter({ visible: true }).first().waitFor({ timeout }).then(() => true, () => false)) return true;
  }
  return false;
}

/** Answers the page's own data requests as the screen's state asks; returns the paths not asked for yet. */
async function answerRequests(page: Page, responses: ScreenResponse[]): Promise<Set<string>> {
  const unanswered = new Set(responses.map((r) => r.url));
  if (!responses.length) return unanswered;
  await page.route('**/*', async (route) => {
    const request = route.request();
    const { pathname, search } = new URL(request.url());
    const answer = ['fetch', 'xhr'].includes(request.resourceType()) ? responses.find((r) => r.url === pathname || r.url === pathname + search) : undefined;
    if (!answer) return route.fallback();
    unanswered.delete(answer.url);
    // Never answered: the page stays in its loading state until it closes.
    if (answer.hold) return;
    // An API on another port needs the headers a browser asks for.
    const origin = request.headers().origin;
    await route.fulfill({ status: answer.status ?? 200, json: answer.json ?? null, ...(origin ? { headers: { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' } } : {}) });
  });
  return unanswered;
}

const samePath = (a: string, b: string) => a.replace(/\/+$/, '') === b.replace(/\/+$/, '');

/** Set when the app led to another page that asks for a password, and no `expectUrl` step says it should. */
async function signInInstead(page: Page, screen: Screen, asked: URL): Promise<string | null> {
  const landed = new URL(page.url());
  if (samePath(landed.pathname, asked.pathname) || !(await page.locator('input[type="password"]').filter({ visible: true }).count())) return null;
  if (screen.steps?.some((step) => 'expectUrl' in step && samePath(new URL(step.expectUrl, asked).pathname, landed.pathname))) return null;
  return `the sign-in page ${landed.pathname} opened instead of ${asked.pathname}${screen.signedIn ? ', although the test user had signed in (does another role reach it?)' : ' (a page behind the sign-in needs "signedIn")'}`;
}

/** Does what the screen names, in order; what could not be done, [] when all of it was. */
async function perform(page: Page, screen: Screen, run: (step: BrowserStep) => Promise<void>): Promise<string[]> {
  for (const selector of screen.click) {
    if (!(await page.locator(selector).first().click({ timeout: 5000 }).then(() => true, () => false))) return [`could not click ${selector}`];
    await settle(page);
  }
  for (const [i, step] of (screen.steps ?? []).entries()) {
    page.setDefaultTimeout(5000);
    const problem = await run(step).then(() => null, (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 200));
    if (problem) return [`step ${i + 1} failed: ${problem}`];
    await settle(page);
  }
  if (screen.waitFor && !(await page.locator(screen.waitFor).first().waitFor({ timeout: 10_000 }).then(() => true, () => false))) return [`${screen.waitFor} did not appear`];
  return [];
}

async function settle(page: import('playwright-core').Page): Promise<void> {
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
  await page.evaluate('document.fonts ? document.fonts.ready.then(() => true) : true').catch(() => undefined);
  await page.waitForTimeout(400);
}

// ------------------------------------------------------------------ report and storage

/**
 * The report the person (and an approval gate) reads next to the pictures. `heading` replaces the
 * first line, which otherwise names the dev server command of `settings`.
 */
export function previewReport(input: { settings?: PreviewSettings; heading?: string; outcome: PreviewOutcome; screensFrom: 'lead' | 'defaults' }): string {
  const { settings, outcome } = input;
  const lines = [input.heading ?? `Preview of ${outcome.url ?? 'the dev server'} (${settings?.command.join(' ') ?? 'the dev server'}${settings?.source === 'detected' ? ', detected from package.json' : ''}).`];
  if (outcome.error) {
    lines.push('', `No screenshots: ${outcome.error}.`);
    const tail = outcome.log.trim().split('\n').slice(-40).join('\n');
    if (tail) lines.push('', 'Last output of the dev server:', tail);
    return lines.join('\n');
  }
  lines.push(input.screensFrom === 'lead' ? 'Screens named by the lead.' : "Screens: the project's preview pages (the lead named none).", '');
  const byScreen = new Map<Screen, Shot[]>();
  for (const shot of outcome.shots) byScreen.set(shot.screen, [...(byScreen.get(shot.screen) ?? []), shot]);
  for (const [screen, shots] of byScreen) {
    const taken = shots.filter((s) => s.png).map((s) => s.viewport);
    const failed = shots.find((s) => !s.png);
    const status = shots.find(unexpectedStatus)?.status;
    const mark = failed ? '✗' : status || shots.some((s) => s.error) ? '⚠' : '✓';
    const notes = [...new Set(shots.map((s) => s.error).filter(Boolean))];
    lines.push(`${mark} ${screen.title}${screen.state ? ` [${screen.state}${screen.responses ? `, with made-up answers for ${screen.responses.map((x) => x.url).join(', ')}` : ''}]` : ''} — ${screen.path}${taken.length ? ` (${taken.join(', ')})` : ''}${status ? `: HTTP ${status}` : ''}${notes.length ? `: ${notes.join('; ')}` : ''}`);
    if (input.screensFrom === 'lead' && !screen.expectText && !screen.expectSelector) lines.push('  Nothing was said about what must be visible here, so the content was not checked.');
    const uncaught = [...new Set(shots.flatMap((s) => s.pageErrors ?? []))].slice(0, 3);
    if (uncaught.length) lines.push(`  Uncaught in the page: ${uncaught.join(' | ')}`);
    const errors = [...new Set(shots.flatMap((s) => s.consoleErrors))].slice(0, 3);
    if (errors.length) lines.push(`  Errors in the page: ${errors.join(' | ')}`);
    for (const shot of shots) {
      if (shot.layout?.length) lines.push(`  Layout (${shot.viewport}): ${shot.layout.map((f) => `${f.rule}${f.blocking ? '' : ' (reported only)'}: ${f.detail}`).join(' | ')}`);
    }
  }
  const count = outcome.shots.filter((s) => s.png).length;
  lines.push('', `${count} screenshot${count === 1 ? '' : 's'} in ${(outcome.durationMs / 1000).toFixed(1)} s.`);
  return lines.join('\n');
}

/**
 * The Knowledge Base section with a preview's pictures, written as attachment images
 * (![title](attachment:ID)), which the Knowledge Base page shows.
 */
export function screenshotsMarkdown(preview: Preview): string {
  const escape = (text: string) => text.replace(/([[\]\\*_`])/g, '\\$1');
  const screens = new Map<string, StoredShot[]>();
  for (const shot of preview.shots) {
    const key = `${shot.title}\n${shot.path}`;
    screens.set(key, [...(screens.get(key) ?? []), shot]);
  }
  const lines = ['## Screenshots', '', `Pictures of the running app, taken by Orqestria on ${preview.createdAt.slice(0, 16).replace('T', ' ')} UTC.`];
  for (const shots of screens.values()) {
    const first = shots[0]!;
    lines.push('', `### ${escape(first.title)} (\`${first.path.replace(/`/g, '')}\`)`, '');
    lines.push(shots.map((s) => `![${escape(`${s.title}, ${s.viewport === 'mobile' ? 'phone' : 'desktop'}`)}](attachment:${s.attachment.id})`).join(' '));
  }
  return lines.join('\n');
}

interface ShotRow {
  attachment_id: string;
  artifact_id: string;
  position: number;
  title: string;
  path: string;
  viewport: Viewport;
  url: string;
  status: number | null;
  error: string | null;
}

/**
 * Runs previews one at a time (each starts a dev server and a browser) and keeps their pictures:
 * attachments owned by the preview's report artifact, with what each one shows in preview_shots.
 */
export class PreviewService {
  private readonly d: { db: Db; attachments: AttachmentStore; dataDir: string; settings?: SettingsStore; capture?: Capturer; programs?: Pick<ProviderProbeRunner, 'runProgram' | 'prepareProgram'> };
  private readonly lock = new KeyedMutex();

  constructor(deps: PreviewService['d']) {
    this.d = deps;
  }

  /** How the project is previewed; null when it is not, or screenshots are off in the System settings. */
  settingsFor(project: Pick<Project, 'repoPath' | 'settings'>): PreviewSettings | null {
    if (this.d.settings?.get('previews.enabled') === false) return null;
    return resolvePreview(project);
  }

  run(input: Omit<Parameters<typeof runPreview>[0], 'capture' | 'programs' | 'dataDir'>): Promise<PreviewOutcome> {
    return this.lock.run('preview', () => runPreview({ ...input, dataDir: this.d.dataDir, capture: this.d.capture ?? captureWithChrome, ...(this.d.programs ? { programs: this.d.programs } : {}) }));
  }

  /** Photographs an app that is already up (the try-out's, tryout.ts), one capture at a time. */
  capture(input: CaptureInput): Promise<Shot[]> {
    return this.lock.run('preview', () => (this.d.capture ?? captureWithChrome)(input));
  }

  /** Screenshots on (System settings: previews.enabled). */
  enabled(): boolean {
    return this.d.settings?.get('previews.enabled') !== false;
  }

  /**
   * Stores the pictures as files, a screen's sizes next to each other and numbered by screen;
   * record() then gives them to the report, in its transaction.
   */
  async store(projectId: string, shots: Shot[], actor: string): Promise<Array<{ shot: Shot; attachment: Attachment }>> {
    const screens = [...new Set(shots.map((s) => s.screen))];
    const ordered = [...shots].sort((a, b) => screens.indexOf(a.screen) - screens.indexOf(b.screen));
    const stored: Array<{ shot: Shot; attachment: Attachment }> = [];
    for (const shot of ordered) {
      // The tablet size is measured only: the person looks at the desktop and the phone (preview_shots keeps those two).
      if (!shot.png || shot.viewport === 'tablet') continue;
      const name = `${screens.indexOf(shot.screen) + 1} ${shot.screen.title.replace(/[/\\]/g, '-')} (${shot.viewport}).png`;
      const attachment = await this.d.attachments.upload(projectId, { name, mime: 'image/png', bytes: shot.png, forWorkItem: true }, actor);
      stored.push({ shot, attachment });
    }
    return stored;
  }

  /**
   * Gives the pictures to the report and, as the latest ones, to the work item: its earlier
   * screenshots leave its attachments (they stay with their preview), the person's files stay,
   * and only as many as fit within the work item's attachment limit are added.
   */
  record(input: { artifactId: string; workItemId: string; stored: Array<{ shot: Shot; attachment: Attachment }> }, actor: string): void {
    const ids = input.stored.map((s) => s.attachment.id);
    this.d.attachments.link(ids, 'preview', input.artifactId);
    this.d.db.prepare(`DELETE FROM attachment_links WHERE owner_type = 'work_item' AND owner_id = ? AND attachment_id IN (SELECT attachment_id FROM preview_shots WHERE work_item_id = ?)`)
      .run(input.workItemId, input.workItemId);
    const room = MAX_WORK_ITEM_ATTACHMENTS - this.d.attachments.forOwner('work_item', input.workItemId).length;
    if (room > 0) this.d.attachments.attachToWorkItem(input.workItemId, ids.slice(0, room), actor);
    const insert = this.d.db.prepare(`
      INSERT INTO preview_shots (attachment_id, artifact_id, work_item_id, position, title, path, viewport, url, status, error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const timestamp = now();
    input.stored.forEach(({ shot, attachment }, position) => {
      insert.run(attachment.id, input.artifactId, input.workItemId, position, shot.screen.title, shot.screen.path, shot.viewport, shot.url, shot.status, shot.error, timestamp);
    });
  }

  /** The pictures of the work item's screenshots, of every preview (to tell them from the person's files). */
  shotIds(workItemId: string): Set<string> {
    return new Set((this.d.db.prepare('SELECT attachment_id FROM preview_shots WHERE work_item_id = ?').all(workItemId) as Array<{ attachment_id: string }>).map((r) => r.attachment_id));
  }

  /** The newest preview of a run that took pictures, or null. */
  latestOfRun(runId: string): Preview | null {
    const row = this.d.db.prepare('SELECT r.work_item_id FROM runs r WHERE r.id = ?').get(runId) as { work_item_id: string } | undefined;
    return row ? this.list(row.work_item_id).find((p) => p.runId === runId && p.shots.length > 0) ?? null : null;
  }

  /** A work item's previews, newest first, each with its pictures in order. */
  list(workItemId: string): Preview[] {
    const reports = this.d.db.prepare(`
      SELECT a.id, a.run_id, a.content, a.created_at FROM artifacts a JOIN runs r ON r.id = a.run_id
      WHERE r.work_item_id = ? AND a.phase = 'preview' ORDER BY a.created_at DESC, a.rowid DESC`).all(workItemId) as Array<{ id: string; run_id: string; content: string; created_at: string }>;
    if (!reports.length) return [];
    const rows = this.d.db.prepare('SELECT * FROM preview_shots WHERE work_item_id = ? ORDER BY artifact_id, position').all(workItemId) as unknown as ShotRow[];
    const files = new Map([...this.d.attachments.forOwners('preview', reports.map((r) => r.id)).values()].flat().map((a) => [a.id, a]));
    return reports.map((r) => ({
      id: r.id,
      runId: r.run_id,
      workItemId,
      report: r.content,
      createdAt: r.created_at,
      shots: rows.filter((s) => s.artifact_id === r.id && files.has(s.attachment_id)).map((s) => ({
        attachment: files.get(s.attachment_id)!,
        position: s.position,
        title: s.title,
        path: s.path,
        viewport: s.viewport,
        url: s.url,
        status: s.status,
        error: s.error,
      })),
    }));
  }
}
