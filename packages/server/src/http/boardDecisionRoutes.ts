import { z } from 'zod';
import { id as idSchema, parse, type Handler } from '../http.ts';
import { projectPause } from '../projects.ts';
import type { Runtime } from '../runtime.ts';
import { actOnBoardDecision, listBoardDecisions, type BoardDecisionAction } from '../workflow/boardDecisions.ts';

type Add = (method: string, pattern: string, handler: Handler, extra?: { noIdempotency?: boolean; status?: number }) => void;

function actionSchema() {
  return z.discriminatedUnion('action', [
    z.object({
      action: z.literal('approve'),
      approvalId: idSchema.optional(),
      comment: z.string().max(4000).optional(),
    }).strict(),
    z.object({
      action: z.literal('request_changes'),
      approvalId: idSchema.optional(),
      comment: z.string().max(4000).optional(),
    }).strict(),
    z.object({
      action: z.literal('resume'),
      instruction: z.string().max(10_000).optional(),
      maxExecutions: z.number().int().min(1).max(200).optional(),
      restart: z.boolean().optional(),
    }).strict(),
    z.object({
      action: z.literal('restart'),
      instruction: z.string().max(10_000).optional(),
    }).strict(),
    z.object({
      action: z.literal('integrate'),
      targetBranch: z.string().min(1).max(200).optional(),
      publish: z.boolean().optional(),
    }).strict(),
    z.object({
      action: z.literal('cancel'),
    }).strict(),
  ]);
}

export function addBoardDecisionRoutes(add: Add, runtime: Runtime): void {
  add('GET', '/api/projects/:projectId/board-decisions', async ({ params, query }) => {
    const excludeConversationId = query.get('excludeConversationId')?.trim() || undefined;
    const items = await listBoardDecisions(
      runtime,
      params.projectId!,
      excludeConversationId ? { excludeConversationId } : {},
    );
    // A paused project's cards wait for the resume, not for an answer: the Hub says so in their place.
    return { items, paused: projectPause(runtime.projects.get(params.projectId!)) !== null };
  });

  add('POST', '/api/projects/:projectId/board-decisions/:workItemId/action', async ({ params, body, actor }) => {
    const input = parse(actionSchema(), body) as BoardDecisionAction;
    const result = await actOnBoardDecision(runtime, params.projectId!, params.workItemId!, input, actor);
    return { ok: true, result };
  });
}
