/**
 * The agents' browser: each Claude Code and Codex run gets the `orqestria_browser` tools with a
 * token of its own (as the image tool does), and acts only on the tabs it opened. One visible
 * window with Orqestria's own profile serves every run and project. A run's tabs close when it
 * ends, except a tab whose wait for the person ran out: the person may still finish there.
 */
import { m, type Locale } from '@orqestria/i18n';
import { redact, type ProviderId, type RunClock, type TaskMode } from '@orqestria/providers';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Agent } from '../agents.ts';
import type { CatalogRunScope } from '../catalog/agentMcp.ts';
import { DomainError } from '../errors.ts';
import type { EventStore } from '../events.ts';
import { OPENABLE_NOTE } from '../launch/agentTry.ts';
import type { AssignedServer } from '../mcp.ts';
import type { RunMcp } from '../execution/backend.ts';
import type { NoticeSubject } from '../notices.ts';
import { answers } from '../preview.ts';
import type { AntigravityRunServer } from '../publish/ssh/agyDefinitions.ts';
import type { BrowserDriver } from './driver.ts';
import type { AttachmentStore } from '../attachments.ts';
import { BROWSER_MCP_PATH, handleBrowserMcp, type BrowserMcpDeps, type BrowserRunContext, type WaitAnswer } from './mcpServer.ts';
import type { OverlayInit } from './overlay.ts';
import type { BrowserSecrets, LoginField } from './secrets.ts';
import { BrowserSession } from './session.ts';
import { BROWSER_NAME, BROWSER_TOKEN_ENV, browserPromptLine, browserToolsFor, READING_TOOL_NAMES } from './tools.ts';
import type { BrowserTunnel } from './tunnel.ts';
import type { BrowserWaits } from './waits.ts';
import { APP_PROMPT_LINE, APP_TOOLS, appPicture, showApp, type RunApp, type RunApps } from './appTools.ts';
import type { AndroidDevices } from '../launch/androidDevice.ts';
import type { NativeApps } from '../launch/nativeApp.ts';
import type { Login } from '../roadmap/login.ts';
import { BROWSER_WAIT_LIMIT_MS } from './waits.ts';

/** A live-view id for a run's app: the run's key after this prefix (a browser's id is the bare key). */
const APP_ID = 'app:';

/** A local preview a run opened; `signIn`, for a verifying run, its test sign-in (made once, on first use). */
export interface LocalServer { url: string; release: () => Promise<void>; signIn?: (signal?: AbortSignal) => Promise<Login> }

const originOf = (url: string): string | null => {
  try { return new URL(url).origin; } catch { return null; }
};

function isLoopbackTarget(rawUrl: string, runtimePort: number | null): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase())) return false;
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    return runtimePort === null || port !== runtimePort;
  } catch {
    return false;
  }
}

export function rewriteLocalUrl(requestedUrl: string, serverUrl: string): string {
  const req = new URL(requestedUrl);
  const base = new URL(serverUrl);
  if (req.pathname === '/' && !req.search && !req.hash) return base.href;
  const path = req.pathname === '/' ? base.pathname : req.pathname;
  return `${base.origin}${path}${req.search}${req.hash}`;
}

/** A token outlives no run; this only bounds one whose release was missed. */
const TOKEN_TTL_MS = 12 * 3_600_000;
/** A wait may hold a call for 30 minutes; the CLIs must not give up on it sooner. */
const TOOL_TIMEOUT_MS = BROWSER_WAIT_LIMIT_MS + 60_000;
const CLIS: ProviderId[] = ['claude-code', 'codex', 'antigravity'];

export type BrowserRunScope = CatalogRunScope & { clock?: RunClock; browserVerification?: { cwd: string } };

export interface BrowserLoginRequest {
  id: string;
  projectId: string;
  agentId: string;
  agentName: string;
  owner: BrowserRunContext['owner'];
  name: string;
  site: string;
  reason: string;
  saved: boolean;
  createdAt: string;
}

export interface BrowserActivity {
  id: string;
  /** What the person sees live: the agent's browser, or the app it opened (app_open). */
  kind: 'browser' | 'app';
  projectId: string;
  agentId: string;
  agentName: string;
  avatarUrl: string | null;
  title: string;
  owner: BrowserRunContext['owner'];
}

export interface BrowserRunAccess {
  server: AssignedServer;
  claude: Record<string, unknown>;
  codex: Pick<RunMcp, 'define' | 'env'>;
  antigravity: { servers: Record<string, AntigravityRunServer> };
  release(): void;
}

export interface BrowserServiceDeps {
  driver: BrowserDriver;
  waits: BrowserWaits;
  secrets: BrowserSecrets;
  events?: Pick<EventStore, 'append' | 'publishEphemeral'>;
  portrait: (avatarUrl: string | null) => Promise<string | null>;
  titleOf: (workItemId: string) => string;
  chatTitleOf?: (conversationId: string) => string | null;
  /**
   * Starts the project on localhost the way Open project does when a run opens a stopped local address. For a verifying
   * run, `signIn` makes this start's test sign-in on first use (roadmap/login.ts).
   */
  localServer?: (ctx: BrowserRunContext, signal?: AbortSignal) => Promise<LocalServer | null>;
  /** Starts the project's native app (a launch service of kind `app`) for a run, the way Open project does. */
  localApp?: (ctx: BrowserRunContext, signal?: AbortSignal) => Promise<{ pgid: number; device?: string; release: () => Promise<void> }>;
  /** Whether the run's project starts a native app; its runs then get the app tools. */
  offersApp?: (ctx: BrowserRunContext) => boolean;
  /** The windows of native apps (launch/nativeApp.ts). */
  nativeApps?: NativeApps;
  /** Virtual phones of mobile apps (launch/androidDevice.ts). */
  androidDevices?: AndroidDevices;
  /** Whether no launch recipe starts this run's task folder, so its writing run should make the project openable. */
  recipeGap?: (ctx: BrowserRunContext) => boolean;
  /** Checks whether a local URL is already answering; defaults to `answers` from `../preview.ts`. */
  answers?: (url: string) => Promise<boolean>;
  /** The Windows app's way into Chrome; idle everywhere else. */
  tunnel: BrowserTunnel;
  tokenTtlMs?: number;
  /** The language of the page the person last opened: the agent writes what they read in it. */
  personLocale?: () => Locale;
  /** No person attends the run (an autonomous one): steps meant for them go back to the agent. */
  unattended?: (ctx: BrowserRunContext) => boolean;
  /** Where a kept screenshot goes: an attachment of the run's task, beside it for the person. */
  attachments?: Pick<AttachmentStore, 'upload'>;
}

export class BrowserService {
  readonly waits: BrowserWaits;
  readonly secrets: BrowserSecrets;
  readonly tunnel: BrowserTunnel;
  private readonly d: BrowserServiceDeps;
  private readonly tokens = new Map<string, { ctx: BrowserRunContext; expires: number }>();
  private readonly sessions = new Map<string, BrowserSession>();
  private readonly localServers = new Map<string, Promise<LocalServer | null>>();
  /** Runs whose app is still starting (it can take minutes): the live view says so. */
  private readonly startingServers = new Set<string>();
  /** Each run's native app, started by app_open. */
  private readonly localApps = new Map<string, Promise<{ pgid: number; device?: string; release: () => Promise<void> }>>();
  /** The apps that finished starting, by run key: the live view lists them (activity) without waiting. */
  private readonly openApps = new Map<string, RunApp>();
  /** Runs already told to make the project openable: each is told once. */
  private readonly openNoted = new Set<string>();
  private readonly previews = new Map<string, Promise<{ image: string; loading?: boolean; starting?: boolean }>>();
  /** Sessions whose last preview capture failed, so each failure is logged once. */
  private readonly stuckPreviews = new Set<string>();
  private readonly loginRequests = new Map<string, Omit<BrowserLoginRequest, 'saved'>>();
  /** Tool calls going on, by run and request id, so a cancel can end one. */
  private readonly calls = new Map<string, AbortController>();
  private readonly mcpDeps: BrowserMcpDeps;
  private port: number | null = null;

  constructor(d: BrowserServiceDeps) {
    this.d = d;
    this.waits = d.waits;
    this.secrets = d.secrets;
    this.tunnel = d.tunnel;
    this.mcpDeps = {
      sessionFor: (ctx) => this.sessionFor(ctx),
      ...(this.runApps() ? { apps: this.runApps()! } : {}),
      resolveUrl: (ctx, url, signal) => this.resolveUrl(ctx, url, signal),
      openNote: (ctx, url) => this.openNote(ctx, url),
      onOpening: (ctx) => this.notifyActivity(ctx.projectId),
      waitForUser: (ctx, input, signal) => this.d.waits.wait({
        key: ctx.key, projectId: ctx.projectId, agentId: ctx.agentId, agentName: ctx.agentName, owner: ctx.owner,
        runId: ctx.run?.runId ?? null, attemptId: ctx.run?.attemptId ?? null, tabId: input.tab.id,
        kind: input.kind, reason: input.reason, cost: input.cost, subject: this.subjectOf(ctx),
      }, ctx.clock, signal),
      unattended: (ctx) => this.d.unattended?.(ctx) ?? false,
      secretValue: (name, field, pageUrl) => this.d.secrets.fill(name, field, pageUrl),
      requestLogin: (ctx, input) => this.requestLogin(ctx, input),
      previewSignIn: (ctx, field, pageUrl, signal) => this.previewSignIn(ctx, field, pageUrl, signal),
      keepPicture: (ctx, input) => this.keepPicture(ctx, input),
    };
  }

  /** A screenshot the agent keeps: an attachment of its task (a reply in the Hub has no place for one). */
  private async keepPicture(ctx: BrowserRunContext, input: { name: string; png: Buffer }): Promise<{ kept: string } | { reason: string }> {
    if (ctx.owner.type !== 'work_item' || !this.d.attachments) return { reason: 'pictures are kept only for a task' }; // i18n-ignore: model input
    const name = `${input.name.trim() || 'screenshot'}.png`;
    try {
      const kept = await this.d.attachments.upload(ctx.projectId, { name, mime: 'image/png', bytes: input.png, workItemId: ctx.owner.workItemId }, ctx.agentName);
      return { kept: kept.name };
    } catch (error) {
      return { reason: error instanceof Error ? error.message : String(error) };
    }
  }

  requestLogin(ctx: Pick<BrowserRunContext, 'projectId' | 'agentId' | 'agentName' | 'owner'>, input: { name: string; site: string; reason: string }): BrowserLoginRequest {
    const ownerKey = ctx.owner.type === 'chat_reply' ? `chat:${ctx.owner.conversationId}` : `item:${ctx.owner.workItemId}`;
    const mapKey = `${ctx.projectId}:${ownerKey}:${input.name}`;
    const existing = this.loginRequests.get(mapKey);
    const entry: Omit<BrowserLoginRequest, 'saved'> = {
      id: existing?.id ?? randomUUID(),
      projectId: ctx.projectId,
      agentId: ctx.agentId,
      agentName: ctx.agentName,
      owner: ctx.owner,
      name: input.name,
      site: input.site,
      reason: input.reason,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    this.loginRequests.set(mapKey, entry);
    const view: BrowserLoginRequest = { ...entry, saved: this.d.secrets.names().includes(entry.name) };
    try {
      this.d.events?.append({ projectId: ctx.projectId, type: 'browser.login_requested', payload: { request: view }, actor: ctx.agentName });
    } catch { /* Non-fatal UI notification */ }
    return view;
  }

  listLoginRequests(projectId: string, conversationId?: string): BrowserLoginRequest[] {
    const savedNames = new Set(this.d.secrets.names());
    return [...this.loginRequests.values()]
      .filter((r) => r.projectId === projectId && (!conversationId || (r.owner.type === 'chat_reply' && r.owner.conversationId === conversationId)))
      .map((r) => ({ ...r, saved: savedNames.has(r.name) }));
  }

  availableFor(provider: ProviderId): boolean {
    return CLIS.includes(provider) && this.d.driver.available();
  }

  listening(port: number): void {
    this.port = port;
  }

  mcpUrl(): string | null {
    return this.port === null ? null : `http://127.0.0.1:${this.port}${BROWSER_MCP_PATH}`;
  }

  /** The browser for one run of `agent`; null while it goes into no run of that CLI or the server does not listen yet. */
  runAccess(agent: Agent, projectId: string, scope: BrowserRunScope): BrowserRunAccess | null {
    const url = this.mcpUrl();
    if (!url || !this.availableFor(agent.provider)) return null;
    // A live chat reply keeps local repository files read-only, while in the browser it may click, sign in and request a login box.
    const verification = scope.owner.type === 'work_item' && scope.roadmap?.role === 'reviewer' ? scope.browserVerification : undefined;
    const mode: TaskMode = verification || scope.owner.type === 'chat_reply' && scope.roadmap?.role !== 'reviewer' ? 'workspace_write' : scope.mode;
    const run = scope.roadmap ? { runId: scope.roadmap.runId, attemptId: scope.roadmap.attemptId } : undefined;
    const init: Promise<OverlayInit> = this.d.portrait(agent.avatarUrl)
      .catch(() => null)
      .then((portrait) => ({ agentName: agent.name, portrait, waitingLabel: m.srv_mcp_browser_waiting_label() }));
    const ctx: BrowserRunContext = {
      key: randomUUID(), projectId, agentId: agent.id, agentName: agent.name, avatarUrl: agent.avatarUrl, mode, owner: scope.owner,
      ...(run ? { run } : {}), ...(scope.clock ? { clock: scope.clock } : {}), init,
      ...(verification ? { verification: { cwd: verification.cwd, origin: null } } : {}),
    };
    const at = Date.now();
    for (const [token, entry] of this.tokens) if (entry.expires <= at) this.tokens.delete(token);
    const token = randomBytes(32).toString('base64url');
    this.tokens.set(token, { ctx, expires: at + (this.d.tokenTtlMs ?? TOKEN_TTL_MS) });
    const apps = this.runApps()?.offered(ctx) ? APP_TOOLS.map((t) => t.name) : [];
    const tools = [...browserToolsFor(mode, Boolean(verification)).map((t) => t.name), ...apps];
    const acting = [...browserToolsFor(mode, Boolean(verification)).filter((t) => !READING_TOOL_NAMES.has(t.name)).map((t) => t.name), ...apps];
    return {
      // Its tools by name: a Claude run that may also publish allows only server/tool entries.
      server: { name: BROWSER_NAME, instruction: [browserPromptLine(mode, verification ? [] : this.d.secrets.list(), this.d.personLocale?.() ?? 'en', Boolean(verification)), ...(apps.length ? [APP_PROMPT_LINE] : [])].join(' '), builtin: true, tools },
      // Its own call limit, so a 30-minute wait is not cut short and other servers keep theirs.
      claude: { type: 'http', url, headers: { Authorization: `Bearer ${token}` }, timeout: TOOL_TIMEOUT_MS }, // i18n-ignore: an HTTP header
      codex: {
        define: { [BROWSER_NAME]: { url, bearerTokenEnvVar: BROWSER_TOKEN_ENV, toolTimeoutSec: TOOL_TIMEOUT_MS / 1000, ...(acting.length ? { approveTools: acting } : {}) } },
        env: { [BROWSER_TOKEN_ENV]: token },
      },
      antigravity: { servers: { [BROWSER_NAME]: { definition: { serverUrl: url, headers: { Authorization: `Bearer ${token}` } }, tools } } }, // i18n-ignore: an HTTP header
      release: () => this.release(token, ctx.key),
    };
  }

  contextFor(token: string): BrowserRunContext | null {
    const entry = this.tokens.get(token);
    if (!entry) return null;
    if (entry.expires <= Date.now()) {
      this.tokens.delete(token);
      return null;
    }
    return entry.ctx;
  }

  /**
   * One message of a run. A tool call can be ended by the caller: `signal` (its HTTP request closed)
   * or a later `notifications/cancelled` for the same request id.
   */
  async handle(ctx: BrowserRunContext, body: unknown, signal?: AbortSignal) {
    const message = body && typeof body === 'object' ? body as { id?: unknown; method?: unknown; params?: { requestId?: unknown } } : {};
    if (message.method === 'notifications/cancelled') {
      this.calls.get(`${ctx.key}:${String(message.params?.requestId)}`)?.abort();
      return null;
    }
    if (message.method !== 'tools/call' || message.id === undefined) return handleBrowserMcp(this.mcpDeps, ctx, body, signal);
    const call = `${ctx.key}:${String(message.id)}`;
    const ended = new AbortController();
    const leave = () => ended.abort();
    signal?.addEventListener('abort', leave, { once: true });
    this.calls.set(call, ended);
    try {
      return await handleBrowserMcp(this.mcpDeps, ctx, body, ended.signal);
    } finally {
      signal?.removeEventListener('abort', leave);
      if (this.calls.get(call) === ended) this.calls.delete(call);
      this.notifyActivity(ctx.projectId);
    }
  }

  async isPassword(ctx: BrowserRunContext, tabId: string, ref: string): Promise<boolean> {
    return this.sessionFor(ctx).tab(tabId).isPassword(ref);
  }

  /** Trusted media runtime entry point: not a general model-supplied filesystem write tool. */
  async download(ctx: BrowserRunContext, tabId: string, ref: string, directory: string, signal?: AbortSignal) {
    if (ctx.mode !== 'workspace_write') throw new DomainError('forbidden', m.srv_mcp_browser_read_only({ name: 'flow_download' }));
    const tab = this.sessionFor(ctx).tab(tabId);
    if (!tab.download) throw new DomainError('conflict', m.srv_mcp_browser_closed());
    return tab.download(ref, directory, signal);
  }

  /** Live sessions with real or opening tabs; never expose access tokens or page URLs to the menu. */
  activity(): BrowserActivity[] {
    return [...this.tokens.values()].flatMap(({ ctx, expires }) => {
      if (expires <= Date.now()) return [];
      const browser = Boolean(this.sessions.get(ctx.key)?.active());
      const app = this.openApps.has(ctx.key);
      if (!browser && !app) return [];
      const subject = this.subjectOf(ctx);
      let title = subject.kind === 'run' ? subject.title : ctx.agentName;
      if (subject.kind === 'chat') {
        try { title = this.d.chatTitleOf?.(subject.conversationId) ?? title; }
        catch { /* A conversation removed during the run: keep the agent's name. */ }
      }
      const row = { projectId: ctx.projectId, agentId: ctx.agentId, agentName: ctx.agentName, avatarUrl: ctx.avatarUrl ?? null, title, owner: ctx.owner };
      return [
        ...(browser ? [{ id: ctx.key, kind: 'browser' as const, ...row }] : []),
        ...(app ? [{ id: `${APP_ID}${ctx.key}`, kind: 'app' as const, ...row }] : []),
      ];
    });
  }

  /** The run's open app behind a live-view id, or null for a browser id; a closed app is an error. */
  private appOf(id: string): { apps: RunApps; running: RunApp } | null {
    if (!id.startsWith(APP_ID)) return null;
    const running = this.openApps.get(id.slice(APP_ID.length));
    const apps = this.runApps();
    if (!running || !apps || !this.activity().some(session => session.id === id)) throw new DomainError('conflict', m.srv_launch_app_not_open());
    return { apps, running };
  }

  async showSession(id: string): Promise<void> {
    const app = this.appOf(id);
    if (app) return showApp(app.apps, app.running);
    await this.activeTab(id).front();
  }

  /** A transient image for the person's app. Never fronts the tab or alters the agent's overlay. */
  previewSession(id: string): Promise<{ image: string; loading?: boolean; starting?: boolean }> {
    const pending = this.previews.get(id);
    if (pending) return pending;
    const capture = this.captureSession(id).finally(() => this.previews.delete(id));
    this.previews.set(id, capture);
    return capture;
  }

  private async captureSession(id: string): Promise<{ image: string; loading?: boolean; starting?: boolean }> {
    const app = this.appOf(id);
    if (app) return { image: (await appPicture(app.apps, app.running).catch(() => null))?.toString('base64') ?? '' };
    if (!this.activity().some(session => session.id === id)) throw new DomainError('conflict', m.srv_mcp_browser_closed());
    const session = this.sessions.get(id);
    if (session?.isOpening()) return { image: '', loading: true, ...(this.startingServers.has(id) ? { starting: true } : {}) };
    const tab = session?.activeTab();
    if (!tab) throw new DomainError('conflict', m.srv_mcp_browser_closed());
    let image: Buffer | null = null;
    try {
      image = await tab.screenshot();
    } catch (error) {
      if (error instanceof DomainError) throw error;
      // A busy or crashed page gives no picture: the preview says so. The page asks every few
      // seconds, so the cause is logged once until a capture works again.
      if (!this.stuckPreviews.has(id)) console.warn(`[browser] preview capture failed: ${redact(error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 300)}`); // i18n-ignore: the log
      this.stuckPreviews.add(id);
    }
    // A run may end or move to another tab while Chrome captures it.
    if (this.activeTab(id) !== tab) throw new DomainError('conflict', m.srv_mcp_browser_closed());
    if (!image) return { image: '' };
    this.stuckPreviews.delete(id);
    return { image: image.toString('base64') };
  }

  private activeTab(id: string) {
    if (!this.activity().some(session => session.id === id)) throw new DomainError('conflict', m.srv_mcp_browser_closed());
    const tab = this.sessions.get(id)?.activeTab();
    if (!tab) throw new DomainError('conflict', m.srv_mcp_browser_closed());
    return tab;
  }

  status(): { chrome: boolean; profileDir: string } {
    return { chrome: this.d.driver.available(), profileDir: this.d.driver.profileDir() };
  }

  /** Opens the window for the person, to sign in to sites ahead of time. */
  async openWindow(): Promise<void> {
    await this.d.driver.open('about:blank', null);
  }

  answer(waitId: string, answer: WaitAnswer): void {
    this.d.waits.answer(waitId, answer);
  }

  /** Brings the waiting tab to the front. */
  async show(waitId: string): Promise<void> {
    const wait = this.d.waits.get(waitId);
    const key = wait ? this.d.waits.keyOf(waitId) : null;
    const session = key ? this.sessions.get(key) : undefined;
    if (!wait || !session) throw new DomainError('conflict', m.srv_mcp_browser_wait_over());
    await session.tab(wait.tabId).front();
  }

  async close(): Promise<void> {
    this.tunnel.close();
    await this.d.driver.close();
  }

  private sessionFor(ctx: BrowserRunContext): BrowserSession {
    let session = this.sessions.get(ctx.key);
    if (!session) {
      this.sessions.set(ctx.key, (session = new BrowserSession({
        driver: this.d.driver,
        init: ctx.init,
        onTabClosed: (tabId) => {
          this.d.waits.endTab(ctx.key, tabId);
          this.notifyActivity(ctx.projectId);
        },
      })));
    }
    return session;
  }

  /**
   * A writing task run that opens a local address while no recipe starts its folder has just found
   * how to run the project: it records that in the recipe in the same work (OPENABLE_NOTE).
   */
  private openNote(ctx: BrowserRunContext, url: string): string | null {
    if (ctx.mode !== 'workspace_write' || ctx.verification || ctx.owner.type !== 'work_item' || this.openNoted.has(ctx.key)) return null;
    if (!isLoopbackTarget(url, this.port) || !this.d.recipeGap?.(ctx)) return null;
    this.openNoted.add(ctx.key);
    return OPENABLE_NOTE;
  }

  private async resolveUrl(ctx: BrowserRunContext, url: string, signal?: AbortSignal): Promise<string> {
    if (!this.d.localServer || !isLoopbackTarget(url, this.port)) return url;
    const check = this.d.answers ?? answers;
    if (!ctx.verification && await check(url)) return url;
    const existing = await this.localServers.get(ctx.key)?.catch(() => null);
    if (existing) {
      if (await check(existing.url)) return rewriteLocalUrl(url, existing.url);
      this.localServers.delete(ctx.key);
      await existing.release().catch(() => undefined);
    }
    let starting = this.localServers.get(ctx.key);
    if (!starting) {
      this.startingServers.add(ctx.key);
      starting = this.d.localServer(ctx, signal).finally(() => this.startingServers.delete(ctx.key)).then(async (started) => {
        if (!started) {
          this.localServers.delete(ctx.key);
          return null;
        }
        const alive = [...this.tokens.values()].some((e) => e.ctx.key === ctx.key && e.expires > Date.now());
        if (!alive) {
          this.localServers.delete(ctx.key);
          await started.release().catch(() => undefined);
          return null;
        }
        return started;
      }, (err) => {
        this.localServers.delete(ctx.key);
        throw err;
      });
      this.localServers.set(ctx.key, starting);
    }
    const started = await starting.catch(async (error: unknown) => {
      // A server the reviewer started itself still opens.
      if (ctx.verification && await check(url)) return null;
      throw error;
    });
    if (ctx.verification && started && isLoopbackTarget(started.url, this.port)) ctx.verification.origin = new URL(started.url).origin;
    return started ? rewriteLocalUrl(url, started.url) : url;
  }

  /** What the test sign-in of the run's own preview puts into `field`, on that preview's pages only. */
  private async previewSignIn(ctx: BrowserRunContext, field: LoginField, pageUrl: string, signal?: AbortSignal): Promise<string> {
    const server = await this.localServers.get(ctx.key)?.catch(() => null);
    const origin = ctx.verification?.origin;
    if (!server?.signIn || !origin || originOf(pageUrl) !== origin) throw new DomainError('validation_error', m.srv_mcp_browser_preview_not_open());
    const login = await server.signIn(signal);
    if ('restart' in login && login.restart) {
      // The sign-in lives in the app's settings: the next open starts the preview again with it.
      this.localServers.delete(ctx.key);
      await server.release().catch(() => undefined);
      throw new DomainError('conflict', m.srv_mcp_browser_preview_restarted());
    }
    if ('reason' in login) throw new DomainError('conflict', m.srv_mcp_browser_preview_sign_in_unavailable({ reason: login.reason }));
    const value = field === 'password' ? login.values.password : field === 'username' ? login.values.email : undefined;
    if (value === undefined) throw new DomainError('validation_error', m.srv_mcp_browser_preview_field_missing({ field }));
    return value;
  }

  private notifyActivity(projectId: string): void {
    try {
      this.d.events?.publishEphemeral?.({ projectId, type: 'browser.activity', payload: {} });
    } catch { /* Non-fatal UI notification */ }
  }

  /** The native app tools' side of this service, where the runtime gave what they need. */
  private runApps(): RunApps | null {
    const { localApp, offersApp, nativeApps, androidDevices } = this.d;
    if (!localApp || !offersApp || !nativeApps) return null;
    // A phone is alive while it answers adb; a native app while its window is on screen.
    const running = async (app: { pgid: number; device?: string }) => app.device
      ? !!androidDevices && await androidDevices.size(app.device).then(() => true, () => false)
      : (await nativeApps.windows(app.pgid).catch(() => [])).length > 0;
    return {
      offered: (ctx) => { try { return offersApp(ctx); } catch { return false; } },
      native: nativeApps,
      ...(androidDevices ? { devices: androidDevices } : {}),
      open: async (ctx, signal) => {
        const existing = this.localApps.get(ctx.key);
        const alive = existing && await existing.then(running, () => false);
        if (existing && alive) return existing;
        if (existing) { this.localApps.delete(ctx.key); this.openApps.delete(ctx.key); void existing.then((app) => app.release()).catch(() => undefined); }
        const starting = localApp(ctx, signal);
        this.localApps.set(ctx.key, starting);
        starting.catch(() => { if (this.localApps.get(ctx.key) === starting) this.localApps.delete(ctx.key); });
        const started = await starting;
        // The run ended while the app started: nothing of it stays.
        if (![...this.tokens.values()].some((e) => e.ctx.key === ctx.key)) {
          this.localApps.delete(ctx.key);
          await started.release().catch(() => undefined);
          throw new DomainError('conflict', m.srv_launch_app_not_open());
        }
        if (this.localApps.get(ctx.key) === starting) {
          this.openApps.set(ctx.key, started);
          this.notifyActivity(ctx.projectId);
        }
        return started;
      },
      current: async (ctx) => await this.localApps.get(ctx.key)?.catch(() => null) ?? null,
      close: async (ctx) => {
        const app = this.localApps.get(ctx.key);
        this.localApps.delete(ctx.key);
        if (this.openApps.delete(ctx.key)) this.notifyActivity(ctx.projectId);
        await app?.then((a) => a.release()).catch(() => undefined);
      },
    };
  }

  private release(token: string, key: string): void {
    const entry = this.tokens.get(token);
    this.tokens.delete(token);
    const app = this.localApps.get(key);
    this.localApps.delete(key);
    this.openApps.delete(key);
    void app?.then((a) => a.release()).catch(() => undefined);
    this.d.waits.cancelFor(key);
    const local = this.localServers.get(key);
    this.localServers.delete(key);
    void local?.then((s) => s?.release()).catch(() => undefined);
    const session = this.sessions.get(key);
    this.sessions.delete(key);
    this.stuckPreviews.delete(key);
    this.openNoted.delete(key);
    if (entry) this.notifyActivity(entry.ctx.projectId);
    void session?.closeAll((tab) => this.d.waits.timedOutTab(key, tab.id)).catch(() => undefined);
  }

  private subjectOf(ctx: BrowserRunContext): NoticeSubject {
    if (ctx.owner.type === 'chat_reply') return { kind: 'chat', projectId: ctx.projectId, conversationId: ctx.owner.conversationId, messageId: ctx.owner.messageId };
    let title: string;
    try {
      title = this.d.titleOf(ctx.owner.workItemId);
    } catch {
      // A work item deleted while its run waits: the person still gets the question, under the agent.
      title = ctx.agentName;
    }
    return { kind: 'run', projectId: ctx.projectId, runId: ctx.run?.runId ?? '', workItemId: ctx.owner.workItemId, title };
  }
}
