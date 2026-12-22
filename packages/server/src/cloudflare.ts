/** The optional integration uses the native MCP installer and each CLI's OAuth credential store. */
export const CLOUDFLARE_URL = 'https://mcp.cloudflare.com/mcp';
export const CLOUDFLARE_DOCS = 'https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/';
export const CLOUDFLARE_READ_TOOLS = ['search', 'docs', 'whoami'];
export interface CloudflareView { projectId: string; enabled: boolean }
export function isCloudflareServer(server: { name: string; host?: string | null }): boolean {
  return server.host?.toLowerCase() === 'mcp.cloudflare.com' || /^orqestria-cloudflare-[a-f0-9]{12}$/.test(server.name);
}
