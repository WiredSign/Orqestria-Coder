/** Bounded, in-memory diagnostics for a single agent-owned Chrome tab. */
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';

export interface CdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, listener: (payload: never) => void): void;
}

interface ConsoleEntry { level: string; message: string }
interface NetworkEntry {
  id: number;
  url: string;
  method: string;
  type: string;
  status: number | null;
  state: 'pending' | 'finished' | 'failed' | 'redirected';
  durationMs: number | null;
  transferredBytes: number | null;
  error: string | null;
}
interface Snapshot<T> { capturedAt: string; captureStartedAt: string; entries: T[]; dropped: number; truncated: boolean }
interface PerformanceSnapshot {
  capturedAt: string;
  url: string;
  timeOrigin: number;
  readyState: 'loading' | 'interactive' | 'complete';
  navigation: { ttfbMs: number | null; domContentLoadedMs: number | null; loadMs: number | null } | null;
  paints: { firstPaintMs: number | null; firstContentfulPaintMs: number | null };
}
export interface BrowserDiagnostics {
  console(limit: number): Snapshot<ConsoleEntry>;
  network(limit: number): Snapshot<NetworkEntry>;
  performance(): Promise<PerformanceSnapshot>;
}

const RETAIN = 200;
const TEXT_LIMIT = 1000;
const REQUEST_TIMEOUT_MS = 4000;

function unavailable(): DomainError {
  return new DomainError('conflict', m.srv_mcp_browser_diagnostics_unavailable());
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function nonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** URLs in diagnostics never include credentials, query values or fragments. */
function diagnosticUrl(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:' ? `${url.origin}${url.pathname}` : url.protocol).slice(0, TEXT_LIMIT);
  } catch {
    return '';
  }
}

function message(value: unknown): string {
  if (typeof value !== 'string') return '';
  const safe = value.replace(/https?:\/\/[^\s"'<>]+/gi, diagnosticUrl)
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '••••••')
    .replace(/\b((?:password|passwd|token|api[_-]?key|authorization|cookie|secret)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1••••••');
  return safe.length > TEXT_LIMIT ? `${safe.slice(0, TEXT_LIMIT)}…` : safe;
}

/** Fixed expression in an isolated world; no arbitrary model/page script is accepted. */
const PERFORMANCE_EXPRESSION = `(() => {
  const nav = performance.getEntriesByType('navigation')[0];
  const completed = value => typeof value === 'number' && value > 0 ? value : null;
  const paint = name => performance.getEntriesByType('paint').find(entry => entry.name === name)?.startTime ?? null;
  return {
    url: location.href, timeOrigin: performance.timeOrigin, readyState: document.readyState,
    navigation: nav ? { ttfbMs: completed(nav.responseStart), domContentLoadedMs: completed(nav.domContentLoadedEventEnd), loadMs: completed(nav.loadEventEnd) } : null,
    paints: { firstPaintMs: paint('first-paint'), firstContentfulPaintMs: paint('first-contentful-paint') }
  };
})()`;

export class ChromeDiagnostics implements BrowserDiagnostics {
  private readonly cdp: CdpSession;
  private state: 'starting' | 'ready' | 'unavailable' | 'closed' = 'starting';
  private captureStartedAt = '';
  private readonly consoleEntries: ConsoleEntry[] = [];
  private readonly requests: { key: string; started: number | null; entry: NetworkEntry }[] = [];
  private readonly byRequest = new Map<string, typeof this.requests[number]>();
  private droppedConsole = 0;
  private droppedNetwork = 0;
  private sequence = 0;

  constructor(cdp: CdpSession) { this.cdp = cdp; }

  async start(): Promise<void> {
    this.cdp.on('Runtime.consoleAPICalled', (event: { type?: string; args?: unknown[] }) => {
      const args = Array.isArray(event.args) ? event.args.slice(0, 10) : [];
      const text = args.map((arg) => {
        const item = record(arg);
        return ['string', 'number', 'boolean'].includes(typeof item.value) ? String(item.value) : typeof item.description === 'string' ? item.description : String(item.type ?? '');
      }).join(' ');
      this.addConsole(event.type ?? 'log', text);
    });
    this.cdp.on('Runtime.exceptionThrown', (event: { exceptionDetails?: unknown }) => {
      const detail = record(event.exceptionDetails);
      this.addConsole('exception', record(detail.exception).description ?? detail.text);
    });
    this.cdp.on('Network.requestWillBeSent', (event: { requestId: string; timestamp?: number; type?: string; request?: unknown; redirectResponse?: unknown }) => {
      if (this.state !== 'ready') return;
      const old = this.byRequest.get(event.requestId);
      if (old && event.redirectResponse) {
        old.entry.status = nonNegative(record(event.redirectResponse).status);
        this.finish(event.requestId, event.timestamp, 'redirected');
      }
      const request = record(event.request);
      const entry: NetworkEntry = {
        id: ++this.sequence, url: diagnosticUrl(request.url), method: message(request.method).slice(0, 32), type: message(event.type).slice(0, 40),
        status: null, state: 'pending', durationMs: null, transferredBytes: null, error: null,
      };
      const item = { key: event.requestId, started: nonNegative(event.timestamp), entry };
      this.requests.push(item);
      this.byRequest.set(item.key, item);
      if (this.requests.length > RETAIN) {
        const removed = this.requests.shift()!;
        if (this.byRequest.get(removed.key) === removed) this.byRequest.delete(removed.key);
        this.droppedNetwork++;
      }
    });
    this.cdp.on('Network.responseReceived', (event: { requestId: string; response?: unknown }) => {
      const item = this.byRequest.get(event.requestId);
      if (this.state === 'ready' && item) item.entry.status = nonNegative(record(event.response).status);
    });
    this.cdp.on('Network.loadingFinished', (event: { requestId: string; timestamp?: number; encodedDataLength?: number }) => {
      const item = this.finish(event.requestId, event.timestamp, 'finished');
      if (item) item.transferredBytes = nonNegative(event.encodedDataLength);
    });
    this.cdp.on('Network.loadingFailed', (event: { requestId: string; timestamp?: number; errorText?: string }) => {
      const item = this.finish(event.requestId, event.timestamp, 'failed');
      if (item) item.error = message(event.errorText) || null;
    });
    try {
      // Never retain headers or bodies. Limit Chrome's own network payload buffers too.
      await this.send('Network.enable', { maxTotalBufferSize: 65536, maxResourceBufferSize: 16384, maxPostDataSize: 0 });
      if (this.state === 'closed') return;
      this.captureStartedAt = new Date().toISOString();
      this.state = 'ready';
    } catch {
      if (this.state !== 'closed') this.state = 'unavailable';
    }
  }

  private async send(method: string, params?: Record<string, unknown>): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([this.cdp.send(method, params), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(unavailable()), REQUEST_TIMEOUT_MS); })]);
    } finally {
      clearTimeout(timer);
    }
  }

  private ready(): void {
    if (this.state === 'closed') throw new DomainError('conflict', m.srv_mcp_browser_closed());
    if (this.state !== 'ready') throw unavailable();
  }

  private addConsole(level: unknown, text: unknown): void {
    if (this.state !== 'ready') return;
    this.consoleEntries.push({ level: message(level).slice(0, 40), message: message(text) });
    if (this.consoleEntries.length > RETAIN) { this.consoleEntries.shift(); this.droppedConsole++; }
  }

  private finish(key: string, timestamp: unknown, state: NetworkEntry['state']): NetworkEntry | undefined {
    const item = this.byRequest.get(key);
    if (this.state !== 'ready' || !item) return;
    item.entry.state = state;
    const end = nonNegative(timestamp);
    item.entry.durationMs = item.started !== null && end !== null && end >= item.started ? Math.round((end - item.started) * 1_000_000) / 1000 : null;
    return item.entry;
  }

  private snapshot<T>(entries: T[], dropped: number, limit: number): Snapshot<T> {
    this.ready();
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new DomainError('validation_error', m.srv_mcp_browser_bad_argument({ name: 'limit' }));
    return { capturedAt: new Date().toISOString(), captureStartedAt: this.captureStartedAt, entries: entries.slice(-limit).map((entry) => ({ ...entry })), dropped, truncated: dropped > 0 || entries.length > limit };
  }

  console(limit: number): Snapshot<ConsoleEntry> { return this.snapshot(this.consoleEntries, this.droppedConsole, limit); }
  network(limit: number): Snapshot<NetworkEntry> { return this.snapshot(this.requests.map((item) => item.entry), this.droppedNetwork, limit); }

  async performance(): Promise<PerformanceSnapshot> {
    this.ready();
    try {
      const tree = record(record(await this.send('Page.getFrameTree')).frameTree);
      const frameId = record(tree.frame).id;
      if (typeof frameId !== 'string') throw unavailable();
      const world = record(await this.send('Page.createIsolatedWorld', { frameId, worldName: 'orqestria-diagnostics' }));
      if (typeof world.executionContextId !== 'number') throw unavailable();
      const reply = record(await this.send('Runtime.evaluate', { contextId: world.executionContextId, expression: PERFORMANCE_EXPRESSION, returnByValue: true, timeout: REQUEST_TIMEOUT_MS }));
      const value = record(record(reply.result).value);
      const timeOrigin = nonNegative(value.timeOrigin);
      if (reply.exceptionDetails || timeOrigin === null || !['loading', 'interactive', 'complete'].includes(String(value.readyState))) throw unavailable();
      this.ready();
      const nav = record(value.navigation);
      const paints = record(value.paints);
      return {
        capturedAt: new Date().toISOString(), url: diagnosticUrl(value.url), timeOrigin, readyState: value.readyState as PerformanceSnapshot['readyState'],
        navigation: value.navigation == null ? null : { ttfbMs: nonNegative(nav.ttfbMs), domContentLoadedMs: nonNegative(nav.domContentLoadedMs), loadMs: nonNegative(nav.loadMs) },
        paints: { firstPaintMs: nonNegative(paints.firstPaintMs), firstContentfulPaintMs: nonNegative(paints.firstContentfulPaintMs) },
      };
    } catch {
      this.ready();
      throw unavailable();
    }
  }

  close(): void {
    this.state = 'closed';
    this.consoleEntries.length = 0;
    this.requests.length = 0;
    this.byRequest.clear();
  }
}
