/**
 * Run-scoped structured deliverable submission (`orqestria_result`).
 * Lets lead and reviewer runs submit schema-validated JSON (`submit_review`, `submit_plan`,
 * `submit_screens`) with immediate in-turn validation feedback, eliminating full `blockRetry`
 * CLI re-invocations caused by malformed or missing Markdown code fences. Inline fences remain
 * supported as a seamless fallback when an agent does not invoke these tools.
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { m } from '@orqestria/i18n';
import type { ProviderId } from '@orqestria/providers';
import type { Agent } from '../agents.ts';
import { transaction, type Db } from '../db.ts';
import { DomainError } from '../errors.ts';
import type { JsonRpcResponse } from '../internalMcp.ts';
import { toolInputSchema } from '../mcpSchema.ts';
import { MAX_RESPONSES, MAX_SCREENS, parseScreens, SCREEN_STATES, SCREENS_FENCE, SIZES, type Screen } from '../preview.ts';
import { MAX_BROWSER_STEPS } from '../roadmap/checks.ts';
import type { RoadmapRunAccess, RoadmapRunScope } from '../roadmap/agentMcp.ts';
import { requestedSkillIdsSchema } from '../skillIds.ts';
import { roadmapClassificationSchema } from '../roadmap/classification.ts';
import { parsePlan } from './planning.ts';
import {
  dynamicReviewProblem,
  FINDING_CAUSES,
  FINDING_KINDS,
  parseDynamicReview,
  parseReview,
  REVIEW_PROBLEM,
  SPEC_GAPS,
  type ReviewOutput,
} from './reviews.ts';
import type { PhaseDefinition, PhaseId } from './templates.ts';

export const PHASE_RESULT_MCP_NAME = 'orqestria_result';
export const PHASE_RESULT_MCP_PATH = '/api/mcp/phase-result';
export const PHASE_RESULT_RUN_TOKEN_ENV = 'ORQESTRIA_PHASE_RESULT_RUN_TOKEN';

export interface PhaseResultRunBinding {
  readonly runId: string;
  readonly attemptId: string;
  readonly role: 'lead' | 'reviewer';
  readonly phaseId: PhaseId;
  readonly phaseKind: PhaseDefinition['kind'];
  readonly acceptanceCount: number;
  readonly maxPlanItems?: number;
  readonly screens?: boolean;
  readonly ideate?: boolean;
  readonly signal?: AbortSignal;
}

export interface PhaseResultRunScope extends RoadmapRunScope {
  phaseResult?: PhaseResultRunBinding;
}

export interface PhaseResultContext {
  readonly projectId: string;
  readonly workItemId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly agentId: string;
  readonly provider: ProviderId;
  readonly role: 'lead' | 'reviewer';
  readonly phaseId: PhaseId;
  readonly phaseKind: PhaseDefinition['kind'];
  readonly acceptanceCount: number;
  readonly maxPlanItems: number;
  readonly screens: boolean;
}

interface Session {
  ctx: PhaseResultContext;
  expires: number;
  signal?: AbortSignal;
  release: () => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const unauthorized = () => new DomainError('unauthorized', m.srv_mcp_result_unauthorized());
const invalid = (reason: string) => new DomainError('validation_error', m.srv_mcp_result_invalid({ reason }));

const reviewToolFindingSchema = z.object({
  severity: z.enum(['critical', 'major', 'minor', 'suggestion']),
  kind: z.enum(FINDING_KINDS).optional(),
  cause: z.enum(FINDING_CAUSES).optional(),
  specGap: z.enum(SPEC_GAPS).optional(),
  specQuote: z.string().max(1000).optional(),
  criterion: z.number().int().min(1).max(100).optional(),
  requirement: z.enum(['execution_policy', 'task_description']).optional(),
  location: z.string().max(500).optional(),
  evidence: z.string().max(4000).optional(),
  fix: z.string().max(4000).optional(),
  lesson: z.string().max(240).optional(),
  limit: z.string().max(240).optional(),
  knownLimit: z.string().max(10).optional(),
  repeats: z.string().max(20).optional(),
  questionId: z.string().max(80).optional(),
});

const reviewToolSchema = z.object({
  verdict: z.enum(['approved', 'changes_requested', 'rejected']),
  summary: z.string().min(1).max(4000),
  details: z.string().max(4000).optional(),
  findings: z.array(reviewToolFindingSchema).max(50).optional(),
  requestedSkillIds: requestedSkillIdsSchema.optional(),
  missingSkills: z.array(z.string().max(120)).max(10).optional(),
  verified: z.array(z.number().int().min(1).max(100)).max(100).optional(),
  limitsGone: z.array(z.string().max(10)).max(30).optional(),
});

const planToolSchema = z.object({
  items: z.array(z.object({
    key: z.string().min(1).max(40),
    title: z.string().min(1).max(300),
    type: z.enum(['task', 'subtask', 'bug', 'spike']).optional(),
    workflow: z.string().min(1).max(60).optional(),
    roadmap: roadmapClassificationSchema.optional(),
    priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
    description: z.string().max(4000).optional(),
    acceptance: z.array(z.string().max(1000)).max(20).optional(),
    dependsOn: z.array(z.string().max(40)).max(20).optional(),
    dependsOnWorkItemIds: z.array(z.string()).max(50).optional(),
    skillIds: requestedSkillIdsSchema.optional(),
  })).min(1).max(20),
});

const screensToolSchema = z.object({
  screens: z.array(z.object({
    path: z.string().min(1).max(200),
    title: z.string().min(1).max(120),
    click: z.array(z.string().max(200)).max(5).optional(),
    waitFor: z.string().max(200).nullable().optional(),
    expectText: z.string().min(1).max(200).optional().describe('words that must be visible at every size when the screen is right, and that no other page (a sign-in, an error) shows; give this or expectSelector'),
    expectSelector: z.string().min(1).max(200).optional().describe('a selector that must be visible at every size when the screen is right'),
    expectStatus: z.number().int().min(100).max(599).optional().describe('only for a screen that is an error page: the HTTP status it answers with'),
    steps: z.array(z.record(z.string(), z.unknown())).max(MAX_BROWSER_STEPS).optional().describe('what the user does before the picture, as Roadmap browser check steps: {"goto"}, {"click"}, {"fill", "value"}, {"select", "option"}, {"check"}, {"press"}, {"reload": true}, {"expectText"}, {"expectNoText"}, {"expectUrl"}'),
    state: z.enum(SCREEN_STATES).optional().describe('which state of the screen this entry opens'),
    responses: z.array(z.object({ url: z.string().min(1).max(500), status: z.number().int().min(200).max(599).optional(), json: z.unknown().optional(), hold: z.boolean().optional() })).max(MAX_RESPONSES).optional().describe('for the empty, loading, error and extreme states: answers given to the page\'s own fetch requests by path; hold never answers'),
    sizes: z.array(z.enum(SIZES as ['desktop', 'tablet', 'mobile'])).min(1).optional().describe('only when the screen is not made for every size'),
    signedIn: z.union([z.boolean(), z.string().min(1).max(40)]).optional().describe('true for a page behind the app\'s own sign-in: photographed signed in with a test sign-in the runtime makes; or the name of the role (as the app\'s code calls it) whose user reaches the page, when its kinds of user see different pages'),
  })).max(MAX_SCREENS),
});

/** The screens submit_screens takes; what is wrong is said at once, while the developer can still correct it. */
export function acceptedScreens(input: unknown): Screen[] {
  const check = screensToolSchema.safeParse(input);
  if (!check.success) throw invalid(check.error.issues[0]?.message ?? 'invalid screens');
  const fenced = `\`\`\`${SCREENS_FENCE}\n${JSON.stringify(check.data.screens)}\n\`\`\``;
  const screens = parseScreens(fenced);
  if (screens === null || screens.length !== check.data.screens.length) {
    throw invalid('every screen path must be a relative route starting with /');
  }
  for (const screen of screens) {
    if (screen.invalid) throw invalid(`${screen.path}: ${screen.invalid}`);
    if (!screen.expectText && !screen.expectSelector) throw invalid(`${screen.path}: say what must be visible, with expectText or expectSelector`);
  }
  return screens;
}

const ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
  idempotentHint: true,
} as const;

export function phaseResultTools(ctx: Pick<PhaseResultContext, 'role' | 'phaseKind' | 'screens'>) {
  const tools: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations: typeof ANNOTATIONS;
  }> = [];
  if (ctx.role === 'reviewer') {
    tools.push({
      name: 'submit_review',
      description: 'Submit your structured review verdict, plain summary, technical details and findings directly to Orqestria with immediate schema validation.',
      inputSchema: toolInputSchema(reviewToolSchema, { io: 'input' }),
      annotations: ANNOTATIONS,
    });
  } else {
    if (ctx.phaseKind === 'plan') {
      tools.push({
        name: 'submit_plan',
        description: 'Submit your structured work-item dependency plan DAG directly to Orqestria with immediate cycle and schema validation.',
        inputSchema: toolInputSchema(planToolSchema, { io: 'input' }),
        annotations: ANNOTATIONS,
      });
    }
    if (ctx.screens) {
      tools.push({
        name: 'submit_screens',
        description: 'Submit the list of dev-server screen paths to photograph after tests pass (or an empty screens array if no screen changed).',
        inputSchema: toolInputSchema(screensToolSchema, { io: 'input' }),
        annotations: ANNOTATIONS,
      });
    }
  }
  return tools;
}

export class PhaseResultBroker {
  private readonly sessions = new Map<string, Session>();
  private port: number | null = null;
  private readonly d: { db: Db; now?: () => number; tokenTtlMs?: number };

  constructor(deps: { db: Db; now?: () => number; tokenTtlMs?: number }) {
    this.d = deps;
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  listening(port: number): void {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid('invalid port');
    this.port = port;
  }

  availableFor(provider: ProviderId): boolean {
    return this.port !== null && ['codex', 'claude-code', 'antigravity'].includes(provider);
  }

  close(): void {
    for (const s of [...this.sessions.values()]) s.release();
    this.port = null;
  }

  runAccess(agent: Agent, projectId: string, _cwd: string, scope: PhaseResultRunScope): RoadmapRunAccess | null {
    const binding = scope.phaseResult;
    if (!binding || !this.availableFor(agent.provider) || scope.owner.type !== 'work_item' || binding.signal?.aborted) {
      return null;
    }
    if (binding.role === 'reviewer' && binding.ideate) return null;
    const ctx: PhaseResultContext = Object.freeze({
      projectId,
      workItemId: scope.owner.workItemId,
      runId: binding.runId,
      attemptId: binding.attemptId,
      agentId: agent.id,
      provider: agent.provider,
      role: binding.role,
      phaseId: binding.phaseId,
      phaseKind: binding.phaseKind,
      acceptanceCount: binding.acceptanceCount,
      maxPlanItems: binding.maxPlanItems ?? 20,
      screens: binding.screens === true,
    });
    const tools = phaseResultTools(ctx).map((t) => t.name);
    if (!tools.length || !this.active(ctx)) return null;

    for (const old of [...this.sessions.values()]) {
      if (old.expires <= this.now()) old.release();
    }
    const token = randomBytes(32).toString('base64url');
    const ttl = this.d.tokenTtlMs ?? 6 * 60 * 60_000;
    const release = () => {
      this.sessions.delete(token);
      clearTimeout(expiry);
      binding.signal?.removeEventListener('abort', release);
    };
    const expiry = setTimeout(release, ttl);
    expiry.unref();
    this.sessions.set(token, { ctx, expires: this.now() + ttl, signal: binding.signal, release });
    binding.signal?.addEventListener('abort', release, { once: true });

    const url = `http://127.0.0.1:${this.port}${PHASE_RESULT_MCP_PATH}`;
    const instruction = ctx.role === 'reviewer'
      ? 'Prefer calling submit_review once your inspection is complete so Orqestria validates your review JSON immediately in this turn. In a long review, submit what you have established once about half of your execution budget is used, and submit again when you know more: the last submission counts, also when your time runs out. Never approve or list as verified what you have not checked; name what is still open in the summary.'
      : ctx.phaseKind === 'plan'
        ? 'Prefer calling submit_plan once your plan is ready so Orqestria validates the item schema and dependency DAG immediately in this turn.'
        : 'Call submit_screens to register the changed dev-server screens (or [] if none) with immediate validation.';

    return {
      server: { name: PHASE_RESULT_MCP_NAME, builtin: true, tools, instruction },
      claude: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } }, // i18n-ignore: HTTP header
      codex: {
        define: { [PHASE_RESULT_MCP_NAME]: { url, bearerTokenEnvVar: PHASE_RESULT_RUN_TOKEN_ENV, approveTools: tools } },
        env: { [PHASE_RESULT_RUN_TOKEN_ENV]: token },
      },
      antigravity: {
        servers: {
          [PHASE_RESULT_MCP_NAME]: {
            definition: { serverUrl: url, headers: { Authorization: `Bearer ${token}` } }, // i18n-ignore: HTTP header
            tools,
          },
        },
      },
      release,
    };
  }

  private active(ctx: PhaseResultContext): boolean {
    if (!this.d.db.isOpen) return false;
    const row = this.d.db.prepare(`
      SELECT r.state AS run_state, a.state AS attempt_state
      FROM runs r
      JOIN phase_attempts a ON a.run_id = r.id
      WHERE r.id = ? AND a.id = ? AND r.project_id = ? AND r.work_item_id = ?
    `).get(ctx.runId, ctx.attemptId, ctx.projectId, ctx.workItemId) as { run_state: string; attempt_state: string } | undefined;
    if (!row || row.run_state !== 'active') return false;
    return ctx.role === 'lead'
      ? row.attempt_state === 'preparing' || row.attempt_state === 'executing'
      : row.attempt_state === 'reviewing' || row.attempt_state === 'executing';
  }

  private valid(session: Session): boolean {
    if (session.expires <= this.now() || session.signal?.aborted || !this.active(session.ctx)) {
      session.release();
      return false;
    }
    return true;
  }

  contextFor(token: string): PhaseResultContext | null {
    const session = this.sessions.get(token);
    return session && this.valid(session) ? session.ctx : null;
  }

  private requireSession(ctx: PhaseResultContext): Session {
    const session = [...this.sessions.values()].find((s) => s.ctx === ctx);
    if (!session || !this.valid(session)) throw unauthorized();
    return session;
  }

  private updateSelection(attemptId: string, update: (selection: Record<string, unknown>) => Record<string, unknown>): void {
    const row = this.d.db.prepare('SELECT selection FROM phase_attempts WHERE id = ?').get(attemptId) as { selection: string } | undefined;
    if (!row) throw unauthorized();
    const current = JSON.parse(row.selection) as Record<string, unknown>;
    const next = update(current);
    this.d.db.prepare('UPDATE phase_attempts SET selection = ? WHERE id = ?').run(JSON.stringify(next), attemptId);
  }

  submittedReview(attemptId: string, reviewerAgentId: string): ReviewOutput | null {
    if (!this.d.db.isOpen) return null;
    const row = this.d.db.prepare('SELECT selection FROM phase_attempts WHERE id = ?').get(attemptId) as { selection: string } | undefined;
    if (!row) return null;
    const selection = JSON.parse(row.selection) as { submittedReviews?: Record<string, ReviewOutput> };
    return selection.submittedReviews?.[reviewerAgentId] ?? null;
  }

  submittedPlanJson(attemptId: string): string | null {
    if (!this.d.db.isOpen) return null;
    const row = this.d.db.prepare('SELECT selection FROM phase_attempts WHERE id = ?').get(attemptId) as { selection: string } | undefined;
    if (!row) return null;
    const selection = JSON.parse(row.selection) as { submittedLeadPlan?: string };
    return typeof selection.submittedLeadPlan === 'string' ? selection.submittedLeadPlan : null;
  }

  submittedScreens(attemptId: string): Screen[] | null {
    if (!this.d.db.isOpen) return null;
    const row = this.d.db.prepare('SELECT selection FROM phase_attempts WHERE id = ?').get(attemptId) as { selection: string } | undefined;
    if (!row) return null;
    const selection = JSON.parse(row.selection) as { submittedScreens?: Screen[] };
    return Array.isArray(selection.submittedScreens) ? selection.submittedScreens : null;
  }

  async call(ctx: PhaseResultContext, name: string, input: unknown): Promise<object> {
    this.requireSession(ctx);
    if (!isRecord(input) || JSON.stringify(input).length > 120_000) throw invalid('payload must be a JSON object under 120 KB');

    if (name === 'submit_review' && ctx.role === 'reviewer') {
      const serialized = JSON.stringify(input);
      const parsed = ctx.phaseId === 'dynamic'
        ? parseDynamicReview(serialized, ctx.acceptanceCount)
        : parseReview(serialized);
      if (!parsed) {
        const problem = ctx.phaseId === 'dynamic' ? dynamicReviewProblem(serialized, ctx.acceptanceCount) : REVIEW_PROBLEM;
        throw invalid(problem);
      }
      transaction(this.d.db, () => {
        this.requireSession(ctx);
        this.updateSelection(ctx.attemptId, (selection) => ({
          ...selection,
          submittedReviews: { ...((selection.submittedReviews as Record<string, ReviewOutput> | undefined) ?? {}), [ctx.agentId]: parsed },
        }));
      });
      return { accepted: true, verdict: parsed.verdict, findingsCount: parsed.findings.length };
    }

    if (name === 'submit_plan' && ctx.role === 'lead' && ctx.phaseKind === 'plan') {
      const serialized = JSON.stringify(input);
      const parsed = parsePlan(serialized);
      if ('error' in parsed) throw invalid(parsed.error);
      if (parsed.plan.items.length > ctx.maxPlanItems) {
        throw invalid(`plan may contain at most ${ctx.maxPlanItems} items`);
      }
      const canonical = JSON.stringify(parsed.plan);
      transaction(this.d.db, () => {
        this.requireSession(ctx);
        this.updateSelection(ctx.attemptId, (selection) => ({ ...selection, submittedLeadPlan: canonical }));
      });
      return { accepted: true, itemCount: parsed.plan.items.length, order: parsed.order };
    }

    if (name === 'submit_screens' && ctx.role === 'lead' && ctx.screens) {
      const screens = acceptedScreens(input);
      transaction(this.d.db, () => {
        this.requireSession(ctx);
        this.updateSelection(ctx.attemptId, (selection) => ({ ...selection, submittedScreens: screens }));
      });
      return { accepted: true, screenCount: screens.length };
    }

    throw invalid(`tool ${name} is not available in this phase`);
  }

  async handle(ctx: PhaseResultContext, body: unknown): Promise<JsonRpcResponse | null> {
    this.requireSession(ctx);
    if (!isRecord(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }; // i18n-ignore: protocol text
    }
    const id = typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null;
    if (body.id === undefined && body.method.startsWith('notifications/')) return null;
    const params = isRecord(body.params) ? body.params : {};
    if (body.method === 'initialize') {
      const versions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: versions.includes(String(params.protocolVersion)) ? params.protocolVersion : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: PHASE_RESULT_MCP_NAME, version: '1.0.0' },
        },
      };
    }
    if (body.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (body.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: phaseResultTools(ctx) } };
    if (body.method === 'tools/call') {
      try {
        const result = await this.call(ctx, typeof params.name === 'string' ? params.name : '', params.arguments ?? {});
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result } };
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: error instanceof DomainError ? error.message : m.srv_mcp_result_invalid({ reason: 'unknown' }) }],
          },
        };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }; // i18n-ignore: protocol text
  }
}
