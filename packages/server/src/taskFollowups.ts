import { toolInputSchema } from './mcpSchema.ts';
import { z } from 'zod';

/** Persisted in the existing attempt selection and run block detail; no separate job queue. */
export const taskFollowupSchema = z.object({
  until: z.string().datetime({ offset: true }),
  reason: z.string().trim().min(1).max(2000),
  requestId: z.string().trim().min(1).max(100),
}).strict();
export type TaskFollowupInput = z.infer<typeof taskFollowupSchema>;
export interface TaskFollowup extends TaskFollowupInput { executionId: string; taskFingerprint: string }

export const taskFollowupTool = {
  name: 'schedule_task_follow_up',
  description: [
    'Request a one-shot continuation of THIS running task at an explicit ISO 8601 instant with timezone. Use sparingly: most tasks need no timer. Use only when the authorized task cannot continue until a later external event or availability window, such as a scheduled website update, data/report publication, service window, or external job with a known ETA.',
    'Complete safe independent work first. Base the check time on the user\'s instruction or observed external evidence; do not invent deadlines. A task\'s own due date alone is not a reason to delay it. For waiting on other work items, use task dependencies. In reason, identify the external source, the missing condition and why a later check is justified.',
    'Finish your current turn with a checkpoint describing completed effects and the exact next check; do not sleep or keep working after scheduling. On resume, verify the required condition at its source before continuing dependent work: elapsed time is not evidence that an update occurred. If it is still unavailable, report the blocker or make a justified, bounded later check within the remaining budget; never poll indefinitely or mark the task complete merely because the time passed.',
    'The runtime persists the request, parks only after successful execution, releases the agent slot, and resumes the same task no earlier than until. It preserves the worktree, approvals, dependency gates and total execution budget. Never use it to bypass owner decisions, retry uncertain writes or create recurring tasks. Reuse requestId and identical arguments for retries; only one request per attempt. Until must be in the future, at most one year away. The runtime must be running and powered on to resume; overdue waits catch up after restart.',
  ].join('\n\n'),
  inputSchema: toolInputSchema(taskFollowupSchema),
  annotations: { readOnlyHint: false, destructiveHint: false },
};
