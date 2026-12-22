/**
 * Multiplexed RPC + SSE event streaming over an established E2EE session.
 *
 * Large RPC bodies (screenshots, diffs, attachments) are split into 48 KiB plaintext chunks before
 * sealing, so every encrypted WebSocket frame stays small and bounded.
 */
import { fromBase64Url, toBase64Url, utf8Decode, utf8Encode } from './base64url.ts';
import { ClientE2eeSession, DeviceE2eeSession, RemoteProtocolError } from './crypto.ts';

const CHUNK_BYTES = 48 * 1024;
const MAX_RPC_BODY_BYTES = 10 * 1024 * 1024;

export interface MuxRpcRequest {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: Uint8Array;
}

export interface MuxRpcResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface MuxSseSink {
  send(chunk: string): void;
  close(): void;
}

type WireFrame =
  | { t: 'rpc_req'; id: number; method: string; path: string; headers?: Record<string, string>; body?: string }
  | { t: 'rpc_head'; id: number; status: number; headers: Record<string, string>; total: number }
  | { t: 'rpc_chunk'; id: number; d: string }
  | { t: 'rpc_end'; id: number }
  | { t: 'rpc_err'; id: number; message: string }
  | { t: 'sse_open'; id: number; path: string; after: number; locale?: string }
  | { t: 'sse_chunk'; id: number; text: string }
  | { t: 'sse_close'; id: number }
  | { t: 'sse_abort'; id: number };

export interface ClientMux {
  rpc(req: MuxRpcRequest, signal?: AbortSignal): Promise<MuxRpcResponse>;
  openStream(
    path: string,
    after: number,
    handlers: { onChunk(text: string): void; onClose(): void; onError(err: Error): void },
    locale?: string,
  ): () => void;
  receive(encryptedFrame: Uint8Array): Promise<void>;
  closeAll(reason?: string): void;
}

export interface DeviceMux {
  receive(encryptedFrame: Uint8Array): Promise<void>;
  closeAll(): void;
}

export function createClientMux(
  e2ee: ClientE2eeSession,
  sendEncrypted: (frame: Uint8Array) => void,
): ClientMux {
  let nextId = 1;
  const pendingRpc = new Map<
    number,
    {
      status: number;
      headers: Record<string, string>;
      chunks: Uint8Array[];
      received: number;
      resolve(res: MuxRpcResponse): void;
      reject(err: Error): void;
    }
  >();
  const streams = new Map<
    number,
    { onChunk(text: string): void; onClose(): void; onError(err: Error): void }
  >();

  let sendChain = Promise.resolve();
  const enqueueSend = (wire: WireFrame): Promise<void> => {
    const step = sendChain.then(async () => {
      const sealed = await e2ee.seal(utf8Encode(JSON.stringify(wire)));
      sendEncrypted(sealed);
    });
    sendChain = step.catch(() => undefined);
    return step;
  };

  let recvChain = Promise.resolve();

  return {
    rpc(req, signal) {
      if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
      if (req.body && req.body.byteLength > MAX_RPC_BODY_BYTES) {
        return Promise.reject(new RemoteProtocolError('payload_too_large', 'RPC request exceeds limit'));
      }
      const id = nextId++;
      return new Promise<MuxRpcResponse>((resolve, reject) => {
        const onAbort = () => {
          pendingRpc.delete(id);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        pendingRpc.set(id, {
          status: 0,
          headers: {},
          chunks: [],
          received: 0,
          resolve: (res) => {
            signal?.removeEventListener('abort', onAbort);
            resolve(res);
          },
          reject: (err) => {
            signal?.removeEventListener('abort', onAbort);
            reject(err);
          },
        });
        void enqueueSend({
          t: 'rpc_req',
          id,
          method: req.method,
          path: req.path,
          ...(req.headers ? { headers: req.headers } : {}),
          ...(req.body ? { body: toBase64Url(req.body) } : {}),
        }).catch((err: unknown) => {
          pendingRpc.delete(id);
          signal?.removeEventListener('abort', onAbort);
          reject(err instanceof Error ? err : new Error(String(err)));
        });
      });
    },

    openStream(path, after, handlers, locale) {
      const id = nextId++;
      streams.set(id, handlers);
      void enqueueSend({ t: 'sse_open', id, path, after, ...(locale ? { locale } : {}) }).catch((err: unknown) => {
        streams.delete(id);
        handlers.onError(err instanceof Error ? err : new Error(String(err)));
      });
      return () => {
        if (streams.delete(id)) {
          void enqueueSend({ t: 'sse_abort', id }).catch(() => undefined);
        }
      };
    },

    receive(encryptedFrame) {
      const step = recvChain.then(async () => {
        const plain = await e2ee.open(encryptedFrame);
        const msg = JSON.parse(utf8Decode(plain)) as WireFrame;
        if (msg.t === 'rpc_head') {
          const entry = pendingRpc.get(msg.id);
          if (!entry) return;
          if (msg.total > MAX_RPC_BODY_BYTES) {
            pendingRpc.delete(msg.id);
            entry.reject(new RemoteProtocolError('payload_too_large', 'RPC response exceeds limit'));
            return;
          }
          entry.status = msg.status;
          entry.headers = msg.headers;
        } else if (msg.t === 'rpc_chunk') {
          const entry = pendingRpc.get(msg.id);
          if (!entry) return;
          const bytes = fromBase64Url(msg.d);
          entry.received += bytes.byteLength;
          if (entry.received > MAX_RPC_BODY_BYTES) {
            pendingRpc.delete(msg.id);
            entry.reject(new RemoteProtocolError('payload_too_large', 'RPC response exceeds limit'));
            return;
          }
          entry.chunks.push(bytes);
        } else if (msg.t === 'rpc_end') {
          const entry = pendingRpc.get(msg.id);
          if (!entry) return;
          pendingRpc.delete(msg.id);
          const body = new Uint8Array(entry.received);
          let offset = 0;
          for (const c of entry.chunks) {
            body.set(c, offset);
            offset += c.byteLength;
          }
          entry.resolve({ status: entry.status, headers: entry.headers, body });
        } else if (msg.t === 'rpc_err') {
          const entry = pendingRpc.get(msg.id);
          if (!entry) return;
          pendingRpc.delete(msg.id);
          entry.reject(new RemoteProtocolError('rpc_failed', msg.message));
        } else if (msg.t === 'sse_chunk') {
          streams.get(msg.id)?.onChunk(msg.text);
        } else if (msg.t === 'sse_close') {
          const st = streams.get(msg.id);
          if (st) {
            streams.delete(msg.id);
            st.onClose();
          }
        }
      });
      recvChain = step.catch(() => undefined);
      return step;
    },

    closeAll(reason = 'Remote connection closed') {
      e2ee.destroy();
      for (const [, p] of pendingRpc) p.reject(new RemoteProtocolError('disconnected', reason));
      pendingRpc.clear();
      for (const [, s] of streams) s.onError(new RemoteProtocolError('disconnected', reason));
      streams.clear();
    },
  };
}

export function createDeviceMux(
  e2ee: DeviceE2eeSession,
  sendEncrypted: (frame: Uint8Array) => void,
  handlers: {
    handleRpc(req: MuxRpcRequest): Promise<MuxRpcResponse>;
    handleSse(req: { path: string; after: number; locale?: string }, sink: MuxSseSink): () => void;
  },
): DeviceMux {
  const activeStreams = new Map<number, () => void>();
  let sendChain = Promise.resolve();
  const enqueueSend = (wire: WireFrame): Promise<void> => {
    const step = sendChain.then(async () => {
      const sealed = await e2ee.seal(utf8Encode(JSON.stringify(wire)));
      sendEncrypted(sealed);
    });
    sendChain = step.catch(() => undefined);
    return step;
  };

  let recvChain = Promise.resolve();

  return {
    receive(encryptedFrame) {
      const step = recvChain.then(async () => {
        const plain = await e2ee.open(encryptedFrame);
        const msg = JSON.parse(utf8Decode(plain)) as WireFrame;
        if (msg.t === 'rpc_req') {
          void (async () => {
            try {
              const bodyBytes = msg.body ? fromBase64Url(msg.body) : undefined;
              const res = await handlers.handleRpc({
                method: msg.method,
                path: msg.path,
                ...(msg.headers ? { headers: msg.headers } : {}),
                ...(bodyBytes ? { body: bodyBytes } : {}),
              });
              await enqueueSend({
                t: 'rpc_head',
                id: msg.id,
                status: res.status,
                headers: res.headers,
                total: res.body.byteLength,
              });
              for (let offset = 0; offset < res.body.byteLength; offset += CHUNK_BYTES) {
                const slice = res.body.subarray(offset, Math.min(offset + CHUNK_BYTES, res.body.byteLength));
                await enqueueSend({ t: 'rpc_chunk', id: msg.id, d: toBase64Url(slice) });
              }
              await enqueueSend({ t: 'rpc_end', id: msg.id });
            } catch (err) {
              await enqueueSend({
                t: 'rpc_err',
                id: msg.id,
                message: err instanceof Error ? err.message : 'Internal error',
              }).catch(() => undefined);
            }
          })();
        } else if (msg.t === 'sse_open') {
          let open = true;
          const stop = handlers.handleSse(
            { path: msg.path, after: msg.after, ...(msg.locale ? { locale: msg.locale } : {}) },
            {
              send: (text) => {
                if (!open) return;
                void enqueueSend({ t: 'sse_chunk', id: msg.id, text }).catch(() => undefined);
              },
              close: () => {
                if (!open) return;
                open = false;
                activeStreams.delete(msg.id);
                void enqueueSend({ t: 'sse_close', id: msg.id }).catch(() => undefined);
              },
            },
          );
          if (open) activeStreams.set(msg.id, stop);
        } else if (msg.t === 'sse_abort') {
          const stop = activeStreams.get(msg.id);
          if (stop) {
            activeStreams.delete(msg.id);
            stop();
          }
        }
      });
      recvChain = step.catch(() => undefined);
      return step;
    },

    closeAll() {
      e2ee.destroy();
      for (const [, stop] of activeStreams) stop();
      activeStreams.clear();
    },
  };
}

export function createMuxEndpoints(o: {
  clientE2ee: ClientE2eeSession;
  deviceE2ee: DeviceE2eeSession;
  sendToDevice: (frame: Uint8Array) => void;
  sendToClient: (frame: Uint8Array) => void;
  handleRpc: (req: MuxRpcRequest) => Promise<MuxRpcResponse>;
  handleSse: (req: { path: string; after: number; locale?: string }, sink: MuxSseSink) => () => void;
}): { clientMux: ClientMux; deviceMux: DeviceMux } {
  return {
    clientMux: createClientMux(o.clientE2ee, o.sendToDevice),
    deviceMux: createDeviceMux(o.deviceE2ee, o.sendToClient, { handleRpc: o.handleRpc, handleSse: o.handleSse }),
  };
}
