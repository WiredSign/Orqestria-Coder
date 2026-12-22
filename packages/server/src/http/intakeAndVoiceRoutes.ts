import { z } from 'zod';
import { m } from '@orqestria/i18n';
import { AUTONOMY, WORK_MODES } from '../chatTasks.ts';
import { DomainError } from '../errors.ts';
import { id as idSchema, parse, type Handler } from '../http.ts';
import type { LiveVoice } from '../liveVoice.ts';
import { LiveVoiceChat } from '../liveVoiceChat.ts';
import { currentLocale } from '../locale.ts';
import { intakeTurn, type IntakeCreate } from '../projectIntake.ts';
import { intakeLaunchSchema } from '../projectIntakePlan.ts';
import { ProjectIntakeVoice } from '../projectIntakeVoice.ts';
import type { Runtime } from '../runtime.ts';
import type { CreateProjectInput } from '../setupProject.ts';

type Add = (method: string, pattern: string, handler: Handler, extra?: { noIdempotency?: boolean; status?: number }) => void;

function stripUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

export function addIntakeAndVoiceRoutes(
  add: Add,
  runtime: Runtime,
  liveVoice: LiveVoice,
  setupProjectSchema: z.ZodType<CreateProjectInput>,
): void {
  const { projects, agents } = runtime;

  add('POST', '/api/project-intakes', ({ actor }) => runtime.projectIntake.start(actor), { status: 201 });
  add('DELETE', '/api/project-intakes/:intakeId/team/:agentId', ({ params, actor }) => runtime.projectIntake.removeTeamMember(params.intakeId!, actor, params.agentId!), { noIdempotency: true });
  add('GET', '/api/project-intakes/:intakeId', ({ params, actor }) => runtime.projectIntake.get(params.intakeId!, actor));
  add('POST', '/api/project-intakes/:intakeId/messages', ({ params, body, actor }) => runtime.projectIntake.send(params.intakeId!, actor, parse(intakeTurn, body)), { noIdempotency: true });
  add('POST', '/api/project-intakes/:intakeId/create', ({ params, body, actor }) => {
    const input = parse(z.object({
      project: setupProjectSchema,
      launch: intakeLaunchSchema.optional(),
      repositorySlug: z.string().min(1).max(100).optional(),
      previewId: z.string().min(1).max(200).optional(),
    }).strict(), body);
    if (input.project.mode !== 'new') throw new DomainError('validation_error', m.srv_intake_invalid());
    return runtime.projectIntake.finalize(
      params.intakeId!,
      actor,
      stripUndefined({ ...input.project, launch: input.launch, repositorySlug: input.repositorySlug, previewId: input.previewId }) as IntakeCreate,
    );
  }, { noIdempotency: true });

  add('GET', '/api/live-voice', () => ({ enabled: liveVoice.enabled, provider: 'codex' }));
  add('POST', '/api/project-intakes/:intakeId/live-voice', async ({ params, body, actor, res }) => {
    const intakeId = params.intakeId!;
    const session = runtime.projectIntake.get(intakeId, actor);
    if (session.state !== 'discussing' || session.busy) throw new DomainError('conflict', m.srv_intake_busy());
    const input = parse(z.object({ id: z.uuid(), agentId: z.literal('cortex'), sdp: z.string().min(1).max(100000), voice: z.enum(['juniper', 'cove']).optional() }).strict(), body);
    const scope = `intake:${intakeId}`;
    res.once('close', () => {
      if (!res.writableFinished) {
        try { liveVoice.stop(scope, input.id); } catch { /* No session was started. */ }
      }
    });
    const epoch = runtime.publish.ownerTokenVersion;
    const result = await liveVoice.start({
      ...input,
      projectId: scope,
      agent: { id: 'cortex', name: 'Cortex', role: 'Project preparation assistant', persona: {} },
      locale: currentLocale(),
      chat: new ProjectIntakeVoice(runtime.projectIntake, intakeId, actor, currentLocale()),
    });
    if (epoch !== runtime.publish.ownerTokenVersion) {
      liveVoice.close();
      throw new DomainError('unauthorized', m.srv_core_unauthorized());
    }
    return result;
  }, { noIdempotency: true });
  add('GET', '/api/project-intakes/:intakeId/live-voice/:sessionId', ({ params, actor }) => {
    runtime.projectIntake.get(params.intakeId!, actor);
    return liveVoice.read(`intake:${params.intakeId!}`, params.sessionId!);
  });
  add('POST', '/api/project-intakes/:intakeId/live-voice/:sessionId/audio', ({ params, body, actor }) => {
    runtime.projectIntake.get(params.intakeId!, actor);
    const input = parse(z.object({ audio: z.string().max(200000).optional(), muted: z.boolean().optional() }).strict(), body);
    return liveVoice.audio(`intake:${params.intakeId!}`, params.sessionId!, input);
  }, { noIdempotency: true });
  add('DELETE', '/api/project-intakes/:intakeId/live-voice/:sessionId', ({ params, actor }) => {
    runtime.projectIntake.get(params.intakeId!, actor);
    const scope = `intake:${params.intakeId!}`;
    liveVoice.stop(scope, params.sessionId!);
    return liveVoice.read(scope, params.sessionId!);
  }, { noIdempotency: true });

  add('POST', '/api/projects/:projectId/live-voice', async ({ params, body, res, actor }) => {
    const projectId = params.projectId!;
    projects.get(projectId);
    const input = parse(z.object({
      id: z.uuid(),
      agentId: z.string().min(1).max(200),
      voice: z.enum(['juniper', 'cove']).optional(),
      conversationId: idSchema.optional(),
      autonomy: z.enum(AUTONOMY).optional(),
      workMode: z.enum(WORK_MODES).optional(),
      prompt: z.string().min(1).max(4000).optional(),
      sdp: z.string().min(1).max(100000),
    }).strict(), body);
    const agent = input.agentId === 'cortex'
      ? { id: 'cortex', name: 'Cortex', role: 'Coordinator of the Orqestria AI team', persona: {} }
      : agents.listForProject(projectId).find((a) => a.id === input.agentId);
    if (!agent) throw new DomainError('not_found', m.srv_chat_hub_agent_unknown());
    const disconnected = () => {
      if (!res.writableFinished) {
        try { liveVoice.stop(projectId, input.id); } catch { /* Startup may already have ended. */ }
      }
    };
    res.once('close', disconnected);
    const epoch = runtime.publish.ownerTokenVersion;
    const chat = new LiveVoiceChat(runtime, {
      projectId,
      conversationId: input.conversationId,
      agentId: input.agentId === 'cortex' ? null : input.agentId,
      autonomy: input.autonomy,
      workMode: input.workMode,
      actor,
    });
    const result = await liveVoice.start({ ...input, projectId, agent, locale: currentLocale(), chat });
    if (epoch !== runtime.publish.ownerTokenVersion) {
      liveVoice.close();
      throw new DomainError('unauthorized', m.srv_core_unauthorized());
    }
    return result;
  }, { noIdempotency: true });
  add('GET', '/api/projects/:projectId/live-voice/:sessionId', ({ params }) => {
    projects.get(params.projectId!);
    return liveVoice.read(params.projectId!, params.sessionId!);
  });
  add('POST', '/api/projects/:projectId/live-voice/:sessionId/audio', ({ params, body }) => {
    projects.get(params.projectId!);
    const input = parse(z.object({ audio: z.string().max(200000).optional(), muted: z.boolean().optional() }).strict(), body);
    return liveVoice.audio(params.projectId!, params.sessionId!, input);
  }, { noIdempotency: true });
  add('DELETE', '/api/projects/:projectId/live-voice/:sessionId', ({ params }) => {
    projects.get(params.projectId!);
    liveVoice.stop(params.projectId!, params.sessionId!);
    return liveVoice.read(params.projectId!, params.sessionId!);
  }, { noIdempotency: true });
}
