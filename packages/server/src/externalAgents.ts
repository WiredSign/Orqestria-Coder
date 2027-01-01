/** Inbound, owner-issued project capabilities. Reuses the board and its durable event log. */
import { BRIEF_TEXT_MAX } from './textLimits.ts';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { m } from '@orqestria/i18n';
import { z } from 'zod';
import { now, transaction } from './db.ts';
import { DomainError } from './errors.ts';
import type { StoredEvent } from './events.ts';
import type { JsonRpcResponse } from './internalMcp.ts';
import { toolInputSchema } from './mcpSchema.ts';
import type { Runtime } from './runtime.ts';
import { PRIORITIES, STATES, WORK_ITEM_TYPES } from './workItems.ts';
import { workRunSummary } from './workStatusQueries.ts';

const KEY = 'external-agents.access';
const id = z.string().trim().min(1).max(200);
const write = { requestId: z.string().trim().min(8).max(128) };
const project = { projectId: id };
const item = { ...project, workItemId: id };
const page = { offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(50) };
const accessSchema = z.object({ projectIds: z.array(id).max(500), allProjects: z.boolean().default(false), allowNewProjects: z.boolean() }).strict();
const schemas = {
  list_projects: z.object(page).strict(),
  create_project: z.object({ ...write, name: z.string().trim().min(1).max(80), description: z.string().trim().min(1).max(BRIEF_TEXT_MAX), location: z.string().min(1).max(4096) }).strict(),
  register_project: z.object({ ...write, repoPath: z.string().min(1).max(4096), name: z.string().trim().min(1).max(120).optional() }).strict(),
  list_work_items: z.object({ ...project, ...page, state: z.enum(STATES).optional() }).strict(),
  get_work_item: z.object({ ...item, ...page }).strict(),
  create_work_item: z.object({ ...project, ...write, type: z.enum(WORK_ITEM_TYPES), title: z.string().trim().min(1).max(300), description: z.string().max(BRIEF_TEXT_MAX).optional(), acceptance: z.array(z.string().trim().min(1).max(1000)).max(30).optional(), priority: z.enum(PRIORITIES).optional(), template: id.optional() }).strict(),
  start_work_item: z.object({ ...item, ...write }).strict(),
  resume_work_item: z.object({ ...item, ...write, note: z.string().trim().min(1).max(4000) }).strict(),
  send_message: z.object({ ...item, ...write, body: z.string().trim().min(1).max(BRIEF_TEXT_MAX), kind: z.enum(['comment', 'change_request']).default('comment') }).strict(),
  read_events: z.object({ ...project, after: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(500).default(100) }).strict(),
};
type Tool = keyof typeof schemas;
// These descriptions are model input; prose never determines dispatch or permissions.
const descriptions: Record<Tool, string> = {
  list_projects: 'List projects this connection can access. Continue with nextOffset.',
  create_project: 'Create a new project from a name and brief in a new folder under location, using normal project setup. Requires owner permission for new projects. Saves the brief and initializes Git; use create_work_item and start_work_item to assign execution. Use a unique requestId.',
  register_project: 'Register an existing Git repository on the Orqestria machine. Requires the owner to allow new projects. Does not clone or create files. New projects are added to this connection. Retry with the same requestId and identical arguments.',
  list_work_items: 'List project work and latest run status, including blockers. Continue with nextOffset.',
  get_work_item: 'Read a task, latest run/blocker and paginated conversation. Does not resume it. Continue conversation with nextOffset.',
  create_work_item: 'Submit a task, bug, spike or epic to the backlog. Use start_work_item to start it. Use a unique requestId; retry identical requests with the same ID.',
  start_work_item: 'Start a submitted work item or queue it using existing project policies. This can run agents and incur costs. Does not bypass approvals. Use a unique requestId.',
  resume_work_item: 'Resume blocked or paused work with an explanatory note through normal runtime rules. Use after inspecting the blocker; never bypass human approvals. Use a unique requestId.',
  send_message: 'Post context, a blocker report or a change request to a task conversation. A comment does not automatically resume blocked work. Use a unique requestId.',
  read_events: 'Read durable project events after a cursor, including blockers, status changes and replies. Save nextCursor and continue while hasMore. Live push uses the separate authenticated /api/external/events SSE endpoint.',
};
const writes = new Set<Tool>(['create_project', 'register_project', 'create_work_item', 'start_work_item', 'resume_work_item', 'send_message']);
const tools = Object.entries(schemas).map(([name, schema]) => ({ name, description: descriptions[name as Tool], inputSchema: toolInputSchema(schema), annotations: { readOnlyHint: !writes.has(name as Tool), destructiveHint: writes.has(name as Tool), openWorldHint: false } }));
interface Access { hash: string; projectIds: string[]; allProjects?: boolean; allowNewProjects: boolean }
const grants = (access: Access, projectId: string) => !!access.allProjects || access.projectIds.includes(projectId);
const forbidden = () => new DomainError('forbidden', m.srv_external_forbidden());
const unauthorized = () => new DomainError('unauthorized', m.srv_core_unauthorized());
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new DomainError('validation_error', m.srv_core_invalid_request_body(), { issues: parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })) });
  return parsed.data;
}
function result(data: unknown, isError = false) { return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, ...(isError ? { isError: true } : {}) }; }
function slice<T>(values: T[], offset: number, limit: number) { return { items: values.slice(offset, offset + limit), nextOffset: offset + limit < values.length ? offset + limit : null, total: values.length }; }

export class ExternalAgents {
  private readonly runtime: Runtime;
  private readonly streams = new Set<ServerResponse>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  constructor(runtime: Runtime) { this.runtime = runtime; }
  private saved(): Access | null {
    const row = this.runtime.db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY) as { value: string } | undefined;
    return row ? JSON.parse(row.value) as Access | null : null;
  }
  private save(access: Access | null) {
    this.runtime.db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(KEY, JSON.stringify(access), now());
  }
  view() { const access = this.saved(); return { enabled: !!access, projectIds: access?.projectIds ?? [], allProjects: !!access?.allProjects, allowNewProjects: access?.allowNewProjects ?? false }; }
  issue(body: unknown, actor: string) {
    const input = parse(accessSchema, body);
    for (const projectId of input.projectIds) this.runtime.projects.get(projectId);
    const token = `oq_ext_${randomBytes(32).toString('hex')}`;
    transaction(this.runtime.db, () => {
      this.save({ ...input, projectIds: input.allProjects ? [] : [...new Set(input.projectIds)], hash: hash(token) });
      this.runtime.events.append({ projectId: null, type: 'external_access.changed', payload: { projectIds: input.projectIds, allProjects: input.allProjects, allowNewProjects: input.allowNewProjects }, actor });
    });
    this.close();
    return { ...this.view(), token };
  }
  revoke(actor: string) {
    transaction(this.runtime.db, () => { this.save(null); this.runtime.events.append({ projectId: null, type: 'external_access.revoked', payload: {}, actor }); });
    this.close(); return this.view();
  }
  close() { for (const stream of this.streams) stream.end(); this.streams.clear(); }
  authenticate(header: string | undefined) {
    const saved = this.saved();
    const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!saved || !token || !timingSafeEqual(Buffer.from(saved.hash), Buffer.from(hash(token)))) throw unauthorized();
    return saved;
  }
  private project(access: Access, projectId: string) {
    if (!grants(access, projectId)) throw forbidden();
    return this.runtime.projects.get(projectId);
  }
  private item(access: Access, projectId: string, workItemId: string) {
    this.project(access, projectId);
    const workItem = this.runtime.workItems.get(workItemId);
    if (workItem.projectId !== projectId) throw forbidden();
    return workItem;
  }
  private events(access: Access, projectId: string, after: number, limit: number) {
    this.project(access, projectId);
    const batch = this.runtime.events.readAfter({ projectId, after, limit: limit + 1 });
    const events = batch.slice(0, limit);
    return { events, nextCursor: events.at(-1)?.id ?? after, hasMore: batch.length > limit };
  }
  async handle(body: unknown, authorization: string | undefined): Promise<JsonRpcResponse | null> {
    this.authenticate(authorization);
    if (!record(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string' || (body.id !== undefined && typeof body.id !== 'string' && typeof body.id !== 'number')) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: m.srv_core_invalid_request_body() } };
    }
    if (body.id === undefined) {
      if (body.method.startsWith('notifications/')) return null;
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: m.srv_core_invalid_request_body() } };
    }
    const id = body.id as string | number;
    if (body.method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'orqestria-external', version: '1.0.0' } } };
    if (body.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (body.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools } };
    if (body.method !== 'tools/call') return { jsonrpc: '2.0', id, error: { code: -32601, message: m.srv_core_no_such_route() } };
    try {
      const params = parse(z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).default({}) }).strict(), body.params);
      if (!Object.hasOwn(schemas, params.name)) throw new DomainError('not_found', m.srv_mcp_internal_unknown_tool({ name: params.name }));
      const name = params.name as Tool;
      const args = parse(schemas[name] as z.ZodType<Record<string, unknown>>, params.arguments);
      const access = this.authenticate(authorization);
      if (typeof args.projectId === 'string') this.project(access, args.projectId);
      const run = () => this.call(name, args, authorization);
      const value = writes.has(name) ? await this.once(access, name, args, run) : await run();
      return { jsonrpc: '2.0', id, result: result(value) };
    } catch (error) {
      return { jsonrpc: '2.0', id, result: result({ error: error instanceof Error ? error.message : m.srv_core_internal_error(), code: error instanceof DomainError ? error.code : 'internal_error' }, true) };
    }
  }
  /** Persist admission before effects: a process crash is an uncertain outcome, never an automatic duplicate. */
  private async once(access: Access, name: Tool, args: Record<string, unknown>, run: () => Promise<unknown>) {
    const key = `external:${access.hash}:${args.requestId}`;
    while (this.inflight.has(key)) await this.inflight.get(key);
    const digest = hash(JSON.stringify({ name, args }));
    const prior = this.runtime.db.prepare('SELECT request_hash, status, body FROM http_idempotency WHERE key = ?').get(key) as { request_hash: string; status: number; body: string } | undefined;
    if (prior) {
      if (prior.request_hash !== digest) throw new DomainError('idempotency_conflict', m.srv_core_idempotency_conflict());
      if (prior.status !== 200) throw new DomainError('conflict', m.srv_external_uncertain());
      return JSON.parse(prior.body);
    }
    this.runtime.power.assertEnabled();
    this.runtime.db.prepare('INSERT INTO http_idempotency (key, request_hash, status, body, created_at) VALUES (?, ?, 409, ?, ?)').run(key, digest, '{}', now());
    const operation = run();
    this.inflight.set(key, operation);
    try {
      const value = await operation;
      this.runtime.db.prepare('UPDATE http_idempotency SET status = 200, body = ? WHERE key = ?').run(JSON.stringify(value), key);
      return value;
    } finally { this.inflight.delete(key); }
  }
  private async call(name: Tool, raw: Record<string, unknown>, authorization: string | undefined): Promise<unknown> {
    const rt = this.runtime, access = this.authenticate(authorization), actor = `external:${access.hash.slice(0, 12)}`;
    switch (name) {
      case 'list_projects': {
        const a = parse(schemas[name], raw), list = slice(rt.projects.list().filter(p => grants(access, p.id)).map(p => ({ id: p.id, name: p.name, status: p.status, defaultBranch: p.defaultBranch })), a.offset, a.limit);
        return { projects: list.items, nextOffset: list.nextOffset, total: list.total };
      }
      case 'create_project': {
        if (!access.allowNewProjects) throw forbidden();
        const { requestId: _id, ...input } = parse(schemas[name], raw);
        const created = await rt.setup.createProject({ mode: 'new', ...input }, actor);
        const current = this.authenticate(authorization);
        if (!current.allowNewProjects) throw forbidden();
        this.save({ ...current, projectIds: [...current.projectIds, created.project.id] });
        return created;
      }
      case 'register_project': {
        if (!access.allowNewProjects) throw forbidden();
        const { requestId: _id, ...input } = parse(schemas[name], raw);
        return rt.projects.registerExisting(input, actor, p => {
          const current = this.authenticate(authorization);
          if (!current.allowNewProjects) throw forbidden();
          this.save({ ...current, projectIds: [...current.projectIds, p.id] });
        });
      }
      case 'list_work_items': {
        const a = parse(schemas[name], raw); this.project(access, a.projectId);
        const list = slice(rt.workItems.list(a.projectId).filter(w => !a.state || w.state === a.state), a.offset, a.limit);
        return { workItems: list.items.map(w => ({ id: w.id, title: w.title, state: w.state, type: w.type, priority: w.priority, run: workRunSummary(rt.orchestrator.latestRun(w.id), 4000, rt.config.home) })), nextOffset: list.nextOffset, total: list.total };
      }
      case 'get_work_item': {
        const a = parse(schemas[name], raw), workItem = this.item(access, a.projectId, a.workItemId);
        const conversation = slice(rt.conversation.timeline(a.workItemId), a.offset, a.limit);
        return { workItem, run: workRunSummary(rt.orchestrator.latestRun(workItem.id), 4000, rt.config.home), conversation: conversation.items, nextOffset: conversation.nextOffset, total: conversation.total };
      }
      case 'create_work_item': {
        const { requestId: _id, ...input } = parse(schemas[name], raw); this.project(access, input.projectId);
        return rt.workItems.create(input, actor);
      }
      case 'start_work_item': {
        const a = parse(schemas[name], raw); this.item(access, a.projectId, a.workItemId);
        return rt.orchestrator.startOrQueue(a.workItemId, actor);
      }
      case 'resume_work_item': {
        const a = parse(schemas[name], raw); this.item(access, a.projectId, a.workItemId);
        return rt.orchestrator.resume(a.workItemId, actor, a.note);
      }
      case 'send_message': {
        const a = parse(schemas[name], raw); this.item(access, a.projectId, a.workItemId);
        return rt.conversation.post(a.workItemId, { kind: a.kind, body: a.body }, actor);
      }
      case 'read_events': { const a = parse(schemas[name], raw); return this.events(access, a.projectId, a.after, a.limit); }
    }
  }
  stream(req: IncomingMessage, res: ServerResponse, query: URLSearchParams) {
    const access = this.authenticate(req.headers.authorization);
    const projectId = parse(id, query.get('projectId'));
    this.project(access, projectId);
    let cursor = parse(z.coerce.number().int().nonnegative(), req.headers['last-event-id'] ?? query.get('after') ?? 0);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    this.streams.add(res);
    // Synchronous replay and subscription share the same event loop, with no asynchronous gap.
    const send = (event: StoredEvent) => {
      if (event.projectId !== projectId || event.id <= cursor) return;
      try { this.project(this.authenticate(req.headers.authorization), projectId); } catch { res.end(); return; }
      cursor = event.id;
      if (!res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)) res.end(); // Reconnect with last acknowledged ID instead of accumulating an unbounded slow-client buffer.
    };
    const unsubscribe = this.runtime.events.subscribe(send);
    let more = true;
    while (more && !res.writableEnded) {
      const batch = this.events(access, projectId, cursor, 500);
      for (const event of batch.events) { if (res.writableEnded) break; send(event); }
      more = batch.hasMore;
    }
    res.write(': connected\n\n');
    const heartbeat = setInterval(() => {
      try { this.authenticate(req.headers.authorization); res.write(': heartbeat\n\n'); } catch { res.end(); }
    }, 15_000);
    const cleanup = () => { clearInterval(heartbeat); unsubscribe(); this.streams.delete(res); };
    res.once('close', cleanup); res.once('finish', cleanup);
  }
}
