import { parseCatalogStatus } from "./bridge.ts";
import { z } from "zod";
import { invalid, KINDS } from "./bundle.ts";
import type { CatalogService, ExportInput } from "./service.ts";
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RepositoryDirectory } from './repositoryDirectory.ts';
import { BRIEF_TEXT_MAX } from '../textLimits.ts';
import { recommendationInput, type RepositoryRecommendations } from './repositoryRecommendations.ts';
import type { RepositoryProjects } from './repositoryProjects.ts';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
type Context = { query: URLSearchParams; req: IncomingMessage; res: ServerResponse; body: unknown; actor: string; params: Record<string, string>; idempotencyKey?: string | undefined };
type Add = (
  method: string,
  path: string,
  handler: (ctx: Context) => unknown,
  extra?: { noIdempotency?: boolean; status?: number },
) => void;
const metadata = z
  .object({
    id: z.string(),
    version: z.string(),
    name: z.string(),
    description: z.string(),
    readme: z.string(),
    requirements: z.array(z.string()),
  })
  .strict();
function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) invalid();
  return result.data;
}
export function addCatalogRoutes(add: Add, catalog: CatalogService, repositories: RepositoryProjects, directory: RepositoryDirectory, recommendations: RepositoryRecommendations): void {
  add('GET', '/api/catalog/packages', ({ query }) => {
    if (Array.from(query.keys()).some(key => query.getAll(key).length !== 1)) invalid();
    const filters = parse(z.object({
      q: z.string().trim().max(200).optional(), kind: z.enum(KINDS).optional(), locale: z.enum(['en', 'hu', 'de']).optional(),
      page: z.coerce.number().int().min(1).max(10000).optional(), perPage: z.coerce.number().int().min(1).max(50).optional(),
      refresh: z.enum(['0', '1']).transform(value => value === '1').optional(),
    }).strict(), Object.fromEntries(query.entries()));
    return catalog.search(filters);
  });
  add('GET', '/api/catalog/repository-foundations', ({ query }) => {
    const input = Object.fromEntries(query.entries());
    if (Array.from(query.keys()).some(key => query.getAll(key).length !== 1)) invalid();
    const filters = parse(z.object({
      q: z.string().trim().max(200).optional(), category: z.string().optional(), kind: z.enum(['application', 'starter', 'generator', 'reference']).optional(),
      locale: z.enum(['en', 'hu', 'de']).optional(), page: z.coerce.number().int().min(1).max(1000).optional(), perPage: z.coerce.number().int().min(1).max(50).optional(),
      refresh: z.enum(['0', '1']).transform(value => value === '1').optional(),
    }).strict(), input);
    const { q, ...rest } = filters;
    return directory.search({ ...rest, ...(q === undefined ? {} : { query: q }) });
  });
  add('POST', '/api/catalog/repository-recommendation', async ({ body, actor, req, res }) => {
    const parsed = recommendationInput.safeParse(body);
    if (!parsed.success) throw new DomainError('validation_error', m.srv_foundation_recommendation_invalid());
    const input = parsed.data, controller = new AbortController();
    const abort = () => controller.abort();
    const closed = () => { if (!res.writableEnded) abort(); };
    req.once('aborted', abort); res.once('close', closed);
    if (req.aborted || res.destroyed) abort();
    try { return await recommendations.recommend(input, actor, controller.signal); }
    finally { req.off('aborted', abort); res.off('close', closed); }
  }, { noIdempotency: true });
  add('GET', '/api/catalog/repositories/:slug', ({ params }) => repositories.preview(params.slug!));
  add('POST', '/api/catalog/repositories/:slug/projects', ({ params, body, actor, idempotencyKey }) => {
    if (!idempotencyKey) throw new DomainError('validation_error', m.srv_catalog_repository_idempotency());
    return repositories.create(params.slug!, parse(z.object({
      name: z.string().trim().min(1).max(120), parentPath: z.string().min(1).max(4096),
      description: z.string().max(BRIEF_TEXT_MAX).optional(), projectLead: z.object({ agentId: z.string().min(1).nullable(), autonomy: z.enum(['auto', 'autonomous', 'approval']), instructions: z.string().max(16000) }).strict().optional(),
      previewId: z.string().min(1).max(100).optional(),
    }).strict(), body), actor);
  }, { status: 201 });
  add("POST", "/api/catalog/status", ({ body }) => catalog.status(parseCatalogStatus(body).packages), { noIdempotency: true });
  add("GET", "/api/catalog/library", () => catalog.library());
  add("POST", "/api/catalog/teams", ({ body }) =>
    catalog.createTeam(
      parse(
        z
          .object({
            name: z.string().min(1).max(120),
            description: z.string(),
            agentIds: z.array(z.string()).max(500),
          })
          .strict(),
        body,
      ),
    ),
  );
  add("POST", "/api/catalog/teams/:id/assign", ({ body, params, actor }) =>
    catalog.assignTeam(
      params.id!,
      parse(z.object({ projectId: z.string() }).strict(), body).projectId,
      actor,
    ),
  );
  add(
    "POST",
    "/api/catalog/export",
    ({ body }) =>
      catalog.export(
        parse(
          z
            .object({
              kind: z.enum(KINDS),
              id: z.string(),
              package: metadata,
              agentIds: z.array(z.string()).optional(),
              workflowIds: z.array(z.string()).optional(),
            })
            .strict(),
          body,
        ) as ExportInput,
      ),
    { noIdempotency: true },
  );
  add(
    "POST",
    "/api/catalog/preview",
    ({ body }) =>
      catalog.preview(
        parse(
          z.union([
            z.object({ bundle: z.unknown() }).strict(),
            z.object({ templateId: z.string() }).strict(),
            z.object({ slug: z.string(), version: z.string() }).strict(),
          ]),
          body,
        ),
      ),
    { noIdempotency: true },
  );
  add(
    "POST",
    "/api/catalog/install",
    ({ body, actor }) =>
      catalog.install(
        parse(
          z
            .object({
              previewId: z.string(),
              confirm: z.literal(true),
              projectId: z.string().min(1).optional(),
              project: z
                .object({ name: z.string(), parentPath: z.string() })
                .strict()
                .optional(),
            })
            .strict(),
          body,
        ),
        actor,
      ),
    { noIdempotency: true },
  );
}
