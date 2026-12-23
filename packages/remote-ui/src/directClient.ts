/**
 * `RemoteClientLike` over same-origin fetch: the phone app is served by the desktop's own HTTPS gateway
 * (`https://<id>.remote.apps.orqestria.com/`), so `/api/*` and `/remote/*` reach the desktop directly with the
 * phone session token. Same paths as `RemoteOrqestriaClient` in `@orqestria/remote-protocol`.
 */
import type { RemoteProjectSummary } from '@orqestria/remote-protocol';
import type { RemoteAppEntry, RemoteBrowserSession, RemoteClientLike } from './host.ts';

export interface DirectClientOptions {
  /** The current phone session token; read on every call, so a new login needs no new client. */
  token: () => string | null;
  /** Called on a 401 (expired, revoked or signed-out session). */
  onUnauthorized: () => void;
  locale?: string;
  fetchImpl?: typeof fetch;
}

export class DirectClientError extends Error {
  constructor(readonly code: string, message: string, readonly status = 0) {
    super(message);
  }
}

const UNREACHABLE = new Set([502, 503, 504]);

export class DirectOrqestriaClient implements RemoteClientLike {
  /** Same-origin TLS to the desktop itself: there is no relay key to show. */
  readonly fingerprint = '';
  private readonly options: DirectClientOptions;
  private readonly streams = new Set<AbortController>();

  constructor(options: DirectClientOptions) {
    this.options = options;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const token = this.options.token();
    return {
      ...(token ? { authorization: `Bearer ${token}` } : {}), // i18n-ignore: machine text or product name
      ...(this.options.locale ? { 'accept-language': this.options.locale } : {}),
      ...extra,
    };
  }

  private fetch(path: string, init: RequestInit): Promise<Response> {
    return (this.options.fetchImpl ?? ((...args) => fetch(...args)))(path, init);
  }

  /** Turns a failed response into an error; a 401 also tells the owner of the token. */
  private async fail(res: Response): Promise<never> {
    if (res.status === 401) {
      this.options.onUnauthorized();
      throw new DirectClientError('unauthorized', 'Unauthorized', 401); // i18n-ignore: internal code
    }
    if (UNREACHABLE.has(res.status)) throw new DirectClientError('unreachable', 'Computer unreachable', res.status); // i18n-ignore: internal code
    let code = `http_${res.status}`; // i18n-ignore: protocol code
    let message = `Request failed (${res.status})`; // i18n-ignore: fallback protocol text
    try {
      const body = (await res.json()) as { error?: string | { code?: string; message?: string } };
      if (typeof body.error === 'string') message = body.error;
      else if (body.error) {
        code = body.error.code ?? code;
        message = body.error.message ?? message;
      }
    } catch {
      // keep the generic text
    }
    throw new DirectClientError(code, message, res.status);
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetch(path, {
        method,
        headers: this.headers({ accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new DirectClientError('unreachable', 'Computer unreachable'); // i18n-ignore: internal code
    }
    if (!res.ok) return this.fail(res);
    const text = await res.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  projects = () => this.request<RemoteProjectSummary[]>('GET', '/api/projects');
  board = (projectId: string) => this.request<Record<string, unknown>>('GET', `/api/projects/${encodeURIComponent(projectId)}/board`);
  conversations = (projectId: string) =>
    this.request<Array<Record<string, unknown>>>('GET', `/api/projects/${encodeURIComponent(projectId)}/chat`);
  conversation = (conversationId: string) => this.request<Record<string, unknown>>('GET', `/api/chat/${encodeURIComponent(conversationId)}`);
  sendChatMessage = (
    projectId: string,
    input: { conversationId?: string; agentId?: string | null; autonomy?: string; message: string },
  ) => this.request<Record<string, unknown>>('POST', `/api/projects/${encodeURIComponent(projectId)}/chat`, input);
  answerChatTask = (taskId: string, answer: 'yes' | 'no' | 'merge_only') =>
    this.request<Record<string, unknown>>('POST', `/api/chat-tasks/${encodeURIComponent(taskId)}/answer`, { answer });
  unblockChatTask = (taskId: string, choice: number | 'retry' | 'stop' | 'more_runs' | { instruction: string }) =>
    this.request<Record<string, unknown>>('POST', `/api/chat-tasks/${encodeURIComponent(taskId)}/unblock`, { choice });
  approvals = (projectId: string, state: 'pending' | 'approved' | 'changes_requested' | 'cancelled' = 'pending') =>
    this.request<Array<Record<string, unknown>>>('GET', `/api/projects/${encodeURIComponent(projectId)}/approvals?state=${state}`);
  decideApproval = (approvalId: string, decision: 'approve' | 'request_changes', comment?: string) =>
    this.request<Record<string, unknown>>('POST', `/api/approvals/${encodeURIComponent(approvalId)}/decision`, {
      decision,
      ...(comment ? { comment } : {}),
    });
  gitChanges = (projectId: string) =>
    this.request<Array<Record<string, unknown>> | Record<string, unknown>>('GET', `/api/projects/${encodeURIComponent(projectId)}/git/changes`);
  gitChangesDiff = (projectId: string, scope: string, filePath: string) =>
    this.request<Record<string, unknown>>(
      'GET',
      `/api/projects/${encodeURIComponent(projectId)}/git/changes/diff?scope=${encodeURIComponent(scope)}&path=${encodeURIComponent(filePath)}`,
    );

  /** The running dev environments of the desktop (`GET /remote/apps`). */
  async apps(): Promise<RemoteAppEntry[]> {
    const out = await this.request<{ apps?: RemoteAppEntry[] }>('GET', '/remote/apps');
    return Array.isArray(out?.apps) ? out.apps : [];
  }

  /** A one-time URL on the app's own subdomain (`POST /remote/apps/open`). */
  async openApp(id: string): Promise<string> {
    const out = await this.request<{ url?: string }>('POST', '/remote/apps/open', { id });
    if (typeof out?.url !== 'string' || !out.url) throw new DirectClientError('bad_response', 'No URL'); // i18n-ignore: internal code
    return out.url;
  }

  browserSessions = () => this.request<RemoteBrowserSession[]>('GET', '/api/browser/sessions');
  browserPreview = (id: string) => this.request<{ image?: string; loading?: boolean; starting?: boolean }>('GET', `/api/browser/sessions/${encodeURIComponent(id)}/preview`);

  subscribeProjectEvents(
    projectId: string,
    after: number,
    onEvent: (id: number, event: Record<string, unknown>) => void,
    onClosed?: () => void,
  ): () => void {
    const abort = new AbortController();
    this.streams.add(abort);
    const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    void (async () => {
      try {
        const res = await this.fetch(`/api/events/stream${query}`, {
          headers: this.headers({ accept: 'text/event-stream', 'last-event-id': String(after) }),
          signal: abort.signal,
        });
        if (!res.ok || !res.body) {
          if (res.status === 401) this.options.onUnauthorized();
          throw new Error('stream'); // i18n-ignore: internal sentinel
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop() ?? '';
          for (const block of blocks) deliver(block, onEvent);
        }
      } catch {
        // closed below
      }
      this.streams.delete(abort);
      if (!abort.signal.aborted) onClosed?.();
    })();
    return () => {
      abort.abort();
      this.streams.delete(abort);
    };
  }

  /** Stops the event streams; the client stays usable (the app's "reconnect" boots again). */
  close(): void {
    for (const abort of this.streams) abort.abort();
    this.streams.clear();
  }
}

function deliver(block: string, onEvent: (id: number, event: Record<string, unknown>) => void): void {
  let id = 0;
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('id:')) id = Number(line.slice(3).trim());
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  if (!data.length) return;
  try {
    onEvent(id, JSON.parse(data.join('\n')) as Record<string, unknown>);
  } catch {
    // Ignore malformed payloads, as the relay client does
  }
}
