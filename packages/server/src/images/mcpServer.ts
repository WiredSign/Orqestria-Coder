/**
 * The built-in `orqestria_images` MCP server: JSON-RPC 2.0 over streamable HTTP (`POST /api/mcp/images`),
 * for the agent runs that were given the tools. A run reaches it with the token minted for it, and
 * the tools act for that run only (service.ts); http.ts resolves the token before anything gets here.
 *
 * - `generate_image` makes pictures and attaches them to the run's task or reply; every run has it.
 * - `save_image` copies one into the project; only a run that may write is told of it.
 * - The tools' definitions are tools.ts's, which the Antigravity bridge lists too.
 * - A tool that refuses (its `DomainError`, in words) or fails answers as a tool error the agent can
 *   read, never as a JSON-RPC error, which a CLI shows as a broken server.
 */
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import type { JsonRpcRequest, JsonRpcResponse } from '../internalMcp.ts';
import type { GenerateInput, ImageRunContext, ImageService } from './service.ts';
import { GENERATE_IMAGE, imageToolsFor, initializeResult, SAVE_IMAGE } from './tools.ts';

export const IMAGES_MCP_PATH = '/api/mcp/images';

/** What a tool made, in both shapes an MCP client reads: as data, and as the same JSON in text. */
function toolResult(data: object) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

/** A tool's refusal or failure, as a message the agent reads. */
function toolError(error: unknown) {
  if (!(error instanceof DomainError)) console.error(error);
  return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] };
}

/** Runs one tool. The service checks every field (they come over the wire), so they pass through as they are. */
function callTool(service: ImageService, ctx: ImageRunContext, name: string, args: Record<string, unknown>): Promise<object> {
  switch (name) {
    case GENERATE_IMAGE.name:
      return service.generate(ctx, args as unknown as GenerateInput);
    case SAVE_IMAGE.name:
      // A run that only reads is not told of this tool, but a call still gets the service's reason.
      return service.save(ctx, { attachmentId: args.attachmentId as string, path: args.path as string });
    default:
      return Promise.reject(new DomainError('not_found', m.srv_mcp_internal_unknown_tool({ name })));
  }
}

/**
 * Handles one JSON-RPC message of a run. Returns null for a notification, which takes no reply. A
 * generation may take minutes: the caller waits for it, and nothing here cancels it when the caller
 * goes away.
 */
export async function handleImagesMcp(service: ImageService, ctx: ImageRunContext, body: unknown): Promise<JsonRpcResponse | null> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }; // i18n-ignore: JSON-RPC protocol text
  }
  const req = body as JsonRpcRequest;
  const id = typeof req.id === 'string' || typeof req.id === 'number' ? req.id : null;
  const method = typeof req.method === 'string' ? req.method : '';
  if (!method) return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Missing method' } }; // i18n-ignore: JSON-RPC protocol text
  if (req.id === undefined && method.startsWith('notifications/')) return null;
  const params = req.params && typeof req.params === 'object' ? req.params : {};
  switch (method) {
    case 'initialize':
      return { jsonrpc: '2.0', id, result: initializeResult(params.protocolVersion) };
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: imageToolsFor(ctx.mode) } };
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      const given = params.arguments;
      const args = given && typeof given === 'object' && !Array.isArray(given) ? given as Record<string, unknown> : {};
      try {
        return { jsonrpc: '2.0', id, result: toolResult(await callTool(service, ctx, name, args)) };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: toolError(error) };
      }
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }; // i18n-ignore: JSON-RPC protocol text
  }
}
