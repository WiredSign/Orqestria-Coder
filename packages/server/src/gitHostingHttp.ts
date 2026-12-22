/** Git hosting uses the same authenticated localhost boundary as the Git page. */
import { z } from 'zod';
import { parse, type Handler } from './http.ts';
import type { Runtime } from './runtime.ts';

type Add = (method: string, pattern: string, handler: Handler, extra?: { noIdempotency?: boolean }) => void;

export function gitHostingRoutes(runtime: Runtime, add: Add): void {
  const provider = z.enum(['github', 'gitlab', 'bitbucket']);
  const sessionId = z.string().uuid();
  const repositoryId = z.string().min(1).max(256);
  const start = z.object({ provider, locale: z.enum(['en', 'hu', 'de']).optional() }).strict();
  const create = z.object({ name: z.string().trim().min(1).max(100), workspace: z.string().min(1).max(100).optional() }).strict();
  const preview = z.object({ provider, repositoryId }).strict();
  const confirm = z.object({ reviewId: z.string().uuid() }).strict();
  const page = z.coerce.number().int().min(1).max(1000);
  const search = z.string().max(100);
  const token = z.object({ token: z.string().min(1).max(8192), purpose: z.enum(['existing', 'create']).optional() }).strict();
  const workspace = z.string().min(1).max(100).optional();
  // Device codes are short-lived approval data: never persist them in HTTP idempotency records.
  add('GET', '/api/git-hosting/providers', () => runtime.gitHosting.providers());
  add('POST', '/api/git-hosting/sessions', ({ body }) => { const input = parse(start, body); return runtime.gitHosting.start(input.provider, input.locale); }, { noIdempotency: true });
  add('GET', '/api/git-hosting/sessions/:id', ({ params }) => runtime.gitHosting.session(parse(sessionId, params.id)));
  add('DELETE', '/api/git-hosting/sessions/:id', ({ params }) => {
    runtime.gitHosting.cancel(parse(sessionId, params.id));
    return { cancelled: true };
  }, { noIdempotency: true });
  add('POST', '/api/git-hosting/bitbucket/token', ({ body }) => { const input = parse(token, body); return runtime.gitHosting.bitbucketToken(input.token, input.purpose); }, { noIdempotency: true });
  add('GET', '/api/git-hosting/bitbucket/workspaces', ({ query }) => runtime.gitHosting.workspaces(parse(page, query.get('page') ?? 1)));
  add('GET', '/api/git-hosting/:provider/repositories', ({ params, query }) => runtime.gitHosting.repositories(
    parse(provider, params.provider), parse(search, query.get('search') ?? ''), parse(page, query.get('page') ?? 1), parse(workspace, query.get('workspace') ?? undefined),
  ));
  add('POST', '/api/git-hosting/:provider/repositories', ({ params, body }) => runtime.gitHosting.createRepository(
    parse(provider, params.provider), parse(create, body).name, parse(create, body).workspace,
  ));
  add('POST', '/api/projects/:projectId/git/connection/preview', ({ params, body }) => {
    const input = parse(preview, body);
    return runtime.gitConnections.preview(params.projectId!, input.provider, input.repositoryId);
  }, { noIdempotency: true });
  add('POST', '/api/projects/:projectId/git/connection', ({ params, body, actor }) =>
    runtime.gitConnections.connect(params.projectId!, parse(confirm, body), actor));
}
