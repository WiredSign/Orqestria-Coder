/**
 * Go-live over the local API, registered by http.ts next to Publish's routes, with the same token,
 * Host and Origin checks:
 *
 * - `GET /api/projects/:projectId/golive` is the switch's status (GoLiveStatus).
 * - `POST /api/projects/:projectId/golive` `{ on }` turns automatic go-live on or off. It needs an
 *   `Idempotency-Key`, so a retried click is one switch (http.ts replays the first answer).
 */
import { z } from 'zod';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import { id as idSchema, parse, type Context, type Handler } from '../http.ts';
import type { Runtime } from '../runtime.ts';

type Add = (method: string, pattern: string, handler: Handler, extra?: { noIdempotency?: boolean; status?: number }) => void;

export function goLiveRoutes(runtime: Runtime, add: Add): void {
  const body = z.object({ on: z.boolean() }).strict();
  const project = (ctx: Context): string => {
    const result = idSchema.safeParse(ctx.params.projectId);
    if (!result.success) throw new DomainError('validation_error', m.srv_publish_invalid_parameter({ name: 'projectId' }), { parameter: 'projectId' });
    return result.data;
  };
  add('GET', '/api/projects/:projectId/golive', (ctx) => runtime.goLive.status(project(ctx)));
  add('POST', '/api/projects/:projectId/golive', (ctx) => {
    const projectId = project(ctx);
    const { on } = parse(body, ctx.body);
    if (!ctx.idempotencyKey) throw new DomainError('validation_error', m.srv_publish_idempotency_key_required(), { header: 'Idempotency-Key' });
    return on ? runtime.goLive.turnOn(projectId, ctx.actor) : runtime.goLive.turnOff(projectId, ctx.actor);
  });
}
