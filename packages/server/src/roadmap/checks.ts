/**
 * The Roadmap's checks (Roadmap design §7.1, C14, C16): what an agent writes in an `orqestria-checks`
 * block, and how the runtime runs it. An agent never reports a result; the runtime does.
 *
 * - browser: steps run in headless Chrome (playwright-core, the installed browser, as preview.ts does)
 *   against the launched app, never another origin; at most 25 steps and 60 seconds, the browser
 *   closed at the limit, and a failed step leaves its picture.
 * - api: at most 10 requests to the app, each checked by status or by JSON paths.
 * - test: one named test run alone with vitest, jest or PHPUnit; its machine report must identify
 *   exactly that passing test in that file, with none failed.
 * - command: any program, run without a shell in a folder inside the repository, as a test check runs
 *   (the tests' environment, its time limit, never a command that resets a database); it passes on
 *   the exit code it expects and, when given, a text on standard output.
 *
 * Runtime-owned reasons use the catalog; external logs and agent-written check content stay verbatim.
 */
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { m } from '@orqestria/i18n';
import type { RunResult } from '@orqestria/providers';
import type { ProviderProbeRunner } from '../execution/providerProbe.ts';
import { findChrome } from '../preview.ts';
import { checkedCommand, commandLine, testEnv } from '../testCommand.ts';
import { hostDirs } from '../environment/hostSource.ts';
import type { ApiRequest, BrowserStep, CheckDef, CheckEffect, CommandCheck } from './types.ts';

export const CHECKS_FENCE = 'orqestria-checks';
export const MAX_BROWSER_STEPS = 25;
export const MAX_API_REQUESTS = 10;
const CHECK_TIMEOUT_MS = 60_000;
const STEP_TIMEOUT_MS = 10_000;
const TEST_TIMEOUT_MS = 5 * 60_000;
/** A command check's limit, the test checks' own. */
export const MAX_COMMAND_SECONDS = TEST_TIMEOUT_MS / 1000;
export const MAX_COMMAND_ARGS = 50;
export const MAX_COMMAND_ARG_CHARS = 1000;

/** Browser and API checks need the running app; test and command checks run in the repository. */
export const needsApp = (def: CheckDef): boolean => def.kind === 'browser' || def.kind === 'api';

/** A check its author declared to change nothing outside the try-out app may run again: final verification repeats it. */
export const repeatableCheck = (def: CheckDef): boolean => (def.kind === 'browser' || def.kind === 'api') && (def.effect === 'none' || def.effect === 'local');
const effectOf = (value: unknown): { effect?: CheckEffect } => value === 'none' || value === 'local' || value === 'external' ? { effect: value } : {};

/**
 * Why a check failed, when the runner knows: `target_missing` is a target the check names (a text, a
 * selector, a page, an API path, a test name) that the app or the repository does not have, which may
 * be the check's own mistake, so its author may correct it once. Callers read this, never the reason's words.
 */
export type CheckFailureCode = 'target_missing';

/** Host receipt, never accepted from a check definition or an agent's answer. */
export interface CheckExecution {
  runner: 'project_verification' | 'process';
  state: 'completed' | 'not_started' | 'uncertain';
  argv: string[];
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  cancelled: boolean;
  pgid?: number;
  durationMs: number;
}

export interface CheckOutcome {
  result: 'passed' | 'failed' | 'not_run';
  /** One line per step, with the values the caller masks hidden. */
  log: string[];
  failedStep: number | null;
  reason: string | null;
  pictures: Array<{ caption: string; png: Buffer }>;
  code?: CheckFailureCode;
  execution?: CheckExecution;
}

/** A known process exit is not a claim that arbitrary external effects were rolled back. */
function executionReceipt(argv: string[], ran: RunResult, projectVerification = false): CheckExecution {
  return { runner: projectVerification ? 'project_verification' : 'process',
    state: ran.pgid === undefined ? 'not_started'
      : ran.exitCode !== null && !ran.signal && !ran.timedOut && !ran.cancelled ? 'completed' : 'uncertain',
    argv, exitCode: ran.exitCode, signal: ran.signal, timedOut: ran.timedOut, cancelled: ran.cancelled,
    ...(ran.pgid !== undefined ? { pgid: ran.pgid } : {}), durationMs: ran.durationMs };
}

export function completedProjectCheck(outcome: CheckOutcome): boolean {
  const execution = outcome.execution;
  return execution?.runner === 'project_verification' && execution.state === 'completed'
    && execution.pgid !== undefined && execution.exitCode !== null && !execution.signal && !execution.timedOut && !execution.cancelled;
}

interface ProcessCheckOptions {
  cwd: string;
  signal: AbortSignal;
  run: ProviderProbeRunner['runProgram'];
  /** Supplied only by the host path that uses the shared project runner. */
  projectVerification?: boolean;
}

/** A step's failure with its code (CheckFailureCode). */
class StepFailure extends Error {
  readonly code: CheckFailureCode;
  constructor(message: string, code: CheckFailureCode) {
    super(message);
    this.code = code;
  }
}

const INTERACTIONS = ['click', 'fill', 'select', 'check', 'press'] as const;
const STEP_KEYS: Record<string, string[]> = {
  goto: [], click: [], fill: ['value'], select: ['option'], check: [], press: [], reload: [], expectText: [], expectNoText: [], expectUrl: [], screenshot: [],
};

const str = (x: unknown, max = 500) => (typeof x === 'string' ? x.slice(0, max) : null);

/** The step as the runner takes it, or null when it is not one. */
export function stepOf(raw: unknown): BrowserStep | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entries = Object.entries(raw as Record<string, unknown>);
  const main = entries.filter(([key]) => Object.hasOwn(STEP_KEYS, key));
  if (main.length !== 1) return null;
  const [key, value] = main[0]!;
  const extra = STEP_KEYS[key]!;
  if (entries.some(([k]) => k !== key && !extra.includes(k))) return null;
  if (key === 'reload') return value === true ? { reload: true } : null;
  const text = str(value);
  if (text === null || !text.trim()) return null;
  if (key === 'fill') return typeof (raw as { value?: unknown }).value === 'string' ? { fill: text, value: str((raw as { value: string }).value)! } : null;
  if (key === 'select') return typeof (raw as { option?: unknown }).option === 'string' ? { select: text, option: str((raw as { option: string }).option)! } : null;
  return { [key]: text } as BrowserStep;
}

const isRelativeInside = (path: string) => Boolean(path) && !path.startsWith('-') && !path.startsWith('/') && !/^[A-Za-z]:/.test(path) && !path.split(/[\\/]/).includes('..');
const NAVIGATION_KEY = /^(?:(?:Shift|Control|Alt|Meta)\+)*(?:Tab|Escape|Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/i;
const interacts = (step: BrowserStep) => INTERACTIONS.some((key) => key in step) && !('press' in step && NAVIGATION_KEY.test(step.press));

/** A URL assertion must prove navigation caused by the interaction, not merely by goto. */
function hasPositiveOutcome(steps: BrowserStep[], first: number): boolean {
  const origin = 'https://roadmap.invalid';
  let visited = `${origin}/`;
  for (const [i, step] of steps.entries()) {
    if ('goto' in step) {
      try { visited = new URL(step.goto, origin).href; } catch { return false; }
    }
    if (i <= first) continue;
    if ('expectText' in step) return true;
    if ('expectUrl' in step) {
      try { if (new URL(step.expectUrl, origin).href !== visited) return true; } catch { return false; }
    }
  }
  return false;
}

/** A command check's fields as the runner takes them, or null when one breaks a rule. */
function commandOf(v: Record<string, unknown>): CommandCheck | null {
  const argv = Array.isArray(v.argv) ? v.argv : [];
  if (!argv.length || argv.length > MAX_COMMAND_ARGS || argv.some((word) => typeof word !== 'string' || word.length > MAX_COMMAND_ARG_CHARS) || !(argv[0] as string).trim()) return null;
  const { cwd, expectExit, expectStdout, timeoutSeconds } = v;
  if (cwd !== undefined && (typeof cwd !== 'string' || cwd.length > 300 || !isRelativeInside(cwd))) return null;
  if (expectExit !== undefined && !(Number.isInteger(expectExit) && (expectExit as number) >= 0 && (expectExit as number) <= 255)) return null;
  if (expectStdout !== undefined && (typeof expectStdout !== 'string' || !expectStdout.trim() || expectStdout.length > 500)) return null;
  if (timeoutSeconds !== undefined && !(Number.isInteger(timeoutSeconds) && (timeoutSeconds as number) >= 1 && (timeoutSeconds as number) <= MAX_COMMAND_SECONDS)) return null;
  return {
    argv: argv as string[],
    ...(cwd !== undefined ? { cwd: cwd as string } : {}),
    ...(expectExit !== undefined ? { expectExit: expectExit as number } : {}),
    ...(expectStdout !== undefined ? { expectStdout: expectStdout as string } : {}),
    ...(timeoutSeconds !== undefined ? { timeoutSeconds: timeoutSeconds as number } : {}),
  };
}

/**
 * The checks of an answer's `orqestria-checks` block (a JSON array), each checked: of a criterion the
 * caller names, of a known kind, inside the limits. A check that breaks a rule is refused with why.
 */
export function parseChecks(answer: string, criterionIds: Set<string>): { checks: CheckDef[]; refused: Array<{ criterionId: string | null; reason: string }> } {
  const match = new RegExp(`\`\`\`${CHECKS_FENCE}[^\\n]*\\n([\\s\\S]*?)\`\`\``).exec(answer);
  if (!match) return { checks: [], refused: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]!);
  } catch {
    return { checks: [], refused: [{ criterionId: null, reason: m.srv_roadmap_check_json_array() }] };
  }
  const list = Array.isArray(parsed) ? parsed : [];
  const checks: CheckDef[] = [];
  const refused: Array<{ criterionId: string | null; reason: string }> = [];
  for (const raw of list.slice(0, 60)) {
    const v = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const criterionId = str(v.criterionId, 64);
    const refuse = (reason: string) => refused.push({ criterionId, reason });
    if (!criterionId || !criterionIds.has(criterionId)) {
      refuse(m.srv_roadmap_check_criterion_scope());
      continue;
    }
    const login = v.login === true ? { login: true as const } : typeof v.login === 'string' && v.login.trim() && v.login.trim().length <= 40 ? { login: v.login.trim() } : {};
    if (v.kind === 'browser') {
      const raws = Array.isArray(v.steps) ? v.steps : [];
      const steps = raws.map(stepOf);
      if (steps.some((s) => s === null)) {
        refuse(m.srv_roadmap_check_step_unknown());
        continue;
      }
      const ok = steps as BrowserStep[];
      if (ok.length > MAX_BROWSER_STEPS) {
        refuse(m.srv_roadmap_check_step_limit({ max: MAX_BROWSER_STEPS }));
        continue;
      }
      const first = ok.findIndex(interacts);
      if (first < 0) {
        refuse(m.srv_roadmap_check_no_interaction());
        continue;
      }
      if (!hasPositiveOutcome(ok, first)) {
        refuse(m.srv_roadmap_check_positive_outcome());
        continue;
      }
      checks.push({ criterionId, ...login, kind: 'browser', steps: ok, ...effectOf(v.effect) });
    } else if (v.kind === 'api') {
      const requests = (Array.isArray(v.requests) ? v.requests : []).map((r): ApiRequest | null => {
        if (!r || typeof r !== 'object') return null;
        const q = r as Record<string, unknown>;
        const method = str(q.method, 10)?.toUpperCase();
        const path = str(q.path, 500);
        if (!method || !/^(GET|POST|PUT|PATCH|DELETE)$/.test(method) || !path?.startsWith('/')) return null;
        return {
          method, path,
          ...(q.json !== undefined ? { json: q.json } : {}),
          ...(typeof q.expectStatus === 'number' ? { expectStatus: q.expectStatus } : {}),
          ...(q.expectJson && typeof q.expectJson === 'object' && !Array.isArray(q.expectJson) ? { expectJson: q.expectJson as Record<string, unknown> } : {}),
        };
      });
      if (!requests.length || requests.some((r) => r === null)) {
        refuse(m.srv_roadmap_check_api_request());
        continue;
      }
      if (requests.length > MAX_API_REQUESTS) {
        refuse(m.srv_roadmap_check_request_limit({ max: MAX_API_REQUESTS }));
        continue;
      }
      if (!requests.some((r) => r!.expectStatus !== undefined || Object.keys(r!.expectJson ?? {}).length > 0)) {
        refuse(m.srv_roadmap_check_api_expectation());
        continue;
      }
      checks.push({ criterionId, ...login, kind: 'api', requests: requests as ApiRequest[], ...effectOf(v.effect) });
    } else if (v.kind === 'test') {
      const file = str(v.file, 300);
      const name = str(v.name, 300)?.trim();
      if (!file || !isRelativeInside(file) || !name) {
        refuse(m.srv_roadmap_check_test_definition());
        continue;
      }
      checks.push({ criterionId, kind: 'test', file, name });
    } else if (v.kind === 'command') {
      const command = commandOf(v);
      if (!command) {
        refuse(m.srv_roadmap_check_command_definition({ max: MAX_COMMAND_SECONDS }));
        continue;
      }
      checks.push({ criterionId, kind: 'command', ...command });
    } else {
      refuse(m.srv_roadmap_check_kind());
    }
  }
  return { checks, refused };
}

// ------------------------------------------------------------------ browser

const masked = (text: string, mask: string[]) => mask.filter(Boolean).reduce((out, secret) => out.split(secret).join('•••'), text);

function describeStep(step: BrowserStep): string {
  const [key, value] = Object.entries(step)[0]!;
  if ('fill' in step) return m.srv_roadmap_check_fill({ target: step.fill, value: step.value });
  if ('select' in step) return m.srv_roadmap_check_select({ target: step.select, value: step.option });
  return value === true ? key : `${key} "${String(value)}"`;
}

type Page = import('playwright-core').Page;
type Locator = import('playwright-core').Locator;

/**
 * A target as the agent wrote it: a Playwright selector (text=, role=, css=, #id, .class, [attr]) or the words on it.
 * Only a visible one: a hidden part earlier on the page may carry the same name.
 */
function target(page: Page, text: string, as: 'action' | 'field'): Locator {
  if (/^(text=|role=|css=|xpath=|#|\.|\[)/.test(text)) return page.locator(text).filter({ visible: true }).first();
  if (as === 'field') return page.getByLabel(text).or(page.getByPlaceholder(text)).filter({ visible: true }).first();
  const words = page.getByText(text, { exact: true });
  // The whole label of an option, not its words alone: the control itself often lies invisibly over them.
  return page.getByRole('button', { name: text }).or(page.getByRole('link', { name: text })).or(page.locator('label').filter({ has: words })).or(words).filter({ visible: true }).first();
}

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
}

/**
 * Playwright routes only the first request in an HTTP redirect chain. Chromium interception also
 * pauses each redirected request, before cookies or a request body can leave the app's origin.
 */
async function confinePage(context: import('playwright-core').BrowserContext, page: Page, base: URL, onOutside: () => void): Promise<void> {
  await context.route('**/*', async (route) => {
    try {
      const request = route.request();
      // A popup's first navigation can arrive before Playwright has created its frame. Without
      // a known frame we cannot prove that this request belongs to the page being checked.
      const frame = request.frame();
      if (frame.page() !== page || new URL(request.url()).origin !== base.origin) {
        if (request.isNavigationRequest() && frame.parentFrame() === null) onOutside();
        await route.abort('blockedbyclient');
      } else await route.continue();
    } catch {
      onOutside();
      // Fail closed for a missing frame or failed interception. A request may already be gone
      // when cancellation closes its context; neither route action may escape this callback.
      await route.abort('blockedbyclient').catch(() => undefined);
    }
  });
  const session = await context.newCDPSession(page);
  const { frameTree } = await session.send('Page.getFrameTree');
  session.on('Fetch.requestPaused', (event) => {
    const inside = new URL(event.request.url).origin === base.origin;
    if (!inside && event.resourceType === 'Document' && event.frameId === frameTree.frame.id) onOutside();
    const action = inside
      ? session.send('Fetch.continueRequest', { requestId: event.requestId })
      : session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' });
    // The browser may already be closing on timeout or cancellation.
    void action.catch(() => undefined);
  });
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
}

/**
 * Runs a browser check on the app at `baseUrl`: `before` first (logging in), then the check's steps.
 * Any step that fails ends the check with a picture of the page; the whole run stops at the limit.
 */
export async function runBrowserCheck(def: Extract<CheckDef, { kind: 'browser' }>, options: { baseUrl: string; signal: AbortSignal; before?: BrowserStep[]; mask?: string[]; timeoutMs?: number }): Promise<CheckOutcome> {
  // Stored checks predate today's guards too: a previously accepted trivial check proves nothing.
  const parsed = parseChecks(`\`\`\`${CHECKS_FENCE}\n${JSON.stringify([def])}\n\`\`\``, new Set([def.criterionId]));
  if (!parsed.checks.length) return { result: 'not_run', log: [], failedStep: null, reason: parsed.refused[0]?.reason ?? m.srv_roadmap_check_invalid(), pictures: [] };
  const mask = options.mask ?? [];
  const executablePath = findChrome();
  if (!executablePath) return { result: 'not_run', log: [], failedStep: null, reason: m.srv_roadmap_check_chrome_missing(), pictures: [] };
  const { chromium, errors } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--hide-scrollbars', '--mute-audio'] });
  const base = new URL(options.baseUrl);
  const log: string[] = [];
  const pictures: CheckOutcome['pictures'] = [];
  let timedOut = false;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= browser.close().catch(() => undefined);
  const stop = () => { void close(); };
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, options.timeoutMs ?? CHECK_TIMEOUT_MS);
  options.signal.addEventListener('abort', stop, { once: true });
  const before = options.before ?? [];
  let page: Page | null = null;
  let index = -1;
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce', ignoreHTTPSErrors: true, serviceWorkers: 'block' });
    let outsideApp = false;
    page = await context.newPage();
    await confinePage(context, page, base, () => { outsideApp = true; });
    page.setDefaultTimeout(STEP_TIMEOUT_MS);
    const all = [...before, ...def.steps];
    for (let i = 0; i < all.length; i++) {
      index = i - before.length;
      const step = all[i]!;
      await runStep(page, step, base, pictures);
      if (outsideApp) throw new Error(m.srv_roadmap_check_left_app());
      if (index >= 0) log.push(masked(m.srv_roadmap_check_step_ok({ step: index + 1, action: describeStep(step) }), mask));
    }
    return { result: 'passed', log, failedStep: null, reason: null, pictures };
  } catch (error) {
    const raw = timedOut ? m.srv_roadmap_check_timeout({ seconds: Math.round((options.timeoutMs ?? CHECK_TIMEOUT_MS) / 1000) }) : options.signal.aborted ? m.srv_roadmap_check_stopped() : (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 300);
    const reason = masked(index < 0 ? m.srv_roadmap_check_login_failed({ reason: raw }) : raw, mask);
    // A target Playwright waited for in vain, or one a step did not find.
    const code = timedOut || options.signal.aborted ? undefined : error instanceof StepFailure ? error.code : error instanceof errors.TimeoutError ? 'target_missing' as const : undefined;
    const step = index >= 0 ? def.steps[index] : undefined;
    if (step) log.push(masked(`${index + 1}. ${describeStep(step)}: ${reason}`, mask));
    if (page && !timedOut && !options.signal.aborted) {
      const png = await page.screenshot({ type: 'png', animations: 'disabled' }).catch(() => null);
      if (png) pictures.push({ caption: m.srv_roadmap_check_failed_step({ step: Math.max(index, 0) + 1 }), png });
    }
    return { result: 'failed', log, failedStep: Math.max(index, 0), reason, pictures, ...(code ? { code } : {}) };
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', stop);
    await close();
  }
}

export async function runStep(page: Page, step: BrowserStep, base: URL, pictures: CheckOutcome['pictures']): Promise<void> {
  if ('goto' in step) {
    const url = new URL(step.goto, base);
    if (url.origin !== base.origin) throw new StepFailure(m.srv_roadmap_check_outside_path({ path: step.goto }), 'target_missing');
    await page.goto(url.href, { waitUntil: 'load' });
    await settle(page);
  } else if ('click' in step) {
    await target(page, step.click, 'action').click();
    await settle(page);
  } else if ('fill' in step) {
    await target(page, step.fill, 'field').fill(step.value);
  } else if ('select' in step) {
    const field = target(page, step.select, 'field');
    await field.selectOption({ label: step.option }).catch(() => field.selectOption(step.option));
  } else if ('check' in step) {
    await target(page, step.check, 'field').check();
  } else if ('press' in step) {
    await page.keyboard.press(step.press);
    await settle(page);
  } else if ('reload' in step) {
    await page.reload({ waitUntil: 'load' });
    await settle(page);
  } else if ('expectText' in step) {
    // Filter before taking the first match: the text may stand earlier in a part that is hidden now.
    const found = await page.getByText(step.expectText).filter({ visible: true }).first().waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
    if (!found) throw new StepFailure(m.srv_roadmap_check_text_missing({ text: step.expectText }), 'target_missing');
  } else if ('expectNoText' in step) {
    // Filter before taking the first match: a hidden template must not hide a visible duplicate.
    const match = page.getByText(step.expectNoText).filter({ visible: true }).first();
    const hidden = await match.waitFor({ state: 'hidden', timeout: 5000 }).then(() => true, () => false);
    if (!hidden) {
      // The text may be part of a longer sentence that belongs there: the sentence says which of the two it is.
      const found = (await match.innerText({ timeout: 1000 }).catch(() => step.expectNoText)).replace(/\s+/g, ' ').trim();
      const at = Math.max(0, found.toLowerCase().indexOf(step.expectNoText.toLowerCase()) - 60);
      throw new Error(m.srv_roadmap_check_text_remains({ text: step.expectNoText, found: found.slice(at, at + step.expectNoText.length + 120) }));
    }
  } else if ('expectUrl' in step) {
    const expected = new URL(step.expectUrl, base);
    if (expected.origin !== base.origin) throw new Error(m.srv_roadmap_check_left_app());
    const ok = await page.waitForURL((url) => url.href === expected.href, { timeout: 5000 }).then(() => true, () => false);
    if (!ok) throw new Error(m.srv_roadmap_check_url_mismatch({ actual: page.url(), expected: expected.href }));
  } else if ('screenshot' in step) {
    pictures.push({ caption: step.screenshot, png: await page.screenshot({ type: 'png', animations: 'disabled' }) });
  }
}

// ------------------------------------------------------------------ api

/** The value at a dot path (`0.text`, `data.items.1.id`). */
function at(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((v, key) => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined), value);
}

export interface ApiCheckOptions {
  baseUrl: string;
  signal: AbortSignal;
  before?: BrowserStep[];
  mask?: string[];
  headers?: Record<string, string>;
  timeoutMs?: number;
}

type ApiReply = { status: number; text: string };
type ApiTransport = (url: URL, request: ApiRequest) => Promise<ApiReply>;

export async function runApiCheck(def: Extract<CheckDef, { kind: 'api' }>, options: ApiCheckOptions): Promise<CheckOutcome> {
  return options.before ? runAuthenticatedApiCheck(def, options) : runApiRequests(def, options);
}

/** One browser and cookie jar per check, closed before returning; no credentials or pictures persist. */
async function runAuthenticatedApiCheck(def: Extract<CheckDef, { kind: 'api' }>, options: ApiCheckOptions): Promise<CheckOutcome> {
  const failed = (reason: string): CheckOutcome => ({ result: 'failed', log: [], failedStep: 0, reason, pictures: [] });
  if (options.signal.aborted) return failed(m.srv_roadmap_check_stopped());
  const executablePath = findChrome();
  if (!executablePath) return { result: 'not_run', log: [], failedStep: null, reason: m.srv_roadmap_check_chrome_missing(), pictures: [] };
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--hide-scrollbars', '--mute-audio'] });
  const base = new URL(options.baseUrl);
  const mask = [...options.mask ?? [], ...(options.before ?? []).flatMap((step) => 'fill' in step ? [step.value] : [])];
  let context: import('playwright-core').BrowserContext | null = null;
  let closing: Promise<void> | undefined;
  let timedOut = false;
  let outsideApp = false;
  let loggedIn = false;
  const close = () => closing ??= (async () => {
    await context?.request.dispose().catch(() => undefined);
    await browser.close().catch(() => undefined);
  })();
  const stop = () => { void close(); };
  const timer = setTimeout(() => { timedOut = true; stop(); }, options.timeoutMs ?? CHECK_TIMEOUT_MS);
  options.signal.addEventListener('abort', stop, { once: true });
  const stopped = () => options.signal.aborted ? m.srv_roadmap_check_stopped() : m.srv_roadmap_check_timeout({ seconds: Math.round((options.timeoutMs ?? CHECK_TIMEOUT_MS) / 1000) });
  const rememberCookies = async () => {
    for (const cookie of await context!.cookies()) if (cookie.value && !mask.includes(cookie.value)) mask.push(cookie.value);
  };
  try {
    if (options.signal.aborted) return failed(stopped());
    context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce', ignoreHTTPSErrors: true, serviceWorkers: 'block' });
    const page = await context.newPage();
    await confinePage(context, page, base, () => { outsideApp = true; });
    page.setDefaultTimeout(STEP_TIMEOUT_MS);
    for (const step of options.before ?? []) {
      // A recipe may contain screenshots. Login pixels must never enter check evidence.
      if ('screenshot' in step) continue;
      await runStep(page, step, base, []);
      await rememberCookies();
      if (outsideApp) return failed(m.srv_roadmap_check_left_app());
    }
    loggedIn = true;
    const outcome = await runApiRequests(def, { ...options, mask }, async (url, request) => {
      if (options.signal.aborted || timedOut) throw new Error(stopped());
      // APIRequestContext shares only this new browser context's cookie jar. Browser routing does
      // not intercept APIRequestContext, so the runner validates the origin and never follows redirects.
      const response = await context!.request.fetch(url.href, {
        method: request.method,
        headers: { accept: 'application/json', ...(request.json !== undefined ? { 'content-type': 'application/json' } : {}), ...options.headers },
        ...(request.json !== undefined ? { data: JSON.stringify(request.json) } : {}),
        maxRedirects: 0,
        timeout: STEP_TIMEOUT_MS,
      });
      try {
        await rememberCookies();
        const location = response.headers()['location'];
        if (response.status() >= 300 && response.status() < 400 && location && new URL(location, url).origin !== base.origin) throw new Error(m.srv_roadmap_check_api_origin());
        return { status: response.status(), text: await response.text() };
      } finally { await response.dispose(); }
    });
    return options.signal.aborted || timedOut ? { result: 'failed', log: outcome.log, pictures: outcome.pictures, failedStep: outcome.failedStep ?? Math.max(def.requests.length - 1, 0), reason: stopped() } : outcome;
  } catch {
    // Browser errors can contain a redirect URL, a credential or a server-generated token.
    const reason = options.signal.aborted || timedOut ? stopped() : outsideApp ? m.srv_roadmap_check_left_app() : loggedIn ? m.srv_roadmap_check_api_request_failed() : m.srv_roadmap_login_steps_failed();
    return failed(reason);
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', stop);
    await close();
  }
}

async function runApiRequests(def: Extract<CheckDef, { kind: 'api' }>, options: ApiCheckOptions, transport?: ApiTransport): Promise<CheckOutcome> {
  const base = new URL(options.baseUrl);
  const mask = options.mask ?? [];
  const log: string[] = [];
  let cookie = '';
  for (let i = 0; i < def.requests.length; i++) {
    const r = def.requests[i]!;
    const fail = (reason: string, code?: CheckFailureCode): CheckOutcome => {
      log.push(masked(`${i + 1}. ${r.method} ${r.path}: ${reason}`, mask));
      return { result: 'failed', log, failedStep: i, reason: masked(reason, mask), pictures: [], ...(code ? { code } : {}) };
    };
    const url = new URL(r.path, base);
    if (url.origin !== base.origin) return fail(m.srv_roadmap_check_api_origin());
    let reply: ApiReply;
    try {
      if (transport) reply = await transport(url, r);
      else {
        const res = await fetch(url, {
          method: r.method,
          headers: { accept: 'application/json', ...(r.json !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...options.headers },
          ...(r.json !== undefined ? { body: JSON.stringify(r.json) } : {}),
          redirect: 'manual',
          signal: AbortSignal.any([options.signal, AbortSignal.timeout(STEP_TIMEOUT_MS)]),
        });
        const set = res.headers.getSetCookie?.() ?? [];
        if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
        reply = { status: res.status, text: await res.text().catch(() => '') };
      }
    } catch (error) {
      return fail(transport ? m.srv_roadmap_check_api_request_failed() : error instanceof Error ? error.message : String(error));
    }
    if (r.expectStatus !== undefined && reply.status !== r.expectStatus) return fail(m.srv_roadmap_check_api_status({ actual: reply.status, expected: r.expectStatus }), reply.status === 404 ? 'target_missing' : undefined);
    if (r.expectJson) {
      let body: unknown;
      try {
        body = JSON.parse(reply.text);
      } catch {
        return fail(m.srv_roadmap_check_api_json());
      }
      for (const [path, want] of Object.entries(r.expectJson)) {
        const got = at(body, path);
        if (JSON.stringify(got) !== JSON.stringify(want)) return fail(transport ? m.srv_roadmap_check_api_private_value({ path }) : m.srv_roadmap_check_api_value({ path, actual: JSON.stringify(got) ?? m.srv_roadmap_check_value_missing(), expected: JSON.stringify(want) }));
      }
    }
    log.push(masked(`${i + 1}. ${r.method} ${r.path}: ${reply.status}`, mask));
  }
  return { result: 'passed', log, failedStep: null, reason: null, pictures: [] };
}

// ------------------------------------------------------------------ test

export type TestFramework = 'vitest' | 'jest' | 'phpunit' | 'node';
type NamedTest = Extract<CheckDef, { kind: 'test' }>;
const escapedPattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Program input: Vitest's CLI treats even an absolute filename as a substring filter.
// Select the exact specification before it executes, while retaining the project's config.
const VITEST_NAMED_CHECK = `
import { realpathSync } from 'node:fs';
import { createVitest } from 'vitest/node';
const [file, pattern, report] = process.argv.slice(1);
// Vitest 5 separates describe titles with " > "; its JSON fullName still uses spaces.
// Both spellings are bounded by the anchors; the report must match the exact fullName.
const ctx = await createVitest('test', { watch: false, reporters: ['json'], outputFile: report || undefined, testNamePattern: pattern.replace(/ /g, '(?: > | )') });
try {
  await (ctx.standalone ? ctx.standalone() : ctx.init());
  const exact = (await ctx.globTestSpecifications([file])).filter(spec => realpathSync(spec.moduleId) === realpathSync(file));
  if (exact.length !== 1) process.exitCode = 1;
  else await ctx.runTestSpecifications(exact);
} finally { await ctx.close(); }
`;

/** PHPUnit accepts a file-local Class::method or a fully qualified name. */
function phpunitNamePattern(name: string): string {
  const separator = name.indexOf('::');
  const shortClass = separator > 0 && !name.slice(0, separator).includes('\\');
  // A namespace cannot cross the class/method separator. Keep names literal, including data sets.
  return `^${shortClass ? '(?:[^\\\\:]+\\\\)*' : ''}${escapedPattern(name)}$`;
}

/**
 * The node a project's own tests run on: the machine's, as `npm run test` finds it on the PATH. The signed app's bundled
 * node may refuse a project's native modules (library validation), so it is used only when the machine has none.
 */
export function machineNode(env: NodeJS.ProcessEnv = process.env): string {
  for (const dir of hostDirs(env)) {
    const path = join(dir, process.platform === 'win32' ? 'node.exe' : 'node');
    try { accessSync(path, constants.X_OK); return path; } catch { /* not here */ }
  }
  return process.execPath;
}

/** An exact file, and an escaped name pattern. A machine report establishes identity. */
export function testCheckCommand(cwd: string, def: NamedTest, reportPath?: string, node: string = machineNode()): { framework: TestFramework; argv: string[] } | null {
  if (!isRelativeInside(def.file) || !def.name.trim()) return null;
  const file = resolve(cwd, def.file);
  const pattern = `^${escapedPattern(def.name)}$`;
  const output = reportPath ? [`--outputFile=${reportPath}`] : [];
  let deps: Record<string, unknown> = {};
  let testScript = '';
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown>; scripts?: Record<string, unknown> };
    deps = { ...pkg.dependencies, ...pkg.devDependencies };
    testScript = typeof pkg.scripts?.test === 'string' ? pkg.scripts.test : '';
  } catch {
    // Not a Node project.
  }
  const source = safeRead(file);
  // keyword-ok: these adapter capabilities inspect machine file extensions, imports and package scripts, never prose.
  const adapters: Array<{ framework: TestFramework; files: RegExp; available: boolean; imported: boolean }> = [
    { framework: 'vitest', files: /\.[cm]?[jt]sx?$/i, available: Object.hasOwn(deps, 'vitest'), imported: /(?:from\s*|require\s*\()\s*['"]vitest['"]/.test(source) },
    { framework: 'jest', files: /\.[cm]?[jt]sx?$/i, available: Object.hasOwn(deps, 'jest'), imported: /(?:from\s*|require\s*\()\s*['"]@jest\/globals['"]/.test(source) },
    { framework: 'phpunit', files: /\.php$/i, available: existsSync(join(cwd, 'phpunit.xml')) || existsSync(join(cwd, 'phpunit.xml.dist')), imported: false },
    { framework: 'node', files: /\.[cm]?[jt]s$/i, available: Boolean(reportPath) && (/\bnode\b[^|&;]*\s--test\b/.test(testScript) || /(?:from\s*|require\s*\()\s*['"]node:test['"]/.test(source)), imported: /(?:from\s*|require\s*\()\s*['"]node:test['"]/.test(source) },
  ];
  const compatible = adapters.filter(adapter => adapter.available && adapter.files.test(def.file));
  const imported = compatible.filter(adapter => adapter.imported);
  const candidates = imported.length ? imported : compatible;
  // A mixed project can have several runners. A named check needs one unambiguous file owner;
  // its author can use an explicit command check when the file/configuration does not identify one.
  if (candidates.length !== 1) return null;
  const framework = candidates[0]!.framework;
  if (framework === 'vitest') return { framework, argv: [node, '--input-type=module', '-e', VITEST_NAMED_CHECK, file, pattern, reportPath ?? ''] };
  if (framework === 'jest') return { framework, argv: ['npx', '--no-install', 'jest', '--runTestsByPath', file, '-t', pattern, '--json', ...output] };
  if (framework === 'phpunit') {
    // The same file-local identity rule selects the test and verifies its canonical JUnit name.
    const filter = `~${phpunitNamePattern(def.name).replace(/~/g, '\\~')}~`;
    return { framework: 'phpunit', argv: ['vendor/bin/phpunit', '--filter', filter, ...(reportPath ? [`--log-junit=${reportPath}`] : []), file] };
  }
  // Node's own runner matches the full name, describe titles and the test joined by spaces; its JUnit report names file and test.
  if (framework === 'node' && reportPath) {
    return { framework: 'node', argv: [node, '--test', `--test-name-pattern=${pattern}`, '--test-reporter=junit', `--test-reporter-destination=${reportPath}`, file] };
  }
  return null;
}

function safeRead(path: string): string {
  try { return statSync(path).size <= 1024 * 1024 ? readFileSync(path, 'utf8') : ''; } catch { return ''; }
}

function exactFile(cwd: string, file: string): string | null {
  return inside(cwd, file, 'file');
}

/** The real path of `path` under `cwd`, through any link, when it is a file (or a folder, the root too) inside it. */
function inside(cwd: string, path: string, as: 'file' | 'folder'): string | null {
  if (!isRelativeInside(path)) return null;
  try {
    const root = realpathSync(cwd);
    const real = realpathSync(resolve(cwd, path));
    const tail = relative(root, real);
    if (tail.startsWith('..') || isAbsolute(tail)) return null;
    return as === 'file' ? (tail && statSync(real).isFile() ? real : null) : statSync(real).isDirectory() ? real : null;
  } catch { return null; }
}

const xmlText = (text: string) => text.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (entity) => {
  const known: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };
  if (known[entity]) return known[entity];
  const code = entity.startsWith('&#x') ? Number.parseInt(entity.slice(3, -1), 16) : Number(entity.slice(2, -1));
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
});

/** Only the one requested test can prove the criterion; aggregate console counts cannot. */
export function testCheckPassed(framework: TestFramework, report: string, exitCode: number | null, expected: { cwd: string; file: string; name: string }): boolean {
  if (exitCode !== 0) return false;
  const expectedFile = exactFile(expected.cwd, expected.file);
  if (!expectedFile) return false;
  const matchesFile = (value: unknown) => {
    if (typeof value !== 'string') return false;
    try { return realpathSync(resolve(expected.cwd, value)) === expectedFile; } catch { return false; }
  };
  if (framework === 'node') {
    if (/<!DOCTYPE|<!ENTITY|<(?:failure|error)\b/i.test(report)) return false; // keyword-ok: parses Node's JUnit XML report, machine text
    // The full name is the enclosing suites' names and the test's, joined by spaces.
    const suites: string[] = [];
    const performed: Array<{ name: string; title: string; file: string | undefined }> = [];
    let namesakes = 0;
    for (const tag of report.matchAll(/<(\/?)(testsuite|testcase)\b([^>]*?)(\/?)>([\s\S]*?)(?=<\/?(?:testsuite|testcase)\b|<\/testsuites|$)/g)) { // keyword-ok: parses Node's JUnit XML report, machine text
      const [, closing, kind, rawAttrs, selfClosing, body] = tag;
      const attrs = Object.fromEntries([...rawAttrs!.matchAll(/([\w.-]+)\s*=\s*(["'])(.*?)\2/g)].map((match) => [match[1]!, xmlText(match[3]!)]));
      if (kind === 'testsuite') { if (closing) suites.pop(); else if (!selfClosing) suites.push(attrs.name ?? ''); continue; }
      if (closing) continue;
      if (attrs.name === expected.name) namesakes += 1;
      if (/<skipped\b/.test(body ?? '') || attrs.skipped !== undefined) continue;
      performed.push({ name: [...suites, attrs.name ?? ''].join(' '), title: attrs.name ?? '', file: attrs.file });
    }
    // Node also selects a test by its own title: that identifies it as long as no other test in the file shares it.
    const only = performed.length === 1 ? performed[0]! : undefined;
    return only !== undefined && (only.name === expected.name || (only.title === expected.name && namesakes === 1)) && matchesFile(only.file);
  }
  if (framework === 'phpunit') {
    // Read only the bounded JUnit fields we need. No DTDs or entity expansion.
    if (!/<testsuites?\b/.test(report) || /<!DOCTYPE|<!ENTITY|<(?:failure|error)\b/i.test(report)) return false; // keyword-ok: parses Node's JUnit XML report, machine text
    const cases = [...report.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase\s*>)/g)];
    // A skipped namesake still makes a short class reference ambiguous.
    if (cases.length !== 1 || /<skipped\b/.test(cases[0]![2] ?? '')) return false;
    const attrs = Object.fromEntries([...cases[0]![1]!.matchAll(/([\w.-]+)\s*=\s*(["'])(.*?)\2/g)].map((match) => [match[1]!, xmlText(match[3]!)]));
    // PHPUnit keeps the actual namespace in class; classname substitutes dots for backslashes.
    const className = attrs.class ?? attrs.classname ?? '';
    if (!className || className.includes(':') || typeof attrs.name !== 'string') return false;
    const separator = expected.name.indexOf('::');
    const shortClass = separator > 0 && !expected.name.slice(0, separator).includes('\\');
    const reportedClass = shortClass ? className.slice(className.lastIndexOf('\\') + 1) : className;
    return matchesFile(attrs.file) && `${reportedClass}::${attrs.name}` === expected.name;
  }
  try {
    const data = JSON.parse(report) as { success?: unknown; numFailedTests?: unknown; numFailedTestSuites?: unknown; testResults?: unknown };
    if (data.success !== true || data.numFailedTests !== 0 || (data.numFailedTestSuites !== undefined && data.numFailedTestSuites !== 0) || !Array.isArray(data.testResults)) return false;
    const performed: Array<{ file: unknown; name: unknown; status: unknown }> = [];
    for (const raw of data.testResults) {
      if (!raw || typeof raw !== 'object') return false;
      const file = raw as { name?: unknown; status?: unknown; assertionResults?: unknown };
      if (file.status === 'failed' || !Array.isArray(file.assertionResults)) return false;
      for (const rawTest of file.assertionResults) {
        if (!rawTest || typeof rawTest !== 'object') return false;
        const test = rawTest as { fullName?: unknown; status?: unknown };
        if (test.status === 'pending' || test.status === 'skipped' || test.status === 'todo' || test.status === 'disabled') continue;
        performed.push({ file: file.name, name: test.fullName, status: test.status });
      }
    }
    return performed.length === 1 && performed[0]!.status === 'passed' && matchesFile(performed[0]!.file) && performed[0]!.name === expected.name;
  } catch { return false; }
}

export async function runTestCheck(def: NamedTest, options: ProcessCheckOptions & { timeoutMs?: number }): Promise<CheckOutcome> {
  if (!exactFile(options.cwd, def.file)) return { result: 'not_run', log: [], failedStep: null, reason: m.srv_roadmap_check_test_file(), pictures: [] };
  const reportDir = mkdtempSync(join(tmpdir(), 'orqestria-check-'));
  try {
    const reportPath = join(reportDir, 'result');
    const command = testCheckCommand(options.cwd, def, reportPath);
    if (!command) return { result: 'not_run', log: [], failedStep: null, reason: m.srv_roadmap_check_test_framework(), pictures: [] };
    if (checkedCommand(command.argv, options.cwd).kind === 'unsafe') {
      return { result: 'not_run', log: [], failedStep: null, reason: m.srv_roadmap_check_test_database(), pictures: [] };
    }
    const [bin, ...args] = command.argv;
    const result = await options.run(bin!, args, { cwd: options.cwd, env: testEnv(options.cwd, command.argv), timeoutMs: options.timeoutMs ?? TEST_TIMEOUT_MS, signal: options.signal, writePaths: [reportDir] });
    const execution = executionReceipt(command.argv, result, options.projectVerification);
    const output = `${result.stdout}\n${result.stderr}`;
    const tail = output.trim().split('\n').slice(-30);
    if (result.pgid === undefined && (result.exitCode === null || options.projectVerification)) return { result: 'not_run', log: tail, failedStep: null, reason: m.srv_roadmap_check_command_unavailable({ command: bin! }), pictures: [], execution };
    let report = '';
    try { if (statSync(reportPath).size <= 4 * 1024 * 1024) report = readFileSync(reportPath, 'utf8'); } catch { /* A missing report proves nothing. */ }
    if (!result.timedOut && !result.cancelled && testCheckPassed(command.framework, report, result.exitCode, { cwd: options.cwd, file: def.file, name: def.name })) {
      return { result: 'passed', log: [m.srv_roadmap_check_test_passed({ file: def.file, name: def.name })], failedStep: null, reason: null, pictures: [], execution };
    }
    const unmatched = !result.timedOut && result.exitCode === 0;
    const reason = result.timedOut ? m.srv_roadmap_check_test_timeout() : unmatched ? m.srv_roadmap_check_test_identity() : m.srv_roadmap_check_test_failed();
    return { result: 'failed', log: tail, failedStep: 0, reason, pictures: [], execution, ...(unmatched ? { code: 'target_missing' as const } : {}) };
  } finally { rmSync(reportDir, { recursive: true, force: true }); }
}

// ------------------------------------------------------------------ command

/** Runs a command check where a test check runs: in the repository's folder, with the tests' environment and limit. */
export async function runCommandCheck(def: Extract<CheckDef, { kind: 'command' }>, options: ProcessCheckOptions): Promise<CheckOutcome> {
  const notRun = (reason: string, log: string[] = []): CheckOutcome => ({ result: 'not_run', log, failedStep: null, reason, pictures: [] });
  // Stored checks are read back from the database: the same rules hold as when they were written.
  const command = commandOf(def as unknown as Record<string, unknown>);
  if (!command) return notRun(m.srv_roadmap_check_command_definition({ max: MAX_COMMAND_SECONDS }));
  const cwd = inside(options.cwd, command.cwd ?? '.', 'folder');
  if (!cwd) return notRun(m.srv_roadmap_check_command_folder());
  if (checkedCommand(command.argv, cwd).kind === 'unsafe') return notRun(m.srv_roadmap_check_command_database());
  const seconds = command.timeoutSeconds ?? MAX_COMMAND_SECONDS;
  const [bin, ...args] = command.argv;
  // A command in a subfolder still reads the whole project: a monorepo package resolves its root package.json and node_modules.
  const result = await options.run(bin!, args, { cwd, env: testEnv(cwd, command.argv), timeoutMs: seconds * 1000, signal: options.signal,
    ...(resolve(cwd) !== resolve(options.cwd) ? { readPaths: [options.cwd] } : {}) });
  const execution = executionReceipt(command.argv, result, options.projectVerification);
  const tail = `${result.stdout}\n${result.stderr}`.trim().split('\n').slice(-30);
  if (result.pgid === undefined && (result.exitCode === null || options.projectVerification)) return { ...notRun(m.srv_roadmap_check_command_unavailable({ command: bin! }), tail), execution };
  const expected = command.expectExit ?? 0;
  const reason = result.timedOut ? m.srv_roadmap_check_command_timeout({ seconds })
    : result.cancelled ? m.srv_roadmap_check_stopped()
      : result.exitCode !== expected ? m.srv_roadmap_check_command_exit({ actual: String(result.exitCode ?? result.signal ?? ''), expected: String(expected) })
        : command.expectStdout !== undefined && !result.stdout.includes(command.expectStdout) ? m.srv_roadmap_check_command_output({ text: command.expectStdout })
          : null;
  // As for a test check: a pass is one line, a failure keeps the output's tail.
  if (reason === null) return { result: 'passed', log: [m.srv_roadmap_check_command_passed({ command: commandLine(command.argv) })], failedStep: null, reason: null, pictures: [], execution };
  return { result: 'failed', log: tail, failedStep: 0, reason, pictures: [], execution };
}
