/**
 * Input schemas of the built-in MCP tools. Claude Code leaves out every tool of a server when one of
 * them has no object root, which a discriminated union gives (a bare `oneOf`): a lead then had none
 * of orqestria_roadmap's tools (2026-11-06). The root is always `type: "object"`; a union keeps its
 * variants under it, which the CLIs accept (as the documents and scheduled-task tools do).
 */
import { z } from 'zod';

export function toolInputSchema(schema: z.ZodType, options?: Parameters<typeof z.toJSONSchema>[1]): Record<string, unknown> {
  return { type: 'object', ...z.toJSONSchema(schema, options) };
}
