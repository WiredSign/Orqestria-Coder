import { designArchive } from './archive.ts';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import { parse, type Context, type Handler } from '../http.ts';
import type { Runtime } from '../runtime.ts';
import { moodboardJobSchema } from './ai.ts';
type Add = (method: string, pattern: string, handler: Handler, extra?: {
  stream?: boolean; status?: number; noIdempotency?: boolean;
}) => void;

function requestedVersion(ctx: Context): number | undefined {
  const raw = ctx.query.get('version');
  if (raw === null) return undefined;
  const version = Number(raw);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new DomainError('validation_error', m.srv_moodboard_ai_invalid());
  }
  return version;
}

export function moodboardRoutes(runtime: Runtime, add: Add): void {
  const base = '/api/projects/:projectId/moodboard';
  const project = (ctx: Context) => runtime.projects.get(ctx.params.projectId!).id;
  const id = z.string().min(1).max(200);
  const version = z.number().int().min(0);
  const content = z.string().min(1).max(60_000);
  const state = z.enum(['candidate', 'liked', 'approved-design']);
  const request = { requestId: id };

  add('GET', base, ctx => {
    runtime.moodboardAi.fillPictures(project(ctx));
    return { ...runtime.moodboard.snapshot(project(ctx)), jobs: runtime.moodboardAi.list(project(ctx)) };
  });
  add('POST', `${base}/references`, ctx => {
    const input = parse(z.object({
      ...request, title: z.string().min(1).max(200), sourceUrl: z.string().max(2048).optional(),
      attachmentId: id.optional(), note: z.string().max(4000).optional(), state: state.optional(),
    }).strict(), ctx.body);
    const sourceUrl = input.sourceUrl;
    return sourceUrl && !input.attachmentId
      ? runtime.moodboardAi.addLink(project(ctx), { ...input, sourceUrl }, ctx.actor)
      : runtime.moodboard.addReference(project(ctx), input, ctx.actor, { human: true });
  });
  add('PATCH', `${base}/references/:referenceId`, ctx => runtime.moodboard.updateReference(project(ctx), ctx.params.referenceId!, parse(z.object({
    ...request, expectedVersion: version, title: z.string().min(1).max(200).optional(),
    note: z.string().max(4000).optional(), state: state.optional(), archived: z.boolean().optional(),
  }).strict(), ctx.body), ctx.actor, { human: true }));
  add('POST', `${base}/design`, ctx => runtime.moodboard.saveDesign(project(ctx), parse(z.object({
    ...request, content, expectedVersion: version, reason: z.string().min(1).max(4000),
    referenceIds: z.array(id).max(30).optional(), selectionFingerprint: z.string().max(200).optional(),
  }).strict(), ctx.body), ctx.actor, true));
  add('POST', `${base}/proposals/:proposalId/decision`, ctx => {
    const { decision, ...input } = parse(z.object({
      ...request, decision: z.enum(['accepted', 'rejected']), content: content.optional(), expectedVersion: version,
    }).strict(), ctx.body);
    return runtime.moodboard.decideProposal(project(ctx), ctx.params.proposalId!, decision, ctx.actor, input);
  });
  add('POST', `${base}/restore`, ctx => runtime.moodboard.restoreRevision(project(ctx), parse(z.object({
    ...request, version: z.number().int().positive(), expectedVersion: version, reason: z.string().min(1).max(4000),
  }).strict(), ctx.body), ctx.actor));
  add('POST', `${base}/jobs`, ctx => runtime.moodboardAi.start(project(ctx), parse(moodboardJobSchema, ctx.body), ctx.actor));
  add('POST', `${base}/jobs/:jobId/cancel`, ctx => runtime.moodboardAi.cancel(project(ctx), ctx.params.jobId!));
  add('GET', `${base}/bundle.zip`, async ctx => {
    const bundle = await runtime.moodboard.bundle(project(ctx), requestedVersion(ctx));
    const bytes = await designArchive(bundle);
    ctx.res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="design-v${bundle.version}.zip"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).end(bytes);
  }, { stream: true });
  add('GET', `${base}/design.md`, async ctx => {
    const bundle = await runtime.moodboard.bundle(project(ctx), requestedVersion(ctx));
    const bytes = await readFile(bundle.markdownPath);
    ctx.res.writeHead(200, {
      'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': 'attachment; filename="design.md"',
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    }).end(bytes);
  }, { stream: true });
}
