/**
 * Publish over the local API (design §11), registered by http.ts next to the launch routes: the same
 * token, Host and Origin checks, bodies validated with `.strict()` zod schemas and `parse()`.
 *
 * - Route parameters are checked before anything runs: `:env` is `test` or `live`, `?component=` a
 *   slug (default `app`), `:tool` a CLI Publish knows (`vercel` in M1), `:key` a step key, and every
 *   id matches the API's id schema. A parameter that does not fit is `validation_error`.
 * - `POST /api/publish/plans/:id/runs` needs an `Idempotency-Key`: a request without one is refused
 *   with `validation_error`, and a repeat with the same key gets the first answer again (http.ts).
 * - `drafts/:env/answers` takes `{ questionId, value, version }`; the value is checked against the
 *   question on screen. The plan's approval is `{ approve: true, planHash }` (`PlanApproval`), with
 *   the hash `question.params.planHash` showed.
 * - `drafts/:env/plan/renew` (empty body) lets go of the plan kept for the plan screen, so the draft's
 *   next view asks the host again (Try Again and Edit Setup… on a blocker, Ruling 103).
 * - `logins/:id/restart` (empty body) is Get a New Code: the sign-in is stopped and a new one starts
 *   for the same CLI (Ruling 110).
 * - The routes whose body holds a value (`drafts/:env/secrets`), and the one that reads the local
 *   `.env`, keep nothing for idempotency (`noIdempotency`).
 * - The domain bindings (M2, design §11 adapted): `POST /api/domain-bindings` `{ targetId, domain }` answers at
 *   once (201) with the binding, `facts: null`, and an optional `Idempotency-Key` makes a retried click get the
 *   same answer; the detection runs off the request and `domain.binding_changed` says when its facts are in.
 *   `POST …/:id/plans` `{ action, wwwMode? }` makes a `dns` plan, approved and started through the plan routes
 *   (`wwwMode` only with `redirect`); `…/:id/verify` is Check Again; `…/:id/primary` is Make Primary,
 *   `{ primary?: 'apex' | 'www' }` naming the address wanted, so a second click changes nothing more
 *   (`{ binding, plan }`, the plan null when no provider call is needed); `GET …/:id` is the binding. The
 *   overview's `domains` lists the target's bindings, and `GET /api/publish/runs/:id` names a run's plan
 *   `kind` and, for a domain run, its `subject`. Domain purchase comes with M6.
 */
import { z } from 'zod';
import { m } from '@orqestria/i18n';
import { DomainError } from '../errors.ts';
import type { ProjectAnalysis } from './analysis/types.ts';
import { id as idSchema, parse, type Context, type Handler } from '../http.ts';
import type { Runtime } from '../runtime.ts';
import { MAX_VALUE } from './service/drafts.ts';
import type { Environment } from './types.ts';
import { SSH_OPERATIONS } from './ssh/permissions.ts';

type Add = (method: string, pattern: string, handler: Handler, extra?: { noIdempotency?: boolean; status?: number }) => void;

/** The schemas, made when the routes are (not when the module loads: http.ts, which holds `id`, imports this module). */
function schemas() {
  const sha = z.string().regex(/^[0-9a-f]{4,64}$/i);
  const planHash = z.string().regex(/^[0-9a-f]{64}$/);
  return {
    doAction: z.discriminatedUnion('action', [
      z.object({ action: z.enum(['oauth_start', 'check', 'disconnect']) }).strict(),
      z.object({ action: z.literal('credential'), token: z.string().min(1).max(8192) }).strict(),
      z.object({ action: z.literal('configure'), selection: z.object({
        appName: z.string().min(2).max(32), region: z.string().min(1).max(63), instanceSize: z.string().min(1).max(63),
        registryName: z.string().min(1).max(63), registryRegion: z.string().min(1).max(63), registryTier: z.string().min(1).max(63), createRegistry: z.boolean(),
        database: z.object({ mode: z.enum(['none', 'existing', 'development']), id: z.string().max(128).optional(), name: z.string().max(63).optional(), engine: z.enum(['PG', 'MYSQL']).optional() }).strict(),
      }).strict() }).strict(),
      z.object({ action: z.literal('policy'), policy: z.object({ version: z.number().int().positive(), publish: z.enum(['allow', 'ask', 'deny']),
        createResources: z.enum(['allow', 'ask', 'deny']), databaseChanges: z.enum(['allow', 'ask', 'deny']), rollback: z.enum(['allow', 'ask', 'deny']) }).strict() }).strict(),
    ]),
    fileAction: z.discriminatedUnion('action', [
      z.object({ action: z.literal('configure'), protocol: z.enum(['sftp', 'ftps', 'ftp']), host: z.string().min(1).max(253),
        port: z.number().int().min(1).max(65535), username: z.string().min(1).max(128), auth: z.enum(['password', 'key']), allowPlainFtp: z.boolean() }).strict(),
      z.object({ action: z.literal('credential'), value: z.string().min(1).max(65536), passphrase: z.string().max(4096).optional() }).strict(),
      z.object({ action: z.enum(['generate_key', 'check']) }).strict(),
      z.object({ action: z.literal('trust'), fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/) }).strict(),
      z.object({ action: z.literal('folder'), root: z.string().min(1).max(1024), publicUrl: z.string().min(1).max(2048) }).strict(),
      z.object({ action: z.literal('policy'), policy: z.object({ version: z.number().int().positive(),
        publish: z.enum(['allow', 'ask', 'deny']), overwrite: z.enum(['allow', 'ask', 'deny']), rollback: z.enum(['allow', 'ask', 'deny']) }).strict() }).strict(),
    ]),
    sshAction: z.discriminatedUnion('action', [
      z.object({ action: z.literal('configure'), host: z.string().min(1).max(512), port: z.number().int().min(1).max(65535), username: z.string().min(1).max(32) }).strict(),
      z.object({ action: z.enum(['generate_key', 'check', 'bootstrap_plan', 'guide']) }).strict(),
      z.object({ action: z.literal('save_app_port'), port: z.number().int().min(1).max(65535).nullable() }).strict(),
      z.object({ action: z.literal('trust'), fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/) }).strict(),
      z.object({ action: z.literal('provision'), password: z.string().min(1).max(4096).optional(), privateKey: z.string().min(1).max(65536).optional(),
        passphrase: z.string().max(4096).optional() }).strict(),
      z.object({ action: z.literal('save_policy'), policy: z.object({ version: z.number().int().positive(),
        operations: z.record(z.enum(SSH_OPERATIONS), z.enum(['allow', 'ask', 'deny'])), backupBeforeMutation: z.boolean() }).strict() }).strict(),
    ]),
    sshOperation: z.object({ operation: z.enum(SSH_OPERATIONS), payload: z.record(z.string(), z.json()) }).strict(),
    id: idSchema,
    env: z.enum(['test', 'live']),
    component: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
    tool: z.enum(['vercel']),
    stepKey: z.string().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
    after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    empty: z.object({}).strict(),
    analysis: z.object({ revision: sha.optional() }).strict(),
    answer: z.object({ questionId: z.string().min(1).max(64), value: z.unknown(), version: z.number().int().min(0) }).strict(),
    back: z.object({ version: z.number().int().min(0) }).strict(),
    secret: z.object({ name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), value: z.string().min(1).max(MAX_VALUE) }).strict(),
    login: z.object({ tool: z.enum(['vercel']) }).strict(),
    binding: z.object({ targetId: idSchema, domain: z.string().max(512) }).strict(),
    bindingPlan: z.object({ action: z.enum(['connect', 'records', 'redirect', 'disconnect']), wwwMode: z.enum(['to_apex', 'to_www']).optional() }).strict(),
    primary: z.object({ primary: z.enum(['apex', 'www']).optional() }).strict(),
    plan: z.object({ kind: z.enum(['publish', 'rollback', 'bootstrap', 'take_down']), revision: sha.optional() }).strict(),
    planHash: z.object({ planHash }).strict(),
    decision: z.object({ action: z.enum(['check_again', 'treat_failed', 'treat_done', 'continue']) }).strict(),
    rule: z.object({
      targetId: idSchema,
      costLimit: z.object({ amount: z.number().finite().min(0), currency: z.string().regex(/^[A-Z]{3}$/), period: z.literal('month') }).strict(),
      requireTestFirst: z.boolean().optional(),
      expiresAt: z.iso.datetime().nullable().optional(),
    }).strict(),
  };
}

export function publishRoutes(runtime: Runtime, add: Add): void {
  const { publish } = runtime;
  const s = schemas();
  const param = <T>(schema: z.ZodType<T>, name: string, value: string | null | undefined): T => {
    const result = schema.safeParse(value);
    if (!result.success) throw new DomainError('validation_error', m.srv_publish_invalid_parameter({ name }), { parameter: name });
    return result.data;
  };
  const project = (ctx: Context): string => param(s.id, 'projectId', ctx.params.projectId);
  const idOf = (ctx: Context, name = 'id'): string => param(s.id, name, ctx.params[name]);
  /** The draft a route is about: project, environment and component. */
  const slot = (ctx: Context): [string, Environment, string] => [
    project(ctx), param(s.env, 'env', ctx.params.env), param(s.component, 'component', ctx.query.get('component') ?? 'app'),
  ];

  add('GET','/api/projects/:projectId/agent-tools',async(ctx)=>{
    const projectId=project(ctx);const agentId=param(s.id,'agentId',ctx.query.get('agentId'));
    const context=param(z.enum(['chat','task']),'context',ctx.query.get('context')??'chat');
    const provider=ctx.query.has('provider')?param(z.enum(['codex','claude-code','antigravity']),'provider',ctx.query.get('provider')):undefined;
    return {projectId,...await runtime.mcp.agentToolInventory(projectId,agentId,context,provider),hosting:publish.hostingAgent.inventory(projectId)};
  });
  add('GET','/api/projects/:projectId/publish/mcp-requests/:requestId',(ctx)=>publish.mcpSetupRequests.get(project(ctx),idOf(ctx,'requestId')));
  add('GET','/api/projects/:projectId/publish/requests/:requestId',(ctx)=>publish.setupRequests.get(project(ctx),idOf(ctx,'requestId')));
  add('POST','/api/projects/:projectId/publish/requests/:requestId/apply',(ctx)=>{
    const body=parse(z.object({requestHash:z.string().regex(/^[a-f0-9]{64}$/),allowPlainFtp:z.literal(true).optional()}).strict(),ctx.body);
    return publish.setupRequests.apply(project(ctx),idOf(ctx,'requestId'),body.requestHash,ctx.actor,{allowPlainFtp:body.allowPlainFtp});
  },{noIdempotency:true});
  add('POST','/api/projects/:projectId/publish/requests/:requestId/reject',(ctx)=>{
    const body=parse(z.object({requestHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),ctx.body);
    return publish.setupRequests.reject(project(ctx),idOf(ctx,'requestId'),body.requestHash,ctx.actor);
  },{noIdempotency:true});
  // Orqestria servers (publish/hosting/service.ts): this computer's confirmation, and a project's VPS.
  const hostingId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
  add('GET', '/api/projects/:projectId/hosting', (ctx) => runtime.hosting.view(project(ctx)));
  add('POST', '/api/hosting/device', () => runtime.hosting.connect(), { noIdempotency: true });
  add('POST', '/api/hosting/device/confirm', async (ctx) => {
    const { code } = parse(z.object({ code: z.string().regex(/^\d{4} ?\d{4}$/) }).strict(), ctx.body);
    await runtime.hosting.confirm(code);
    return { confirmed: true };
  }, { noIdempotency: true });
  add('POST', '/api/projects/:projectId/hosting/reconnect', (ctx) => {
    const { targetId, confirm } = parse(z.object({ targetId: hostingId, confirm: z.boolean() }).strict(), ctx.body);
    return runtime.hosting.reconnect(project(ctx), targetId, confirm);
  });
  add('POST', '/api/hosting/checkout', () => runtime.hosting.checkout(), { noIdempotency: true });
  add('POST', '/api/projects/:projectId/hosting/separate', (ctx) => {
    runtime.hosting.separate(project(ctx));
    return { separated: true };
  });
  // A release to an Orqestria server (publish/hosting/release.ts), from the project's current analysis.
  add('POST', '/api/projects/:projectId/hosting/releases', async (ctx) => {
    const { targetId } = parse(z.object({ targetId: hostingId.nullable() }).strict(), ctx.body);
    const projectId = project(ctx);
    const record = await publish.releaseAnalysis(projectId);
    if (record.state === 'running') return { state: 'analysing' };
    if (record.state !== 'done' || record.result === null) throw new DomainError('conflict', m.srv_publish_hosting_analysis_failed(), { reason: 'analysis_failed' });
    return { state: 'ready', draft: await runtime.hostingReleases.prepare({ projectId, targetId, analysis: record.result as unknown as ProjectAnalysis }) };
  }, { noIdempotency: true });
  add('POST', '/api/hosting/releases/:draftId/submit', (ctx) => {
    const { approvalDigest } = parse(z.object({ approvalDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/) }).strict(), ctx.body);
    return runtime.hostingReleases.submit(param(z.string().regex(/^rel_[0-9a-f]{32}$/), 'draftId', ctx.params.draftId), { approvalDigest });
  }, { noIdempotency: true });
  add('GET', '/api/projects/:projectId/hosting/operations/:operationId', (ctx) => {
    project(ctx);
    return runtime.hostingReleases.operation(param(hostingId, 'operationId', ctx.params.operationId));
  });
  add('GET', '/api/projects/:projectId/publish', (ctx) => publish.overview(project(ctx)));
  add('POST', '/api/projects/:projectId/publish/analysis', (ctx) => {
    const projectId = project(ctx);
    return publish.startAnalysis(projectId, parse(s.analysis, ctx.body).revision);
  });
  add('GET', '/api/projects/:projectId/publish/analysis/:analysisId', (ctx) => publish.analysis(project(ctx), idOf(ctx, 'analysisId')));

  add('GET', '/api/projects/:projectId/publish/drafts/:env', (ctx) => publish.draft(...slot(ctx), ctx.actor));
  add('POST', '/api/projects/:projectId/publish/drafts/:env/answers', (ctx) => {
    const where = slot(ctx);
    const body = parse(s.answer, ctx.body);
    return publish.answer(...where, body.questionId, body.value, body.version, ctx.actor);
  });
  add('POST', '/api/projects/:projectId/publish/drafts/:env/plan/renew', (ctx) => {
    const where = slot(ctx);
    parse(s.empty, ctx.body);
    return publish.renewPlan(...where, ctx.actor);
  });
  add('POST', '/api/projects/:projectId/publish/drafts/:env/back', (ctx) => {
    const where = slot(ctx);
    return publish.back(...where, parse(s.back, ctx.body).version, ctx.actor);
  });
  add('POST', '/api/projects/:projectId/publish/drafts/:env/secrets', (ctx) => {
    const where = slot(ctx);
    const body = parse(s.secret, ctx.body);
    return publish.setSecret(...where, body.name, body.value, ctx.actor);
  }, { noIdempotency: true });
  add('POST', '/api/projects/:projectId/publish/drafts/:env/values/local-env', (ctx) => {
    const where = slot(ctx);
    parse(s.empty, ctx.body);
    return publish.valuesFromLocalEnv(...where, ctx.actor);
  }, { noIdempotency: true });

  add('GET', '/api/publish/tools', () => publish.tools());
  add('POST', '/api/publish/tools/:tool/install', (ctx) => publish.installTool(param(s.tool, 'tool', ctx.params.tool)));
  add('GET', '/api/publish/installs/:id', (ctx) => publish.installJob(idOf(ctx)));
  add('POST', '/api/publish/logins', (ctx) => publish.startLogin(parse(s.login, ctx.body).tool));
  add('GET', '/api/publish/logins/:id', (ctx) => publish.login(idOf(ctx)));
  add('POST', '/api/publish/logins/:id/restart', (ctx) => {
    const loginId = idOf(ctx);
    parse(s.empty, ctx.body);
    return publish.restartLogin(loginId);
  });

  add('POST', '/api/publish/targets/:id/validate', (ctx) => publish.validate(idOf(ctx)));
  add('POST', '/api/publish/targets/:id/presence', (ctx) => publish.presence(idOf(ctx)), { noIdempotency: true });
  add('GET', '/api/publish/targets/:id/ssh', (ctx) => publish.sshSetup(idOf(ctx)));
  add('GET', '/api/publish/targets/:id/digitalocean', (ctx) => publish.digitalOceanSetup(idOf(ctx)));
  add('POST', '/api/publish/targets/:id/digitalocean/actions', (ctx) => publish.digitalOceanAction(idOf(ctx), parse(s.doAction, ctx.body), ctx.actor), { noIdempotency: true });
  add('GET', '/api/publish/targets/:id/files', (ctx) => publish.fileSetup(idOf(ctx)));
  add('POST', '/api/publish/targets/:id/files/actions', (ctx) => publish.fileAction(idOf(ctx), parse(s.fileAction, ctx.body), ctx.actor), { noIdempotency: true });
  add('POST', '/api/publish/targets/:id/ssh/actions', (ctx) => publish.sshAction(idOf(ctx), parse(s.sshAction, ctx.body), ctx.actor), { noIdempotency: true });
  add('POST', '/api/publish/targets/:id/ssh/operations', (ctx) => {
    const body = parse(s.sshOperation, ctx.body);
    return publish.sshOperationPlan(idOf(ctx), body, ctx.actor);
  }, { noIdempotency: true });
  add('POST', '/api/publish/targets/:id/plans', (ctx) => {
    const targetId = idOf(ctx);
    const body = parse(s.plan, ctx.body);
    return publish.createPlan(targetId, body.kind, ctx.actor, body.revision);
  });
  add('GET', '/api/publish/plans/:id', (ctx) => publish.plan(idOf(ctx)));
  add('POST', '/api/publish/plans/:id/approve', (ctx) => {
    const planId = idOf(ctx);
    return publish.approve(planId, parse(s.planHash, ctx.body).planHash, ctx.actor);
  });
  add('POST', '/api/publish/plans/:id/runs', (ctx) => {
    const planId = idOf(ctx);
    const body = parse(s.planHash, ctx.body);
    // A retried click must not start a second run: the key makes a repeat get the first answer.
    if (!ctx.idempotencyKey) throw new DomainError('validation_error', m.srv_publish_idempotency_key_required(), { header: 'Idempotency-Key' });
    return publish.startRun(planId, body.planHash, ctx.actor);
  });

  add('GET', '/api/publish/runs/:id', (ctx) => publish.run(idOf(ctx)));
  add('GET', '/api/publish/runs/:id/log', (ctx) => publish.runLog(idOf(ctx), param(s.after, 'after', ctx.query.get('after') ?? '0')));
  add('POST', '/api/publish/runs/:id/cancel', (ctx) => publish.cancel(idOf(ctx), ctx.actor));
  add('POST', '/api/publish/runs/:id/resume', (ctx) => publish.resume(idOf(ctx), ctx.actor));
  add('POST', '/api/publish/runs/:id/steps/:key/decision', (ctx) => {
    const runId = idOf(ctx);
    const key = param(s.stepKey, 'key', ctx.params.key);
    return publish.decide(runId, key, parse(s.decision, ctx.body).action, ctx.actor);
  });
  add('POST', '/api/publish/runs/:id/steps/:key/explain', (ctx) => publish.explain(idOf(ctx), param(s.stepKey, 'key', ctx.params.key)));
  add('POST', '/api/publish/runs/:id/rollback-plan', (ctx) => publish.rollbackPlan(idOf(ctx), ctx.actor));

  add('POST', '/api/publish/rules', (ctx) => {
    const body = parse(s.rule, ctx.body);
    return publish.createRule({
      targetId: body.targetId, costLimit: body.costLimit,
      ...(body.requireTestFirst === undefined ? {} : { requireTestFirst: body.requireTestFirst }),
      ...(body.expiresAt === undefined ? {} : { expiresAt: body.expiresAt }),
    }, ctx.actor);
  }, { status: 201 });
  add('DELETE', '/api/publish/rules/:id', (ctx) => publish.revokeRule(idOf(ctx), ctx.actor));

  add('POST', '/api/domain-bindings', (ctx) => {
    const body = parse(s.binding, ctx.body);
    return publish.createBinding(body.targetId, body.domain, ctx.actor);
  }, { status: 201 });
  add('GET', '/api/domain-bindings/:id', (ctx) => publish.binding(idOf(ctx)));
  add('POST', '/api/domain-bindings/:id/plans', (ctx) => {
    const bindingId = idOf(ctx);
    const body = parse(s.bindingPlan, ctx.body);
    return publish.bindingPlan(bindingId, body.action, body.wwwMode, ctx.actor);
  });
  add('POST', '/api/domain-bindings/:id/verify', (ctx) => {
    const bindingId = idOf(ctx);
    parse(s.empty, ctx.body);
    return publish.checkBinding(bindingId, ctx.actor);
  });
  add('POST', '/api/domain-bindings/:id/primary', (ctx) => {
    const bindingId = idOf(ctx);
    return publish.makePrimary(bindingId, parse(s.primary, ctx.body).primary, ctx.actor);
  });
}
