/**
 * High-level E2EE Remote Control client used identically by:
 * - `orqestria.com/account/remote` web companion UI
 * - iOS / Android App Store native companion app (`NativeMobileHostAdapter`)
 */
import { fromBase64Url, toBase64Url, utf8Decode, utf8Encode } from './base64url.ts';
import { ClientE2eeSession, deviceKeyFingerprint, RemoteProtocolError, type ServerHello } from './crypto.ts';
import { createClientMux, type ClientMux } from './mux.ts';

export interface RemoteSessionOptions {
  wsUrl: string;
  ticket: string;
  sid: string;
  expectedDevicePublicKey: string;
  psk?: string | null;
  locale?: string;
  webSocketFactory?: (url: string, protocols: string[]) => WebSocket;
  onStatus?: (status: 'connecting' | 'handshaking' | 'connected' | 'closed', detail?: string) => void;
}

export interface RemoteProjectSummary {
  id: string;
  name: string;
  defaultBranch: string;
  status: string;
  stats?: {
    runningCount: number;
    blockedCount: number;
    waitingApprovalCount: number;
    doneCount: number;
    total: number;
    hubWaitingCount?: number;
    hubWorkingCount?: number;
  };
}

export class RemoteOrqestriaClient {
  readonly fingerprint: string;
  private readonly mux: ClientMux;
  private readonly ws: WebSocket;
  private readonly locale: string;

  private constructor(mux: ClientMux, ws: WebSocket, publicKey: string, locale: string) {
    this.mux = mux;
    this.ws = ws;
    this.fingerprint = deviceKeyFingerprint(publicKey);
    this.locale = locale;
  }

  static async connect(options: RemoteSessionOptions): Promise<RemoteOrqestriaClient> {
    options.onStatus?.('connecting');
    const e2ee = await ClientE2eeSession.begin(options.sid, options.expectedDevicePublicKey, options.psk);
    const makeWs = options.webSocketFactory ?? ((url, protocols) => new WebSocket(url, protocols));
    const ws = makeWs(options.wsUrl, [`orq-ticket.${options.ticket}`]);

    const mux = createClientMux(e2ee, (encrypted) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'frame', payload: toBase64Url(encrypted) }));
      }
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        fail(new RemoteProtocolError('handshake_timeout', 'Timed out waiting for E2EE handshake from device'));
      }, 10_000);

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        mux.closeAll(err.message);
        try { ws.close(); } catch { /* ignore */ }
        options.onStatus?.('closed', err.message);
        reject(err);
      };

      ws.addEventListener('open', () => {
        options.onStatus?.('handshaking');
        ws.send(JSON.stringify({ type: 'client_hello', payload: JSON.stringify(e2ee.clientHello) }));
      });

      ws.addEventListener('message', (ev) => {
        void (async () => {
          try {
            const raw = typeof ev.data === 'string'
              ? ev.data
              : ev.data instanceof ArrayBuffer
                ? utf8Decode(new Uint8Array(ev.data))
                : String(ev.data);
            const msg = JSON.parse(raw) as { type: string; payload?: string; reason?: string };
            if (msg.type === 'server_hello' && msg.payload && !settled) {
              const hello = JSON.parse(msg.payload) as ServerHello;
              await e2ee.acceptServerHello(hello);
              settled = true;
              clearTimeout(timer);
              options.onStatus?.('connected');
              resolve();
            } else if (msg.type === 'frame' && msg.payload && settled) {
              await mux.receive(fromBase64Url(msg.payload));
            } else if (msg.type === 'peer_offline' || msg.type === 'error') {
              fail(new RemoteProtocolError(msg.reason ?? 'device_offline', msg.reason ?? 'Device disconnected'));
            }
          } catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
          }
        })();
      });

      ws.addEventListener('close', () => {
        if (!settled) {
          fail(new RemoteProtocolError('connection_closed', 'WebSocket closed before E2EE handshake completed'));
        } else {
          mux.closeAll('Remote session ended');
          options.onStatus?.('closed');
        }
      });

      ws.addEventListener('error', () => {
        if (!settled) fail(new RemoteProtocolError('websocket_error', 'Failed to reach Remote Control relay'));
      });
    });

    return new RemoteOrqestriaClient(mux, ws, options.expectedDevicePublicKey, options.locale ?? 'en');
  }

  async requestJson<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Accept-Language': this.locale,
    };
    let encoded: Uint8Array | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      encoded = utf8Encode(JSON.stringify(body));
    }
    const res = await this.mux.rpc({ method, path, headers, ...(encoded ? { body: encoded } : {}) }, signal);
    const text = res.body.byteLength ? utf8Decode(res.body) : '';
    const parsed = text ? (JSON.parse(text) as unknown) : null;
    if (res.status < 200 || res.status >= 300) {
      const errObj = (parsed as { error?: { code?: string; message?: string } } | null)?.error;
      throw new RemoteProtocolError(errObj?.code ?? `http_${res.status}`, errObj?.message ?? `Request failed (${res.status})`);
    }
    return parsed as T;
  }

  async requestBytes(path: string, signal?: AbortSignal): Promise<{ contentType: string; bytes: Uint8Array }> {
    const res = await this.mux.rpc({ method: 'GET', path, headers: { 'Accept-Language': this.locale } }, signal);
    if (res.status < 200 || res.status >= 300) {
      throw new RemoteProtocolError(`http_${res.status}`, `Binary fetch failed (${res.status})`);
    }
    return { contentType: res.headers['content-type'] ?? 'application/octet-stream', bytes: res.body };
  }

  subscribeProjectEvents(
    projectId: string,
    after: number,
    onEvent: (id: number, event: Record<string, unknown>) => void,
    onClosed?: () => void,
  ): () => void {
    let buffer = '';
    const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    return this.mux.openStream(
      `/api/events/stream${query}`,
      after,
      {
        onChunk: (chunk) => {
          buffer += chunk;
          const blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop() ?? '';
          for (const block of blocks) {
            let id = 0;
            const dataLines: string[] = [];
            for (const line of block.split(/\r?\n/)) {
              if (!line || line.startsWith(':')) continue;
              if (line.startsWith('id:')) id = Number(line.slice(3).trim());
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
            }
            if (dataLines.length) {
              try {
                onEvent(id, JSON.parse(dataLines.join('\n')) as Record<string, unknown>);
              } catch {
                // Ignore malformed SSE comment/ping payload
              }
            }
          }
        },
        onClose: () => onClosed?.(),
        onError: () => onClosed?.(),
      },
      this.locale,
    );
  }

  projects = () => this.requestJson<RemoteProjectSummary[]>('GET', '/api/projects');
  projectOverview = () => this.requestJson<Record<string, unknown>>('GET', '/api/project-overview');
  board = (projectId: string) => this.requestJson<Record<string, unknown>>('GET', `/api/projects/${encodeURIComponent(projectId)}/board`);
  agents = () => this.requestJson<Array<Record<string, unknown>>>('GET', '/api/agents');
  cortexInfo = () => this.requestJson<Record<string, unknown>>('GET', '/api/chat/cortex');
  conversations = (projectId: string) =>
    this.requestJson<Array<Record<string, unknown>>>('GET', `/api/projects/${encodeURIComponent(projectId)}/chat`);
  conversation = (conversationId: string) =>
    this.requestJson<Record<string, unknown>>('GET', `/api/chat/${encodeURIComponent(conversationId)}`);
  sendChatMessage = (
    projectId: string,
    input: { conversationId?: string; agentId?: string | null; autonomy?: string; message: string },
  ) =>
    this.requestJson<Record<string, unknown>>(
      'POST',
      `/api/projects/${encodeURIComponent(projectId)}/chat`,
      input,
    );
  answerChatTask = (taskId: string, answer: 'yes' | 'no' | 'merge_only') =>
    this.requestJson<Record<string, unknown>>('POST', `/api/chat-tasks/${encodeURIComponent(taskId)}/answer`, { answer });
  chooseChatTaskAutonomy = (taskId: string, autonomy: string) =>
    this.requestJson<Record<string, unknown>>('POST', `/api/chat-tasks/${encodeURIComponent(taskId)}/choose`, { autonomy });
  unblockChatTask = (taskId: string, choice: number | 'retry' | 'stop' | 'more_runs' | { instruction: string }) =>
    this.requestJson<Record<string, unknown>>('POST', `/api/chat-tasks/${encodeURIComponent(taskId)}/unblock`, { choice });
  workItem = (workItemId: string) => this.requestJson<Record<string, unknown>>('GET', `/api/work-items/${encodeURIComponent(workItemId)}`);
  workItemRun = (workItemId: string) => this.requestJson<Record<string, unknown> | null>('GET', `/api/work-items/${encodeURIComponent(workItemId)}/run`);
  workItemPreviews = (workItemId: string) =>
    this.requestJson<Array<Record<string, unknown>>>('GET', `/api/work-items/${encodeURIComponent(workItemId)}/previews`);
  startWorkItem = (workItemId: string) =>
    this.requestJson<Record<string, unknown>>('POST', `/api/work-items/${encodeURIComponent(workItemId)}/start`, { queue: true });
  pauseWorkItem = (workItemId: string) =>
    this.requestJson<Record<string, unknown>>('POST', `/api/work-items/${encodeURIComponent(workItemId)}/pause`, {});
  resumeWorkItem = (workItemId: string, note?: string) =>
    this.requestJson<Record<string, unknown>>('POST', `/api/work-items/${encodeURIComponent(workItemId)}/resume`, note ? { note } : {});
  approvals = (projectId: string, state: 'pending' | 'approved' | 'changes_requested' | 'cancelled' = 'pending') =>
    this.requestJson<Array<Record<string, unknown>>>('GET', `/api/projects/${encodeURIComponent(projectId)}/approvals?state=${state}`);
  decideApproval = (approvalId: string, decision: 'approve' | 'request_changes', comment?: string) =>
    this.requestJson<Record<string, unknown>>('POST', `/api/approvals/${encodeURIComponent(approvalId)}/decision`, {
      decision,
      ...(comment ? { comment } : {}),
    });
  gitStatus = (projectId: string) =>
    this.requestJson<Record<string, unknown>>('GET', `/api/projects/${encodeURIComponent(projectId)}/git/status`);
  gitChanges = (projectId: string) =>
    this.requestJson<Array<Record<string, unknown>> | Record<string, unknown>>(
      'GET',
      `/api/projects/${encodeURIComponent(projectId)}/git/changes`,
    );
  gitChangesDiff = (projectId: string, scope: string, filePath: string) =>
    this.requestJson<Record<string, unknown>>(
      'GET',
      `/api/projects/${encodeURIComponent(projectId)}/git/changes/diff?scope=${encodeURIComponent(scope)}&path=${encodeURIComponent(filePath)}`,
    );

  close(): void {
    this.mux.closeAll('Closed by user');
    try {
      this.ws.close();
    } catch {
      // Ignore already closed socket
    }
  }
}
