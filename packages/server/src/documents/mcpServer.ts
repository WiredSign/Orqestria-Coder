import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import type { JsonRpcRequest, JsonRpcResponse } from '../internalMcp.ts';
import { initializeResult } from '../images/tools.ts';
import type { DocumentService } from './service.ts';
import { DOCUMENTS_NAME, DOCUMENT_TOOL } from './tools.ts';

/** One run-owned tool. Page previews are MCP image blocks, never base64 buried in text. */
export async function handleDocumentsMcp(service: DocumentService, token: string, body: unknown): Promise<JsonRpcResponse | null> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }; // i18n-ignore: JSON-RPC protocol
  const req = body as JsonRpcRequest;
  const id = typeof req.id === 'string' || typeof req.id === 'number' ? req.id : null;
  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } }; // i18n-ignore: JSON-RPC protocol
  if (req.id === undefined && req.method.startsWith('notifications/')) return null;
  const params = req.params && typeof req.params === 'object' ? req.params : {};
  switch (req.method) {
    case 'initialize': return { jsonrpc: '2.0', id, result: { ...initializeResult(params.protocolVersion), serverInfo: { name: DOCUMENTS_NAME, version: '1.0.0' } } };
    case 'ping': return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list': return { jsonrpc: '2.0', id, result: { tools: service.tools(token) } };
    case 'tools/call': {
      try {
        if (params.name !== DOCUMENT_TOOL) throw new DomainError('not_found', m.srv_mcp_internal_unknown_tool({ name: String(params.name ?? '') }));
        const { images, ...data } = await service.call(token, params.arguments);
        const content: object[] = [{ type: 'text', text: JSON.stringify(data) }];
        if (Array.isArray(images)) for (const page of images) {
          content.push({ type: 'text', text: `Page ${page.page}` }, { type: 'image', mimeType: page.mimeType, data: page.data }); // i18n-ignore: model input
        }
        return { jsonrpc: '2.0', id, result: { content, structuredContent: data } };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: error instanceof DomainError ? error.message : m.srv_documents_unavailable() }] } };
      }
    }
    default: return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }; // i18n-ignore: JSON-RPC protocol
  }
}
