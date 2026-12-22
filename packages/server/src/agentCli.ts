/** Thin client of the running runtime. Never opens its database or starts a second orchestrator. */
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { m } from '@orqestria/i18n';
import { DomainError } from './errors.ts';
import type { JsonRpcResponse } from './internalMcp.ts';

interface Connection { url: string; token: string }
const flag = (args: string[], name: string) => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args[i + 1]; };
export function agentConnection(args: string[], env: NodeJS.ProcessEnv = process.env): Connection {
  const invalid = () => new DomainError('validation_error', m.srv_external_cli_config_error());
  let url: URL;
  try { url = new URL(flag(args, 'url') ?? env.ORQESTRIA_AGENT_URL ?? ''); } catch { throw invalid(); }
  if (url.username || url.password || url.search || url.hash || !['http:', 'https:'].includes(url.protocol)
    || (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw invalid();
  const file = flag(args, 'token-file');
  const token = (file ? readFileSync(file, 'utf8') : env.ORQESTRIA_AGENT_TOKEN ?? '').trim();
  if (!token || /[\r\n]/.test(token)) throw invalid();
  return { url: url.href, token };
}
const headers = (connection: Connection) => ({ Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-03-26', Accept: 'application/json, text/event-stream' });
export async function agentRpc(connection: Connection, body: unknown): Promise<JsonRpcResponse | null> {
  const response = await fetch(connection.url, { method: 'POST', headers: headers(connection), body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new DomainError('conflict', m.srv_external_cli_http_error({ status: response.status }));
  if (response.status === 202) return null;
  return await response.json() as JsonRpcResponse;
}
async function stdio(connection: Connection): Promise<number> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of input) {
    if (!line.trim()) continue;
    let body: unknown;
    try { body = JSON.parse(line); } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: m.srv_core_invalid_request_body() } }) + '\n');
      continue;
    }
    try {
      const response = await agentRpc(connection, body);
      if (response) process.stdout.write(JSON.stringify(response) + '\n');
    } catch (error) {
      const id = body && typeof body === 'object' && 'id' in body ? body.id : undefined;
      if (typeof id === 'string' || typeof id === 'number') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: error instanceof DomainError ? error.message : m.srv_external_cli_failed() } }) + '\n');
      else console.error(m.srv_external_cli_failed());
    }
  }
  return 0;
}
export async function runAgentCli(args: string[]): Promise<number> {
  const command = args[0];
  if (!command || command === '--help' || command === 'help') { console.log(m.srv_external_cli_usage()); return 0; }
  try {
    if (!['mcp', 'tools', 'call', 'watch'].includes(command)) throw new DomainError('validation_error', m.srv_external_cli_usage());
    const connection = agentConnection(args);
    if (command === 'mcp') return await stdio(connection);
    if (command === 'watch') {
      const projectId = flag(args, 'project'), after = flag(args, 'after') ?? '0';
      if (!projectId || !/^\d+$/.test(after)) throw new DomainError('validation_error', m.srv_external_cli_usage());
      const url = new URL('/api/external/events', connection.url);
      url.searchParams.set('projectId', projectId); url.searchParams.set('after', after);
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
      try {
        const response = await fetch(url, { headers: { ...headers(connection), Accept: 'text/event-stream' }, redirect: 'error', signal: controller.signal });
        if (!response.ok || !response.body) throw new DomainError('conflict', m.srv_external_cli_http_error({ status: response.status }));
        for await (const chunk of response.body) {
          if (!process.stdout.write(chunk)) await new Promise<void>(resolve => process.stdout.once('drain', resolve));
        }
      } catch (error) { if (!controller.signal.aborted) throw error; }
      finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
      return 0;
    }
    let params: object | undefined;
    if (command === 'call') {
      const name = args[1], file = flag(args, 'input');
      if (!name || name.startsWith('--') || !file) throw new DomainError('validation_error', m.srv_external_cli_usage());
      let text: string;
      if (file === '-') {
        const chunks: Buffer[] = []; for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
        text = Buffer.concat(chunks).toString('utf8');
      } else text = readFileSync(file, 'utf8');
      const argumentsValue: unknown = JSON.parse(text);
      if (!argumentsValue || typeof argumentsValue !== 'object' || Array.isArray(argumentsValue)) throw new DomainError('validation_error', m.srv_core_invalid_request_body());
      params = { name, arguments: argumentsValue };
    }
    const response = await agentRpc(connection, { jsonrpc: '2.0', id: 1, method: command === 'tools' ? 'tools/list' : 'tools/call', ...(params ? { params } : {}) });
    console.log(JSON.stringify(response, null, 2));
    return response?.error || (response?.result && typeof response.result === 'object' && 'isError' in response.result && response.result.isError) ? 1 : 0;
  } catch (error) {
    console.error(error instanceof DomainError ? error.message : m.srv_external_cli_failed());
    return 1;
  }
}
