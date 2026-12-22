/**
 * The Roadmap over the local API (Roadmap design §11), registered by http.ts next to go-live's routes,
 * with the same token, Host and Origin checks. Every route is under `/api/projects/:projectId/roadmap`;
 * the project is checked first, and a part, note or proposal of another project is not found (spec
 * R15). Changes carry `expectedVersion` in the body; a create may carry an `Idempotency-Key`, which
 * http.ts replays.
 */
import { z } from 'zod';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import { id as idSchema, parse, type Context, type Handler } from '../http.ts';
import type { Runtime } from '../runtime.ts';
import { roadmapSnapshot } from './snapshot.ts';
import { ROADMAP_CRITERION_MAX, ROADMAP_GOAL_MAX, ROADMAP_TEXT_MAX, ROADMAP_TITLE_MAX } from './types.ts';

type Add = (method: string, pattern: string, handler: Handler, extra?: { noIdempotency?: boolean; status?: number }) => void;

/** The bodies, built when the routes are (http.ts and this module import each other). */
function bodies() {
  const version = z.number().int().min(0);
  const title = z.string().max(ROADMAP_TITLE_MAX + 50);
  const kind = z.enum(['group', 'page', 'capability']);
  return {
    plan: z.object({
      goal: z.string().max(ROADMAP_GOAL_MAX).optional(),
      audience: z.string().max(ROADMAP_TEXT_MAX).optional(),
      releaseGoal: z.string().max(ROADMAP_TEXT_MAX).optional(),
      expectedVersion: version,
    }).strict(),
    create: z.object({
      parentId: idSchema.nullable(),
      title,
      committed: z.boolean().optional(),
      kind: kind.optional(),
      description: z.string().max(ROADMAP_TEXT_MAX).optional(),
      position: z.number().int().min(0).optional(),
    }).strict(),
    update: z.object({
      title: title.optional(),
      description: z.string().max(ROADMAP_TEXT_MAX).optional(),
      kind: kind.optional(),
      route: z.string().max(ROADMAP_TITLE_MAX).nullable().optional(),
      committed: z.boolean().optional(),
      expectedVersion: version,
    }).strict(),
    move: z.object({ parentId: idSchema.nullable(), position: z.number().int().min(0), expectedVersion: version }).strict(),
    versioned: z.object({ expectedVersion: version }).strict(),
    note: z.object({ text: z.string().max(ROADMAP_TEXT_MAX) }).strict(),
    noteEdit: z.object({ text: z.string().max(ROADMAP_TEXT_MAX), expectedVersion: version }).strict(),
    criterion: z.object({ text: z.string().max(ROADMAP_CRITERION_MAX + 50) }).strict(),
    criterionEdit: z.object({ text: z.string().max(ROADMAP_CRITERION_MAX + 50).optional(), weight: z.number().optional(), weightReason: z.string().max(ROADMAP_CRITERION_MAX).optional(), expectedVersion: version }).strict(),
    link: z.object({ workItemId: idSchema }).strict(),
    make: z.object({ force: z.boolean().optional() }).strict(),
    undo: z.object({ eventId: z.number().int().positive() }).strict(),
    check: z.object({ itemIds: z.array(idSchema).min(1).max(200) }).strict(),
    compose: z.object({ answers: z.array(z.string().max(2000)).max(8).optional() }).strict(),
    apply: z.object({
      selection: z.array(z.string().max(64)).max(300),
      edits: z.record(z.string().max(64), z.object({ title: title.optional(), committed: z.boolean().optional() }).strict()).default({}),
      keepPlanTexts: z.boolean().optional(),
      description: z.boolean().optional(),
      criteria: z.boolean().optional(),
      target: z.enum(['item', 'similar']).optional(),
    }).strict(),
  };
}

export function roadmapRoutes(runtime: Runtime, add: Add): void {
  const { roadmap } = runtime;
  const schemas = bodies();
  /** A path id, checked as an id; a bad one is a validation error naming the parameter. */
  const param = (ctx: Context, name: string): string => {
    const result = idSchema.safeParse(ctx.params[name]);
    if (!result.success) throw new DomainError('validation_error', m.srv_publish_invalid_parameter({ name }), { parameter: name });
    return result.data;
  };
  /** The project of the path, which must exist. */
  const project = (ctx: Context): string => runtime.projects.get(param(ctx, 'projectId')).id;
  const base = '/api/projects/:projectId/roadmap';

  add('GET', base, (ctx) => roadmapSnapshot(runtime, project(ctx)));
  // The other way round (design §9): the parts a work item builds, for its modal and its board card.
  add('GET', '/api/work-items/:workItemId/roadmap', (ctx) => ({ parts: roadmap.partsOfWorkItem(runtime.workItems.get(param(ctx, 'workItemId')).id) }));
  add('GET', `${base}/leftovers`, (ctx) => runtime.roadmapLeftovers.get(project(ctx)));
  add('PATCH', `${base}/plan`, (ctx) => roadmap.updatePlan(project(ctx), parse(schemas.plan, ctx.body), ctx.actor));
  add('POST', `${base}/items`, (ctx) => {
    const input = parse(schemas.create, ctx.body);
    return roadmap.createItem({ ...input, projectId: project(ctx) }, ctx.actor);
  }, { status: 201 });
  add('PATCH', `${base}/items/:itemId`, (ctx) => {
    const patch = parse(schemas.update, ctx.body);
    return roadmap.updateItem(project(ctx), param(ctx, 'itemId'), patch, ctx.actor);
  });
  add('POST', `${base}/items/:itemId/move`, (ctx) => roadmap.moveItem(project(ctx), param(ctx, 'itemId'), parse(schemas.move, ctx.body), ctx.actor));
  add('POST', `${base}/items/:itemId/archive`, (ctx) => roadmap.archiveItem(project(ctx), param(ctx, 'itemId'), parse(schemas.versioned, ctx.body), ctx.actor));
  add('POST', `${base}/undo`, (ctx) => roadmap.undo(project(ctx), parse(schemas.undo, ctx.body).eventId, ctx.actor));
  add('POST', `${base}/items/:itemId/restore`, (ctx) => roadmap.restoreItem(project(ctx), param(ctx, 'itemId'), ctx.actor));
  add('POST', `${base}/items/:itemId/keep-as-note`, (ctx) => roadmap.keepAsNote(project(ctx), param(ctx, 'itemId'), parse(schemas.versioned, ctx.body), ctx.actor));
  add('POST', `${base}/items/:itemId/notes`, (ctx) => roadmap.addNote(project(ctx), param(ctx, 'itemId'), parse(schemas.note, ctx.body).text, ctx.actor), { status: 201 });
  add('PATCH', `${base}/notes/:noteId`, (ctx) => roadmap.updateNote(project(ctx), param(ctx, 'noteId'), parse(schemas.noteEdit, ctx.body), ctx.actor));
  add('POST', `${base}/notes/:noteId/archive`, (ctx) => {
    roadmap.archiveNote(project(ctx), param(ctx, 'noteId'), ctx.actor);
    return { archived: true };
  });
  add('POST', `${base}/items/:itemId/criteria`, (ctx) => roadmap.addCriterion(project(ctx), param(ctx, 'itemId'), parse(schemas.criterion, ctx.body).text, ctx.actor), { status: 201 });
  add('PATCH', `${base}/criteria/:criterionId`, (ctx) => roadmap.updateCriterion(project(ctx), param(ctx, 'criterionId'), parse(schemas.criterionEdit, ctx.body), ctx.actor));
  add('POST', `${base}/criteria/:criterionId/archive`, (ctx) => {
    roadmap.archiveCriterion(project(ctx), param(ctx, 'criterionId'), ctx.actor);
    return { archived: true };
  });
  add('POST', `${base}/items/:itemId/links`, (ctx) => {
    roadmap.link(project(ctx), param(ctx, 'itemId'), parse(schemas.link, ctx.body).workItemId, ctx.actor);
    return { linked: true };
  });
  add('DELETE', `${base}/items/:itemId/links/:workItemId`, (ctx) => {
    roadmap.unlink(project(ctx), param(ctx, 'itemId'), param(ctx, 'workItemId'), ctx.actor);
    return { unlinked: true };
  });
  add('POST', `${base}/items/:itemId/make`, (ctx) => runtime.chat.startRoadmapTask(project(ctx), param(ctx, 'itemId'), parse(schemas.make, ctx.body ?? {}), ctx.actor));
  add('POST', `${base}/check`, (ctx) => runtime.roadmapVerifier.checkNow(project(ctx), parse(schemas.check, ctx.body).itemIds, ctx.actor), { status: 202 });
  add('POST', `${base}/items/:itemId/confirm`, (ctx) => runtime.roadmapEvidence.confirm(project(ctx), param(ctx, 'itemId'), parse(schemas.versioned, ctx.body).expectedVersion, ctx.actor));
  // The AI passes answer at once with the running proposal (202); its end arrives as roadmap.proposal_updated.
  add('POST', `${base}/compose`, (ctx) => runtime.roadmapAi.compose(project(ctx), parse(schemas.compose, ctx.body ?? {}), ctx.actor), { status: 202 });
  add('POST', `${base}/items/:itemId/elaborate`, (ctx) => runtime.roadmapAi.elaborate(project(ctx), param(ctx, 'itemId'), ctx.actor), { status: 202 });
  add('GET', `${base}/ai/:proposalId`, (ctx) => runtime.roadmapAi.proposal(project(ctx), param(ctx, 'proposalId')));
  add('POST', `${base}/ai/:proposalId/apply`, (ctx) => {
    const projectId = project(ctx);
    const id = param(ctx, 'proposalId');
    const input = parse(schemas.apply, ctx.body);
    return runtime.roadmapAi.proposal(projectId, id).kind === 'compose'
      ? roadmap.applyCompose(projectId, id, { selection: input.selection, edits: input.edits, keepPlanTexts: input.keepPlanTexts ?? false }, ctx.actor)
      : roadmap.applyElaborate(projectId, id, { selection: input.selection, edits: input.edits, description: input.description ?? false, criteria: input.criteria ?? false, target: input.target ?? 'item' }, ctx.actor);
  });
  add('POST', `${base}/ai/:proposalId/dismiss`, (ctx) => {
    runtime.roadmapAi.dismiss(project(ctx), param(ctx, 'proposalId'), ctx.actor);
    return { dismissed: true };
  });
  add('POST', `${base}/proposals/:proposalId/accept`, (ctx) => roadmap.acceptIdea(project(ctx), param(ctx, 'proposalId'), ctx.actor));
  add('POST', `${base}/proposals/:proposalId/dismiss`, (ctx) => {
    roadmap.dismissIdea(project(ctx), param(ctx, 'proposalId'), ctx.actor);
    return { dismissed: true };
  });
}
