/** Stdio MCP for Antigravity. Authority is an expiring per-run bearer, checked by the HTTP broker. */
// entry-point: Antigravity starts this file as a stdio MCP server (layout.ts names its path)
import { request, type ClientRequest } from 'node:http';
import { m } from '@orqestria/i18n';
import { SSH_MCP_PATH, SSH_RUN_TOKEN_ENV, SSH_URL_ENV, sshAgentTools, sshInitializeResult } from './tools.ts';

const MAX_INPUT = 128 * 1024;
const MAX_RESPONSE = 1024 * 1024;
const MAX_IN_FLIGHT = 8;
const CALL_TIMEOUT_MS = 30_000;
const names = new Set(sshAgentTools('workspace_write').map((tool) => tool.name));
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const pending = new Set<ClientRequest>();
let closed = false;
const write = (value: unknown) => { if (!closed) process.stdout.write(`${JSON.stringify(value)}\n`); };
const failure = (id: unknown, text: string) => write({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text }] } });
const parse = (text: string): unknown => { try { return JSON.parse(text); } catch { return null; } };

/** Never send a capability to another host, route, or a redirect destination. */
function destination(): URL | null {
  try {
    const url = new URL(process.env[SSH_URL_ENV] ?? '');
    const token = process.env[SSH_RUN_TOKEN_ENV] ?? '';
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && !!url.port && url.pathname === SSH_MCP_PATH &&
      !url.username && !url.password && !url.search && !url.hash && /^[A-Za-z0-9_-]{16,128}$/.test(token) ? url : null;
  } catch { return null; }
}
const url = destination();
const token = process.env[SSH_RUN_TOKEN_ENV] ?? '';

function forward(raw: string, id: string | number | null): void {
  if (!url) return failure(id, m.srv_ssh_agent_bridge_unavailable());
  if (pending.size >= MAX_IN_FLIGHT) return failure(id, m.srv_ssh_agent_bridge_busy());
  let done = false;
  let timer: ReturnType<typeof setTimeout>;
  const finish = (answer?: Record<string, unknown>) => {
    if (done) return;
    done = true; clearTimeout(timer); pending.delete(req);
    if (answer) write(answer); else failure(id, m.srv_ssh_agent_bridge_incomplete());
    req.destroy();
  };
  const req = request(url, { method: 'POST', agent: false, headers: {
    Authorization: `Bearer ${token}`, // i18n-ignore: HTTP header
    'Content-Type': 'application/json', Accept: 'application/json', 'Content-Length': Buffer.byteLength(raw),
  } }, (res) => {
    if (res.statusCode !== 200) { res.resume(); finish(); return; }
    const chunks: Buffer[] = []; let bytes = 0;
    res.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > MAX_RESPONSE) { finish(); return; } chunks.push(chunk); });
    res.on('end', () => {
      const answer = parse(Buffer.concat(chunks).toString('utf8'));
      if (!record(answer) || answer.jsonrpc !== '2.0' || answer.id !== id || (!Object.hasOwn(answer, 'result') && !Object.hasOwn(answer, 'error'))) return finish();
      // The broker emits no bearer; defensive masking also covers a malformed local endpoint.
      finish(parse(JSON.stringify(answer).replaceAll(token, '[redacted]')) as Record<string, unknown>);
    });
    res.on('aborted', () => finish()); res.on('error', () => finish());
  });
  pending.add(req); timer = setTimeout(() => finish(), CALL_TIMEOUT_MS);
  req.on('error', () => finish()); req.end(raw);
}

function line(raw: string): void {
  if (!raw.trim() || closed) return;
  const message = parse(raw);
  if (!record(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }); // i18n-ignore: JSON-RPC protocol
  if (message.id === undefined) return;
  const id = typeof message.id === 'string' || typeof message.id === 'number' ? message.id : null;
  const params = record(message.params) ? message.params : {};
  if (message.method === 'initialize') return write({ jsonrpc: '2.0', id, result: sshInitializeResult(params.protocolVersion) });
  // Stable definitions keep agy's global tool cache consistent. The broker rechecks the actual run mode.
  if (message.method === 'tools/list') return write({ jsonrpc: '2.0', id, result: { tools: sshAgentTools('workspace_write') } });
  if (message.method === 'ping') return write({ jsonrpc: '2.0', id, result: {} });
  if (message.method !== 'tools/call') return write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }); // i18n-ignore: JSON-RPC protocol
  if (typeof params.name !== 'string' || !names.has(params.name)) return failure(id, m.srv_ssh_agent_invalid());
  forward(raw, id);
}

// Bound bytes before parsing, including input that never supplies a newline.
let buffer = Buffer.alloc(0); let discarding = false;
process.stdin.on('data', (chunk: Buffer) => {
  let rest = chunk;
  while (rest.length) {
    const at = rest.indexOf(10); const part = at < 0 ? rest : rest.subarray(0, at);
    if (!discarding) {
      if (buffer.length + part.length > MAX_INPUT) { buffer = Buffer.alloc(0); discarding = true; failure(null, m.srv_ssh_agent_invalid()); }
      else buffer = Buffer.concat([buffer, part]);
    }
    if (at < 0) break;
    if (!discarding) line(buffer.toString('utf8'));
    buffer = Buffer.alloc(0); discarding = false; rest = rest.subarray(at + 1);
  }
});
const close = () => { closed = true; for (const req of pending) req.destroy(); pending.clear(); };
process.stdin.on('end', close); process.stdin.on('error', close);
process.stdout.on('error', () => { close(); process.exit(0); });
