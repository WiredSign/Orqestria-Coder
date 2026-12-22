/**
 * What Publish does to the MCP servers of the provider it connects to (design D2, D28): agents may use
 * the Vercel MCP server's read tools while they analyse a project, but never its deploy, purchase, DNS
 * or delete tools, which would publish outside a plan the person approved. Orqestria cannot tell which
 * tool does what, so it uses the existing per-server tool policy (McpToolPolicies): a server that allows
 * all of its tools is switched to `read_only`, the tools the server itself marks read-only.
 *
 * - **Only `all` is changed.** A server the person already set to `choose` or `read_only` keeps their choice.
 * - **A server that cannot be limited is named, not hidden.** The policy needs a listing of the server's tools
 *   with a read-only one among them (the Integrations page's Load Tools); without it nothing is written.
 * - It reads the stored server lists, as an assignment does: a server no list shows cannot be assigned to an agent.
 * - Every project and every CLI: the connection belongs to one Vercel account, whichever project's agent runs.
 */
import { DomainError } from '../../errors.ts';
import type { McpToolPolicies } from '../../mcpTools.ts';
import type { PlanNotice } from '../types.ts';
import type { McpService } from '../../mcp.ts';

/** The host of Vercel's MCP server. */
export const VERCEL_MCP_HOST = 'mcp.vercel.com';

/** What Publish needs of the MCP side: the stored servers by host, and their tool policies. */
export interface PublishMcp {
  servers: McpService['serversAtHost'];
  policies: Pick<McpToolPolicies, 'get' | 'save'>;
}

/**
 * Limits the Vercel MCP servers that allow all their tools to the read-only ones, as `actor`. Returns the
 * notices for the wizard: `mcp_set_read_only` with the names it limited, and `mcp_not_restricted` with the
 * names it could not (`params.servers` is the sorted names, joined by ", "). A server the person already
 * limited is in neither. Anything unexpected (not a refusal of the policy) is thrown.
 */
export function limitVercelMcp(mcp: PublishMcp, actor: string): PlanNotice[] {
  const limited = new Set<string>();
  const unlimited = new Set<string>();
  for (const server of mcp.servers(VERCEL_MCP_HOST)) {
    const current = mcp.policies.get(server.provider, server.name, server.policyProjectId);
    if (current !== null && current.mode !== 'all') continue;
    try {
      mcp.policies.save(server.provider, server.name, server.policyProjectId, { mode: 'read_only' }, actor);
      limited.add(server.name);
    } catch (error) {
      // The policy refuses what it cannot do (no listing, no read-only tool, a grant it cannot write).
      if (!(error instanceof DomainError)) throw error;
      unlimited.add(server.name);
    }
  }
  const names = (set: Set<string>): string => [...set].sort().join(', ');
  return [
    ...(limited.size > 0 ? [{ code: 'mcp_set_read_only', params: { servers: names(limited) } }] : []),
    ...(unlimited.size > 0 ? [{ code: 'mcp_not_restricted', params: { servers: names(unlimited) } }] : []),
  ];
}
