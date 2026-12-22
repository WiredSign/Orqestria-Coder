/** The project review over the local API, with the same token, Host and Origin checks as every route (http.ts). */
import { z } from 'zod';
import { DomainError } from '../errors.ts';
import { id as idSchema, parse, type Context, type Handler } from '../http.ts';
import { m } from '@orqestria/i18n';
import type { Runtime } from '../runtime.ts';

type Add = (method: string, pattern: string, handler: Handler) => void;

export function projectReviewRoutes(runtime: Runtime, add: Add): void {
  const { projectReview } = runtime;
  const enabled = z.object({ enabled: z.boolean() }).strict();
  const answer = z.object({ option: z.number().int().min(0).max(2) }).strict();
  const dismissal = z.object({ reason: z.string().max(500).nullish() }).strict();
  const param = (ctx: Context, name: string): string => {
    const result = idSchema.safeParse(ctx.params[name]);
    if (!result.success) throw new DomainError('validation_error', m.srv_publish_invalid_parameter({ name }), { parameter: name });
    return result.data;
  };
  const project = (ctx: Context): string => runtime.projects.get(param(ctx, 'projectId')).id;
  const base = '/api/projects/:projectId/review';
  const finding = `${base}/findings/:findingId`, idea = `${base}/ideas/:ideaId`;
  /** Every change answers with the review as it is now. */
  const then = (change: (projectId: string, ctx: Context) => void | Promise<void>): Handler => async (ctx) => { const id = project(ctx); await change(id, ctx); return projectReview.view(id); };
  add('GET', base, (ctx) => projectReview.view(project(ctx)));
  add('POST', `${base}/now`, then((id, ctx) => { projectReview.reviewNow(id, ctx.actor); }));
  add('PUT', `${base}/enabled`, then((id, ctx) => { projectReview.setEnabled(id, parse(enabled, ctx.body).enabled, ctx.actor); }));
  add('POST', `${finding}/fix`, (ctx) => projectReview.fix(project(ctx), param(ctx, 'findingId'), ctx.actor));
  add('POST', `${finding}/answer`, (ctx) => projectReview.answer(project(ctx), param(ctx, 'findingId'), parse(answer, ctx.body).option, ctx.actor));
  add('POST', `${finding}/roadmap`, then((id, ctx) => { projectReview.toRoadmap(id, param(ctx, 'findingId'), ctx.actor); }));
  add('POST', `${finding}/dismiss`, then((id, ctx) => { projectReview.dismiss(id, param(ctx, 'findingId'), parse(dismissal, ctx.body).reason ?? null, ctx.actor); }));
  add('POST', `${idea}/build`, then((id, ctx) => { projectReview.buildIdea(id, param(ctx, 'ideaId'), ctx.actor); }));
  add('POST', `${idea}/dismiss`, then((id, ctx) => { projectReview.dismissIdea(id, param(ctx, 'ideaId'), ctx.actor); }));
}
