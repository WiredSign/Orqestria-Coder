/**
 * Scoped Host MCP Relay & Desktop Runner (Section 6 of Windows Electron + WSL2 design).
 *
 * Bridges an isolated Linux agent CLI in WSL2 to a user-approved Windows host MCP connector
 * (such as Blender MCP or a Windows browser MCP) over a dedicated desktop-only channel:
 *
 *   agent CLI -> run-scoped runtime MCP endpoint -> HostMcpBroker -> Desktop SSE/POST channel -> HostMcpDesktopRunner -> approved stdio MCP process
 *
 * Security invariants:
 * - Desktop host channel authentication is strictly separate from agent run tokens.
 * - Run grants are bound to (projectId, agentId, runId, hostServerId), expire automatically,
 *   and are revoked immediately when a run ends or is cancelled.
 * - Tool policy ('all' | 'read_only' | allowlist) is evaluated dynamically on every list and call.
 * - Only registered hostServerId definitions are executed on the host; command/args/env/cwd
 *   from call payloads are never accepted.
 * - In-flight calls disconnected mid-operation fail with an explicit uncertain-outcome error
 *   and are never replayed automatically on reconnect.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createInterface } from 'node:readline';
import { isolatedAgentEnvironment } from '@orqestria/providers';

export type HostMcpToolPolicy =
  | { mode: 'all' }
  | { mode: 'read_only' }
  | { mode: 'allowlist'; tools: readonly string[] };

export interface HostMcpGrantInput {
  projectId: string;
  agentId: string;
  runId: string;
  attemptId?: string;
  hostServerId: string;
  ttlMs?: number;
  policy: () => HostMcpToolPolicy;
}

export interface IssuedHostMcpGrant {
  grantId: string;
  token: string;
  expiresAt: number;
  hostServerId: string;
}

export interface HostMcpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    [key: string]: unknown;
  };
}

export interface HostMcpRelayRequest {
  requestId: string;
  sessionId: string;
  hostServerId: string;
  method: 'tools/list' | 'tools/call';
  params?: {
    name?: string;
    arguments?: Record<string, unknown>;
  };
  timeoutMs: number;
}

export interface HostMcpRelayCancel {
  requestId: string;
  sessionId: string;
  hostServerId: string;
}

export interface HostMcpRelayResponse {
  requestId: string;
  sessionId: string;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface HostMcpDesktopChannel {
  sessionId: string;
  sendRequest(req: HostMcpRelayRequest): void;
  sendCancel(cancel: HostMcpRelayCancel): void;
}

interface StoredGrant extends HostMcpGrantInput {
  grantId: string;
  token: string;
  expiresAt: number;
  revoked: boolean;
  cachedReadOnlyTools: Map<string, boolean>;
}

interface PendingRelayCall {
  requestId: string;
  sessionId: string;
  grantId: string;
  runId: string;
  hostServerId: string;
  method: 'tools/list' | 'tools/call';
  timer: ReturnType<typeof setTimeout>;
  resolve: (res: HostMcpRelayResponse) => void;
}

function safeTokenCompare(expected: string, candidate: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

function extractBearer(authorization: string | undefined): string | null {
  if (!authorization) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  return match?.[1] ?? null;
}

function isToolPermitted(
  toolName: string,
  readOnlyHint: boolean | undefined,
  policy: HostMcpToolPolicy,
): boolean {
  if (policy.mode === 'all') return true;
  if (policy.mode === 'read_only') return readOnlyHint === true;
  return policy.tools.includes(toolName);
}

export class HostMcpBroker {
  private readonly hostChannelToken: string;
  private readonly defaultCallTimeoutMs: number;
  private readonly now: () => number;
  private readonly grants = new Map<string, StoredGrant>();
  private readonly pending = new Map<string, PendingRelayCall>();
  private activeChannel: HostMcpDesktopChannel | null = null;

  constructor(options: {
    hostChannelToken?: string;
    defaultCallTimeoutMs?: number;
    now?: () => number;
  } = {}) {
    this.hostChannelToken = options.hostChannelToken ?? randomBytes(32).toString('hex');
    this.defaultCallTimeoutMs = options.defaultCallTimeoutMs ?? 30_000;
    this.now = options.now ?? Date.now;
  }

  getDesktopChannelToken(): string {
    return this.hostChannelToken;
  }

  desktopToken(): string {
    return this.hostChannelToken;
  }

  close(): void {
    for (const [reqId, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(reqId);
    }
    this.grants.clear();
    this.activeChannel = null;
  }

  verifyDesktopToken(authorizationHeader: string | undefined): boolean {
    const token = extractBearer(authorizationHeader);
    if (!token || !safeTokenCompare(this.hostChannelToken, token)) {
      throw new Error('unauthorized_desktop_host_channel');
    }
    return true;
  }

  issueRunGrant(input: HostMcpGrantInput): IssuedHostMcpGrant {
    const grantId = randomUUID();
    const token = `hmcp_${randomBytes(24).toString('hex')}`;
    const expiresAt = this.now() + (input.ttlMs ?? 30 * 60_000);
    this.grants.set(grantId, {
      ...input,
      grantId,
      token,
      expiresAt,
      revoked: false,
      cachedReadOnlyTools: new Map(),
    });
    return { grantId, token, expiresAt, hostServerId: input.hostServerId };
  }

  revokeGrant(grantId: string): void {
    const grant = this.grants.get(grantId);
    if (!grant) return;
    grant.revoked = true;
    this.grants.delete(grantId);
    for (const [reqId, call] of this.pending) {
      if (call.grantId === grantId) {
        this.cancelPending(reqId, -32000, 'Run grant revoked');
      }
    }
  }

  suspendPower(): void { for (const id of [...this.grants.keys()]) this.revokeGrant(id); }

  revokeRun(runId: string): void {
    for (const [grantId, grant] of this.grants) {
      if (grant.runId === runId) {
        this.revokeGrant(grantId);
      }
    }
  }

  registerDesktopChannel(
    authorizationHeader: string | undefined,
    handlers: Omit<HostMcpDesktopChannel, 'sessionId'>,
  ): { sessionId: string; disconnect: () => void } {
    this.verifyDesktopToken(authorizationHeader);
    if (this.activeChannel) {
      this.handleDesktopDisconnect(this.activeChannel.sessionId);
    }
    const sessionId = randomUUID();
    this.activeChannel = { sessionId, ...handlers };
    return {
      sessionId,
      disconnect: () => this.handleDesktopDisconnect(sessionId),
    };
  }

  attachDesktopRunner(runner: HostMcpDesktopRunner, desktopToken: string): () => void {
    const { sessionId, disconnect } = this.registerDesktopChannel(`Bearer ${desktopToken}`, {
      sendRequest: (req) => {
        void runner.executeRelayRequest(req).then((resp) => {
          this.submitDesktopResponse(`Bearer ${desktopToken}`, resp);
        });
      },
      sendCancel: (cancel) => {
        runner.cancelRequest(cancel.requestId);
      },
    });
    void sessionId;
    return disconnect;
  }

  submitDesktopResponse(authorizationHeader: string | undefined, response: HostMcpRelayResponse): boolean {
    this.verifyDesktopToken(authorizationHeader);
    const call = this.pending.get(response.requestId);
    if (!call || call.sessionId !== response.sessionId) return false;
    clearTimeout(call.timer);
    this.pending.delete(response.requestId);
    call.resolve(response);
    return true;
  }

  private handleDesktopDisconnect(sessionId: string): void {
    if (this.activeChannel?.sessionId === sessionId) {
      this.activeChannel = null;
    }
    for (const [reqId, call] of this.pending) {
      if (call.sessionId === sessionId) {
        clearTimeout(call.timer);
        this.pending.delete(reqId);
        call.resolve({
          requestId: reqId,
          sessionId,
          error: {
            code: -32000,
            message: 'Desktop host disconnected during request; outcome is uncertain and will not be replayed',
          },
        });
      }
    }
  }

  private cancelPending(requestId: string, code: number, message: string): void {
    const call = this.pending.get(requestId);
    if (!call) return;
    clearTimeout(call.timer);
    this.pending.delete(requestId);
    if (this.activeChannel?.sessionId === call.sessionId) {
      this.activeChannel.sendCancel({
        requestId,
        sessionId: call.sessionId,
        hostServerId: call.hostServerId,
      });
    }
    call.resolve({
      requestId,
      sessionId: call.sessionId,
      error: { code, message },
    });
  }

  private authenticateGrant(grantId: string, authorizationHeader: string | undefined): StoredGrant | null {
    const token = extractBearer(authorizationHeader);
    if (!token) return null;
    const grant = this.grants.get(grantId);
    if (!grant || grant.revoked) return null;
    if (this.now() >= grant.expiresAt) {
      this.revokeGrant(grantId);
      return null;
    }
    if (!safeTokenCompare(grant.token, token)) return null;
    return grant;
  }

  async handleAgentRpc(
    grantId: string,
    authorizationHeader: string | undefined,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<{ status: number; body?: unknown }> {
    const grant = this.authenticateGrant(grantId, authorizationHeader);
    if (!grant) {
      return { status: 401, body: { error: 'Unauthorized' } };
    }
    if (!body || typeof body !== 'object') {
      return {
        status: 400,
        body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
      };
    }
    const msg = body as { id?: unknown; method?: unknown; params?: Record<string, unknown> };
    const id = msg.id ?? null;
    if (typeof msg.method !== 'string') {
      return {
        status: 400,
        body: { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } },
      };
    }

    if (msg.method === 'notifications/initialized' || msg.id === undefined) {
      return { status: 202 };
    }

    if (msg.method === 'initialize') {
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: `orqestria-host-mcp-${grant.hostServerId}`, version: '1.0.0' },
          },
        },
      };
    }

    if (msg.method === 'tools/list') {
      const relay = await this.dispatchToDesktop(grant, 'tools/list', undefined, signal);
      if (relay.error) {
        return { status: 200, body: { jsonrpc: '2.0', id, error: relay.error } };
      }
      const rawTools = Array.isArray((relay.result as { tools?: unknown })?.tools)
        ? ((relay.result as { tools: HostMcpToolDescriptor[] }).tools)
        : [];
      grant.cachedReadOnlyTools.clear();
      for (const tool of rawTools) {
        if (tool && typeof tool.name === 'string') {
          grant.cachedReadOnlyTools.set(tool.name, tool.annotations?.readOnlyHint === true);
        }
      }
      const policy = grant.policy();
      const filtered = rawTools.filter(
        (tool) => tool && typeof tool.name === 'string' && isToolPermitted(tool.name, tool.annotations?.readOnlyHint, policy),
      );
      return {
        status: 200,
        body: { jsonrpc: '2.0', id, result: { tools: filtered } },
      };
    }

    if (msg.method === 'tools/call') {
      const params = msg.params;
      const name = typeof params?.name === 'string' ? params.name.trim() : '';
      if (!name) {
        return {
          status: 200,
          body: { jsonrpc: '2.0', id, error: { code: -32602, message: 'Tool name is required' } },
        };
      }
      const rawArgs = params?.arguments;
      if (rawArgs !== undefined && (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
        return {
          status: 200,
          body: { jsonrpc: '2.0', id, error: { code: -32602, message: 'Tool arguments must be an object' } },
        };
      }

      const policy = grant.policy();
      if (policy.mode === 'read_only' && !grant.cachedReadOnlyTools.has(name)) {
        const listRes = await this.dispatchToDesktop(grant, 'tools/list', undefined, signal);
        if (!listRes.error && Array.isArray((listRes.result as { tools?: unknown })?.tools)) {
          for (const tool of (listRes.result as { tools: HostMcpToolDescriptor[] }).tools) {
            if (tool && typeof tool.name === 'string') {
              grant.cachedReadOnlyTools.set(tool.name, tool.annotations?.readOnlyHint === true);
            }
          }
        }
      }
      const readOnlyHint = grant.cachedReadOnlyTools.get(name);
      if (!isToolPermitted(name, readOnlyHint, policy)) {
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Tool "${name}" is not permitted by the active tool policy` },
          },
        };
      }

      const relay = await this.dispatchToDesktop(
        grant,
        'tools/call',
        { name, arguments: (rawArgs as Record<string, unknown> | undefined) ?? {} },
        signal,
      );
      if (relay.error) {
        return { status: 200, body: { jsonrpc: '2.0', id, error: relay.error } };
      }
      return { status: 200, body: { jsonrpc: '2.0', id, result: relay.result } };
    }

    return {
      status: 200,
      body: { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } },
    };
  }

  private dispatchToDesktop(
    grant: StoredGrant,
    method: 'tools/list' | 'tools/call',
    params: HostMcpRelayRequest['params'],
    signal?: AbortSignal,
  ): Promise<HostMcpRelayResponse> {
    const channel = this.activeChannel;
    if (!channel) {
      return Promise.resolve({
        requestId: '',
        sessionId: '',
        error: { code: -32000, message: 'Desktop host MCP runner is not connected' },
      });
    }
    const requestId = randomUUID();
    const timeoutMs = this.defaultCallTimeoutMs;

    return new Promise<HostMcpRelayResponse>((resolve) => {
      const onAbort = () => {
        this.cancelPending(requestId, -32000, 'Request aborted');
      };
      if (signal?.aborted) {
        resolve({
          requestId,
          sessionId: channel.sessionId,
          error: { code: -32000, message: 'Request aborted' },
        });
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        this.cancelPending(requestId, -32000, `Host MCP request timed out after ${timeoutMs}ms`);
      }, timeoutMs);

      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(requestId, {
        requestId,
        sessionId: channel.sessionId,
        grantId: grant.grantId,
        runId: grant.runId,
        hostServerId: grant.hostServerId,
        method,
        timer,
        resolve: (res) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(res);
        },
      });

      channel.sendRequest({
        requestId,
        sessionId: channel.sessionId,
        hostServerId: grant.hostServerId,
        method,
        ...(params ? { params } : {}),
        timeoutMs,
      });
    });
  }

  async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const rawUrl = req.url ?? '/';
    const url = new URL(rawUrl, 'http://127.0.0.1');
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;

    if (req.method === 'GET' && url.pathname === '/api/host-mcp/stream') {
      try {
        this.verifyDesktopToken(authHeader);
      } catch {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized desktop host channel' }));
        return true;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      const { sessionId, disconnect } = this.registerDesktopChannel(authHeader, {
        sendRequest: (relayReq) => {
          res.write(`event: request\ndata: ${JSON.stringify(relayReq)}\n\n`);
        },
        sendCancel: (cancelReq) => {
          res.write(`event: cancel\ndata: ${JSON.stringify(cancelReq)}\n\n`);
        },
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ sessionId })}\n\n`);
      req.once('close', disconnect);
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/host-mcp/respond') {
      try {
        this.verifyDesktopToken(authHeader);
      } catch {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized desktop host channel' }));
        return true;
      }
      const body = await readJsonBody(req);
      if (!body || typeof body !== 'object' || typeof (body as { requestId?: unknown }).requestId !== 'string'
        || typeof (body as { sessionId?: unknown }).sessionId !== 'string') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid relay response' }));
        return true;
      }
      const accepted = this.submitDesktopResponse(authHeader, body as HostMcpRelayResponse);
      res.writeHead(accepted ? 200 : 409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: accepted }));
      return true;
    }

    const agentMatch = /^\/api\/mcp\/host\/([a-zA-Z0-9-]+)$/.exec(url.pathname);
    if (req.method === 'POST' && agentMatch) {
      const grantId = agentMatch[1]!;
      const body = await readJsonBody(req);
      const abort = new AbortController();
      req.once('aborted', () => abort.abort());
      res.once('close', () => { if (!res.writableEnded) abort.abort(); });
      const rpcRes = await this.handleAgentRpc(grantId, authHeader, body, abort.signal);
      if (rpcRes.body === undefined) {
        res.writeHead(rpcRes.status);
        res.end();
      } else {
        res.writeHead(rpcRes.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rpcRes.body));
      }
      return true;
    }

    return false;
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 10 * 1024 * 1024) throw new Error('payload_too_large');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export interface HostMcpServerDefinition {
  hostServerId: string;
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string>>;
}

interface ActiveStdioSession {
  child: ChildProcess;
  initialized: Promise<void>;
  nextRpcId: number;
  inFlight: Map<number, { requestId: string; resolve: (res: HostMcpRelayResponse) => void; sessionId: string }>;
}

/**
 * Runs on the desktop host (Windows Electron main process) and spawns only user-approved
 * HostMcpServerDefinition processes by their fixed hostServerId.
 */
export class HostMcpDesktopRunner {
  private readonly definitions = new Map<string, HostMcpServerDefinition>();
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly sessions = new Map<string, ActiveStdioSession>();

  constructor(options: {
    definitions: readonly HostMcpServerDefinition[];
    baseEnv?: NodeJS.ProcessEnv;
  }) {
    for (const def of options.definitions) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(def.hostServerId)) {
        throw new Error(`Invalid hostServerId: ${def.hostServerId}`);
      }
      if (!def.command || /[\r\n\0]/.test(def.command) || def.command.startsWith('-')) {
        throw new Error(`Invalid host MCP command for ${def.hostServerId}`);
      }
      this.definitions.set(def.hostServerId, def);
    }
    this.baseEnv = options.baseEnv ?? process.env;
  }

  async executeRelayRequest(req: HostMcpRelayRequest): Promise<HostMcpRelayResponse> {
    const def = this.definitions.get(req.hostServerId);
    if (!def) {
      return {
        requestId: req.requestId,
        sessionId: req.sessionId,
        error: { code: -32000, message: `Unknown or unapproved hostServerId: ${req.hostServerId}` },
      };
    }

    try {
      const session = await this.ensureSession(def);
      await session.initialized;
      const rpcId = ++session.nextRpcId;
      return await new Promise<HostMcpRelayResponse>((resolve) => {
        session.inFlight.set(rpcId, { requestId: req.requestId, sessionId: req.sessionId, resolve });
        const payload = JSON.stringify({
          jsonrpc: '2.0',
          id: rpcId,
          method: req.method,
          params: req.method === 'tools/call'
            ? { name: req.params?.name, arguments: req.params?.arguments ?? {} }
            : {},
        });
        session.child.stdin?.write(`${payload}\n`, (err) => {
          if (err) {
            session.inFlight.delete(rpcId);
            resolve({
              requestId: req.requestId,
              sessionId: req.sessionId,
              error: { code: -32000, message: 'Failed to write to host MCP process' },
            });
          }
        });
      });
    } catch (error) {
      return {
        requestId: req.requestId,
        sessionId: req.sessionId,
        error: { code: -32000, message: error instanceof Error ? error.message : 'Host MCP process failed' },
      };
    }
  }

  cancelRequest(requestId: string): void {
    for (const session of this.sessions.values()) {
      for (const [rpcId, entry] of session.inFlight) {
        if (entry.requestId === requestId) {
          session.inFlight.delete(rpcId);
          session.child.stdin?.write(
            `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: rpcId } })}\n`,
          );
          entry.resolve({
            requestId,
            sessionId: entry.sessionId,
            error: { code: -32000, message: 'Cancelled' },
          });
        }
      }
    }
  }

  async stopAll(): Promise<void> {
    const active = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(active.map((session) => this.stopChild(session.child)));
  }

  private async ensureSession(def: HostMcpServerDefinition): Promise<ActiveStdioSession> {
    const existing = this.sessions.get(def.hostServerId);
    if (existing && existing.child.exitCode === null && !existing.child.killed) {
      return existing;
    }

    const sanitizedEnv = isolatedAgentEnvironment(this.baseEnv, { ...(def.env ?? {}) });
    const child = spawn(def.command, [...def.args], {
      cwd: def.cwd,
      env: sanitizedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const inFlight = new Map<number, { requestId: string; resolve: (res: HostMcpRelayResponse) => void; sessionId: string }>();
    let initResolve!: () => void;
    let initReject!: (err: Error) => void;
    const initialized = new Promise<void>((res, rej) => {
      initResolve = res;
      initReject = rej;
    });

    const session: ActiveStdioSession = {
      child,
      initialized,
      nextRpcId: 1,
      inFlight,
    };
    this.sessions.set(def.hostServerId, session);

    const rl = createInterface({ input: child.stdout! });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg: { id?: number; result?: unknown; error?: { code?: number; message?: string } };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.id === 1) {
        if (msg.error) {
          initReject(new Error(msg.error.message ?? 'MCP initialize failed'));
        } else {
          child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
          initResolve();
        }
        return;
      }
      if (typeof msg.id === 'number') {
        const pending = inFlight.get(msg.id);
        if (!pending) return;
        inFlight.delete(msg.id);
        if (msg.error) {
          pending.resolve({
            requestId: pending.requestId,
            sessionId: pending.sessionId,
            error: {
              code: typeof msg.error.code === 'number' ? msg.error.code : -32000,
              message: typeof msg.error.message === 'string' ? msg.error.message : 'Host MCP tool error',
            },
          });
        } else {
          pending.resolve({
            requestId: pending.requestId,
            sessionId: pending.sessionId,
            result: msg.result ?? {},
          });
        }
      }
    });

    const onExit = () => {
      this.sessions.delete(def.hostServerId);
      initReject(new Error(`Host MCP server ${def.hostServerId} exited unexpectedly`));
      for (const [rpcId, pending] of inFlight) {
        inFlight.delete(rpcId);
        pending.resolve({
          requestId: pending.requestId,
          sessionId: pending.sessionId,
          error: { code: -32000, message: `Host MCP server ${def.hostServerId} exited during request` },
        });
      }
    };
    child.once('exit', onExit);
    child.once('error', onExit);

    child.stdin?.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'orqestria-host-mcp-runner', version: '1.0.0' },
        },
      })}\n`,
    );

    return session;
  }

  private stopChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.killed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }, 1000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.stdin?.end();
        if (process.platform === 'win32' && typeof child.pid === 'number') {
          spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          }).once('error', () => {
            try { child.kill('SIGTERM'); } catch { /* ignore */ }
          });
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}

export type WindowsBrowserMcpMode =
  | { kind: 'ControlledProfile'; userDataDir: string }
  | { kind: 'AttachRunningBrowser'; browserUrl: string };

export interface WindowsHostMcpOptions {
  uvxBinary?: string;
  npxBinary?: string;
  windowsProjectPath?: string;
  windowsOutputPath?: string;
  browserMode?: WindowsBrowserMcpMode;
}

export function createWindowsHostMcpDefinitions(options: WindowsHostMcpOptions = {}): HostMcpServerDefinition[] {
  const uvx = options.uvxBinary ?? 'uvx.exe';
  const npx = options.npxBinary ?? 'npx.cmd';
  const env: Record<string, string> = {};
  if (options.windowsProjectPath) {
    if (/[\r\n\0]/.test(options.windowsProjectPath)) throw new Error('Invalid windowsProjectPath');
    env.ORQESTRIA_WINDOWS_PROJECT_PATH = options.windowsProjectPath;
  }
  if (options.windowsOutputPath) {
    if (/[\r\n\0]/.test(options.windowsOutputPath)) throw new Error('Invalid windowsOutputPath');
    env.ORQESTRIA_WINDOWS_OUTPUT_PATH = options.windowsOutputPath;
  }

  const browserArgs = ['-y', 'chrome-devtools-mcp@latest'];
  if (options.browserMode?.kind === 'AttachRunningBrowser') {
    const parsed = new URL(options.browserMode.browserUrl);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !['127.0.0.1', 'localhost'].includes(parsed.hostname)) {
      throw new Error('Invalid Windows browser debugging URL');
    }
    browserArgs.push(`--browser-url=${options.browserMode.browserUrl}`);
  } else if (options.browserMode?.kind === 'ControlledProfile') {
    if (!options.browserMode.userDataDir || /[\r\n\0]/.test(options.browserMode.userDataDir)) {
      throw new Error('Invalid Windows browser userDataDir');
    }
    browserArgs.push(`--user-data-dir=${options.browserMode.userDataDir}`);
  }

  return [
    {
      hostServerId: 'blender',
      command: uvx,
      args: ['blender-mcp'],
      ...(Object.keys(env).length > 0 ? { env } : {}),
    },
    {
      hostServerId: 'chrome-devtools',
      command: npx,
      args: browserArgs,
      ...(Object.keys(env).length > 0 ? { env } : {}),
    },
  ];
}

export interface HostConnectorAuthority {
  hostServerId: string;
  executionLocation: 'windows-host';
  executesUnconfinedHostCode: boolean;
}

export function describeHostConnectorAuthority(
  hostServerId: string,
  policy: HostMcpToolPolicy,
): HostConnectorAuthority {
  const codeExecAllowed = hostServerId === 'blender' && (
    policy.mode === 'all' ||
    (policy.mode === 'allowlist' && policy.tools.includes('execute_blender_code'))
  );
  return {
    hostServerId,
    executionLocation: 'windows-host',
    executesUnconfinedHostCode: codeExecAllowed,
  };
}

export interface HostMcpProviderRunConfig {
  provider: 'claude-code' | 'codex' | 'antigravity';
  serverName: string;
  url: string;
  envAdditions: Record<string, string>;
  allowedLoopbackPorts: number[];
}

export function buildHostMcpRunConfig(
  provider: 'claude-code' | 'codex' | 'antigravity',
  grant: IssuedHostMcpGrant,
  runtimePort: number,
): HostMcpProviderRunConfig {
  if (!Number.isInteger(runtimePort) || runtimePort <= 0 || runtimePort > 65535) {
    throw new Error('Invalid runtimePort');
  }
  const safeId = grant.hostServerId.replace(/[^a-zA-Z0-9_]/g, '_').toUpperCase();
  const tokenEnvVar = `ORQESTRIA_HOST_MCP_${safeId}_TOKEN`;
  const url = `http://127.0.0.1:${runtimePort}/api/mcp/host/${grant.grantId}`;
  return {
    provider,
    serverName: grant.hostServerId,
    url,
    envAdditions: { [tokenEnvVar]: grant.token },
    allowedLoopbackPorts: [runtimePort],
  };
}
