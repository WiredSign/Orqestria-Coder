/** Run-scoped expert consultation. The host binds authority; tool arguments never choose a project or execution. */
import { toolInputSchema } from '../mcpSchema.ts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { m } from '@orqestria/i18n';
import { parseJsonLines, redact, type ProviderId } from '@orqestria/providers';
import type { ExecutionResult } from '../execution/backend.ts';
import type { Agent } from '../agents.ts';
import { transaction, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { ImageRunScope } from '../images/service.ts';
import type { JsonRpcResponse } from '../internalMcp.ts';
import type { KnowledgeStore } from '../knowledge.ts';
import { roadmapTaskFingerprint, type RoadmapRunAccess } from '../roadmap/agentMcp.ts';
import type { WorkItem } from '../workItems.ts';
import { projectDecidedAnswer } from './reviewDecisions.ts';
import { DECISION_CLASS_RULE } from '../knowledgeDecisions.ts';
import { EXPERT_CONTEXT_LEVELS, type ExpertContextLevel, type ExpertContextSnapshot } from './expertContext.ts';

export const EXPERT_MCP_NAME = 'orqestria_expert';
export const EXPERT_MCP_PATH = '/api/mcp/expert';
export const EXPERT_RUN_TOKEN_ENV = 'ORQESTRIA_EXPERT_RUN_TOKEN';
export const EXPERT_ROLES = ['draft', 'spec', 'opinion', 'unblock'] as const;
export type ExpertRole = typeof EXPERT_ROLES[number];
export interface ExpertRunBinding { runId: string; attemptId: string; role: 'lead'; taskFingerprint: string; host: true; signal?: AbortSignal }
export interface ExpertRunScope extends ImageRunScope { expert?: ExpertRunBinding }
export interface ExpertAgentContext {
  readonly projectId: string; readonly workItemId: string; readonly runId: string; readonly attemptId: string;
  readonly agentId: string; readonly provider: ProviderId; readonly role: 'lead'; readonly mode: 'workspace_write';
}
export interface ExecuteExpertInput {
  projectId: string; workItemId: string; runId: string; attemptId: string; leadAgentId: string; leadExecutionId: string;
  taskFingerprint: string; cwd: string; consultId: string; expertAgentId: string; role: ExpertRole; question: string;
  contextLevel: ExpertContextLevel; context?: string; questionId: string; round: number; signal: AbortSignal;
  /** Fires when the lead waits on this consultation and lends it its provider slot; absent, the expert takes its own. */
  leadWaits?: AbortSignal;
}
/** Host-observed failure evidence, never a request for more authority or a model-authored result. */
export interface ExpertExecutionFailure {
  errorClass: string; diagnostic: string; exitCode?: number | null; timedOut?: boolean; cancelled?: boolean;
  deniedCapabilities?: Array<{ action: string; displayName?: string }>;
}
export interface ExecuteExpertResult { cancelled?: boolean; answer: string | null; error?: string; failure?: ExpertExecutionFailure; durationMs: number; executionIds?: string[] }
export interface ExpertAgentDeps {
  db: Db; knowledge: KnowledgeStore; executeExpert(input: ExecuteExpertInput): Promise<ExecuteExpertResult>;
  now?: () => number; tokenTtlMs?: number; expertTimeoutMs?: number;
}
export interface ExpertRunAccess extends RoadmapRunAccess { claudeEnv: Record<string, string>; turnTimeoutSec?: number }
export interface ExpertConsultRecord {
  id: string; expertAgentId: string; agent: string; leadExecutionId: string; role: ExpertRole; question: string;
  /** Missing on records created before explicit context levels; those used goals. */
  contextLevel?: ExpertContextLevel; context?: string; contextSnapshot?: ExpertContextSnapshot;
  questionId: string; questionFingerprint: string; round: number; source: 'mcp' | 'fallback';
  outcome: 'running' | 'answered' | 'failed' | 'timed_out' | 'cancelled' | 'interrupted' | 'deferred';
  startedAt: string; finishedAt?: string; durationMs: number; answer?: string | null; error?: string; failure?: ExpertExecutionFailure; executionIds?: string[];
}
export interface ExpertConsultationResult {
  answer: string | null; agent: string; questionId: string; round: number; roundsLeft: number;
  error?: string; failure?: ExpertExecutionFailure; decided?: true; toPerson?: true; decideNow?: true; instruction?: string; pending?: true; consultId?: string;
  /** Owner categories the question's wording touches while the lead declared it technical: the lead decides whether its next step needs the owner. */
  caution?: OwnerCategory[];
}
export interface ExpertFallbackScope { projectId: string; workItemId: string; runId: string; attemptId: string; leadAgentId: string; leadExecutionId: string; taskFingerprint: string; host: true }
interface Limits { settings: { maxRoundsPerQuestion: number }; maxConsults: number }
/** A consultation in flight: several run at once, and the lead's own slot is lent to one of them while the lead waits on it. */
interface Running { attemptId: string; controller: AbortController; loan: AbortController; wanted: boolean; result?: Promise<ExpertConsultationResult> }
interface Session {
  ctx: ExpertAgentContext; cwd: string; taskFingerprint: string; contract: string; expires: number; signal?: AbortSignal;
  executionId: string | null; lifetime: AbortController; requests: Map<string | number, AbortController>; release: () => void;
}
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Project only diagnostic protocol fields, never native tool arguments, session IDs or full transcripts. */
export function expertExecutionFailure(result: Pick<ExecutionResult, 'errorClass' | 'log' | 'stderr' | 'exitCode' | 'timedOut' | 'cancelled'> | undefined, errorClass?: string): ExpertExecutionFailure {
  const diagnostics: string[] = [], deniedCapabilities: NonNullable<ExpertExecutionFailure['deniedCapabilities']> = [];
  const safe = (value: string, limit: number) => redact(value).slice(0, limit);
  const visit = (raw: unknown, depth = 0): void => {
    if (!record(raw) || depth > 3) return;
    for (const key of ['message', 'stderr', 'error']) if (typeof raw[key] === 'string') diagnostics.push(safe(raw[key], 4000));
    // These are native CLI protocol fields; no decision is inferred from a diagnostic's prose.
    for (const key of ['denied_actions', 'permission_denials']) {
      const denied = raw[key];
      if (!Array.isArray(denied)) continue;
      for (const entry of denied) {
        if (!record(entry) || deniedCapabilities.length >= 16) continue;
        const action = typeof entry.action === 'string' ? entry.action : typeof entry.tool_name === 'string' ? entry.tool_name : null;
        if (!action) continue;
        deniedCapabilities.push({ action: safe(action, 120), ...(typeof entry.display_name === 'string' ? { displayName: safe(entry.display_name, 120) } : {}) });
      }
    }
    for (const key of ['result', 'error', 'step_update']) visit(raw[key], depth + 1);
  };
  const source = result?.log ?? '', start = Math.max(0, source.length - 100_000);
  const lines = source.slice(start).split('\n');
  // Discard our own partial first record. Earlier process limits can leave fragments too:
  // only complete native JSON records and the separately supplied stderr establish their source.
  if (start > 0 && source[start - 1] !== '\n') lines.shift();
  for (const event of parseJsonLines(lines.join('\n'))) if (typeof event.raw !== 'string') visit(event.raw);
  if (result?.stderr) diagnostics.push(redact(result.stderr).slice(-4000));
  return { errorClass: safe(result?.errorClass ?? errorClass ?? 'unknown', 120), diagnostic: diagnostics.join('\n').slice(-4000),
    ...(result ? { exitCode: result.exitCode, timedOut: result.timedOut, cancelled: result.cancelled } : {}),
    ...(deniedCapabilities.length ? { deniedCapabilities } : {}) };
}
const invalid = () => new DomainError('validation_error', m.srv_expert_invalid());
const unauthorized = () => new DomainError('unauthorized', m.srv_expert_unauthorized());
/**
 * The business field a lead names when it files a question for the owner (owner, 2026-11-05). The lead understands the
 * question, so its field decides at the task's level (levels.ts), not the question's words; a craft (design, code, tests,
 * workflow) is never one of them.
 */
export const OWNER_FIELDS = ['money', 'publish', 'live_data', 'privacy', 'legal', 'access', 'scope', 'direction'] as const;
export type OwnerField = typeof OWNER_FIELDS[number];
/**
 * What makes a stop the speaker raised the person's (goal execution design §2.2): a business field, or `asked` when the
 * person said in this conversation that they want to decide it themselves. Any other stop is the agents'.
 */
export const GATE_FIELDS = [...OWNER_FIELDS, 'asked'] as const;
export type GateField = typeof GATE_FIELDS[number];
/**
 * The answers an owner question offers the person, as the lead writes them for someone who is not a developer
 * (executionPolicy.ts PERSON_QUESTION_RULE): what they pick, what it means for them, and on the one the lead would take
 * itself, why. The card stars that one and adds the way to leave it to the team, which takes it (chat/ownerQuestion.ts),
 * so the lead gives the real alternatives only.
 */
export const personChoicesSchema = z.array(z.object({
  label: z.string().trim().min(1).max(80).describe('The answer as the person picks it, in their language: a few plain words.'),
  means: z.string().trim().min(1).max(240).describe('One plain sentence: what this answer means for the person.'),
  recommend: z.string().trim().min(1).max(240).optional().describe('Only on the one answer you would take yourself: one plain sentence why, for the person.'),
}).strict()).min(2).max(3)
  // The card stars the lead's own pick and says why: with none or two, the star would be a guess.
  .refine(choices => choices.filter(choice => choice.recommend).length === 1);
export type PersonChoice = { label: string; means?: string; recommend?: string };
const expertSchema = z.object({ agent: z.string().trim().min(1).max(100), role: z.enum(EXPERT_ROLES), contextLevel: z.enum(EXPERT_CONTEXT_LEVELS).default('goals'), class: z.enum(['technical', 'owner']), ownerField: z.enum(OWNER_FIELDS).optional(), question: z.string().trim().min(1).max(4000), context: z.string().trim().max(24000).optional(), questionId: z.string().min(3).max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional(),
  matters: z.string().trim().min(1).max(300).optional().describe('Owner questions only: one plain sentence on why this decision matters to the person.'),
  choices: personChoicesSchema.optional().describe('Owner questions only: 2 or 3 answers the person picks from; exactly one carries recommend.'),
  background: z.boolean().optional().describe('Technical questions: return at once with a consultId and collect the answer later with expert_answer.') }).strict().refine(value => value.contextLevel !== 'question' || !value.context, { path: ['context'] })
  // An owner question names its business field; one that cannot name one is a technical question for a teammate.
  .refine(value => value.class !== 'owner' || value.ownerField !== undefined, { path: ['ownerField'] })
  // The person answers an owner question by picking: without the lead's own answers the card could only say "stuck".
  .refine(value => value.class !== 'owner' || value.choices !== undefined, { path: ['choices'] })
  // What is at stake is the first thing the person reads: one question field alone left it out.
  .refine(value => value.class !== 'owner' || value.matters !== undefined, { path: ['matters'] });
export type ExpertQuestion = z.infer<typeof expertSchema>;
const answerSchema = z.object({ consultId: z.string().trim().min(1).max(80) }).strict();
/** The owner-reserved categories; an allowance can lift exactly one of them (workflow/allowances.ts: access). */
export type OwnerCategory = 'money' | 'access' | 'policy' | 'data' | 'privacy' | 'scope';
/** Fixed owner-reserved categories in the three product languages; no model can waive this check. */
const OWNER_DECISION_PATTERNS: ReadonlyArray<readonly [OwnerCategory, RegExp]> = [
  ['money', /\b(?:buy|purchase|subscribe|spend|pay for|paying for|payments? for|new (?:paid plan|subscription|licen[cs]e)|monthly subscription|running costs?|operating costs?)\b/iu],
  ['money', /\b(?:change|increase|set|raise)\b.{0,40}\b(?:price|pricing|budget|spending|licen[cs]e)\b/iu],
  ['access', /\b(?:grant|revoke|give|restrict|expand|relax)\b.{0,60}\b(?:access|permissions?)\b|\bchange\b.{0,50}\baccess policy\b/iu],
  ['policy', /\bchange\b.{0,50}\b(?:security|privacy) policy\b/iu],
  ['access', /\b(?:disable|bypass|remove)\b.{0,50}\b(?:authentication|authorization|security (?:control|check)|access restriction)\b/iu],
  ['data', /\b(?:delete|reset|truncate|drop|destroy|wipe)\b.{0,50}\b(?:data|database|volume|table|records)\b/iu],
  ['privacy', /\b(?:collect|share|publish|expose|retain|sell)\b.{0,50}\b(?:personal data|private data|credentials)/iu],
  ['scope', /\b(?:change|expand)\b.{0,30}\b(?:public api|public interface|scope|acceptance criteria)|\b(?:outside|beyond)\b.{0,30}\b(?:agreed|current|original)\b.{0,20}\b(?:scope|acceptance)/iu],
  ['money', /fizess|fizetn|vásárol|előfizess|új előfizetés|üzemeltetési költség|(?:emelj|növel|módosít).{0,40}(?:költség|árképzés|árazás|költségkeret)/iu],
  ['data', /(?:töröl|törl|visszaáll|nulláz).{0,50}(?:adat|adatbázis)|(?:adat|adatbázis).{0,50}(?:törl|visszaáll|nulláz)/iu],
  ['access', /(?:adjun|engedélyezz|módosíts|bővíts).{0,60}(?:jogosultság|hozzáférés)|(?:kikapcsol|megkerül|eltávolít).{0,50}(?:hitelesít|biztonsági ellenőrz)/iu],
  ['privacy', /(?:nyilvánossá|megossz).{0,50}(?:személyes adat|privát adat)/iu],
  ['scope', /(?:bővíts|módosíts).{0,50}(?:hatókör|terjedelm|elfogadási kritérium)/iu],
  ['money', /kaufen|bezahlen|abonnieren|neues abonnement|neue lizenz|betriebskosten|(?:ändern|erhöhen).{0,40}(?:preis|budget|kosten)|(?:preis|budget|kosten).{0,40}(?:ändern|erhöhen)/iu],
  ['data', /(?:daten|datenbank).{0,50}(?:lösch|zurücksetz)|(?:lösch|zurücksetz).{0,50}(?:daten|datenbank)/iu],
  ['access', /(?:gewähr|entzieh|erweiter).{0,60}(?:zugriff|berechtigung)|(?:zugriff|berechtigung).{0,60}(?:gewähr|entzieh|erweiter)|(?:deaktivier|umgeh).{0,50}(?:authentifiz|autorisier|sicherheitskontroll)/iu],
  ['privacy', /(?:veröffentlich|weitergeb).{0,50}personenbezogene daten/iu],
  ['scope', /(?:umfang|akzeptanzkriterien).{0,40}(?:erweiter|änder)/iu],
];
/** Whether the text names an owner-reserved decision; `except` leaves out the categories an allowance already checked. */
export function isOwnerQuestion(text: string, options: { except?: readonly OwnerCategory[] } = {}): boolean {
  const normalized = text.normalize('NFKC');
  return OWNER_DECISION_PATTERNS.some(([category, pattern]) => !options.except?.includes(category) && pattern.test(normalized));
}
/** The owner categories a question's wording touches (a backstop: it adds a caution, the declared class decides). */
function ownerCategories(args: Pick<ExpertQuestion, 'question' | 'context'>): OwnerCategory[] {
  const text = [args.question,args.context ?? ''].join('\n').normalize('NFKC');
  return [...new Set(OWNER_DECISION_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([category]) => category))];
}
/** Model input (not translated): the one check of a direction question before it stops the run (as directionConfirmPrompt). */
const DIRECTION_CHECK = `This question is filed as an owner decision of field direction, which stops the run until the person answers. ${DECISION_CLASS_RULE} How the work is checked, who or what checks it, and what replaces a check that cannot run here are technical_direction. If it is technical, decide it yourself, record the decision and go on. Only if it stays a business decision of the owner, ask again with the same questionId.`;
/** Model input (not translated): what the lead does with a caution. */
const CAUTION_NOTE = (categories: OwnerCategory[]) => `Orqestria noticed wording about ${categories.join(', ')} in this question. A teammate's view decides nothing for the owner: if your next step itself decides one of these for the owner (not only mentions it), ask again with class owner and its ownerField. The step gates still stop any such effect.`;
function cautioned(args: ExpertQuestion, result: ExpertConsultationResult): ExpertConsultationResult {
  if (args.class === 'owner' || result.toPerson) return result;
  const caution = ownerCategories(args);
  if (!caution.length) return result;
  return {...result,caution,instruction:[result.instruction,CAUTION_NOTE(caution)].filter(Boolean).join(' ')};
}
/** Where the owner patterns of one category match, as spans of the text's NFKC form. */
export function ownerSpans(text: string, category: OwnerCategory): Array<{ start: number; end: number }> {
  const normalized = text.normalize('NFKC');
  return OWNER_DECISION_PATTERNS.filter(([own]) => own === category).flatMap(([, pattern]) => [...normalized.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))]
    .map((match) => ({ start: match.index, end: match.index + match[0].length })));
}
export function expertQuestionFingerprint(question: string): string {
  return createHash('sha256').update(question.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()).digest('hex');
}
/** Model input, so English only (packages/i18n/README.md): the lead answers the person in their own language. */
const ASK_DESCRIPTION = "Ask one active teammate about the current task. Choose role draft, spec, opinion or unblock separately from contextLevel. question gives only the question and generic role instructions; omit context and use it for an independent opinion. goals (default) adds project business goals, the Roadmap and optional factual context, without run history or repository access; use it for drafts and specifications guided by the goals. run adds the task, its complete relevant history and read-only repository access; use it for evidence-based opinions and unblocking. Declare technical or owner class. owner is only for a business decision, and it names its ownerField: money, publish, live_data, privacy, legal, access, scope or direction. A question of craft (design, code, tests, tools, workflow) is technical: ask the teammate whose role covers it. Reuse a stable questionId across levels and rounds. Technical ledger answers are reused except at question level. Consultations on different questions can run at the same time; a follow-up waits for its earlier round. Failed rounds count toward the task's limits and changing levels never resets them. Owner decisions return to the person. With background true the call returns at once with a consultId; keep working and fetch the answer with expert_answer before you finish.";
const ANSWER_DESCRIPTION = "Fetch the answer of a consultation you started with background true. Waits until the teammate answers; call it when you need the answer, and before you finish your turn: an uncollected consultation is cancelled when your turn ends.";
export function expertAgentTools() {
  return [{ name: 'ask_expert', description: ASK_DESCRIPTION, inputSchema: toolInputSchema(expertSchema, { io: 'input' }), annotations: { readOnlyHint: false, destructiveHint: false } },
    { name: 'expert_answer', description: ANSWER_DESCRIPTION, inputSchema: toolInputSchema(answerSchema, { io: 'input' }), annotations: { readOnlyHint: true, destructiveHint: false } }];
}

export class ExpertAgentBroker {
  private readonly sessions = new Map<string, Session>();
  private port: number | null = null;
  /** By consult id; a settled consultation is read from its record. */
  private readonly running = new Map<string, Running>();
  private readonly d: ExpertAgentDeps;
  constructor(deps: ExpertAgentDeps) { this.d = deps; }
  private now(): number { return this.d.now?.() ?? Date.now(); }
  listening(port: number): void { if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid(); this.port = port; }
  availableFor(provider: ProviderId): boolean { return this.port !== null && ['codex', 'claude-code', 'antigravity'].includes(provider); }
  close(): void { for (const session of [...this.sessions.values()]) session.release(); this.port = null; }
  runAccess(agent: Agent, projectId: string, cwd: string, scope: ExpertRunScope): ExpertRunAccess | null {
    const binding = scope.expert;
    if (!binding || binding.host !== true || binding.role !== 'lead' || !this.availableFor(agent.provider) || scope.mode !== 'workspace_write' || scope.owner.type !== 'work_item' || binding.signal?.aborted) return null;
    const ctx: ExpertAgentContext = Object.freeze({ projectId, workItemId: scope.owner.workItemId, runId: binding.runId, attemptId: binding.attemptId, agentId: agent.id, provider: agent.provider, role: 'lead', mode: 'workspace_write' });
    const active = this.active(ctx);
    if (!active || this.taskFingerprint(ctx) !== binding.taskFingerprint) return null;
    for (const old of [...this.sessions.values()]) if (old.expires <= this.now()) old.release();
    const token = randomBytes(32).toString('base64url');
    const lifetime = new AbortController(), ttl = this.d.tokenTtlMs ?? 6 * 60 * 60_000;
    const release = () => { this.sessions.delete(token); clearTimeout(expiry); binding.signal?.removeEventListener('abort', release); lifetime.abort(); };
    const expiry = setTimeout(release,ttl); expiry.unref();
    const session: Session = { ctx, cwd, taskFingerprint: binding.taskFingerprint, contract: active.contract, expires: this.now() + ttl, signal: binding.signal, executionId: this.execution(ctx)?.id ?? null, lifetime, requests: new Map(), release };
    this.sessions.set(token, session); binding.signal?.addEventListener('abort', release, { once: true });
    const url = `http://127.0.0.1:${this.port}${EXPERT_MCP_PATH}`, tools = ['ask_expert', 'expert_answer'];
    const timeoutMs = (this.d.expertTimeoutMs ?? 20 * 60_000) + 60_000;
    const turnTimeoutSec = Math.ceil(timeoutMs / 1000);
    return {
      server: { name: EXPERT_MCP_NAME, builtin: true, tools, instruction: 'Ask one active teammate only when its answer helps the current task. Choose role draft, spec, opinion or unblock separately from contextLevel. question gives only the question and generic role instructions: use it for an independent view and omit context. goals (the default) adds project business goals and the Roadmap, plus optional factual context, without run history or repository access: use it for goal-based drafts and specifications. run adds this task, its complete relevant history and read-only repository access: use it for evidence-based opinions and unblocking. Keep the same questionId across levels and rounds; changing contextLevel never resets limits. Question-level consultations obtain a fresh view instead of reusing a technical ledger answer. Experts cannot write, ask another expert, change permissions or authorize owner decisions. Mark a question owner only for a business decision and name its ownerField (money, publish, live_data, privacy, legal, access, scope or direction); an owner question reaches the person as you write it: write question, matters (one sentence: why the decision matters to them) and 2 or 3 choices (label: the answer they pick, means: what it means for them, and on the one you would take yourself recommend: one sentence why) in plain words for someone who is not a developer, in the language of their messages; design, code, tests, tools and workflow are technical and go to the teammate whose role covers them. After a limit, decide technical questions and record the decision; stop for owner questions. To keep working while a teammate thinks, ask with background true and collect the answer with expert_answer when you need it and before you finish; an uncollected consultation is cancelled when your turn ends.' },
      claude: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } }, // i18n-ignore: HTTP header
      claudeEnv: { MCP_TOOL_TIMEOUT: String(timeoutMs) },
      codex: { define: { [EXPERT_MCP_NAME]: { url, bearerTokenEnvVar: EXPERT_RUN_TOKEN_ENV, toolTimeoutSec: turnTimeoutSec, approveTools: tools } }, env: { [EXPERT_RUN_TOKEN_ENV]: token } },
      antigravity: { servers: { [EXPERT_MCP_NAME]: { definition: { serverUrl: url, headers: { Authorization: `Bearer ${token}` } }, tools } } }, // i18n-ignore: HTTP header
      turnTimeoutSec,
      release,
    };
  }
  private active(ctx: ExpertAgentContext): { contract: string; limits: Limits } | null {
    if (!this.d.db.isOpen) return null;
    const row = this.d.db.prepare(`SELECT r.phases,r.current_phase_index,r.dynamic_contract AS run_contract,w.dynamic_contract AS item_contract,p.settings,g.system
      FROM runs r JOIN phase_attempts a ON a.run_id=r.id JOIN work_items w ON w.id=r.work_item_id JOIN projects p ON p.id=r.project_id JOIN agents g ON g.id=?
      WHERE r.id=? AND a.id=? AND r.project_id=? AND r.work_item_id=? AND w.project_id=r.project_id AND r.state='active' AND p.status='active' AND g.active=1
        AND w.archived_at IS NULL AND w.deleted_at IS NULL AND w.state NOT IN ('cancelled','done') AND a.state IN ('preparing','executing')
        AND a.phase='dynamic' AND a.lead_agent_id=?
        AND a.attempt=(SELECT MAX(n.attempt) FROM phase_attempts n WHERE n.run_id=r.id AND n.phase=a.phase)`)
      .get(ctx.agentId,ctx.runId,ctx.attemptId,ctx.projectId,ctx.workItemId,ctx.agentId) as { phases: string; current_phase_index: number; run_contract: string | null; item_contract: string | null; settings: string; system: string | null } | undefined;
    if (!row?.run_contract || row.run_contract !== row.item_contract) return null;
    try {
      const settings = JSON.parse(row.settings) as { inactiveAgentIds?: string[] };
      if (!row.system && settings.inactiveAgentIds?.includes(ctx.agentId)) return null;
      if (JSON.parse(row.phases)[row.current_phase_index] !== 'dynamic') return null;
      const limits = JSON.parse(row.run_contract) as Limits;
      if (!Number.isInteger(limits.settings?.maxRoundsPerQuestion) || limits.settings.maxRoundsPerQuestion < 1 || limits.settings.maxRoundsPerQuestion > 3 || !Number.isInteger(limits.maxConsults) || limits.maxConsults < 0) return null;
      return { contract: row.run_contract, limits };
    } catch { return null; }
  }
  private taskFingerprint(ctx: ExpertAgentContext): string | null {
    const item = this.d.db.prepare('SELECT project_id AS projectId,parent_id AS parentId,type,title,description,acceptance FROM work_items WHERE id=? AND project_id=?').get(ctx.workItemId,ctx.projectId) as (Pick<WorkItem,'projectId'|'parentId'|'type'|'title'|'description'> & {acceptance: string}) | undefined;
    try { return item ? roadmapTaskFingerprint({ ...item, acceptance: JSON.parse(item.acceptance) as string[] }) : null; } catch { return null; }
  }
  private execution(ctx: ExpertAgentContext, finished = false): { id: string } | undefined {
    const row = this.d.db.prepare(`SELECT id,state FROM executions WHERE project_id=? AND run_id=? AND attempt_id=? AND agent_id=? AND role='lead' AND provider=? AND mode='workspace_write' ORDER BY started_at DESC,rowid DESC LIMIT 1`).get(ctx.projectId,ctx.runId,ctx.attemptId,ctx.agentId,ctx.provider) as { id: string; state: string } | undefined;
    return row && (row.state === 'running' || (finished && row.state === 'succeeded')) ? row : undefined;
  }
  private valid(session: Session): boolean {
    const active = this.active(session.ctx);
    if (session.lifetime.signal.aborted || session.expires <= this.now() || session.signal?.aborted || !active || active.contract !== session.contract || this.taskFingerprint(session.ctx) !== session.taskFingerprint) { session.release(); return false; }
    const execution = this.execution(session.ctx);
    if (!execution || (session.executionId !== null && execution.id !== session.executionId)) { session.release(); return false; }
    session.executionId = execution.id; return true;
  }
  contextFor(token: string): ExpertAgentContext | null { const session = this.sessions.get(token); return session && this.valid(session) ? session.ctx : null; }
  private session(ctx: ExpertAgentContext): Session {
    const session = [...this.sessions.values()].find(value => value.ctx === ctx);
    if (!session || !this.valid(session)) throw unauthorized();
    return session;
  }
  private parse(input: unknown): ExpertQuestion {
    if (!record(input) || JSON.stringify(input).length > 32_000) throw invalid();
    const parsed = expertSchema.safeParse(input); if (!parsed.success) throw invalid(); return parsed.data;
  }
  private expert(ctx: ExpertAgentContext, name: string): { id: string; name: string } {
    const agents = this.d.db.prepare('SELECT id,name FROM agents WHERE active=1 AND system IS NULL AND (id=? OR lower(name)=lower(?))').all(name,name) as Array<{ id: string; name: string }>;
    const project = this.d.db.prepare('SELECT settings FROM projects WHERE id=?').get(ctx.projectId) as { settings: string };
    const inactive = (JSON.parse(project.settings) as { inactiveAgentIds?: string[] }).inactiveAgentIds ?? [];
    const eligible = agents.filter(agent => agent.id !== ctx.agentId && !inactive.includes(agent.id));
    if (eligible.length !== 1) throw new DomainError('forbidden', m.srv_expert_ineligible());
    return eligible[0]!;
  }
  private mutateSelection(attemptId: string, mutate: (selection: Record<string, unknown>) => Record<string, unknown>): void {
    if (!this.d.db.isOpen) return;
    transaction(this.d.db, () => {
      const row = this.d.db.prepare('SELECT selection FROM phase_attempts WHERE id=?').get(attemptId) as { selection: string } | undefined;
      if (row) this.d.db.prepare('UPDATE phase_attempts SET selection=?,updated_at=? WHERE id=?').run(JSON.stringify(mutate(JSON.parse(row.selection) as Record<string, unknown>)),new Date(this.now()).toISOString(),attemptId);
    });
  }
  private append(ctx: ExpertAgentContext, consult: ExpertConsultRecord): void {
    this.mutateSelection(ctx.attemptId, selection => ({ ...selection, dynamicConsults: [...(selection.dynamicConsults as ExpertConsultRecord[] | undefined ?? []), consult] }));
  }
  private finish(ctx: ExpertAgentContext, id: string, patch: Partial<ExpertConsultRecord>): void {
    this.mutateSelection(ctx.attemptId, selection => ({ ...selection, dynamicConsults: (selection.dynamicConsults as ExpertConsultRecord[] | undefined ?? []).map(consult => consult.id === id ? { ...consult, ...patch } : consult) }));
  }
  /** The lead waits on this consultation: it gets the lead's slot when no other consultation of the attempt holds it. */
  private want(id: string): void { const entry = this.running.get(id); if (entry) { entry.wanted = true; this.lend(entry.attemptId); } }
  private lend(attemptId: string): void {
    const mine = [...this.running.values()].filter(entry => entry.attemptId === attemptId);
    if (mine.some(entry => entry.loan.signal.aborted)) return;
    mine.find(entry => entry.wanted)?.loan.abort();
  }
  private history(ctx: ExpertAgentContext): ExpertConsultRecord[] {
    const rows = this.d.db.prepare('SELECT a.selection FROM phase_attempts a JOIN runs r ON r.id=a.run_id WHERE r.project_id=? AND r.work_item_id=? ORDER BY r.rowid,a.rowid').all(ctx.projectId,ctx.workItemId) as Array<{selection:string}>;
    return rows.flatMap(row => {
      const selection = JSON.parse(row.selection) as Record<string,unknown>;
      if (selection.dynamicConsults === undefined) return [];
      if (!Array.isArray(selection.dynamicConsults)) throw unauthorized();
      return selection.dynamicConsults as ExpertConsultRecord[];
    });
  }
  private related(history: ExpertConsultRecord[], questionId: string, fingerprint: string): ExpertConsultRecord[] {
    // Follow aliases transitively: renaming a follow-up must not split one consumed question into fresh counters.
    const ids = new Set([questionId]), fingerprints = new Set([fingerprint]), found = new Set<ExpertConsultRecord>();
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of history) if (!found.has(row) && (ids.has(row.questionId) || fingerprints.has(row.questionFingerprint))) {
        found.add(row); ids.add(row.questionId); fingerprints.add(row.questionFingerprint); changed = true;
      }
    }
    return [...found];
  }
  private roundsLeft(ctx: ExpertAgentContext, limits: Limits, round: number): number {
    return Math.max(0,Math.min(limits.settings.maxRoundsPerQuestion-round,limits.maxConsults-this.history(ctx).length));
  }
  private ownerQuestion(ctx: ExpertAgentContext, args: ExpertQuestion, questionId: string, round: number): ExpertConsultationResult {
    const answer = projectDecidedAnswer(this.d.knowledge,ctx.projectId,questionId,true,ctx.workItemId);
    if (answer !== null) return {answer,agent:'person',questionId,round,roundsLeft:0,decided:true};
    // direction is the field a technical obstacle most often lands in (bench 2026-11-25): the lead checks it once first.
    if (args.ownerField === 'direction') {
      let first = false;
      this.mutateSelection(ctx.attemptId,selection => {
        const checked = Array.isArray(selection.dynamicDirectionChecked) ? selection.dynamicDirectionChecked.filter((id): id is string => typeof id === 'string') : [];
        first = !checked.includes(questionId);
        return first ? {...selection,dynamicDirectionChecked:[...checked,questionId].slice(-128)} : selection;
      });
      if (first) return {answer:null,agent:'person',questionId,round,roundsLeft:0,instruction:DIRECTION_CHECK};
    }
    // The teammate the lead named stays on the question: when the level lets the team decide, it gives the view (chat.ts).
    let agent = 'person';
    try { agent = this.expert(ctx,args.agent).name; } catch { /* no eligible teammate: the person */ }
    this.mutateSelection(ctx.attemptId,selection => ({...selection,dynamicOwnerQuestion:{agent,role:args.role,class:'owner',...(args.ownerField ? {ownerField:args.ownerField} : {}),question:args.question,...(args.matters ? {matters:args.matters} : {}),...(args.choices ? {choices:args.choices} : {}),questionId,toPerson:true}}));
    return {answer:null,agent:'person',questionId,round,roundsLeft:0,toPerson:true,instruction:m.srv_expert_to_person()};
  }
  private admit(ctx: ExpertAgentContext, executionId: string, args: ExpertQuestion, source: 'mcp' | 'fallback'):
    { result: ExpertConsultationResult } | { consult: ExpertConsultRecord; limits: Limits } {
    const active = this.active(ctx); if (!active) throw unauthorized();
    const limits = active.limits, history = this.history(ctx), fingerprint = expertQuestionFingerprint(args.question), questionId = args.questionId ?? `question-${fingerprint.slice(0,24)}`;
    const related = this.related(history,questionId,fingerprint), usedRounds = related.length;
    // A follow-up builds on its earlier round's answer, so it waits for that round; other questions run alongside.
    if (related.some(row => this.running.has(row.id))) throw new DomainError('conflict',m.srv_expert_busy());
    // The lead's declared class decides where the question goes (owner, 2026-12-09); owner wording only adds a caution (call).
    if (args.class === 'owner') return {result:this.ownerQuestion(ctx,args,questionId,usedRounds)};
    const expert = this.expert(ctx,args.agent);
    // An earlier technical answer is not reused for a question whose wording touches the owner's categories.
    const reuse = args.contextLevel === 'question' || ownerCategories(args).length ? [] : new Set([questionId,...related.map(row=>row.questionId)]);
    for (const id of reuse) {
      const answer = projectDecidedAnswer(this.d.knowledge,ctx.projectId,id,false,ctx.workItemId);
      if (answer !== null) return {result:{answer,agent:expert.name,questionId,round:usedRounds,roundsLeft:this.roundsLeft(ctx,limits,usedRounds),decided:true}};
    }
    if (source === 'fallback') {
      const previous = history.find(row => row.source === 'fallback' && row.leadExecutionId === executionId);
      if (previous) {
        if (previous.questionFingerprint !== fingerprint || previous.expertAgentId !== expert.id || previous.role !== args.role || (previous.contextLevel ?? 'goals') !== args.contextLevel) throw new DomainError('idempotency_conflict',m.srv_expert_invalid());
        return {result:{answer:null,agent:previous.agent,questionId:previous.questionId,round:previous.round,roundsLeft:this.roundsLeft(ctx,limits,previous.round),pending:true,consultId:previous.id}};
      }
    }
    if (usedRounds >= limits.settings.maxRoundsPerQuestion || history.length >= limits.maxConsults) {
      this.mutateSelection(ctx.attemptId,selection => {
        const marked = Array.isArray(selection.dynamicCapQuestions) ? selection.dynamicCapQuestions.filter(record) : [];
        if (marked.length >= 128 || marked.some(value => value.questionId === questionId && value.questionFingerprint === fingerprint)) return selection;
        return {...selection,dynamicCapQuestions:[...marked,{questionId,questionFingerprint:fingerprint,at:new Date(this.now()).toISOString()}]};
      });
      return {result:{answer:null,agent:expert.name,questionId,round:usedRounds,roundsLeft:0,decideNow:true,instruction:m.srv_expert_decide_now()}};
    }
    const consult: ExpertConsultRecord = {id:randomUUID(),expertAgentId:expert.id,agent:expert.name,leadExecutionId:executionId,role:args.role,contextLevel:args.contextLevel,...(args.context !== undefined ? {context:args.context} : {}),question:args.question,questionId,questionFingerprint:fingerprint,round:usedRounds+1,source,outcome:source === 'fallback' ? 'deferred' : 'running',startedAt:new Date(this.now()).toISOString(),durationMs:0};
    this.append(ctx,consult);
    return {consult,limits};
  }
  /** Host-only block fallback: one reservation per completed lead execution, shared with MCP counters. */
  fallbackQuestion(scope: ExpertFallbackScope, input: unknown): ExpertConsultationResult {
    if (scope.host !== true || !this.d.db.isOpen) throw unauthorized();
    const parent = this.d.db.prepare('SELECT provider FROM executions WHERE id=?').get(scope.leadExecutionId) as {provider:ProviderId} | undefined;
    if (!parent) throw unauthorized();
    const ctx: ExpertAgentContext = {projectId:scope.projectId,workItemId:scope.workItemId,runId:scope.runId,attemptId:scope.attemptId,agentId:scope.leadAgentId,provider:parent.provider,role:'lead',mode:'workspace_write'};
    return transaction(this.d.db,() => {
      if (!this.active(ctx) || this.taskFingerprint(ctx) !== scope.taskFingerprint || this.execution(ctx,true)?.id !== scope.leadExecutionId) throw unauthorized();
      const args = this.parse(input);
      const admitted = this.admit(ctx,scope.leadExecutionId,args,'fallback');
      if ('result' in admitted) return cautioned(args,admitted.result);
      const {consult,limits} = admitted;
      return cautioned(args,{answer:null,agent:consult.agent,questionId:consult.questionId,round:consult.round,roundsLeft:this.roundsLeft(ctx,limits,consult.round),pending:true,consultId:consult.id});
    });
  }
  /** Completion from the Hub fallback path is an audit update, never new execution authority. */
  finishFallback(scope: {projectId: string; workItemId: string; consultId: string}, result: ExecuteExpertResult): boolean {
    if (!this.d.db.isOpen) return false;
    if (!Number.isFinite(result.durationMs) || result.durationMs < 0) throw invalid();
    return transaction(this.d.db,() => {
      const rows = this.d.db.prepare("SELECT a.id,a.selection FROM phase_attempts a JOIN runs r ON r.id=a.run_id WHERE r.project_id=? AND r.work_item_id=? AND json_type(a.selection,'$.dynamicConsults')='array'").all(scope.projectId,scope.workItemId) as Array<{id:string;selection:string}>;
      for (const row of rows) {
        const consult = ((JSON.parse(row.selection) as {dynamicConsults:ExpertConsultRecord[]}).dynamicConsults).find(value => value.id === scope.consultId && value.source === 'fallback');
        if (!consult) continue;
        if (consult.outcome !== 'deferred') return true;
        const answer = result.error ? null : result.answer?.trim() || null;
        this.mutateSelection(row.id,selection => ({...selection,dynamicConsults:(selection.dynamicConsults as ExpertConsultRecord[]).map(value=>value.id === scope.consultId ? {...value,outcome:result.cancelled ? 'cancelled' : answer === null ? 'failed' : 'answered',answer,durationMs:result.durationMs,finishedAt:new Date(this.now()).toISOString(),...(answer === null ? {error:result.error || m.srv_expert_failed(),...(result.failure ? {failure:result.failure} : {})} : {}),...(result.executionIds ? {executionIds:result.executionIds} : {})} : value)}));
        return true;
      }
      return false;
    });
  }
  /** Called only when this process takes over execution, never when a CLI opens the home for inspection or backup. */
  recover(): void {
    if (!this.d.db.isOpen) return;
    const rows = this.d.db.prepare("SELECT id,selection FROM phase_attempts WHERE json_type(selection,'$.dynamicConsults')='array'").all() as Array<{id:string;selection:string}>;
    for (const row of rows) {
      const consults = (JSON.parse(row.selection) as {dynamicConsults:ExpertConsultRecord[]}).dynamicConsults;
      if (!consults.some(consult=>consult.outcome === 'running')) continue;
      this.mutateSelection(row.id,selection => ({...selection,dynamicConsults:(selection.dynamicConsults as ExpertConsultRecord[]).map(consult=>consult.outcome === 'running' ? {...consult,outcome:'interrupted',answer:null,error:m.srv_expert_interrupted(),finishedAt:new Date(this.now()).toISOString(),durationMs:Math.max(consult.durationMs,this.now()-Date.parse(consult.startedAt))} : consult)}));
    }
  }
  async call(ctx: ExpertAgentContext, name: string, input: unknown, options: { signal?: AbortSignal } = {}): Promise<ExpertConsultationResult> {
    const session = this.session(ctx);
    if (options.signal?.aborted) throw unauthorized();
    if (name === 'expert_answer') return this.collect(ctx, input, options.signal);
    if (name !== 'ask_expert') throw new DomainError('not_found',m.srv_mcp_internal_unknown_tool({name}));
    const args = this.parse(input), background = args.background === true;
    const admitted = transaction(this.d.db,() => { this.session(ctx); return this.admit(ctx,session.executionId!,args,'mcp'); });
    if ('result' in admitted) return cautioned(args,admitted.result);
    const {consult,limits} = admitted, controller = new AbortController(), started = this.now();
    const entry: Running = {attemptId:ctx.attemptId,controller,loan:new AbortController(),wanted:false};
    this.running.set(consult.id,entry);
    if (!background) this.want(consult.id);
    const base = {answer:null,agent:consult.agent,questionId:consult.questionId,round:consult.round,roundsLeft:this.roundsLeft(ctx,limits,consult.round)};
    let stopped: 'cancelled' | 'timed_out' | null = null;
    let finishStop!: (result: ExpertConsultationResult) => void;
    const stopping = new Promise<ExpertConsultationResult>(resolve => {finishStop=resolve;});
    const stop = (outcome: 'cancelled' | 'timed_out') => {
      if (stopped) return;
      stopped = outcome;
      const error = outcome === 'timed_out' ? m.srv_expert_timeout() : m.srv_expert_cancelled();
      this.finish(ctx,consult.id,{outcome,answer:null,error,durationMs:Math.max(0,this.now()-started),finishedAt:new Date(this.now()).toISOString()});
      controller.abort(); finishStop({...base,error});
    };
    const cancel = () => stop('cancelled');
    // A background consultation outlives its MCP request: only the lead's session ends it.
    const requestSignal = background ? undefined : options.signal;
    session.lifetime.signal.addEventListener('abort',cancel,{once:true}); requestSignal?.addEventListener('abort',cancel,{once:true});
    const timer = setTimeout(()=>stop('timed_out'),this.d.expertTimeoutMs ?? 20*60_000); timer.unref();
    const cleanup = () => {clearTimeout(timer);session.lifetime.signal.removeEventListener('abort',cancel);requestSignal?.removeEventListener('abort',cancel);};
    let execution: Promise<ExecuteExpertResult>;
    try { execution = this.d.executeExpert({projectId:ctx.projectId,workItemId:ctx.workItemId,runId:ctx.runId,attemptId:ctx.attemptId,leadAgentId:ctx.agentId,leadExecutionId:session.executionId!,taskFingerprint:session.taskFingerprint,cwd:session.cwd,consultId:consult.id,expertAgentId:consult.expertAgentId,role:args.role,contextLevel:args.contextLevel,question:args.question,...(args.context !== undefined ? {context:args.context} : {}),questionId:consult.questionId,round:consult.round,signal:controller.signal,leadWaits:entry.loan.signal}); }
    catch { execution = Promise.resolve({answer:null,error:m.srv_expert_failed(),durationMs:Math.max(0,this.now()-started)}); }
    const completion = execution.catch((): ExecuteExpertResult => ({answer:null,error:m.srv_expert_failed(),durationMs:Math.max(0,this.now()-started)})).then(result => {
      const durationMs = Number.isFinite(result.durationMs) && result.durationMs >= 0 ? result.durationMs : Math.max(0,this.now()-started);
      const executionIds = 'executionIds' in result && Array.isArray(result.executionIds) ? result.executionIds.filter((id): id is string => typeof id === 'string').slice(0,100) : undefined;
      const audit = {durationMs,...(executionIds ? {executionIds} : {})};
      if (!stopped && !this.valid(session)) stop('cancelled');
      if (!stopped) {try {this.expert(ctx,consult.expertAgentId);} catch {stop('cancelled');}}
      if (stopped) {this.finish(ctx,consult.id,audit); return {...base,error:stopped === 'timed_out' ? m.srv_expert_timeout() : m.srv_expert_cancelled()};}
      const answer = result.error ? null : result.answer?.trim() || null, error = answer === null ? result.error || m.srv_expert_failed() : undefined;
      this.finish(ctx,consult.id,{...audit,outcome:answer === null ? 'failed' : 'answered',answer,...(error ? {error,...(result.failure ? {failure:result.failure} : {})} : {}),finishedAt:new Date(this.now()).toISOString()});
      return {...base,answer,...(error ? {error,...(result.failure ? {failure:result.failure} : {})} : {})};
    }).finally(() => {this.running.delete(consult.id);this.lend(ctx.attemptId);cleanup();});
    if (background) {
      entry.result = Promise.race([completion,stopping]).then(value => cautioned(args,value));
      return cautioned(args,{...base,pending:true,consultId:consult.id});
    }
    // A timed out/disconnected caller stops waiting, but the lease above stays until the child settles.
    const result = await Promise.race([completion,stopping]); cleanup(); this.session(ctx); return cautioned(args,result);
  }
  /** expert_answer: waits for a running background consultation of this attempt, otherwise reads its record. */
  private async collect(ctx: ExpertAgentContext, input: unknown, signal?: AbortSignal): Promise<ExpertConsultationResult> {
    if (!record(input)) throw invalid();
    const parsed = answerSchema.safeParse(input); if (!parsed.success) throw invalid();
    const id = parsed.data.consultId, running = this.running.get(id);
    if (running?.result && running.attemptId === ctx.attemptId) {
      // shortcut: a caller that disconnects mid-wait leaves the loan with this consultation until it settles (bounded by the expert timeout).
      this.want(id);
      const disconnected = new Promise<null>(resolve => { if (signal?.aborted) resolve(null); signal?.addEventListener('abort',() => resolve(null),{once:true}); });
      const value = await Promise.race([running.result,disconnected]);
      this.session(ctx);
      if (value) return value;
    }
    const row = this.d.db.prepare('SELECT selection FROM phase_attempts WHERE id=?').get(ctx.attemptId) as {selection:string} | undefined;
    const consult = (JSON.parse(row?.selection ?? '{}') as {dynamicConsults?: ExpertConsultRecord[]}).dynamicConsults?.find(value => value.id === id && value.source === 'mcp');
    const limits = this.active(ctx)?.limits;
    if (!consult || !limits) throw invalid();
    const base = {answer:consult.answer ?? null,agent:consult.agent,questionId:consult.questionId,round:consult.round,roundsLeft:this.roundsLeft(ctx,limits,consult.round)};
    if (consult.outcome === 'running') return {...base,pending:true,consultId:id};
    return {...base,...(consult.error ? {error:consult.error} : {}),...(consult.failure ? {failure:consult.failure} : {})};
  }
  async handle(ctx: ExpertAgentContext, body: unknown, options: { signal?: AbortSignal } = {}): Promise<JsonRpcResponse | null> {
    const session = this.session(ctx);
    if (!record(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') return {jsonrpc: '2.0', id: null, error: {code: -32600, message: 'Invalid Request'}}; // i18n-ignore: protocol text
    const id = typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null, params = record(body.params) ? body.params : {};
    if (body.id === undefined && body.method.startsWith('notifications/')) {
      if (body.method === 'notifications/cancelled' && (typeof params.requestId === 'string' || typeof params.requestId === 'number')) session.requests.get(params.requestId)?.abort();
      return null;
    }
    if (body.method === 'initialize') return {jsonrpc: '2.0',id,result:{protocolVersion: ['2024-11-05','2025-03-26','2025-06-18','2025-11-25'].includes(String(params.protocolVersion)) ? params.protocolVersion : '2025-06-18', capabilities: {tools:{}}, serverInfo: {name: EXPERT_MCP_NAME, version:'1.0.0'}}};
    if (body.method === 'ping') return {jsonrpc:'2.0',id,result:{}};
    if (body.method === 'tools/list') return {jsonrpc:'2.0',id,result:{tools:expertAgentTools()}};
    if (body.method === 'tools/call') {
      const request = new AbortController();
      const disconnect = () => request.abort();
      if (id !== null && session.requests.has(id)) return {jsonrpc:'2.0',id,error:{code:-32600,message:'Invalid Request'}}; // i18n-ignore: protocol text
      if (id !== null) session.requests.set(id,request);
      options.signal?.addEventListener('abort',disconnect,{once:true}); if (options.signal?.aborted) request.abort();
      try { const data = await this.call(ctx,typeof params.name === 'string' ? params.name : '',params.arguments ?? {},{signal:request.signal}); return {jsonrpc:'2.0',id,result:{content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data}}; }
      catch(error) { return {jsonrpc:'2.0',id,result:{isError:true,content:[{type:'text',text:error instanceof DomainError ? error.message : m.srv_expert_failed()}]}}; }
      finally {if (id !== null && session.requests.get(id) === request) session.requests.delete(id);options.signal?.removeEventListener('abort',disconnect);}
    }
    return {jsonrpc:'2.0',id,error:{code:-32601,message:'Method not found'}}; // i18n-ignore: protocol text
  }
}
