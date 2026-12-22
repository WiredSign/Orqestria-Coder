/**
 * Internal Orqestria MCP server (JSON-RPC 2.0 over HTTP `POST /api/mcp` or stdio `orqestria mcp`).
 *
 * Exposes workflow and work-item tools so agents running tasks or working inside the workspace can
 * inspect active workflows (including their "when to use" descriptions and steps), create or update
 * workflows, list board work items, and assign the appropriate workflow (`template`) to a work item.
 */
import { createInterface } from 'node:readline';
import { m } from '@orqestria/i18n';
import { resolveWorkflowProposalRefs } from './chat.ts';
import { DomainError } from './errors.ts';
import { callScheduledTaskTool, scheduledTaskMcpTool } from './scheduledTaskMcp.ts';
import type { Runtime } from './runtime.ts';
import { WORK_ITEM_TYPES, type WorkItemType } from './workItems.ts';
import { KNOWLEDGE_SOURCES, MODES, PLACEABLE_TYPES, type KnowledgeSource, type Mode, type ModelLevel, type StepSettings, type WorkflowInput } from './workflow/steps.ts';
import type { PhaseId } from './workflow/templates.ts';

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const INTERNAL_MCP_TOOLS = [
  scheduledTaskMcpTool,
  {
    name: 'get_board_settings',
    description: 'Read project board settings. With reviewColumn=false, completed Board work is automatically merged into the project default branch after checks. With deployColumn=false, merged work automatically follows an existing production publishing workflow and its checks. Conflicts and failed checks block completion.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'], additionalProperties: false },
  },
  {
    name: 'update_board_settings',
    description: 'Set project Review and Deploy columns. Read settings first. Disabling Review authorizes automatic merge of completed Board work into the default branch; disabling Deploy authorizes automatic production publication through an existing publishing workflow. Use only for the user-requested settings; checks and deployment rules still apply.',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, reviewColumn: { type: 'boolean' }, deployColumn: { type: 'boolean' } }, required: ['projectId'], additionalProperties: false },
  },
  {
    name: 'list_workflows',
    description: 'Lists all active Orqestria workflows with their key, name, when-to-use description, default work item types, budget, and step sequence.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'get_workflow',
    description: 'Gets a single workflow by its key (e.g. "small", "task", "bug", "spike", "epic", or a custom workflow key).',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Workflow key.' },
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'save_workflow',
    description: 'Creates a new custom workflow (when key is omitted) or updates an existing workflow (when key is provided). Step types must be unique and include at least one non-knowledge step.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Optional existing workflow key to update. Omit to create a new custom workflow.' },
        name: { type: 'string', description: 'Workflow display name.' },
        description: { type: 'string', description: 'Short guidance on when agents and people should choose this workflow.' },
        defaultFor: {
          type: 'array',
          items: { type: 'string', enum: [...WORK_ITEM_TYPES] },
          description: 'Work item types that use this workflow by default.',
        },
        budget: { type: ['integer', 'null'], minimum: 10, maximum: 200, description: 'Max agent runs per workflow run (10-200).' },
        steps: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: [...PLACEABLE_TYPES] },
              lead: { type: 'string', description: 'Lead agent ID or name.' },
              level: { type: 'string', enum: ['default', 'light', 'balanced', 'strong'] },
              reviewerCount: { type: 'integer', minimum: 0, maximum: 3 },
              reviewerIds: { type: 'array', items: { type: 'string' } },
              reviewerModes: { type: 'array', maxItems: 3, items: { type: 'string', enum: [...MODES] }, description: 'One mode per reviewer seat, in seat order; a missing entry is verify.' },
              revisionRounds: { type: 'integer', minimum: 1, maximum: 10 },
              skillIds: { type: 'array', items: { type: 'string' } },
              instructions: { type: 'string' },
              goal: { type: 'string' },
              deliverable: { type: 'string' },
              rubric: { type: 'array', items: { type: 'string' } },
              reads: { type: 'array', items: { type: 'string' } },
              tdd: { type: 'boolean' },
              gate: { type: 'boolean' },
            },
            required: ['type'],
          },
        },
      },
      required: ['name', 'steps'],
      additionalProperties: false,
    },
  },
  {
    name: 'set_work_item_workflow',
    description: 'Sets which workflow (template) a backlog or ready work item will run when started.',
    inputSchema: {
      type: 'object',
      properties: {
        workItemId: { type: 'string', description: 'ID of the work item.' },
        workflow: { type: 'string', description: 'Active workflow key (e.g. "small", "task", "bug", "spike", "epic", or custom key).' },
      },
      required: ['workItemId', 'workflow'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_work_items',
    description: 'Lists work items (tasks, bugs, spikes, epics) and their assigned workflow keys.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Optional project ID filter.' },
        state: { type: 'string', description: 'Optional state filter (e.g. "backlog", "ready", "running", "validating", "done").' },
      },
      additionalProperties: false,
    },
  },
] as const;

function toolResult(data: unknown, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: typeof data === 'object' && data !== null ? data : { value: data },
    ...(isError ? { isError: true } : {}),
  };
}

function callTool(runtime: Runtime, name: string, args: Record<string, unknown>, actor: string) {
  switch (name) {
    case 'manage_scheduled_tasks': {
      if (!['options', 'list', 'get', 'history'].includes(String(args.action))) runtime.power.assertEnabled();
      return toolResult(callScheduledTaskTool(runtime.scheduledTasks, args, actor));
    }
    case 'get_board_settings':
    case 'update_board_settings': {
      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      runtime.projects.get(projectId);
      const { projectId: _projectId, ...patch } = args;
      for (const key of Object.keys(patch)) {
        if (name === 'get_board_settings' || !['reviewColumn', 'deployColumn'].includes(key)) {
          throw new DomainError('validation_error', m.srv_work_unknown_setting({ key }));
        }
      }
      return toolResult(name === 'get_board_settings' ? runtime.boardSettings.get(projectId) : runtime.boardSettings.save(projectId, patch, actor));
    }

    case 'list_workflows': {
      const workflows = runtime.workflows.list().map((w) => ({
        key: w.key,
        name: w.name,
        builtIn: w.builtIn,
        description: w.description,
        defaultFor: w.defaultFor,
        budget: w.budget,
        steps: w.steps.map((s) => s.type),
      }));
      return toolResult({ workflows });
    }
    case 'get_workflow': {
      const key = typeof args.key === 'string' ? args.key.trim() : '';
      if (!key) throw new DomainError('validation_error', m.srv_mcp_internal_workflow_key_required());
      const workflow = runtime.workflows.get(key);
      return toolResult({ workflow });
    }
    case 'save_workflow': {
      const key = typeof args.key === 'string' && args.key.trim() ? args.key.trim() : null;
      const wfName = typeof args.name === 'string' ? args.name.trim() : '';
      const rawSteps = Array.isArray(args.steps) ? args.steps : [];
      const steps: StepSettings[] = rawSteps
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object' && typeof (s as { type?: unknown }).type === 'string'))
        .map((s) => {
          const reviewerCount = typeof s.reviewerCount === 'number' ? s.reviewerCount : (typeof s.reviewers === 'number' ? s.reviewers : undefined);
          const revisionRounds = typeof s.revisionRounds === 'number' ? s.revisionRounds : (typeof s.rounds === 'number' ? s.rounds : undefined);
          return {
            type: String(s.type).trim() as PhaseId,
            ...(typeof s.lead === 'string' && s.lead.trim() ? { lead: s.lead.trim() } : {}),
            ...(s.level === 'default' || s.level === 'light' || s.level === 'balanced' || s.level === 'strong' ? { level: s.level as ModelLevel } : {}),
            ...(reviewerCount !== undefined ? { reviewerCount } : {}),
            ...(Array.isArray(s.reviewerIds) ? { reviewerIds: s.reviewerIds.filter((x): x is string => typeof x === 'string') } : {}),
            ...(Array.isArray(s.reviewerModes) ? { reviewerModes: s.reviewerModes.filter((x): x is Mode => (MODES as readonly string[]).includes(String(x))).slice(0, 3) } : {}),
            ...(revisionRounds !== undefined ? { revisionRounds } : {}),
            ...(Array.isArray(s.skillIds) ? { skillIds: s.skillIds.filter((x): x is string => typeof x === 'string') } : {}),
            ...(typeof s.instructions === 'string' ? { instructions: s.instructions } : {}),
            ...(typeof s.goal === 'string' ? { goal: s.goal } : {}),
            ...(typeof s.deliverable === 'string' ? { deliverable: s.deliverable } : {}),
            ...(Array.isArray(s.rubric) ? { rubric: s.rubric.filter((x): x is string => typeof x === 'string') } : {}),
            ...(Array.isArray(s.reads) ? { reads: s.reads.filter((x): x is KnowledgeSource => (KNOWLEDGE_SOURCES as readonly string[]).includes(String(x))) } : {}),
            ...(typeof s.tdd === 'boolean' ? { tdd: s.tdd } : {}),
            ...(typeof s.gate === 'boolean' ? { gate: s.gate } : {}),
          };
        });
      const defaultFor = Array.isArray(args.defaultFor)
        ? args.defaultFor.filter((x): x is WorkItemType => (WORK_ITEM_TYPES as readonly string[]).includes(String(x)))
        : [];
      const rawInput: WorkflowInput = {
        name: wfName,
        ...(typeof args.description === 'string' ? { description: args.description } : {}),
        defaultFor,
        ...(typeof args.budget === 'number' || args.budget === null ? { budget: args.budget } : {}),
        steps,
      };
      const resolved = resolveWorkflowProposalRefs(rawInput, runtime.agents.list(), runtime.skills.list());
      const saved = runtime.workflows.upsert(key, resolved, actor);
      return toolResult({ workflow: saved });
    }
    case 'set_work_item_workflow': {
      const workItemId = typeof args.workItemId === 'string' ? args.workItemId.trim() : '';
      const workflowKey = typeof args.workflow === 'string' ? args.workflow.trim() : '';
      if (!workItemId || !workflowKey) throw new DomainError('validation_error', m.srv_mcp_internal_assignment_required());
      const wf = runtime.workflows.requireActive(workflowKey);
      const updated = runtime.workItems.update(workItemId, { template: wf.key }, actor);
      return toolResult({
        workItem: {
          id: updated.id,
          title: updated.title,
          type: updated.type,
          state: updated.state,
          workflow: updated.template,
        },
      });
    }
    case 'list_work_items': {
      const projectId = typeof args.projectId === 'string' && args.projectId.trim() ? args.projectId.trim() : null;
      const stateFilter = typeof args.state === 'string' && args.state.trim() ? args.state.trim() : null;
      const projects = projectId ? [runtime.projects.get(projectId)] : runtime.projects.list();
      const items = projects.flatMap((p) => runtime.workItems.list(p.id))
        .filter((item) => !stateFilter || item.state === stateFilter)
        .map((item) => ({
          id: item.id,
          projectId: item.projectId,
          title: item.title,
          type: item.type,
          state: item.state,
          priority: item.priority,
          workflow: item.template,
        }));
      return toolResult({ workItems: items });
    }
    default:
      throw new DomainError('not_found', m.srv_mcp_internal_unknown_tool({ name }));
  }
}

/** Handles a single JSON-RPC 2.0 MCP message. Returns null for notifications that take no reply. */
export function handleInternalMcpRequest(runtime: Runtime, body: unknown, actor = 'mcp'): JsonRpcResponse | null {
  if (!body || typeof body !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const req = body as JsonRpcRequest;
  const id = req.id !== undefined ? req.id : null;
  const method = typeof req.method === 'string' ? req.method : '';
  if (!method) {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Missing method' } };
  }
  if (req.id === undefined && method.startsWith('notifications/')) {
    return null;
  }
  try {
    switch (method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'orqestria', version: '0.1.0' },
          },
        };
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: INTERNAL_MCP_TOOLS } };
      case 'tools/call': {
        const params = (req.params ?? {}) as { name?: unknown; arguments?: unknown };
        const toolName = typeof params.name === 'string' ? params.name : '';
        const toolArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments as Record<string, unknown> : {};
        try {
          return { jsonrpc: '2.0', id, result: callTool(runtime, toolName, toolArgs, actor) };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { jsonrpc: '2.0', id, result: toolResult({ error: message }, true) };
        }
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { jsonrpc: '2.0', id, error: { code: -32603, message } };
  }
}

/** Runs the internal MCP server over stdio (newline-delimited JSON-RPC 2.0). */
export async function runStdioInternalMcp(runtime: Runtime): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      continue;
    }
    const response = handleInternalMcpRequest(runtime, parsed, 'mcp:stdio');
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  }
}
