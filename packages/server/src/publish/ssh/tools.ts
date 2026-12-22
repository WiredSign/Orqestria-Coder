/** Shared broker/stdio MCP definitions. Descriptions are model input; no authority is stored here. */
import type { TaskMode } from '@orqestria/providers';
import { SSH_OPERATIONS, type SshOperation } from './permissions.ts';
export const SSH_NAME = 'orqestria_ssh';
export const SSH_MCP_PATH = '/api/mcp/ssh';
export const SSH_RUN_TOKEN_ENV = 'ORQESTRIA_SSH_RUN_TOKEN';
export const SSH_URL_ENV = 'ORQESTRIA_SSH_URL';
export const SSH_AGENT_READ = new Set<SshOperation>(['server.inspect', 'app.logs', 'db.read']);
export const SSH_AGENT_OPERATIONS = SSH_OPERATIONS.filter((operation) => operation !== 'domain.configure');
const READ = SSH_AGENT_READ;
const OPERATIONS = SSH_AGENT_OPERATIONS;
export function sshInitializeResult(asked: unknown) {
  const versions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
  return { protocolVersion: versions.includes(String(asked)) ? asked : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: SSH_NAME, version: '1.0.0' } };
}

/** Schemas and descriptions are model input; runtime refusals are localized. */
export function sshAgentTools(mode: TaskMode) {
  const schema = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false });
  const id = { type: 'string', minLength: 1, maxLength: 200 };
  return [
    { name: 'list_server_targets', description: 'List the own-server publishing targets available to this agent run. Never returns credentials.', // i18n-ignore: model input
      inputSchema: schema({}, []), annotations: { readOnlyHint: true, destructiveHint: false } },
    { name: 'plan_server_operation', description: 'Create a reviewable plan for a typed server operation. Returns approvalUrl when the owner must approve. Cannot change permissions, grant approval, run arbitrary SSH or SQL, or buy infrastructure. Payload is strictly validated by the operation. Publishing uses the approved project source.', // i18n-ignore: model input
      inputSchema: schema({ targetId: id, operation: { type: 'string', enum: OPERATIONS.filter((operation) => mode !== 'read_only' || READ.has(operation)) }, payload: { type: 'object' } }, ['targetId', 'operation']),
      annotations: { readOnlyHint: true, destructiveHint: false } },
    { name: 'start_server_plan', description: 'Start only a plan created by this run and currently covered by the owner’s automatic permissions. For approval-required plans, return the approvalUrl to the owner instead. The same agent in a later turn of this conversation or work item can use the exact plan hash to revisit its pending review or discover the run after the owner approves and starts it. Following an earlier plan never starts a new run.', // i18n-ignore: model input
      inputSchema: schema({ planId: id, planHash: { type: 'string', pattern: '^[a-f0-9]{64}$' } }, ['planId', 'planHash']), annotations: { readOnlyHint: false, destructiveHint: true } },
    { name: 'read_server_run', description: 'Read status and sanitized step outcomes for a plan this agent run created, or its own owner-approved plan from an earlier turn of the same conversation or work item. Does not return credentials, command inputs, or another agent’s data.', // i18n-ignore: model input
      inputSchema: schema({ runId: id }, ['runId']), annotations: { readOnlyHint: true, destructiveHint: false } },
  ];
}
