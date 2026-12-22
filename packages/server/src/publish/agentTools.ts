/** Model-facing tool descriptions; all execution authority remains in the broker and engine. */
import { toolInputSchema } from '../mcpSchema.ts';
import { z } from 'zod';
import { mcpConnectionInputSchema } from './mcpSetupRequests.ts';
import { publishSetupInputSchema } from './setupRequests.ts';

export const PUBLISH_MCP_NAME = 'orqestria_publish';
export const PUBLISH_MCP_PATH = '/api/mcp/publish';
export const PUBLISH_RUN_TOKEN_ENV = 'ORQESTRIA_PUBLISH_RUN_TOKEN';
export const PUBLISH_URL_ENV = 'ORQESTRIA_PUBLISH_URL';
const id = z.string().min(1).max(200);
export const publishToolSchemas = {
  list_publish_tools: z.object({}).strict(),
  get_publish_setup: z.object({ targetId: id }).strict(),
  get_application_monitoring: z.object({ targetId: id }).strict(),
  prepare_application_monitoring: z.object({ targetId: id }).strict(),
  get_publish_request: z.object({ requestId: id }).strict(),
  get_mcp_connection_request: z.object({ requestId: id }).strict(),
  propose_publish_setup: publishSetupInputSchema,
  propose_mcp_connection: mcpConnectionInputSchema,
  plan_publish_operation: z.object({ targetId: id, operation: z.enum(['publish', 'rollback']) }).strict(),
  start_publish_plan: z.object({ planId: id, planHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  read_publish_run: z.object({ runId: id }).strict(),
};

export function publishInitializeResult(asked: unknown) {
  const versions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
  return { protocolVersion: versions.includes(String(asked)) ? asked : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: PUBLISH_MCP_NAME, version: '1.0.0' } };
}

export function publishAgentTools(externalOperations = false) {
  const tool = (name: keyof typeof publishToolSchemas, description: string, readOnly: boolean, destructive = false) => ({ name, description,
    inputSchema: toolInputSchema(publishToolSchemas[name]), annotations: { readOnlyHint: readOnly, destructiveHint: destructive } });
  const tools = [
    tool('list_publish_tools', 'List supported hosting providers, configured targets and current owner permissions in this project, including before its first target exists. Never returns credentials. Permission summaries are not authority; the final plan checks every required operation and current cost.', true),
    tool('get_publish_setup', 'Read a target’s public configuration, required owner steps and setup URL. Public SSH keys may be returned; passwords, private keys, tokens, credential references and login state never are.', true),
    tool('get_application_monitoring', 'Read the real application monitoring protocol and copyable module for this target. Source presence is not a live measurement. Persistent Node on SSH or DigitalOcean can use this module; static, SFTP, serverless or other stacks require an honest unsupported or native-adapter result. Never returns tokens or secret references.', true),
    tool('get_publish_request', 'Follow the status and owner review or setup link of a public setup request created by this agent in this conversation or work item. Does not approve or apply the request.', true),
    tool('get_mcp_connection_request', 'Read this agent’s MCP connection proposal in this conversation or work item, for this runtime provider. Pending means a proposal exists, not that a connection was installed or tool access granted. Follow its owner review URL.', true),
    tool('read_publish_run', 'Read sanitized status for a plan this agent created in this conversation or work item. Never reveals another agent’s plans, credentials, command inputs or raw checkpoints. Read before retrying an uncertain operation.', true),
  ];
  if (externalOperations) tools.push(
    tool('prepare_application_monitoring', 'Prepare target-bound monitoring authentication locally after the actual Node module and its handler wiring are committed. Returns source_required with the real template when integration is missing: use normal source work before planning, never patch a frozen artifact. Reuses existing publish permission; no deployment or healthy claim and no token output. Optional monitoring absence does not prohibit publishing.', false),
    tool('propose_publish_setup', 'Propose exact public hosting settings for owner review. The request does not apply settings or grant permissions. Give its review URL to the owner. Never pass passwords, private keys, API tokens, host-key trust, approval or permission changes.', false),
    tool('propose_mcp_connection', 'Propose a named public HTTPS MCP endpoint for this runtime provider. Records a proposal only; the owner uses the existing installer and separately chooses tool access. Return its review URL. Never include credentials, URL fragments, executable commands, local endpoints, tool grants or a provider override. Query parameters are forbidden except at https://mcp.supabase.com/mcp: require the owner-selected 20-character project_ref, read_only=true and features limited to database,debugging,docs. Never guess the project or enable writes. This Supabase connection is for diagnostics; it does not publish the application, run migrations or deploy Edge Functions.', false),
    tool('plan_publish_operation', 'Prepare a publish or code rollback plan for this project’s target. Uses the approved project source and existing owner policy. Return approvalUrl when review is needed; cannot approve itself or change policy.', false),
    tool('start_publish_plan', 'Start an exact plan created by this live agent turn only when current owner policy allows automatic execution. Otherwise return its approval URL. A later turn of the same agent/conversation or work item can follow the exact plan hash but cannot initiate an earlier plan. Never repeat an uncertain operation.', false, true),
  );
  return tools;
}
