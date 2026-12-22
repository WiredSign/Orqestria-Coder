import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import type { JsonRpcRequest, JsonRpcResponse } from '../internalMcp.ts';
import { initializeResult } from '../images/tools.ts';
import type { MediaAccess } from './access.ts';
import { MEDIA_NAME } from './tools.ts';

/** One run-owned tool. Page previews are MCP image blocks, never base64 buried in text. */
export async function handleMediaMcp(service: MediaAccess, token: string, body: unknown): Promise<JsonRpcResponse | null> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }; // i18n-ignore: JSON-RPC protocol
  const req = body as JsonRpcRequest;
  const id = typeof req.id === 'string' || typeof req.id === 'number' ? req.id : null;
  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } }; // i18n-ignore: JSON-RPC protocol
  if (req.id === undefined && req.method.startsWith('notifications/')) return null;
  const params = req.params && typeof req.params === 'object' ? req.params : {};
  switch (req.method) {
    case 'initialize': return { jsonrpc: '2.0', id, result: { ...initializeResult(params.protocolVersion), serverInfo: { name: MEDIA_NAME, version: '1.0.0' } } };
    case 'ping': return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list': return { jsonrpc: '2.0', id, result: { tools: service.tools(token) } };
    case 'tools/call': {
      try {
        if (String(params.name).startsWith('flow_')) return { jsonrpc: '2.0', id, result: await service.callFlow(token, String(params.name), params.arguments) };
        const data = await service.call(token, String(params.name ?? ''), params.arguments);
        const content = [{ type: 'text', text: JSON.stringify(data) }];
        return { jsonrpc: '2.0', id, result: { content, structuredContent: data } };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: error instanceof DomainError ? error.message : m.srv_core_internal_error() }] } };
      }
    }
    default: return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }; // i18n-ignore: JSON-RPC protocol
  }
}
