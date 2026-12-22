import { z } from 'zod';
import { parseSchedule, scheduleCreateSchema, scheduleUpdateSchema, scheduleRunSchema, scheduleArchiveSchema, type ScheduledTaskService } from './scheduledTasks.ts';

/** One action contract serves owner calls and run-bound calls; only the former accepts a project ID. */
function commands<S extends z.ZodRawShape>(scope: S) {
  const target = { ...scope, id: z.string().min(1) };
  return {
    read: [
      z.object({ ...scope, action: z.literal('options') }).strict(),
      z.object({ ...scope, action: z.literal('list'), includeArchived: z.boolean().optional() }).strict(),
      z.object({ ...target, action: z.literal('get') }).strict(),
      z.object({ ...target, action: z.literal('history'), limit: z.number().int().min(1).max(100).optional() }).strict(),
    ] as const,
    write: [
      z.object({ ...scope, action: z.literal('create'), input: scheduleCreateSchema }).strict(),
      z.object({ ...target, action: z.literal('update'), input: scheduleUpdateSchema }).strict(),
      z.object({ ...target, action: z.literal('archive'), input: scheduleArchiveSchema }).strict(),
      z.object({ ...target, action: z.literal('run_now'), input: scheduleRunSchema }).strict(),
    ] as const,
  };
}
const owner = commands({ projectId: z.string().min(1) }), agent = commands({});
const scheduledTaskCommand = z.discriminatedUnion('action', [...owner.read, ...owner.write]);
export const scheduledTaskAgentCommand = z.discriminatedUnion('action', [...agent.read, ...agent.write]);
export const scheduledTaskReadCommand = z.discriminatedUnion('action', agent.read);

export const scheduledTaskDescription = 'Manage project-scoped recurring templates, as in ContentTrail scheduled tasks. Each due occurrence creates one separate Backlog task with the selected workflow, fixed lead, independent reviewers and relative deadline. Does not run agents or install continuous monitors. Actions: options/list/get/create/update/archive/run_now/history. Use options to discover active workflows and project agents before creating a schedule. Read before update and pass expectedVersion; set active=false to pause or true to resume. Reuse the same idempotencyKey on uncertain create/run_now retries; a new key deliberately creates another task. Run now also works while paused and preserves a future occurrence. UTC cadence; monthly dates clamp to month end. Only one missed cycle is caught up while the runtime is running and powered on. Archive preserves tasks and history.'; // i18n-ignore: model input

export const scheduledTaskMcpTool = {
  name: 'manage_scheduled_tasks',
  description: `${scheduledTaskDescription} All actions require projectId; targeted actions also require id.`, // i18n-ignore: model input
  inputSchema: { type: 'object', ...z.toJSONSchema(scheduledTaskCommand, { io: 'input' }) },
};

export function callScheduledTaskTool(service: ScheduledTaskService, args: unknown, actor: string): unknown {
  const c = parseSchedule(scheduledTaskCommand, args);
  switch (c.action) {
    case 'options': return service.options(c.projectId);
    case 'list': return service.list(c.projectId, c.includeArchived);
    case 'get': return service.get(c.projectId, c.id);
    case 'create': return service.create(c.projectId, c.input, actor);
    case 'update': return service.update(c.projectId, c.id, c.input, actor);
    case 'archive': return service.archive(c.projectId, c.id, c.input, actor);
    case 'run_now': return service.runNow(c.projectId, c.id, c.input, actor);
    case 'history': return service.history(c.projectId, c.id, c.limit);
  }
}
