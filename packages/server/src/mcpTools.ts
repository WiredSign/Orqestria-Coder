/**
 * The tools of an MCP server, and which of them a run may call: its tool policy.
 *
 * Listing ("Load tools") talks to the server once, as a small MCP client: JSON-RPC 2.0 with protocol
 * 2025-06-18, `initialize`, `notifications/initialized`, then `tools/list` page by page.
 *  - stdio: the command is spawned from argv (never a shell) as its own process group, with the
 *    person's environment plus the definition's; newline-delimited JSON on stdin and stdout. What
 *    the server logs on stdout is skipped, its stderr is drained and dropped (it can echo secrets),
 *    and the whole group is stopped afterwards, always: SIGTERM, then SIGKILL.
 *  - streamable HTTP: one POST per message with the definition's headers and the session id the
 *    server hands out; the answer is JSON or an SSE stream. No redirect is followed, so the headers
 *    never reach another address. 401 and 403 mean the server wants a sign-in Orqestria does not hold.
 *  - Everything together has 20 s. The definition (and its secrets) lives only in memory: nothing
 *    of it is logged, stored or put into an event. Only names, descriptions and read-only flags are kept.
 *
 * A server that needs OAuth can still be listed through Claude Code: an isolated run with only that
 * server reports its tools in the `system`/`init` event, and is stopped right there, before the model
 * is asked anything. Those tools have no read-only flag.
 *
 * The policy (mcp_tool_policies) is keyed by CLI, server and scope (`policyProjectId`); no row means
 * "All tools". "Read-only tools" and "Choose" need a listing. For an Antigravity server Orqestria
 * installed, the grants Orqestria recorded writing are always the rules of the allowed tools: saving
 * a policy, and a new listing that changes the allowed tools, change only the rules that differ, and
 * record exactly what was written; the person's own rules are never touched.
 */
import { spawn } from 'node:child_process';
import { m } from '@orqestria/i18n';
import { adapters, antigravityGrants, claudeToolPrefix, runProcess, stopGroup, type ProviderId } from '@orqestria/providers';
import { now, transaction, type Db } from './db.ts';
import { DomainError } from './errors.ts';
import type { EventStore } from './events.ts';
import { writeMcpConfig } from './execution/backend.ts';
import type { AgyGrants, McpInstall } from './mcpInstall.ts';
import { plainLine } from './mcpRegistry.ts';

/** A listing has this long, start to end; then it is 'timeout' and the server is stopped. */
export const LIST_TIMEOUT_MS = 20_000;
/** A listing keeps at most this many tools (R22). */
export const MAX_TOOLS = 300;
/** And asks for at most this many pages. */
const MAX_PAGES = 10;
/** A name the CLIs can be given safely (R22); a tool with any other name is left out of the listing. */
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const PROTOCOL_VERSION = '2025-06-18';
const CLIENT_INFO = { name: 'orqestria', version: '0.1.0' };
/** What a server may send in one listing, in all; more is a failure. */
const MAX_BYTES = 16 * 1024 * 1024;
/** Between SIGTERM and SIGKILL. */
const KILL_GRACE_MS = 1000;
/** The best-effort DELETE that ends an HTTP session. */
const END_SESSION_MS = 1000;
/** Header values the server hands out (session id, protocol version) are sent back only in this shape. */
const HEADER_TOKEN = /^[\x21-\x7e]{1,256}$/;

export interface ListedTool {
  name: string;
  /** One line, at most 500 characters; '' when the server gave none. */
  description: string;
  /** The server's `readOnlyHint`; null when it does not say. */
  readOnly: boolean | null;
}

/** How to reach a server for a listing. Holds secrets (env, headers): memory only. */
export type ToolSource =
  | { kind: 'stdio'; command: string; args: string[]; env: Record<string, string>; /** Where it starts; the server's own folder otherwise. */ cwd?: string }
  | { kind: 'http'; url: string; headers: Record<string, string> };

export type PrepareStdio = (source: Extract<ToolSource, { kind: 'stdio' }>) => Promise<{
  source: Extract<ToolSource, { kind: 'stdio' }>;
  release(): Promise<void>;
}>;

export type ListToolsResult = { tools: ListedTool[] } | { error: 'timeout' | 'auth' | 'failed' };

export type HttpFetch = typeof fetch;

/** Runs a CLI and streams its stdout lines (tests replace it, so no test starts Claude Code). */
export type CliRunnerStream = typeof runProcess;

// ---------------------------------------------------------------------------------------------------
// The MCP client

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

class ListFailure extends Error {
  readonly kind: 'auth' | 'failed';
  constructor(kind: 'auth' | 'failed') {
    super(kind);
    this.kind = kind;
  }
}
const failed = () => new ListFailure('failed');

/** One conversation with a server: requests with answers, notifications without, and an end that stops it. */
export interface Rpc {
  request(method: string, params: Json): Promise<unknown>;
  notify(method: string): Promise<void>;
  close(): Promise<void>;
}

/** The JSON-RPC messages in a line or an SSE event: one, or a batch. Anything that is not JSON-RPC 2.0 is none. */
function messagesIn(text: string): Json[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  return (Array.isArray(parsed) ? parsed : [parsed]).filter((message): message is Json => isRecord(message) && message.jsonrpc === '2.0');
}

const isResponse = (message: Json): boolean => message.method === undefined && (typeof message.id === 'number' || typeof message.id === 'string') && ('result' in message || 'error' in message);
const isServerRequest = (message: Json): boolean => typeof message.method === 'string' && message.id !== undefined && message.id !== null;

/** Our answer to a request the server sends us: a ping is answered, anything else refused (we offer no capabilities). */
function answerTo(request: Json): Json {
  if (request.method === 'ping') return { jsonrpc: '2.0', id: request.id, result: {} };
  return { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } }; // i18n-ignore: protocol text for the server
}

/** The result of a response; an error response is a failed listing. */
function resultOf(message: Json): unknown {
  if (!('result' in message) || 'error' in message) throw failed();
  return message.result;
}

export function stdioRpc(source: Extract<ToolSource, { kind: 'stdio' }>, inheritEnvironment = true): Rpc {
  const child = spawn(source.command, source.args, {
    ...(source.cwd ? { cwd: source.cwd } : {}),
    env: inheritEnvironment ? { ...process.env, ...source.env } : source.env,
    shell: false,
    detached: true, // its own process group, so everything it starts is stopped with it
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map<number, { resolve: (message: Json) => void; reject: (error: Error) => void }>();
  let ended: ListFailure | undefined;
  const end = () => {
    ended ??= failed();
    for (const waiter of pending.values()) waiter.reject(ended);
    pending.clear();
  };
  // It did not start, or it is gone (with everything it said read): nothing more will be answered.
  child.on('error', end);
  child.on('close', end);
  child.stdin.on('error', () => {}); // a server that is gone: 'close' says so
  child.stderr.resume(); // drained and dropped: it can echo the secrets the server was given

  const send = (message: Json) => {
    if (!ended && child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  let buffer = '';
  let bytes = 0;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) return end();
    buffer += chunk;
    for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      // A line that is no JSON-RPC message is the server logging: skipped.
      for (const message of messagesIn(line)) {
        if (isServerRequest(message)) send(answerTo(message));
        else if (isResponse(message) && typeof message.id === 'number') {
          const waiter = pending.get(message.id);
          pending.delete(message.id);
          waiter?.resolve(message);
        }
      }
    }
  });

  let nextId = 1;
  return {
    async request(method, params) {
      if (ended) throw ended;
      const id = nextId++;
      const answer = new Promise<Json>((resolve, reject) => pending.set(id, { resolve, reject }));
      send({ jsonrpc: '2.0', id, method, params });
      return resultOf(await answer);
    },
    async notify(method) {
      send({ jsonrpc: '2.0', method });
    },
    async close() {
      child.stdin.end();
      if (child.pid !== undefined) await stopGroup(child.pid, KILL_GRACE_MS);
    },
  };
}

/** Lets go of a response body that is not needed. */
async function drop(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

function httpRpc(source: Extract<ToolSource, { kind: 'http' }>, signal: AbortSignal, http: HttpFetch): Rpc {
  let session: string | undefined;
  let protocol: string | undefined;
  let nextId = 1;
  let budget = MAX_BYTES;

  /** The definition's headers, then ours, which win whatever the case of the definition's names. */
  const headers = (): Record<string, string> => {
    const merged = new Map<string, string>();
    for (const [name, value] of Object.entries(source.headers)) merged.set(name.toLowerCase(), value);
    merged.set('content-type', 'application/json');
    merged.set('accept', 'application/json, text/event-stream');
    merged.delete('mcp-session-id');
    if (session) merged.set('mcp-session-id', session);
    if (protocol) merged.set('mcp-protocol-version', protocol);
    return Object.fromEntries(merged);
  };

  const post = async (message: Json): Promise<Response> => {
    const response = await http(source.url, { method: 'POST', headers: headers(), body: JSON.stringify(message), signal, redirect: 'manual' });
    if (response.status === 401 || response.status === 403) {
      await drop(response);
      throw new ListFailure('auth');
    }
    // A redirect is not followed (the headers would go along), and every other non-2xx is a failure.
    if (response.status < 200 || response.status > 299) {
      await drop(response);
      throw failed();
    }
    const id = response.headers.get('mcp-session-id');
    if (session === undefined && id !== null && HEADER_TOKEN.test(id)) session = id;
    return response;
  };

  /** The body's chunks, counted against what the whole listing may receive. */
  async function* chunks(response: Response): AsyncGenerator<string> {
    if (!response.body) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        budget -= value.byteLength;
        if (budget < 0) throw failed();
        yield decoder.decode(value, { stream: true });
      }
      yield decoder.decode();
    } finally {
      // An SSE stream may stay open after our answer: it is closed from this side.
      await reader.cancel().catch(() => {});
    }
  }

  /** The messages of one SSE event; the answer with our id ends the wait, a request of the server's own is answered. */
  const fromEvent = async (data: string, id: number): Promise<Json | undefined> => {
    for (const message of messagesIn(data)) {
      if (isResponse(message) && message.id === id) return message;
      if (isServerRequest(message)) await post(answerTo(message)).then(drop).catch(() => {});
    }
    return undefined;
  };

  const answer = async (response: Response, id: number): Promise<Json> => {
    const type = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!type.startsWith('text/event-stream')) {
      let text = '';
      for await (const chunk of chunks(response)) text += chunk;
      const found = messagesIn(text).find((message) => isResponse(message) && message.id === id);
      if (!found) throw failed();
      return found;
    }
    let buffer = '';
    let data: string[] = [];
    for await (const chunk of chunks(response)) {
      buffer += chunk;
      for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        else if (line === '' && data.length > 0) {
          const found = await fromEvent(data.join('\n'), id);
          data = [];
          if (found) return found;
        }
        // `event:`, `id:`, `retry:` and `:` comments say nothing a listing needs.
      }
    }
    // The stream ended; an event without its closing blank line still counts.
    const found = data.length > 0 ? await fromEvent(data.join('\n'), id) : undefined;
    if (!found) throw failed();
    return found;
  };

  return {
    async request(method, params) {
      const id = nextId++;
      const result = resultOf(await answer(await post({ jsonrpc: '2.0', id, method, params }), id));
      if (method === 'initialize') {
        const version = isRecord(result) ? result.protocolVersion : undefined;
        protocol = typeof version === 'string' && HEADER_TOKEN.test(version) ? version : PROTOCOL_VERSION;
      }
      return result;
    },
    async notify(method) {
      await drop(await post({ jsonrpc: '2.0', method }));
    },
    async close() {
      if (!session) return;
      // Ends the session on the server; whatever it answers, or if it does not, the listing is done.
      await http(source.url, { method: 'DELETE', headers: headers(), signal: AbortSignal.timeout(END_SESSION_MS), redirect: 'manual' })
        .then(drop)
        .catch(() => {});
    },
  };
}

/** An MCP tool as kept: a safe name, one line of description, the read-only flag or null. */
function mcpTool(raw: unknown): ListedTool | null {
  if (!isRecord(raw) || typeof raw.name !== 'string' || !TOOL_NAME.test(raw.name)) return null;
  const hint = isRecord(raw.annotations) ? raw.annotations.readOnlyHint : undefined;
  return { name: raw.name, description: plainLine(raw.description), readOnly: typeof hint === 'boolean' ? hint : null };
}

async function listOver(rpc: Rpc): Promise<ListedTool[]> {
  const init = await rpc.request('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO });
  if (!isRecord(init)) throw failed();
  await rpc.notify('notifications/initialized');
  const tools: ListedTool[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await rpc.request('tools/list', cursor !== undefined ? { cursor } : {});
    if (!isRecord(result) || !Array.isArray(result.tools)) throw failed();
    for (const raw of result.tools) {
      const tool = mcpTool(raw);
      if (!tool || seen.has(tool.name)) continue;
      seen.add(tool.name);
      tools.push(tool);
      if (tools.length >= MAX_TOOLS) return tools;
    }
    if (typeof result.nextCursor !== 'string' || result.nextCursor === '') break;
    cursor = result.nextCursor;
  }
  return tools;
}

const TIMED_OUT = Symbol('timed out');

/**
 * Connects to the server once and lists its tools. 'timeout' when `timeoutMs` passes first, 'auth'
 * when an HTTP server answers 401 or 403, 'failed' for anything else (it did not start, ended before
 * answering, answered with an error or with something that is not a tool list). A stdio server is
 * stopped before this returns.
 */
export async function listTools(source: ToolSource, timeoutMs = LIST_TIMEOUT_MS, options: { fetch?: HttpFetch; prepareStdio?: PrepareStdio } = {}): Promise<ListToolsResult> {
  const controller = new AbortController();
  let rpc: Rpc | undefined;
  let prepared: Awaited<ReturnType<PrepareStdio>> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(TIMED_OUT);
    }, timeoutMs);
  });
  const listing = (async () => {
    if (source.kind === 'stdio' && options.prepareStdio) {
      const launch = await options.prepareStdio(source);
      // Preparation can outlive the listing timeout: never launch a late child or keep its lease.
      if (controller.signal.aborted) { await launch.release(); throw failed(); }
      prepared = launch;
      rpc = stdioRpc(launch.source, false);
    } else rpc = source.kind === 'stdio' ? stdioRpc(source) : httpRpc(source, controller.signal, options.fetch ?? fetch);
    return listOver(rpc);
  })();
  listing.catch(() => {}); // a failure after the deadline has nobody waiting for it
  try {
    const first = await Promise.race([listing, expired]);
    return first === TIMED_OUT ? { error: 'timeout' } : { tools: first };
  } catch (error) {
    if (controller.signal.aborted) return { error: 'timeout' };
    return { error: error instanceof ListFailure ? error.kind : 'failed' };
  } finally {
    clearTimeout(timer);
    controller.abort();
    await rpc?.close().catch(() => {});
    await prepared?.release().catch(() => {});
  }
}

// ---------------------------------------------------------------------------------------------------
// The OAuth fallback: Claude Code's init event

// The model never reads this: the run is stopped at its init event, before the first model call.
const INIT_PROMPT = 'Reply with OK.'; // i18n-ignore: model input

/**
 * The cheapest Claude model, so that a stop which lands after the first model call costs as little as
 * possible: the adapter's `cheapModel` once it has one, else `haiku`, the model its smoke test runs on.
 */
function cheapClaudeModel(): string {
  const cheap: unknown = Reflect.get(adapters['claude-code'], 'cheapModel');
  return typeof cheap === 'string' && cheap !== '' ? cheap : 'haiku';
}

/** The isolation the runs use: only the servers in the file, no settings, hooks or plugins, no prompts, no memory, no session left behind. */
function initArgs(configFile: string): string[] {
  return [
    '-p', INIT_PROMPT,
    '--output-format', 'stream-json',
    '--verbose',
    '--setting-sources', '',
    '--strict-mcp-config',
    '--mcp-config', configFile,
    '--model', cheapClaudeModel(),
    '--permission-prompts', 'none',
    '--settings', JSON.stringify({ autoMemoryEnabled: false }),
    '--no-session-persistence',
  ];
}

function jsonObject(line: string): Json | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * This server's tools in the init event (`mcp__<server>__<tool>`), or 'failed' when the event's
 * server list does not have it connected (missing, failed, waiting for a sign-in): an empty listing
 * would read as a server without tools.
 */
function toolsFromInit(init: Json, server: string): { tools: ListedTool[] } | { error: 'failed' } {
  if (Array.isArray(init.mcp_servers)) {
    const entry = init.mcp_servers.find((s): s is Json => isRecord(s) && s.name === server);
    if (!entry || entry.status !== 'connected') return { error: 'failed' };
  }
  const prefix = `${claudeToolPrefix(server)}__`;
  const names = Array.isArray(init.tools) ? init.tools.filter((tool): tool is string => typeof tool === 'string' && tool.startsWith(prefix)) : [];
  return { tools: cleanListing(names.map((tool) => ({ name: tool.slice(prefix.length), description: '', readOnly: null }))) };
}

/**
 * Lists an OAuth server's tool names through Claude Code (spec "Answers to the review" 2): an
 * isolated run whose only server is this one, written to a private file (0600, in `mcpDir`, deleted
 * afterwards). The run is stopped as soon as its `system`/`init` event arrives, or at the timeout.
 * Every tool's readOnly is null: the event does not carry the hint.
 */
export async function listToolsViaClaudeInit(
  d: { run?: CliRunnerStream; mcpDir: string },
  server: string,
  definition: unknown,
  cwd: string,
  timeoutMs = LIST_TIMEOUT_MS,
): Promise<{ tools: ListedTool[] } | { error: 'timeout' | 'failed' }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let config: Awaited<ReturnType<typeof writeMcpConfig>> | undefined;
  try {
    config = await writeMcpConfig(d.mcpDir, { [server]: definition });
    let init: Json | undefined;
    const expired = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(TIMED_OUT);
      }, timeoutMs);
    });
    const ran = (d.run ?? runProcess)(adapters['claude-code'].binary, initArgs(config.path), {
      cwd,
      timeoutMs,
      signal: controller.signal,
      killGraceMs: KILL_GRACE_MS,
      onStdoutLine: (line) => {
        if (init) return;
        const event = jsonObject(line);
        if (event?.type === 'system' && event.subtype === 'init') {
          init = event;
          controller.abort(); // before the first model call
        }
      },
    });
    ran.catch(() => {});
    const first = await Promise.race([ran, expired]);
    if (init) return toolsFromInit(init, server);
    return first === TIMED_OUT || first.timedOut ? { error: 'timeout' } : { error: 'failed' };
  } catch {
    return { error: 'failed' };
  } finally {
    clearTimeout(timer);
    controller.abort();
    await config?.remove().catch(() => {});
  }
}

// ---------------------------------------------------------------------------------------------------
// The policy

export interface ToolPolicy {
  provider: ProviderId;
  serverName: string;
  /** Set for Claude's local-scope and `.mcp.json` servers (see policyProjectId); null for shared ones. */
  projectId: string | null;
  mode: 'all' | 'read_only' | 'choose';
  /** The chosen tools; meaningful in mode 'choose' only, empty otherwise. */
  allowed: string[];
  /** The last listing. */
  tools: ListedTool[];
  /** When the tools were listed; null when they never were. */
  listedAt: string | null;
}

export interface ToolPolicyView {
  policy: ToolPolicy | null;
  /** Orqestria installed this server (with this CLI, in this scope). */
  installed: boolean;
  /** Antigravity: one of the person's own grants allows more than the policy, which cannot narrow it. */
  ownGrantWider: boolean;
}

export interface McpToolPoliciesDeps {
  db: Db;
  events: EventStore;
  /** The person's home, where Antigravity keeps its grants. */
  home: string;
  /** Writes Orqestria's own Antigravity grants: the writer the installs use. */
  grants?: AgyGrants;
  /** The servers Orqestria installed. */
  installs: () => McpInstall[];
}

interface PolicyRow {
  provider: ProviderId;
  server_name: string;
  project_id: string | null;
  mode: ToolPolicy['mode'];
  allowed: string;
  tools: string;
  grants_written: string;
  listed_at: string | null;
  updated_at: string;
}

const MODES: ReadonlyArray<ToolPolicy['mode']> = ['all', 'read_only', 'choose'];
const KEY = "provider = ? AND server_name = ? AND COALESCE(project_id, '') = ?";

/**
 * The project a server's policy belongs to: the project for Claude's local-scope and `.mcp.json`
 * servers (the same name can be another server in another project), null for every shared server.
 */
export function policyProjectId(provider: ProviderId, claudeScope: 'local' | 'project' | 'user' | null, projectId: string): string | null {
  return provider === 'claude-code' && (claudeScope === 'local' || claudeScope === 'project') ? projectId : null;
}

/** A JSON value from the database; anything that does not parse reads as nothing. */
function parsed(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** A listing as kept (R22): safe names once each, one-line descriptions, at most 300 tools. */
function cleanListing(raw: unknown): ListedTool[] {
  if (!Array.isArray(raw)) return [];
  const tools: ListedTool[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== 'string' || !TOOL_NAME.test(item.name) || seen.has(item.name)) continue;
    seen.add(item.name);
    tools.push({ name: item.name, description: plainLine(item.description), readOnly: typeof item.readOnly === 'boolean' ? item.readOnly : null });
    if (tools.length >= MAX_TOOLS) break;
  }
  return tools;
}

function policyOf(row: PolicyRow): ToolPolicy {
  return {
    provider: row.provider,
    serverName: row.server_name,
    projectId: row.project_id,
    mode: row.mode,
    allowed: stringList(parsed(row.allowed)),
    tools: cleanListing(parsed(row.tools)),
    listedAt: row.listed_at,
  };
}

export class McpToolPolicies {
  private readonly d: McpToolPoliciesDeps;

  constructor(d: McpToolPoliciesDeps) {
    this.d = d;
  }

  get(provider: ProviderId, serverName: string, projectId: string | null): ToolPolicy | null {
    const row = this.row(provider, serverName, projectId);
    return row ? policyOf(row) : null;
  }

  /**
   * Keeps a fresh listing: the tools and when they were listed. The mode and the chosen tools stay; a
   * chosen tool that is no longer listed stops counting. The allowed tools of 'read_only' and 'choose'
   * follow the listing, and so do the grants of an Antigravity server Orqestria installed: a grant
   * that cannot be written keeps the old listing too.
   */
  saveListing(provider: ProviderId, serverName: string, projectId: string | null, tools: ListedTool[]): ToolPolicy {
    this.checkProvider(provider);
    const listed = cleanListing(tools);
    const row = this.row(provider, serverName, projectId);
    const current = row ? policyOf(row) : null;
    const at = now();
    const next: ToolPolicy = { provider, serverName, projectId, mode: current?.mode ?? 'all', allowed: current?.allowed ?? [], tools: listed, listedAt: at };
    this.persist(row, next, next.mode !== 'all', (written) => {
      if (row) {
        this.d.db.prepare(`UPDATE mcp_tool_policies SET tools = ?, listed_at = ?, grants_written = ?, updated_at = ? WHERE ${KEY}`)
          .run(JSON.stringify(listed), at, JSON.stringify(written), at, provider, serverName, projectId ?? '');
      } else {
        this.d.db.prepare("INSERT INTO mcp_tool_policies (provider, server_name, project_id, mode, tools, listed_at, updated_at) VALUES (?, ?, ?, 'all', ?, ?, ?)")
          .run(provider, serverName, projectId, JSON.stringify(listed), at, at);
      }
    });
    return this.get(provider, serverName, projectId)!;
  }

  /**
   * Sets the mode. 'read_only' needs a listing with a read-only tool, 'choose' a listing that has
   * every chosen tool; 'all' and 'read_only' keep no chosen tools. For an Antigravity server
   * Orqestria installed, the grants are rewritten first: a grant that cannot be written (the
   * writer's DomainError) saves nothing.
   */
  save(provider: ProviderId, serverName: string, projectId: string | null, input: { mode: ToolPolicy['mode']; allowed?: string[] }, actor: string): ToolPolicy {
    this.checkProvider(provider);
    if (!MODES.includes(input.mode)) throw new DomainError('validation_error', m.srv_mcp_tools_bad_mode());
    const row = this.row(provider, serverName, projectId);
    const current = row ? policyOf(row) : null;
    const tools = current?.tools ?? [];
    const allowed = input.mode === 'choose' ? [...new Set(input.allowed ?? [])] : [];
    if (input.mode !== 'all') {
      if (!current?.listedAt) throw new DomainError('validation_error', m.srv_mcp_tools_not_listed());
      if (input.mode === 'read_only' && !tools.some((tool) => tool.readOnly === true)) throw new DomainError('validation_error', m.srv_mcp_tools_no_read_only());
      const listed = new Set(tools.map((tool) => tool.name));
      if (allowed.some((name) => !listed.has(name))) throw new DomainError('validation_error', m.srv_mcp_tools_unknown_tool());
    }
    const next: ToolPolicy = { provider, serverName, projectId, mode: input.mode, allowed, tools, listedAt: current?.listedAt ?? null };
    const allowedNow = this.allowedTools(next);
    this.persist(row, next, true, (written) => {
      const at = now();
      if (row) {
        this.d.db.prepare(`UPDATE mcp_tool_policies SET mode = ?, allowed = ?, grants_written = ?, updated_at = ? WHERE ${KEY}`)
          .run(next.mode, JSON.stringify(allowed), JSON.stringify(written), at, provider, serverName, projectId ?? '');
      } else {
        this.d.db.prepare('INSERT INTO mcp_tool_policies (provider, server_name, project_id, mode, allowed, grants_written, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(provider, serverName, projectId, next.mode, JSON.stringify(allowed), JSON.stringify(written), at);
      }
      this.d.events.append({
        projectId,
        type: 'mcp.tool_policy_saved',
        payload: { provider, name: serverName, mode: next.mode, allowed: allowedNow === 'all' ? null : allowedNow.length, tools: tools.length },
        actor,
      });
    });
    return this.get(provider, serverName, projectId)!;
  }

  /** The tools a run may call: 'all' without a policy or in mode all; else the listed read-only tools, or the chosen ones still listed. */
  allowedTools(policy: ToolPolicy | null): string[] | 'all' {
    if (!policy || policy.mode === 'all') return 'all';
    const chosen = new Set(policy.allowed);
    return policy.tools.filter((tool) => (policy.mode === 'read_only' ? tool.readOnly === true : chosen.has(tool.name))).map((tool) => tool.name);
  }

  /** What the Tools dialog shows: the policy (or null), whether Orqestria installed the server, and for Antigravity whether one of the person's own grants allows more than the policy. */
  view(provider: ProviderId, serverName: string, projectId: string | null): ToolPolicyView {
    const policy = this.get(provider, serverName, projectId);
    return {
      policy,
      installed: this.installed(provider, serverName, projectId),
      ownGrantWider: provider === 'antigravity' && policy !== null && policy.mode !== 'all' && this.ownGrantWider(serverName, projectId, policy),
    };
  }

  /** The person's own grants for the server (all of agy's grants but the rules Orqestria recorded) are all tools, or name a tool the policy does not allow. */
  private ownGrantWider(serverName: string, projectId: string | null, policy: ToolPolicy): boolean {
    const recorded = stringList(parsed(this.row('antigravity', serverName, projectId)?.grants_written ?? '[]'));
    const grants = antigravityGrants(this.d.home, recorded);
    if (!Object.hasOwn(grants, serverName)) return false;
    const own = grants[serverName]!;
    if (own === 'all') return true;
    const allowed = this.allowedTools(policy);
    return allowed !== 'all' && own.some((tool) => !allowed.includes(tool));
  }

  /**
   * Writes the policy row (`write` gets the grants to record) with the Antigravity grants first. For an
   * Antigravity server Orqestria installed, and when `rewrite` is asked for, the recorded rules become
   * the R22 rules of `next`'s allowed tools; a hand-made server keeps its row only. A grant that cannot
   * be written writes no row; a row that cannot be written takes the grant change back.
   */
  private persist(row: PolicyRow | undefined, next: ToolPolicy, rewrite: boolean, write: (grantsWritten: string[]) => void): void {
    const before = row ? stringList(parsed(row.grants_written)) : [];
    const ours = rewrite && next.provider === 'antigravity' && this.d.grants !== undefined && this.installed(next.provider, next.serverName, next.projectId);
    const written = ours ? this.rewriteGrants(next.serverName, next.projectId, before, grantRules(next.serverName, this.allowedTools(next))) : before;
    try {
      transaction(this.d.db, () => write(written));
    } catch (error) {
      if (ours) this.undoGrants(written, before);
      throw error;
    }
  }

  /**
   * Turns the recorded rules into `rules` by their difference (R23): takes out the recorded rules no
   * longer wanted, adds the wanted ones not recorded, and returns what is Orqestria's now, the kept
   * rules and those `add` actually wrote (one the person already had stays theirs). Unchanged rules
   * mean no write, a kept rule is never dropped for a moment, and the person's duplicate of a kept
   * rule stays theirs. A refusal to take rules out changes nothing. When the new ones cannot go in,
   * the ones taken out are put back and the row records what the file has, so the two never disagree;
   * if even that fails, the row forgets those rules and the message names them.
   */
  private rewriteGrants(serverName: string, projectId: string | null, before: string[], rules: string[]): string[] {
    const grants = this.d.grants!;
    const kept = before.filter((rule) => rules.includes(rule));
    const dropped = before.filter((rule) => !rules.includes(rule));
    const wanted = rules.filter((rule) => !before.includes(rule));
    if (dropped.length > 0) grants.remove(dropped);
    try {
      const added = wanted.length > 0 ? grants.add(wanted) : [];
      return [...new Set([...kept, ...added])];
    } catch (error) {
      let restored: string[] = [];
      let lost = false;
      if (dropped.length > 0) {
        try {
          restored = grants.add(dropped);
        } catch {
          lost = true;
        }
      }
      this.d.db.prepare(`UPDATE mcp_tool_policies SET grants_written = ?, updated_at = ? WHERE ${KEY}`)
        .run(JSON.stringify([...new Set([...kept, ...restored])]), now(), 'antigravity', serverName, projectId ?? '');
      if (lost) {
        const reason = error instanceof DomainError ? error.message : m.srv_mcp_grants_io();
        throw new DomainError('conflict', m.srv_mcp_tools_grants_lost({ rules: dropped.join(', '), reason }), { problem: 'grants_lost' });
      }
      throw error;
    }
  }

  /** The row could not be saved after the grants were rewritten: back to the old grants, as far as the file lets us. */
  private undoGrants(written: string[], before: string[]): void {
    try {
      this.d.grants!.remove(written.filter((rule) => !before.includes(rule)));
      this.d.grants!.add(before.filter((rule) => !written.includes(rule)));
    } catch {
      // The file keeps what it has now.
    }
  }

  private installed(provider: ProviderId, serverName: string, projectId: string | null): boolean {
    return this.d.installs().some((install) => install.provider === provider && install.name === serverName && install.projectId === projectId);
  }

  private row(provider: ProviderId, serverName: string, projectId: string | null): PolicyRow | undefined {
    return this.d.db.prepare(`SELECT * FROM mcp_tool_policies WHERE ${KEY}`).get(provider, serverName, projectId ?? '') as PolicyRow | undefined;
  }

  private checkProvider(provider: ProviderId): void {
    if (!Object.hasOwn(adapters, provider)) throw new DomainError('validation_error', m.srv_mcp_no_such_cli());
  }
}

/** Antigravity rules for the allowed tools (R22): `mcp(<server>/*)` for all, one `mcp(<server>/<tool>)` per tool otherwise, none for none. */
function grantRules(serverName: string, allowed: string[] | 'all'): string[] {
  return allowed === 'all' ? [`mcp(${serverName}/*)`] : allowed.map((tool) => `mcp(${serverName}/${tool})`);
}
