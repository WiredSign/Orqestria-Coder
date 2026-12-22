/**
 * Reads the runtime's SSE stream with fetch(), so the token stays in a header (EventSource cannot
 * send headers). Reconnects with backoff and resumes from the last event id it saw.
 */
import { getLocale } from '@orqestria/i18n';
import type { ServerEvent } from './api';

/** The runtime pings every 15 s; three missed pings means the connection is dead, even if it looks open. */
export const STREAM_IDLE_TIMEOUT_MS = 45_000;

export interface StreamOptions {
  url: string;
  token: string;
  after: number;
  onEvent: (event: ServerEvent) => void;
  onStatus?: (status: 'open' | 'reconnecting' | 'closed') => void;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
  idleTimeoutMs?: number;
}

/** Parses SSE text into messages; returns the unconsumed remainder. */
export function parseSse(buffer: string, emit: (message: { id?: string; event?: string; data: string }) => void): string {
  const blocks = buffer.split(/\r?\n\r?\n/);
  const rest = blocks.pop() ?? '';
  for (const block of blocks) {
    const message: { id?: string; event?: string; data: string } = { data: '' };
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'id') message.id = value;
      else if (field === 'event') message.event = value;
      else if (field === 'data') data.push(value);
    }
    if (!data.length) continue;
    message.data = data.join('\n');
    emit(message);
  }
  return rest;
}

export async function openEventStream(options: StreamOptions): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const idleTimeoutMs = options.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
  let cursor = options.after;
  let delay = 500;
  while (!options.signal.aborted) {
    // Each connection gets its own controller, so the watchdog can drop a silent one without closing the stream.
    const connection = new AbortController();
    const close = () => connection.abort();
    options.signal.addEventListener('abort', close, { once: true });
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const resetWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        connection.abort();
        // Aborting errors a real fetch body; cancelling also ends a body that ignores the signal.
        void reader?.cancel().catch(() => undefined);
      }, idleTimeoutMs);
    };
    try {
      resetWatchdog();
      const res = await fetchImpl(options.url, {
        // The page's language: the runtime writes the macOS notices in it (packages/server/src/notices.ts).
        headers: { Authorization: `Bearer ${options.token}`, 'Last-Event-ID': String(cursor), Accept: 'text/event-stream', 'Accept-Language': getLocale() }, // i18n-ignore: HTTP headers
        signal: connection.signal,
      });
      if (!res.ok || !res.body) throw new Error(`stream failed with ${res.status}`); // i18n-ignore: caught below, never shown
      options.onStatus?.('open');
      delay = 500;
      resetWatchdog();
      reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        resetWatchdog();
        buffer += decoder.decode(value, { stream: true });
        buffer = parseSse(buffer, (message) => {
          let event: ServerEvent;
          try {
            event = JSON.parse(message.data) as ServerEvent;
          } catch {
            return;
          }
          if (message.id) {
            const id = Number(message.id);
            if (id <= cursor) return;
            cursor = id;
          }
          // A handler that fails on one event must not cost the connection: the rest of the stream goes on.
          try {
            options.onEvent(event);
          } catch (error) {
            console.error('event handler failed', event.type, error); // i18n-ignore: a developer log
          }
        });
      }
    } catch (error) {
      if (options.signal.aborted) break;
      void error;
    } finally {
      clearTimeout(watchdog);
      options.signal.removeEventListener('abort', close);
      // An unread response keeps one of the browser's six connections to the runtime; six block every request.
      connection.abort();
      void reader?.cancel().catch(() => undefined);
    }
    if (options.signal.aborted) break;
    options.onStatus?.('reconnecting');
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, 10_000);
  }
  options.onStatus?.('closed');
}
