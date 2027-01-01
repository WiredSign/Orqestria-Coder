/** A durable discussion before any project or repository exists. */
import { intakePlanSchema, intakeLaunchSchema, type IntakePlan, type IntakeLaunch } from './projectIntakePlan.ts';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { m } from '@orqestria/i18n';
import { MAX_MESSAGE_ATTACHMENTS, type Attachment, type AttachmentStore } from './attachments.ts';
import type { Db } from './db.ts';
import { DomainError } from './errors.ts';
import { DEFAULT_EXECUTION_TIMEOUT_MS } from './execution/backend.ts';
import type { CreateProjectInput } from './setupProject.ts';

/** A whole requirements document fits in one message, and a discussion holds it with Cortex's replies. */
export const INTAKE_MESSAGE_MAX = 200_000;
const INTAKE_DISCUSSION_MAX = 600_000;
export const intakeTurn = z.object({ id: z.string().min(1).max(100), message: z.string().trim().max(INTAKE_MESSAGE_MAX), locale: z.enum(['en', 'hu', 'de']),
  attachmentIds: z.array(z.uuid()).max(MAX_MESSAGE_ATTACHMENTS).optional() }).strict().refine(turn => turn.message || turn.attachmentIds?.length);
const answer = z.object({ plan: z.unknown().optional(), reply: z.string().trim().min(1).max(8000), options: z.array(z.string().trim().min(1).max(300)).max(4), agents: z.array(z.string().min(1).max(100)).max(16).optional(), proposal: z.object({ name: z.string().trim().min(1).max(80), description: z.string().trim().min(1).max(16000), templateId: z.string().max(100).nullable().default(null) }).strict().nullable() }).strict();
export type IntakeProposal = NonNullable<z.infer<typeof answer>['proposal']>;
export interface IntakeMessage { id: string; role: 'user' | 'assistant'; text: string; options?: string[]; agents?: string[]; attachments?: Attachment[]; replyTo?: string }
export interface IntakeSession {
  id: string; actor: string; messages: IntakeMessage[]; proposal: IntakeProposal | null;
  excludedAgentIds?: string[]; busy?: boolean; progress?: 'waiting' | 'running'; plan?: IntakePlan | null; /** Why the newest plan update could not be used; the next turn is told. */ planIssue?: string; locale?: 'en' | 'hu' | 'de'; conversationId?: string;
  state: 'discussing' | 'creating' | 'created' | 'uncertain'; projectId?: string;
}
export type IntakeCreate = Extract<CreateProjectInput, { mode: 'new' }> & { repositorySlug?: string; previewId?: string; launch?: IntakeLaunch };
interface Deps {
  db: Db;
  complete: (session: IntakeSession, locale: 'en' | 'hu' | 'de', signal: AbortSignal, progress?: (stage: 'waiting' | 'running') => void, timeoutMs?: number) => Promise<unknown>;
  timeoutMs?: number;
  attachments?: Pick<AttachmentStore, 'uploadForIntake' | 'forIntake' | 'moveIntakeToProject'>;
  templates: () => string[];
  agentIds?: () => string[];
  /** Answers the Hub conversation in which the lead plans the first version, when the person asked for one. */
  initialize?: (projectId: string, session: IntakeSession, input: IntakeCreate, actor: string) => Promise<string | null>;
  create: (input: IntakeCreate, actor: string) => Promise<{ projectId: string }>;
}
/** The files the person sent in the discussion, each once. */
export const intakeFileIds = (session: IntakeSession): string[] => [...new Set(session.messages.flatMap(msg => msg.attachments ?? []).map(a => a.id))];
export class ProjectIntake {
  private readonly deps: Deps;
  private readonly running = new Map<string, { controller: AbortController; progress: 'waiting' | 'running' }>();
  private stopped = false;
  constructor(deps: Deps) { this.deps = deps; }
  start(actor: string): IntakeSession {
    const s: IntakeSession = { id: randomUUID(), actor, messages: [], proposal: null, state: 'discussing' };
    this.save(s); return s;
  }
  get(id: string, actor: string): IntakeSession {
    const row = this.deps.db.prepare('SELECT value FROM settings WHERE key = ?').get(`project-intake:${id}`) as { value: string } | undefined;
    if (!row) throw new DomainError('not_found', m.srv_intake_missing());
    const s = JSON.parse(row.value) as IntakeSession;
    if (s.actor !== actor) throw new DomainError('not_found', m.srv_intake_missing());
    return { ...s, busy: this.running.has(id), progress: this.running.get(id)?.progress };
  }
  private save(s: IntakeSession): void {
    this.deps.db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run(`project-intake:${s.id}`, JSON.stringify(s), new Date().toISOString());
  }
  /** A file for the discussion, sent with a later message. One discussion holds what one Hub message can carry on. */
  async attach(id: string, actor: string, file: { name: string; mime: string; bytes: Buffer }): Promise<Attachment> {
    const s = this.get(id, actor);
    if (this.stopped || s.state !== 'discussing' || !this.deps.attachments) throw new DomainError('conflict', m.srv_intake_busy());
    if (this.deps.attachments.forIntake(id).length >= MAX_MESSAGE_ATTACHMENTS) throw new DomainError('validation_error', m.srv_intake_file_limit({ max: MAX_MESSAGE_ATTACHMENTS }));
    return this.deps.attachments.uploadForIntake(id, file, actor);
  }
  async send(id: string, actor: string, raw: z.infer<typeof intakeTurn>): Promise<IntakeSession> {
    const parsed = intakeTurn.safeParse(raw);
    if (!parsed.success) throw new DomainError('validation_error', m.srv_intake_invalid());
    const input = parsed.data, s = this.get(id, actor);
    s.locale = input.locale;
    if (this.stopped || s.state !== 'discussing' || this.running.has(id)) throw new DomainError('conflict', m.srv_intake_busy());
    const previous = s.messages.find(msg => msg.id === input.id);
    if (previous && (previous.role !== 'user' || previous.text !== input.message)) throw new DomainError('conflict', m.srv_intake_invalid());
    if (s.messages.some(msg => msg.replyTo === input.id)) return s;
    if (!previous) {
      if (s.messages.length >= 80 || JSON.stringify(s.messages).length + input.message.length > INTAKE_DISCUSSION_MAX) throw new DomainError('validation_error', m.srv_intake_limit());
      const held = input.attachmentIds?.length ? this.deps.attachments?.forIntake(id) ?? [] : [];
      const attachments = (input.attachmentIds ?? []).map(fileId => {
        const file = held.find(a => a.id === fileId);
        if (!file) throw new DomainError('not_found', m.srv_chat_attachment_not_found(), { attachmentId: fileId });
        return file;
      });
      s.messages.push({ id: input.id, role: 'user', text: input.message, ...(attachments.length ? { attachments } : {}) }); this.save(s);
    }
    const controller = new AbortController(), state = { controller, progress: 'running' as 'waiting' | 'running' };
    this.running.set(id, state);
    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => controller.abort(), timeoutMs);
    const progress = (stage: 'waiting' | 'running') => {
      if (controller.signal.aborted) return;
      state.progress = stage;
      clearTimeout(timer);
      // Capacity waiting performs no model work. The monitor wakes the same request;
      // shutdown still cancels it, and actual execution keeps its existing bound.
      timer = stage === 'running' ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
    };
    try {
      const output = await new Promise<unknown>((resolve, reject) => {
        const abort = () => reject(new DomainError('conflict', m.srv_intake_timeout()));
        controller.signal.addEventListener('abort', abort, { once: true });
        this.deps.complete(s, input.locale, controller.signal, progress, timeoutMs).then(resolve, reject).finally(() => controller.signal.removeEventListener('abort', abort));
      });
      if (controller.signal.aborted) throw new DomainError('conflict', m.srv_intake_timeout());
      const result = answer.safeParse(output);
      if (!result.success || (result.data.proposal?.templateId && !this.deps.templates().includes(result.data.proposal.templateId))) throw new DomainError('conflict', m.srv_intake_invalid());
      // A plan that cannot be used does not take the reply with it: the last plan stays and the next turn repairs it.
      const planned = intakePlanSchema.nullable().optional().safeParse(result.data.plan);
      const plan = planned.data;
      if (!planned.success) {
        s.planIssue = planned.error.issues.slice(0, 10).map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ').slice(0, 1000);
        console.log(`project intake: plan update not usable (${s.planIssue})`); // i18n-ignore: runtime log line
      } else if (plan) delete s.planIssue;
      if (plan) {
        const allowed = new Set(this.deps.agentIds?.() ?? []);
        const ids = [...plan.team.map(member => member.agentId), ...(plan.leader ? [plan.leader.agentId] : [])];
        if (ids.some(id => !allowed.has(id))) throw new DomainError('conflict', m.srv_intake_invalid());
        s.plan = plan;
        s.plan.team = s.plan.team.filter(a => !s.excludedAgentIds?.includes(a.agentId));
        if (s.plan.leader && s.excludedAgentIds?.includes(s.plan.leader.agentId)) s.plan.leader = null;
      }
      // The agents a reply introduces are shown as cards; one the registry does not hold is left out, not fatal.
      const known = new Set(this.deps.agentIds?.() ?? []);
      const agents = [...new Set(result.data.agents ?? [])].filter(agentId => known.has(agentId));
      s.messages.push({ id: randomUUID(), role: 'assistant', text: result.data.reply, options: result.data.options, ...(agents.length ? { agents } : {}), replyTo: input.id });
      s.proposal = result.data.proposal; this.save(s); return s;
    } finally { clearTimeout(timer); this.running.delete(id); }
  }
  removeTeamMember(id: string, actor: string, agentId: string): IntakeSession {
    const s = this.get(id, actor);
    if (this.stopped || s.state !== 'discussing' || this.running.has(id)) throw new DomainError('conflict', m.srv_intake_busy());
    if (!s.plan || (!s.plan.team.some(a => a.agentId === agentId) && s.plan.leader?.agentId !== agentId && !s.excludedAgentIds?.includes(agentId))) throw new DomainError('validation_error', m.srv_intake_invalid());
    s.excludedAgentIds = [...new Set([...(s.excludedAgentIds ?? []), agentId])];
    s.plan.team = s.plan.team.filter(a => a.agentId !== agentId);
    if (s.plan.leader?.agentId === agentId) s.plan.leader = null;
    this.save(s); return s;
  }
  recordSpeech(id: string, actor: string, messageId: string, text: string): void {
    const s = this.get(id, actor);
    if (s.state !== 'discussing' || this.running.has(id)) throw new DomainError('conflict', m.srv_intake_busy());
    if (s.messages.some(msg => msg.id === messageId)) return;
    if (s.messages.length >= 80 || JSON.stringify(s.messages).length + text.length > INTAKE_DISCUSSION_MAX) throw new DomainError('validation_error', m.srv_intake_limit());
    s.messages.push({ id: messageId, role: 'user', text: text.slice(0, INTAKE_MESSAGE_MAX) }); this.save(s);
  }
  async finalize(id: string, actor: string, input: IntakeCreate): Promise<{ projectId: string; conversationId?: string }> {
    const s = this.get(id, actor);
    if (s.state === 'created' && s.projectId) return { projectId: s.projectId, ...(s.conversationId ? { conversationId: s.conversationId } : {}) };
    if (s.state === 'creating' || s.state === 'uncertain') throw new DomainError('conflict', m.srv_intake_uncertain());
    if (this.stopped || this.running.has(id) || !s.proposal) throw new DomainError('conflict', m.srv_intake_busy());
    if (input.launch) {
      const parsed = intakeLaunchSchema.safeParse(input.launch);
      if (!parsed.success || (parsed.data.createTask && !s.plan)) throw new DomainError('validation_error', m.srv_intake_invalid());
      input = { ...input, launch: parsed.data };
    }
    if (s.excludedAgentIds?.length) {
      input = { ...input, agentIds: (input.agentIds ?? s.plan?.team.map(a => a.agentId) ?? []).filter(id => !s.excludedAgentIds!.includes(id)),
        ...(input.projectLead?.agentId && s.excludedAgentIds.includes(input.projectLead.agentId) ? { projectLead: { ...input.projectLead, agentId: null } } : {}) };
    }
    s.state = 'creating'; this.save(s);
    try {
      const result = await this.deps.create(input, actor);
      s.projectId = result.projectId; this.save(s);
      this.deps.attachments?.moveIntakeToProject(id, intakeFileIds(s), result.projectId);
      const conversationId = await this.deps.initialize?.(result.projectId, s, input, actor);
      if (conversationId) s.conversationId = conversationId;
      s.state = 'created'; this.save(s); return { ...result, ...(conversationId ? { conversationId } : {}) };
    } catch (error) {
      s.state = !s.projectId && error instanceof DomainError && (error.details?.creationOutcome === 'rolled_back' || error.details?.creationOutcome === 'not_started')
        ? 'discussing' : 'uncertain';
      this.save(s); throw error;
    }
  }
  stop(): void { this.stopped = true; for (const state of this.running.values()) state.controller.abort(); }
}
