/** Live work history for a project Hub reply or the direct scope of an admitted task run. */
import { randomBytes } from 'node:crypto';
import { m } from '@orqestria/i18n';
import type { ProviderId } from '@orqestria/providers';
import { z } from 'zod';
import type { Agent } from './agents.ts';
import type { WorkItem } from './workItems.ts';
import { readSchemas, workItemId, WorkStatusQueries, workRunSummary, type WorkQueryContext, type WorkStatusQueryDeps } from './workStatusQueries.ts';
import type { ChatTask } from './chatTasks.ts';
import { DomainError } from './errors.ts';
import type { JsonRpcResponse } from './internalMcp.ts';
import { toolInputSchema } from './mcpSchema.ts';
import { PublishAgentAuthority, type PublishAuthorityLease, type PublishRunScope } from './publish/agentAuthority.ts';
import type { RoadmapRunAccess } from './roadmap/agentMcp.ts';
import { BOARD_OPTIONS, boardOptions, type BoardSettingsService, type OptionKey } from './boardSettings.ts';

export const WORK_STATUS_MCP_NAME = 'orqestria_work';
export const WORK_STATUS_MCP_PATH = '/api/mcp/work';
export const WORK_STATUS_RUN_TOKEN_ENV = 'ORQESTRIA_WORK_RUN_TOKEN';
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const unauthorized = () => new DomainError('unauthorized', m.srv_core_unauthorized());
const itemNotFound = () => new DomainError('not_found', m.srv_work_work_item_not_found());

const schemas = {
  ...readSchemas,
  start_work_item: z.object({ workItemId }).strict(),
  pause_work_item: z.object({ workItemId }).strict(),
  resume_work_item: z.object({ workItemId, note: z.string().max(4000).optional() }).strict(),
  continue_task: z.object({ taskId: z.string().min(1).max(200) }).strict(),
  read_project_settings: z.object({}).strict(),
  set_project_setting: z.object({ key: z.enum(Object.keys(BOARD_OPTIONS) as [OptionKey, ...OptionKey[]]), value: z.boolean() }).strict(),
};
/** What each board switch is and allows, as the board's settings page says it, in the person's language. */
const SETTING_TEXT: Record<OptionKey, { label: () => string; allows: () => string }> = {
  autoPullBacklog: { label: m.system_board_pull_backlog_label, allows: m.system_board_pull_backlog_desc },
  reviewColumn: { label: m.system_board_review_column_label, allows: m.system_board_review_column_desc },
  deployColumn: { label: m.system_board_deploy_column_label, allows: m.system_board_deploy_column_desc },
  desktopApps: { label: m.system_board_desktop_apps_label, allows: m.system_board_desktop_apps_desc },
};
type ToolName = keyof typeof schemas;
// Tool descriptions are model input.
const descriptions: Record<ToolName, string> = {
  list_work_status: 'Lists visible board work newest first with its latest run summary. Filters: state, type, priority. In Hub, archived=true lists archived work. Continue with nextOffset and snapshotHash, keeping filters fixed.', // i18n-ignore: model input
  get_work_item_status: 'A bounded legacy summary of one item and its latest run. See summary, totals and truncation flags, then use read_work_item for all records and long fields.', // i18n-ignore: model input
  read_work_item: 'Read a work item by section. List sections page (up to 200 rows) with nextOffset and snapshotHash. For a deferred field send section, recordId and field, then page the text with nextOffset and contentHash. JSON fields are parsed after joining all text. runId restricts run records to that run. Conversation references point to the original review or execution. For an attachment with available extracted text, use field=text and its recordId.', // i18n-ignore: model input
  read_execution_log: 'Read the stored, redacted log or answer of one execution using field and executionId, then nextOffset and contentHash. The source is the retained runtime record. Without field, returns a log tail and an answer preview with separate truncation flags.', // i18n-ignore: model input
  list_tasks: 'Lists Hub tasks for this conversation or the project, with status and path filters. In Hub, dismissed=true lists past dismissed tasks. Work runs see only authorized linked tasks. Continue with nextOffset and snapshotHash, keeping filters fixed.', // i18n-ignore: model input
  get_task: 'Read a Hub task by section: detail, workItems, messages, history, artifacts or attachments. List sections page with nextOffset and snapshotHash. Read a deferred field using section, recordId and field, then nextOffset and contentHash. Use field=text for available attachment extraction. Work runs cannot see Hub messages or their attachments.', // i18n-ignore: model input
  start_work_item: 'Starts a work item on the board, or queues it when the project already runs as many as its board settings allow. Only when the person asked for it in their latest message.', // i18n-ignore: model input
  pause_work_item: "Pauses a work item's running work, as the board's Pause does. Only when the person asked for it in their latest message.", // i18n-ignore: model input
  resume_work_item: "Continues a paused or blocked work item, as the board's Resume does; note gives the lead what to do differently. It never restarts the allowance, and it refuses work that waits for the person's answer or an interrupted run whose outside effect nobody checked: the person resumes those on the card. Only when the person asked for it in their latest message.", // i18n-ignore: model input
  continue_task: 'Continues a stopped Hub task whose work is on the board: its paused work items resume. Only when the person asked for it in their latest message.', // i18n-ignore: model input
  read_project_settings: "Lists the project's board settings: each one's key, current value, default, name and what it allows or changes, as the board's settings page shows them. Use it to answer what a setting does or why work cannot do something, and name the setting that would allow it.", // i18n-ignore: model input
  set_project_setting: "Switches one project setting, as the person would on the board's settings page. Only when the person's latest message asks for this change: if they have not yet heard what it allows and what it puts at risk (read_project_settings), tell them first and let them confirm. Never switch one on your own judgment.", // i18n-ignore: model input
};
const READ_TOOLS: ToolName[] = ['list_work_status', 'get_work_item_status', 'read_execution_log', 'list_tasks', 'read_work_item', 'get_task', 'read_project_settings'];
const ACTION_TOOLS: ToolName[] = ['start_work_item', 'pause_work_item', 'resume_work_item', 'continue_task', 'set_project_setting'];

interface Session {
  lease: PublishAuthorityLease;
  context: WorkQueryContext;
  actions: boolean;
  configuredProvider: string | null;
  expires: number;
  release(): void;
}
export interface WorkStatusDeps extends WorkStatusQueryDeps { assertEnabled(): void; boardSettings(): BoardSettingsService }

export class WorkStatusAgentBroker {
  private readonly sessions = new Map<string, Session>();
  private readonly authority: PublishAgentAuthority;
  private readonly d: WorkStatusDeps;
  private port: number | null = null;
  constructor(deps: WorkStatusDeps) { this.d = deps; this.authority = new PublishAgentAuthority(deps.db); }
  listening(port: number): void { this.port = port; }
  availableFor(provider: ProviderId): boolean { return this.port !== null && ['codex', 'claude-code', 'antigravity'].includes(provider); }
  close(): void { for (const session of [...this.sessions.values()]) session.release(); this.port = null; }

  /**
   * The board's Resume from a person accepts the uncertain outcomes of interrupted runs and records a
   * note as the answer to an open question; neither is an agent's to give, so such work stays the person's.
   */
  private assertAgentMayResume(workItem: WorkItem): void {
    const orchestrator = this.d.orchestrator(), run = orchestrator.latestRun(workItem.id);
    if (!run) return;
    if (run.blockedDetail?.code === 'lead_question' || run.blockedDetail?.code === 'review_decision') throw new DomainError('conflict', m.srv_work_status_needs_answer());
    if (orchestrator.attempts(run.id).some(attempt => attempt.selection.recoveryRequired === true && !attempt.selection.recoveryAccepted)) {
      throw new DomainError('conflict', m.srv_work_status_uncertain());
    }
  }

  private configuredProvider(agentId: string): string | null {
    const row = this.d.db.prepare('SELECT provider FROM agents WHERE id = ? AND deleted_at IS NULL').get(agentId) as { provider: string } | undefined;
    return row?.provider ?? null;
  }

  private mayAct(context: WorkQueryContext): boolean {
    return this.authority.isPrimaryHumanReply(context, context.binding);
  }

  runAccess(agent: Agent, projectId: string, cwd: string, scope: PublishRunScope): (RoadmapRunAccess & { scopedExternalOperations: boolean }) | null {
    if (!this.availableFor(agent.provider)) return null;
    const requested = scope.publish;
    if (!requested) return null;
    const binding = requested.kind === 'task' && requested.executionId === undefined
      ? { ...requested, executionId: this.authority.currentTaskExecution(agent, projectId, requested, scope.mode) }
      : requested;
    const contextScope = { ...scope, publish: binding };
    const lease = this.authority.bind(agent, projectId, contextScope);
    if (!lease) return null;
    const context: WorkQueryContext = Object.freeze({ ...lease.context, binding: Object.freeze({ ...binding }) });
    const actions = this.mayAct(context);
    const configuredProvider = this.configuredProvider(agent.id);
    for (const session of [...this.sessions.values()]) if (session.expires <= Date.now()) session.release();
    const token = randomBytes(32).toString('base64url'), signal = binding.signal;
    const release = () => { this.sessions.delete(token); signal.removeEventListener('abort', release); lease.release(); };
    this.sessions.set(token, { lease, context, actions, configuredProvider, expires: Date.now() + 6 * 60 * 60 * 1000, release });
    signal.addEventListener('abort', release, { once: true });
    const url = `http://127.0.0.1:${this.port}${WORK_STATUS_MCP_PATH}`, acts = actions;
    const tools = acts ? [...READ_TOOLS, ...ACTION_TOOLS] : [...READ_TOOLS];
    const bindExecution = binding.kind === 'task' ? (executionId: string): RoadmapRunAccess => {
      release();
      if (!executionId || this.configuredProvider(agent.id) !== configuredProvider) throw unauthorized();
      const next = this.runAccess(agent, projectId, cwd, { ...contextScope, publish: { ...binding, executionId } });
      if (!next) throw unauthorized();
      return next;
    } : undefined;
    return {
      ...(bindExecution ? { bindExecution } : {}),
      server: { name: WORK_STATUS_MCP_NAME, builtin: true, tools, readOnlyTools: [...READ_TOOLS], instruction: `Read live work state and follow continuations through list_work_status, get_work_item_status, read_work_item, read_execution_log, list_tasks and get_task; read_project_settings says what each project setting allows. Report withheld or source-limited fields accurately.${acts ? ' Act on work only when the person asked for it in their latest message, and report the returned result.' : ' This session only reads.'}` }, // i18n-ignore: model input
      claude: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } }, // i18n-ignore: protocol header
      codex: { define: { [WORK_STATUS_MCP_NAME]: { url, bearerTokenEnvVar: WORK_STATUS_RUN_TOKEN_ENV, approveTools: tools } }, env: { [WORK_STATUS_RUN_TOKEN_ENV]: token } },
      antigravity: { servers: { [WORK_STATUS_MCP_NAME]: { definition: { serverUrl: url, headers: { Authorization: `Bearer ${token}` } }, tools } } }, // i18n-ignore: protocol header
      scopedExternalOperations: scope.mode === 'read_only' && acts,
      release,
    };
  }

  private session(token: string): Session {
    const session = this.sessions.get(token);
    if (!session || session.expires <= Date.now() || !session.lease.valid()
      || this.configuredProvider(session.context.agentId) !== session.configuredProvider) { session?.release(); throw unauthorized(); }
    return session;
  }
  contextFor(token: string) {
    try {
      const { context, actions } = this.session(token);
      return { ...context, externalOperations: actions && this.mayAct(context) };
    } catch { return null; }
  }

  private tools(session: Session) {
    const names = session.actions && this.mayAct(session.context) ? [...READ_TOOLS, ...ACTION_TOOLS] : READ_TOOLS;
    return names.map(name => ({ name, description: descriptions[name], inputSchema: toolInputSchema(schemas[name], { io: 'input' }),
      annotations: { readOnlyHint: READ_TOOLS.includes(name), destructiveHint: false, openWorldHint: false } }));
  }

  private item(projectId: string, id: string): WorkItem {
    let item: WorkItem;
    try { item = this.d.workItems().get(id); } catch { throw itemNotFound(); }
    if (item.projectId !== projectId) throw itemNotFound();
    return item;
  }

  private async call(token: string, name: string, args: unknown): Promise<object> {
    const { context, actions } = this.session(token);
    if (!Object.hasOwn(schemas, name)) throw new DomainError('not_found', m.srv_mcp_internal_unknown_tool({ name }));
    const tool = name as ToolName;
    const parsed = schemas[tool].safeParse(args ?? {});
    if (!parsed.success) throw new DomainError('validation_error', m.srv_core_invalid_json());
    const input = parsed.data as Record<string, unknown>;
    const { projectId } = context, actor = `agent:${context.agentId}`;
    if (ACTION_TOOLS.includes(tool)) {
      if (!actions || !this.mayAct(context)) throw new DomainError('forbidden', m.srv_work_status_read_only());
      this.d.assertEnabled();
    }
    const orchestrator = this.d.orchestrator(), queries = new WorkStatusQueries(this.d, context);
    switch (tool) {
      case 'list_work_status': return queries.listWork(readSchemas.list_work_status.parse(input));
      case 'get_work_item_status': return queries.legacyWork(readSchemas.get_work_item_status.parse(input));
      case 'read_work_item': return queries.readWork(readSchemas.read_work_item.parse(input));
      case 'read_execution_log': return queries.readExecution(readSchemas.read_execution_log.parse(input));
      case 'list_tasks': return queries.listTasks(readSchemas.list_tasks.parse(input));
      case 'get_task': return queries.readTask(readSchemas.get_task.parse(input));
      case 'start_work_item': {
        const item = this.item(projectId, String(input.workItemId));
        const started = await orchestrator.startOrQueue(item.id, actor);
        return 'queued' in started ? { queued: true, workItem: { id: started.workItem.id, state: started.workItem.state } } : { run: workRunSummary(started, 4000, this.d.privateRoot) };
      }
      case 'pause_work_item': {
        const item = this.item(projectId, String(input.workItemId));
        return { run: workRunSummary(orchestrator.pause(item.id, actor), 4000, this.d.privateRoot) };
      }
      case 'resume_work_item': {
        const item = this.item(projectId, String(input.workItemId));
        const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim() : undefined;
        this.assertAgentMayResume(item);
        return { run: workRunSummary(orchestrator.resume(item.id, actor, note), 4000, this.d.privateRoot) };
      }
      case 'continue_task': {
        let task: ChatTask;
        try { task = this.d.chat().tasks.get(String(input.taskId)); } catch { throw new DomainError('not_found', m.srv_work_task_not_found()); }
        if (task.projectId !== projectId) throw new DomainError('not_found', m.srv_work_task_not_found());
        for (const id of task.workItemIds) { try { this.assertAgentMayResume(this.d.workItems().get(id)); } catch (error) { if (error instanceof DomainError && error.code === 'conflict') throw error; } }
        return { task: queries.taskSummary(this.d.chat().continueTask(task.id, actor)) };
      }
      case 'read_project_settings': {
        const values = boardOptions(this.d.db, projectId);
        return { settings: (Object.keys(BOARD_OPTIONS) as OptionKey[]).map(key => ({ key, value: values[key], default: BOARD_OPTIONS[key], label: SETTING_TEXT[key].label(), allows: SETTING_TEXT[key].allows() })) };
      }
      case 'set_project_setting': {
        const key = input.key as OptionKey;
        const saved = this.d.boardSettings().save(projectId, { [key]: input.value }, actor);
        return { setting: { key, value: saved.options[key], label: SETTING_TEXT[key].label() } };
      }
    }
  }

  async handle(token: string, body: unknown): Promise<JsonRpcResponse | null> {
    const session = this.session(token);
    if (!record(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }; // i18n-ignore: protocol text
    const id = typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null;
    if (body.id === undefined && body.method.startsWith('notifications/')) return null;
    const params = record(body.params) ? body.params : {};
    if (body.method === 'initialize') {
      const versions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
      return { jsonrpc: '2.0', id, result: { protocolVersion: versions.includes(String(params.protocolVersion)) ? params.protocolVersion : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: WORK_STATUS_MCP_NAME, version: '1.0.0' } } };
    }
    if (body.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (body.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: this.tools(session) } };
    if (body.method === 'tools/call') {
      try {
        const data = await this.call(token, typeof params.name === 'string' ? params.name : '', params.arguments ?? {});
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data } };
      } catch (error) {
        if (error instanceof DomainError && error.code === 'unauthorized') throw error;
        return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: error instanceof DomainError ? error.message : m.srv_work_status_failed() }] } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }; // i18n-ignore: protocol text
  }
}
