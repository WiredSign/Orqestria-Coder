/**
 * The built-in `orqestria_browser` MCP server: JSON-RPC 2.0 over streamable HTTP
 * (`POST /api/mcp/browser`). A run reaches it with the token minted for it (service.ts), and every
 * tool acts only on that run's own tabs. A run that may not write is told of the reading tools
 * only, and a call to another tool is refused. A tool that refuses or fails answers as a tool error
 * the agent can read, never as a JSON-RPC error.
 */
import { m } from '@orqestria/i18n';
import type { RunClock, TaskMode } from '@orqestria/providers';
import { DomainError } from '../errors.ts';
import type { ImageOwner } from '../images/service.ts';
import { initializeResult } from '../images/tools.ts';
import type { JsonRpcRequest, JsonRpcResponse } from '../internalMcp.ts';
import type { BrowserTab } from './driver.ts';
import type { OverlayInit } from './overlay.ts';
import { LOGIN_FIELDS, siteOf, type LoginField } from './secrets.ts';
import type { BrowserSession } from './session.ts';
import { BROWSER_NAME, browserToolsFor, PREVIEW_SIGN_IN, READING_TOOL_NAMES } from './tools.ts';
import { APP_TOOL_NAMES, APP_TOOLS, callAppTool, type RunApps } from './appTools.ts';

export const BROWSER_MCP_PATH = '/api/mcp/browser';

export type WaitKind = 'approval' | 'handover' | 'guide_step';
export type WaitAnswer = 'approved' | 'declined' | 'done';

/** One run's identity, as its token resolves to it. */
export interface BrowserRunContext {
  /** Unique per run access; it keys the run's tabs. */
  key: string;
  projectId: string;
  agentId: string;
  agentName: string;
  avatarUrl?: string | null;
  mode: TaskMode;
  owner: ImageOwner;
  run?: { runId: string; attemptId: string };
  clock?: RunClock;
  /** Host-created review copy and the only origin its verification may interact with. */
  verification?: { cwd: string; origin: string | null };
  /** The agent's look on the page; its portrait may still be loading. */
  init: OverlayInit | Promise<OverlayInit>;
}

export interface BrowserMcpDeps {
  sessionFor(ctx: BrowserRunContext): BrowserSession;
  /** Starts or reuses the project's local server when `url` is a stopped localhost address. */
  resolveUrl?(ctx: BrowserRunContext, url: string, signal?: AbortSignal): Promise<string>;
  /** What a writing task run should also do about the local address it opened (make the project openable), once per run. */
  openNote?(ctx: BrowserRunContext, url: string): string | null;
  /** Tells live listeners that a tab has started opening, before navigation completes. */
  onOpening?(ctx: BrowserRunContext): void;
  /** Hands the tab to the person and resolves with their answer, or `timed_out`. */
  waitForUser(ctx: BrowserRunContext, input: { tab: BrowserTab; kind: WaitKind; reason: string; cost: string | null }, signal?: AbortSignal): Promise<WaitAnswer | 'timed_out' | 'closed' | 'cancelled'>;
  /** No person attends this run (an autonomous one): a wait for them would hold it for nobody. */
  unattended?(ctx: BrowserRunContext): boolean;
  /** What a stored sign-in puts into a field of `pageUrl`; a password never goes back to the model. */
  secretValue(name: string, field: LoginField, pageUrl: string): string;
  /** Asks the UI to show an encrypted sign-in box in the chat or task for `name` on `site`. */
  requestLogin?(ctx: BrowserRunContext, input: { name: string; site: string; reason: string }): object | void;
  /** A verifying run: what the test sign-in of its local preview puts into a field of `pageUrl` (roadmap/login.ts). */
  previewSignIn?(ctx: BrowserRunContext, field: LoginField, pageUrl: string, signal?: AbortSignal): Promise<string>;
  /** The project's native app, for a run whose launch recipe starts one (appTools.ts). */
  apps?: RunApps;
  /** Keeps a screenshot beside the run's task for the person (browser_screenshot `keep`): its file name, or why not. */
  keepPicture?(ctx: BrowserRunContext, input: { name: string; png: Buffer }): Promise<{ kept: string } | { reason: string }>;
}

const SAY_MAX = 200;

function toolResult(data: object) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

function toolError(error: unknown) {
  if (!(error instanceof DomainError)) console.error(error);
  return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] };
}

function text(args: Record<string, unknown>, name: string, max = 10_000): string {
  const value = args[name];
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new DomainError('validation_error', m.srv_mcp_browser_bad_argument({ name }));
  return value;
}

function optionalText(args: Record<string, unknown>, name: string): string | null {
  return args[name] === undefined || args[name] === null ? null : text(args, name);
}

/** A page width or height in CSS pixels, kept within what a phone and a wide screen use; undefined when none was given. */
function pageSize(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(1920, Math.max(320, Math.round(value))) : undefined;
}

function diagnosticLimit(args: Record<string, unknown>): number {
  const limit = args.limit === undefined ? 50 : args.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new DomainError('validation_error', m.srv_mcp_browser_bad_argument({ name: 'limit' }));
  }
  return limit;
}

function webUrl(args: Record<string, unknown>): string {
  const given = text(args, 'url', 4000);
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    throw new DomainError('validation_error', m.srv_mcp_browser_bad_url());
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new DomainError('validation_error', m.srv_mcp_browser_bad_url());
  return url.href;
}

function oneOf<T extends string>(args: Record<string, unknown>, name: string, allowed: readonly T[]): T {
  const value = args[name];
  if (typeof value !== 'string' || !allowed.includes(value as T)) throw new DomainError('validation_error', m.srv_mcp_browser_bad_argument({ name }));
  return value as T;
}

/** The centre of an element, where the cursor goes; an element not on the page is an error. */
async function target(tab: BrowserTab, ref: string): Promise<{ x: number; y: number }> {
  const box = await tab.box(ref);
  if (!box) throw new DomainError('conflict', m.srv_mcp_browser_not_actionable({ ref }));
  return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
}

async function callTool(deps: BrowserMcpDeps, ctx: BrowserRunContext, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<object> {
  if (!browserToolsFor('workspace_write').some((t) => t.name === name)) {
    throw new DomainError('not_found', m.srv_mcp_internal_unknown_tool({ name }));
  }
  if (ctx.mode !== 'workspace_write' && !READING_TOOL_NAMES.has(name)) {
    throw new DomainError('forbidden', m.srv_mcp_browser_read_only({ name }));
  }
  // A verifying run types no stored sign-in: only the test sign-in its own preview was started with.
  if (ctx.verification && (!browserToolsFor(ctx.mode, true).some(tool => tool.name === name) || (args.secret !== undefined && args.secret !== PREVIEW_SIGN_IN))) {
    throw new DomainError('forbidden', m.srv_mcp_browser_verification_scope());
  }
  const session = deps.sessionFor(ctx);
  if (name === 'browser_open') {
    const rawUrl = webUrl(args);
    const finish = session.beginOpen();
    deps.onOpening?.(ctx);
    try {
      const url = deps.resolveUrl ? await deps.resolveUrl(ctx, rawUrl, signal) : rawUrl;
      const tab = await session.open(url);
      const note = deps.openNote?.(ctx, rawUrl) ?? null;
      return { tab: tab.id, url: tab.url(), ...(note ? { openProject: note } : {}) };
    } finally {
      finish();
    }
  }
  if (name === 'browser_tabs') return { tabs: session.list() };
  if (name === 'browser_close') {
    const id = text(args, 'tab', 64);
    return { closed: id, tabs: await session.close(id) };
  }
  if (name === 'browser_request_login') {
    const loginName = text(args, 'name', 64);
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(loginName)) throw new DomainError('validation_error', m.srv_mcp_browser_bad_secret_name());
    const site = siteOf(text(args, 'site', 2000));
    const reason = optionalText(args, 'reason') ?? '';
    return (deps.requestLogin ? deps.requestLogin(ctx, { name: loginName, site, reason }) : undefined) ?? { requested: true, name: loginName, site };
  }
  const tab = session.tab(text(args, 'tab', 64));
  if (ctx.verification && !READING_TOOL_NAMES.has(name) && (!ctx.verification.origin || new URL(tab.url()).origin !== ctx.verification.origin)) {
    throw new DomainError('forbidden', m.srv_mcp_browser_verification_scope());
  }
  switch (name) {
    case 'browser_console':
    case 'browser_network':
    case 'browser_performance': {
      if (!tab.diagnostics) throw new DomainError('conflict', m.srv_mcp_browser_diagnostics_unavailable());
      if (name === 'browser_performance') return await tab.diagnostics.performance();
      const limit = diagnosticLimit(args);
      return name === 'browser_console' ? tab.diagnostics.console(limit) : tab.diagnostics.network(limit);
    }
    case 'browser_navigate': {
      const rawUrl = webUrl(args);
      const url = deps.resolveUrl ? await deps.resolveUrl(ctx, rawUrl, signal) : rawUrl;
      await tab.goto(url);
      const note = deps.openNote?.(ctx, rawUrl) ?? null;
      return { url: tab.url(), ...(note ? { openProject: note } : {}) };
    }
    case 'browser_back':
      await tab.back();
      return { url: tab.url() };
    case 'browser_snapshot':
      return { url: tab.url(), snapshot: await tab.snapshot() };
    case 'browser_screenshot': {
      const width = pageSize(args.width);
      const options = { ...(width ? { width } : {}), ...(args.full === true ? { full: true } : {}) };
      const keep = optionalText(args, 'keep');
      await tab.overlay({ kind: 'hidden', on: true });
      let png: Buffer;
      try {
        png = Object.keys(options).length ? await tab.screenshot(options) : await tab.screenshot();
      } finally {
        await tab.overlay({ kind: 'hidden', on: false });
      }
      if (!keep) return { image: png.toString('base64') };
      const name = keep.slice(0, 80);
      const kept = deps.keepPicture ? await deps.keepPicture(ctx, { name, png }) : { reason: 'pictures are kept only for a task' }; // i18n-ignore: model input
      return { image: png.toString('base64'), note: 'kept' in kept ? `Kept beside the task as ${kept.kept}.` : `The picture was not kept: ${kept.reason}.` }; // i18n-ignore: model input
    }
    case 'browser_resize': {
      const width = args.width === 0 || args.width === null ? null : pageSize(args.width);
      if (width === undefined) throw new DomainError('validation_error', m.srv_mcp_browser_bad_argument({ name: 'width' }));
      const height = width === null ? undefined : pageSize(args.height);
      const size = await tab.resize(width, height);
      return size ?? { width: null, height: null };
    }
    case 'browser_say':
      await tab.overlay({ kind: 'say', text: text(args, 'text', SAY_MAX) });
      return { shown: true };
    case 'browser_click': {
      const ref = text(args, 'ref', 64);
      await tab.overlay({ kind: 'click', ...(await target(tab, ref)) });
      return { outcome: await tab.click(ref) };
    }
    case 'browser_type': {
      const ref = text(args, 'ref', 64);
      const given = args.text !== undefined && args.text !== null;
      const secret = optionalText(args, 'secret');
      if (given === (secret !== null)) throw new DomainError('validation_error', m.srv_mcp_browser_text_or_secret());
      const field = args.field === undefined || args.field === null ? 'password' : oneOf(args, 'field', LOGIN_FIELDS);
      // A stored password goes to a password field only, never into a result, a bubble or an error.
      if (secret !== null && field === 'password' && !(await tab.isPassword(ref))) throw new DomainError('validation_error', m.srv_mcp_browser_secret_not_password());
      const value = secret === null ? text(args, 'text')
        : ctx.verification && deps.previewSignIn ? await deps.previewSignIn(ctx, field, tab.url(), signal)
          : deps.secretValue(secret, field, tab.url());
      if (secret !== null && field === 'password') session.rememberSecret(value);
      await tab.overlay({ kind: 'move', ...(await target(tab, ref)) });
      return { outcome: await tab.type(ref, value, args.submit === true) };
    }
    case 'browser_press':
      return { outcome: await tab.press(text(args, 'key', 32)) };
    case 'browser_select': {
      const ref = text(args, 'ref', 64);
      const value = text(args, 'value', 500);
      await tab.overlay({ kind: 'move', ...(await target(tab, ref)) });
      return { outcome: await tab.select(ref, value) };
    }
    case 'browser_scroll': {
      const ref = optionalText(args, 'ref');
      await tab.scroll(ref ? { ref } : { direction: oneOf(args, 'direction', ['up', 'down'] as const) });
      return { scrolled: true };
    }
    case 'browser_point': {
      const ref = text(args, 'ref', 64);
      await tab.overlay({ kind: 'point', ...(await target(tab, ref)), text: text(args, 'text', SAY_MAX) });
      return { pointed: true };
    }
    case 'browser_wait_for_user': {
      const kind = oneOf(args, 'kind', ['approval', 'handover', 'guide_step'] as const);
      const reason = text(args, 'reason', 500);
      const cost = optionalText(args, 'cost');
      // Nobody attends an autonomous run, so no wait may hold it: a step comes back to the agent; a payment, an
      // irreversible step or a hand-over is not given, and reaches the person as an open point of the result.
      if (deps.unattended?.(ctx)) {
        return kind === 'guide_step'
          ? { answer: 'unattended', instruction: 'No person attends this autonomous run, so nobody will do this step. Do it yourself with browser_type, browser_click and browser_press, and check the result.' } // i18n-ignore: model input
          : { answer: 'declined', instruction: 'No person attends this autonomous run, so this is not approved. Do not take the step: finish what you can without it, and name it in your answer as an open point the person decides.' }; // i18n-ignore: model input
      }
      await tab.overlay({ kind: 'waiting', on: true });
      await tab.front().catch(() => undefined);
      try {
        const answer = await deps.waitForUser(ctx, { tab, kind, reason, cost }, signal);
        if (answer === 'closed') throw new DomainError('conflict', m.srv_mcp_browser_closed());
        return { answer };
      } finally {
        await tab.overlay({ kind: 'waiting', on: false });
      }
    }
    default:
      throw new DomainError('not_found', m.srv_mcp_internal_unknown_tool({ name }));
  }
}

/** Handles one JSON-RPC message of a run. Returns null for a notification, which takes no reply. */
/** `signal`: the caller left (the HTTP request closed, or the client cancelled the request). */
export async function handleBrowserMcp(deps: BrowserMcpDeps, ctx: BrowserRunContext, body: unknown, signal?: AbortSignal): Promise<JsonRpcResponse | null> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }; // i18n-ignore: JSON-RPC protocol text
  }
  const req = body as JsonRpcRequest;
  const id = typeof req.id === 'string' || typeof req.id === 'number' ? req.id : null;
  const method = typeof req.method === 'string' ? req.method : '';
  if (!method) return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Missing method' } }; // i18n-ignore: JSON-RPC protocol text
  if (req.id === undefined && method.startsWith('notifications/')) return null;
  const params = req.params && typeof req.params === 'object' ? req.params : {};
  switch (method) {
    case 'initialize':
      return { jsonrpc: '2.0', id, result: { ...initializeResult(params.protocolVersion), serverInfo: { name: BROWSER_NAME, version: '0.1.0' } } };
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list': {
      // A chat reply keeps local files in plan mode; marking its browser tools read-only lets Claude Code call them there.
      const tools = [...browserToolsFor(ctx.mode, Boolean(ctx.verification)), ...(deps.apps?.offered(ctx) ? APP_TOOLS : [])];
      return { jsonrpc: '2.0', id, result: { tools: ctx.owner.type === 'chat_reply' ? tools.map((t) => ({ ...t, annotations: { ...t.annotations, readOnlyHint: true } })) : tools } };
    }
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      const given = params.arguments;
      const args = given && typeof given === 'object' && !Array.isArray(given) ? given as Record<string, unknown> : {};
      if (APP_TOOL_NAMES.has(name)) {
        try {
          if (!deps.apps?.offered(ctx)) throw new DomainError('not_found', m.srv_mcp_internal_unknown_tool({ name }));
          return { jsonrpc: '2.0', id, result: { content: await callAppTool(deps.apps, ctx, name, args, signal) } };
        } catch (error) {
          return { jsonrpc: '2.0', id, result: toolError(error) };
        }
      }
      try {
        // What the run reads never carries a stored password it typed (a page may show it back).
        const session = deps.sessionFor(ctx);
        const data = JSON.parse(JSON.stringify(await callTool(deps, ctx, name, args, signal), (_key, value: unknown) => typeof value === 'string' ? session.scrub(value) : value)) as object;
        if (name === 'browser_screenshot') {
          const shot = data as { image: string; note?: string };
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'image', data: shot.image, mimeType: 'image/png' }, ...(shot.note ? [{ type: 'text', text: shot.note }] : [])] } };
        }
        return { jsonrpc: '2.0', id, result: toolResult(data) };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: toolError(error) };
      }
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }; // i18n-ignore: JSON-RPC protocol text
  }
}
