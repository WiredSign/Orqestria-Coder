/** Agent proposals only. Installation and tool assignment remain in the owner installer. */
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import { isSupabaseDiagnosticUrl } from '../mcpPresets.ts';
import type { PublishCore } from './service/core.ts';
import type { PublishRequestOwner } from './setupRequests.ts';

function publicEndpoint(value: string): boolean {
  if (isSupabaseDiagnosticUrl(value)) return true;
  if (/[\s\\?#]/.test(value)) return false;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    // No secrets in durable proposal events, no local control endpoints, no executable transports.
    return host !== 'mcp.supabase.com' && url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
      && !isIP(host.replace(/^\[|\]$/g, '')) && host.includes('.') && !host.endsWith('.')
      && !['localhost', 'local', 'internal', 'test', 'invalid'].some(suffix => host === suffix || host.endsWith(`.${suffix}`))
      && /^[a-z0-9.-]+$/.test(host) && (!url.port || url.port === '443')
      && !/%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(value);
  } catch { return false; }
}
export const mcpConnectionInputSchema = z.object({
  name: z.string().min(1).max(64).regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/).refine(name => !/^(?:orqestria|cortex)(?:[_-]|$)/i.test(name)),
  url: z.string().min(1).max(2048).refine(publicEndpoint),
}).strict();
export type McpConnectionInput = z.infer<typeof mcpConnectionInputSchema>;
export interface McpSetupRequestView {
  id: string;
  projectId: string;
  agentId: string;
  owner: PublishRequestOwner;
  provider: 'codex' | 'claude-code' | 'antigravity';
  spec: McpConnectionInput;
  createdAt: string;
  expiresAt: string;
  status: 'pending' | 'expired';
  reviewUrl: string;
}
type Saved = Omit<McpSetupRequestView, 'status' | 'reviewUrl'>;
const CREATED = 'publish.mcp_connection_requested';
export class McpSetupRequests {
  private readonly core: PublishCore;
  constructor(core: PublishCore) { this.core = core; }

  propose(projectId: string, agentId: string, owner: PublishRequestOwner, provider: McpSetupRequestView['provider'], input: unknown): McpSetupRequestView {
    if (this.core.projects.get(projectId).status !== 'active') throw new DomainError('forbidden', m.srv_publish_agent_forbidden());
    const parsed = mcpConnectionInputSchema.safeParse(input);
    if (!parsed.success || !agentId || !owner.id || owner.id.length > 200
      || !['conversation', 'work_item'].includes(owner.type) || !['codex', 'claude-code', 'antigravity'].includes(provider)) {
      throw new DomainError('validation_error', m.srv_publish_agent_invalid());
    }
    const spec = parsed.data;
    const dedupe = JSON.stringify([agentId, owner.type, owner.id, provider, spec.name, spec.url]);
    const previous = this.core.events.matching(projectId, CREATED, 'dedupe', dedupe).at(-1);
    if (previous) {
      const view = this.get(projectId, String(previous.payload.id));
      if (view.status === 'pending') return view;
    }
    const now = this.core.now();
    const request: Saved = {id: randomUUID(), projectId, agentId, owner: {...owner}, provider, spec,
      createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString()};
    this.core.events.append({projectId, type: CREATED, actor: `agent:${agentId}`, payload: {...request, dedupe}, idempotencyKey: `mcp-setup:${request.id}`});
    return this.get(projectId, request.id);
  }

  get(projectId: string, id: string): McpSetupRequestView {
    this.core.projects.get(projectId);
    const event = this.core.events.matching(projectId, CREATED, 'id', id).at(-1);
    if (!event) throw new DomainError('not_found', m.srv_publish_agent_request_not_found());
    const saved = event.payload as unknown as Saved;
    return {id: saved.id, projectId, agentId: saved.agentId, owner: saved.owner, provider: saved.provider,
      spec: saved.spec, createdAt: saved.createdAt, expiresAt: saved.expiresAt,
      status: Date.parse(saved.expiresAt) <= this.core.now().getTime() ? 'expired' : 'pending',
      reviewUrl: `#/publish/mcp-requests/${encodeURIComponent(saved.id)}`};
  }
}
